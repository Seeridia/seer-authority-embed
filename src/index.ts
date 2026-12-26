import { channelName, parseResult } from "./protocol.js";

export type LoginState =
  | {
      phase:
        | "idle"
        | "waiting"
        | "detached"
        | "checking"
        | "blocked"
        | "cancelling"
        | "cancel-unconfirmed"
        | "cancelled"
        | "expired"
        | "denied"
        | "unavailable"
        | "signed-in"
        | "unconfirmed";
    }
  | { phase: "review"; reference: string };

export interface LoginOptions {
  /** Local POST route. The same route handles the normal page fallback. */
  action: string;
  /** Confirm the host's own application session. A popup event is never sufficient. */
  verify: (signal: AbortSignal) => Promise<boolean>;
  onChange?: (state: LoginState) => void;
  /** Defaults to the lifetime of a SEER login attempt. */
  timeoutMs?: number;
}
export interface LoginController {
  readonly state: LoginState;
  start(): void;
  cancel(): Promise<void>;
  redirect(): void;
  dispose(): void;
}

function localAction(action: string) {
  if (
    !/^\/(?!\/)[A-Za-z0-9_/.-]+$/.test(action) ||
    action.split("/").some((x) => x === ".." || x === ".")
  ) {
    throw new TypeError("Expected a same-origin login path");
  }
  return new URL(action, window.location.origin);
}

function submit(target: Window, action: URL) {
  const form = target.document.createElement("form");
  form.method = "post";
  form.action = action.href;
  form.hidden = true;
  target.document.body.append(form);
  try {
    form.submit();
  } finally {
    form.remove();
  }
}

type Attempt = {
  id: string;
  channel: BroadcastChannel;
  popup: Window;
  expiry: number;
  watch: number;
};

