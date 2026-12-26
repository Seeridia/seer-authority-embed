import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { channelName, type PopupResult, parseResult, validAttempt } from "./protocol.js";

export type PopupAction = { type: "open" | "cancel"; id: string } | { type: "invalid" };

/** Call only on the host's existing, same-origin POST login route after checking Origin. */
export function readPopupAction(query: URLSearchParams): PopupAction | null {
  const open = query.getAll("seer_popup");
  const cancel = query.getAll("seer_cancel");
  if (open.length + cancel.length === 0) return null;
  const id = open[0] ?? cancel[0];
  if (open.length + cancel.length !== 1 || !validAttempt(id)) return { type: "invalid" };
  return { type: open.length ? "open" : "cancel", id };
}

export type { PopupResult };
export { validAttempt };

/**
 * Only notify a channel recovered from a verified server-side login transaction.
 * The caller sets its own HttpOnly cookies. No OAuth parameters, tokens or profile are included.
 */
export function sendPopupResult(res: ServerResponse, attempt: string, result: PopupResult) {
  const name = channelName(attempt);
  const safe = parseResult(result);
  if (!safe) throw new TypeError("Invalid popup result");
  const nonce = randomBytes(18).toString("base64");
  const [code, title] = (
    {
      "signed-in": [200, "登录已完成"],
      cancelled: [200, "已取消登录"],
      review: [403, "需要核验账号归属"],
      denied: [403, "未获得访问权限"],
      unavailable: [503, "暂时无法核验登录"],
    } as const
  )[safe.status];
  const reference =
    safe.status === "review"
      ? `<p>请把以下核验编号交给管理员，核验后重新登录。</p><code>${safe.reference}</code>`
      : "";
  res.writeHead(code, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'nonce-" +
      nonce +
      "'; style-src 'nonce-" +
      nonce +
      "'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  // Keep a readable fallback when the initiating page closed, or messaging is unavailable.
  // On acknowledgment the popup can close. A message can never navigate either page.
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · SEER</title>
<style nonce="${nonce}">:root{color-scheme:light dark;font:16px/1.65 system-ui,sans-serif}main{max-width:26rem;margin:12vh auto;padding:1.5rem}h1{font-size:1.4rem}code{overflow-wrap:anywhere;user-select:all}</style>
<main><h1>${title}</h1>${reference}<p>可以关闭此窗口，返回原页面。</p></main>
<script nonce="${nonce}">
history.replaceState(null,"",location.pathname);
const channel = new BroadcastChannel(${JSON.stringify(name)});
channel.onmessage = ({data}) => {
  if (data === "received") { channel.close(); window.close(); }
};
channel.postMessage(${JSON.stringify(safe)});
setTimeout(() => channel.close(), 10000);
</script></html>`);
}