/** A headless controller for applications that provide their own buttons. */
export function createSeerLogin(options: LoginOptions): LoginController {
  const endpoint = localAction(options.action);
  const timeout = options.timeoutMs ?? 600_000;
  if (
    typeof options.verify !== "function" ||
    !Number.isFinite(timeout) ||
    timeout < 1000 ||
    timeout > 600_000
  )
    throw new TypeError("Expected a session verifier and a 1–600 second timeout");
  let state: LoginState = { phase: "idle" };
  let active: Attempt | undefined;
  let disposed = false;
  let verification: AbortController | undefined;
  async function notify(next: LoginState) {
    // Preserve synchronous rendering while isolating host code from session cleanup.
    await options.onChange?.(next);
  }
  function update(next: LoginState) {
    if (disposed) return;
    state = Object.freeze(next);
    void notify(state).catch((error) => {
      if (typeof window.reportError === "function") window.reportError(error);
      else
        queueMicrotask(() => {
          throw error;
        });
    });
  }
  function detach(attempt: Attempt) {
    if (active === attempt) active = undefined;
    window.clearTimeout(attempt.expiry);
    window.clearInterval(attempt.watch);
    attempt.channel.close();
  }

  async function verify() {
    const controller = new AbortController();
    verification = controller;
    update({ phase: "checking" });
    if (disposed) return;
    const { signal } = controller;
    const timer = window.setTimeout(() => controller.abort(), 15000);
    let verified = false;
    try {
      // Even a host that ignores the signal must not leave the widget stuck.
      const aborted = new Promise<false>((resolve) => {
        signal.addEventListener("abort", () => resolve(false), { once: true });
      });
      verified =
        (await Promise.race([options.verify(signal), aborted])) === true && !signal.aborted;
    } catch {
      verified = false;
    } finally {
      window.clearTimeout(timer);
    }
    if (verification !== controller || disposed) return;
    verification = undefined;
    update({ phase: verified ? "signed-in" : "unconfirmed" });
  }

  async function revoke(id: string) {
    const url = new URL(endpoint);
    url.searchParams.set("seer_cancel", id);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(url, {
        method: "POST",
        mode: "same-origin",
        credentials: "same-origin",
        redirect: "error",
        cache: "no-store",
        keepalive: true,
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const { cancelled } = await response.json();
      return typeof cancelled === "boolean" ? cancelled : null;
    } catch {
      return null;
    } finally {
      window.clearTimeout(timer);
    }
  }

  async function cancel(expired = false) {
    const attempt = active;
    if (!attempt) return;
    detach(attempt);
    try {
      attempt.popup.close();
    } catch {
      /* The provider may have isolated its window. */
    }
    update({ phase: "cancelling" });
    const confirmed = await revoke(attempt.id);
    if (disposed) return;
    if (confirmed === null) update({ phase: "cancel-unconfirmed" });
    else if (confirmed) update({ phase: expired ? "expired" : "cancelled" });
    else await verify(); // The callback may have committed just before cancellation.
  }

  function idle() {
    return (
      !disposed &&
      !active &&
      !verification &&
      state.phase !== "cancelling" &&
      state.phase !== "signed-in"
    );
  }
  function start() {
    if (!idle()) return;
    let popup: Window | null = null;
    let channel: BroadcastChannel | undefined;
    try {
      if (!window.isSecureContext || !("BroadcastChannel" in window)) throw new Error();
      const id = window.crypto.randomUUID().replaceAll("-", "");
      channel = new BroadcastChannel(channelName(id));
      popup = window.open("about:blank", "_blank", "popup,width=520,height=720");
      if (!popup || popup.closed) throw new Error();
      // The external provider never gets an opener reference or a callback URL from the page.
      popup.opener = null;
      popup.document.title = "正在打开 SEER Authority";
      const attempt: Attempt = { id, popup, channel, expiry: 0, watch: 0 };
      active = attempt;
      channel.onmessage = ({ data }) => {
        if (active !== attempt) return;
        const result = parseResult(data);
        if (!result) return;
        attempt.channel.postMessage("received");
        detach(attempt);
        if (result.status === "signed-in") void verify();
        else if (result.status === "review")
          update({ phase: "review", reference: result.reference });
        else update({ phase: result.status });
      };
      attempt.expiry = window.setTimeout(() => void cancel(true), timeout);
      attempt.watch = window.setInterval(() => {
        // COOP can sever the reference even while the identity provider is still open.
        // Keep the channel alive until the user cancels or the original flow expires.
        if (attempt.popup.closed && active === attempt) {
          window.clearInterval(attempt.watch);
          update({ phase: "detached" });
        }
      }, 900);
      const action = new URL(endpoint);
      action.searchParams.set("seer_popup", id);
      submit(popup, action);
    } catch {
      if (active) detach(active);
      channel?.close();
      popup?.close();
      update({ phase: "blocked" });
      return;
    }
    update({ phase: "waiting" });
  }
  return {
    get state() {
      return state;
    },
    start,
    cancel: () => cancel(),
    redirect() {
      if (idle()) submit(window, endpoint);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      verification?.abort();
      if (active) void cancel();
    },
  };
}

const copy: Record<LoginState["phase"], string> = {
  idle: "",
  waiting: "请在打开的 SEER 窗口中完成登录。",
  detached: "如果已关闭登录窗口，请取消本次登录后重试。",
  checking: "正在确认访问权限…",
  blocked: "未能打开登录窗口。可以在当前页继续。",
  cancelling: "正在取消登录…",
  "cancel-unconfirmed": "暂时无法确认取消结果。请关闭登录窗口，刷新页面核对状态。",
  cancelled: "已取消登录。",
  expired: "登录已过期，请重新登录。",
  denied: "当前账号没有访问权限，请换用有权限的账号。",
  unavailable: "暂时无法连接登录服务，请稍后重试。",
  review: "请把下方编号交给管理员核验账号归属。",
  "signed-in": "登录成功。",
  unconfirmed: "尚未确认登录结果，请刷新页面核对登录状态。",
};

export interface WidgetOptions extends LoginOptions {
  label?: string;
}

/** Mount the accessible SEER sign-in button, progress, recovery and review states. */
export function mountSeerLogin(host: HTMLElement, options: WidgetOptions): LoginController {
  const root = document.createElement("div");
  root.className = "seer-embed";
  const message = document.createElement("p");
  message.setAttribute("role", "status");
  message.setAttribute("aria-live", "polite");
  message.setAttribute("aria-atomic", "true");
  const reference = document.createElement("code");
  reference.tabIndex = 0;
  const primary = document.createElement("button");
  const secondary = document.createElement("button");
  primary.type = secondary.type = "button";
  secondary.className = "seer-embed-link";
  primary.className = "seer-embed-button";
  root.append(message, reference, primary, secondary);

  function draw(state: LoginState) {
    root.dataset.phase = state.phase;
    const waiting = state.phase === "waiting" || state.phase === "detached";
    const busy = ["checking", "cancelling", "signed-in"].includes(state.phase);
    const blocked = state.phase === "blocked";
    message.textContent = copy[state.phase];
    reference.hidden = state.phase !== "review";
    reference.textContent = state.phase === "review" ? state.reference : "";
    primary.disabled = busy;
    if (state.phase === "review") primary.textContent = "复制核验编号";
    else if (waiting) primary.textContent = "取消登录";
    else if (blocked) primary.textContent = "在当前页继续";
    else if (busy) primary.textContent = copy[state.phase];
    else primary.textContent = options.label ?? "使用 SEER 登录";
    secondary.hidden = waiting || busy;
    if (state.phase === "review") secondary.textContent = "核验后重新登录";
    else secondary.textContent = blocked ? "重新打开窗口" : "在当前页登录";
    message.classList.toggle("seer-embed-visually-hidden", busy);
  }

  const controller = createSeerLogin({
    ...options,
    onChange(state) {
      draw(state);
      return options.onChange?.(state);
    },
  });
  async function copyReference(state: LoginState & { phase: "review" }) {
    try {
      await navigator.clipboard.writeText(state.reference);
      if (controller.state === state && root.isConnected)
        message.textContent = "已复制核验编号，请交给管理员。";
    } catch {
      if (controller.state !== state || !root.isConnected) return;
      reference.focus();
      window.getSelection()?.selectAllChildren(reference);
      message.textContent = "请手动复制下方编号，交给管理员。";
    }
  }
  primary.onclick = () => {
    const state = controller.state;
    const { phase } = state;
    if (phase === "review") void copyReference(state);
    else if (phase === "waiting" || phase === "detached") void controller.cancel();
    else if (phase === "blocked") controller.redirect();
    else controller.start();
  };
  secondary.onclick = () => {
    if (controller.state.phase === "blocked" || controller.state.phase === "review")
      controller.start();
    else controller.redirect();
  };
  draw(controller.state);
  host.replaceChildren(root);
  return {
    get state() {
      return controller.state;
    },
    start: controller.start,
    cancel: controller.cancel,
    redirect: controller.redirect,
    dispose() {
      controller.dispose();
      root.remove();
    },
  };
}
