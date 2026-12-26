import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { chromium } from "@playwright/test";
import { readPopupAction, sendPopupResult, validAttempt } from "@seeridia/authority-embed/node";
import { channelName, parseResult } from "../dist/protocol.js";

test("only normal login or one exact correlation id is accepted", () => {
  const parse = (query) => readPopupAction(new URLSearchParams(query));
  const id = "0123456789abcdef".repeat(2);
  assert.equal(parse("lang=zh"), null);
  assert.deepEqual(parse(`seer_popup=${id}`), { type: "open", id });
  assert.deepEqual(parse(`seer_cancel=${id}`), { type: "cancel", id });
  for (const bad of [null, {}, "", id.toUpperCase(), `${id}0`, `${id}\n`]) {
    assert.equal(validAttempt(bad), false);
    assert.throws(() => channelName(bad), TypeError);
  }
  for (const bad of [
    "seer_popup",
    "seer_popup=foo",
    "seer_cancel=0",
    `seer_cancel=${id}&seer_cancel=${id}`,
    `seer_popup=${id}&seer_cancel=${id}`,
  ]) {
    assert.deepEqual(parse(bad), { type: "invalid" });
  }
});

test("the return page only contains public status and the optional review id", () => {
  const id = "f".repeat(32);
  for (const bad of [
    null,
    "received",
    {},
    { status: "unexpected" },
    { status: "review" },
    { status: "review", reference: "a".repeat(129) },
    { status: "review", reference: "<invalid>" },
  ]) {
    assert.equal(parseResult(bad), null);
    assert.throws(() => sendPopupResult({}, id, bad), TypeError);
  }
  const nonces = new Set();
  for (const [status, code] of Object.entries({
    "signed-in": 200,
    cancelled: 200,
    review: 403,
    denied: 403,
    unavailable: 503,
  })) {
    const result = status === "review" ? { status, reference: "review-123" } : { status };
    const response = {
      writeHead(actual, headers) {
        assert.equal(actual, code);
        assert.equal(headers["Referrer-Policy"], "no-referrer");
        assert.match(headers["Cache-Control"], /no-store/);
        const policy = headers["Content-Security-Policy"];
        assert.match(policy, /frame-ancestors 'none'/);
        const nonce = policy.match(/script-src 'nonce-([^']+)'/)[1];
        assert.ok(!nonces.has(nonce));
        nonces.add(nonce);
        this.nonce = nonce;
      },
      end(html) {
        assert.ok(html.includes(`<script nonce="${this.nonce}">`));
        assert.ok(html.includes(JSON.stringify(result)));
        assert.ok(html.includes(channelName(id)));
        assert.doesNotMatch(html, /PRIVATE_DATA/);
      },
    };
    sendPopupResult(response, id, { ...result, extra: "PRIVATE_DATA" });
  }
});

// Plain HTML host with no React, router, app data or real identity provider.
test("standalone browser widget", { timeout: 60_000 }, async (t) => {
  const files = new Map(
    ["index.js", "protocol.js", "style.css", "flower.svg"].map((file) => [
      `/${file}`,
      readFileSync(new URL(`../dist/${file}`, import.meta.url)),
    ]),
  );
  const opened = [];
  const cancelled = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (files.has(url.pathname)) {
      const mime = url.pathname.endsWith(".js")
        ? "text/javascript"
        : url.pathname.endsWith(".css")
          ? "text/css"
          : "image/svg+xml";
      res.writeHead(200, { "Content-Type": mime });
      return res.end(files.get(url.pathname));
    }
    if (url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(
        '<link rel="stylesheet" href="/style.css"><div id="host"></div><script type="module">import * as sdk from "/index.js";window.sdk=sdk;</script>',
      );
    }
    if (url.pathname === "/login" && req.method === "POST") {
      const action = readPopupAction(url.searchParams);
      if (action?.type === "open") {
        opened.push(action.id);
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end("<p>Approval window</p>");
      }
      if (action?.type === "cancel") {
        cancelled.push(action.id);
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ cancelled: true }));
      }
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const browser = await chromium.launch({
    channel:
      !existsSync(chromium.executablePath()) && existsSync("/Applications/Google Chrome.app")
        ? "chrome"
        : undefined,
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function host(scenario) {
    const page = await browser.newPage({ serviceWorkers: "block" });
    scenario.after(() => page.context().close());
    page.setDefaultTimeout(5000);
    await page.goto(origin);
    await page.evaluate(() => {
      window.changes = [];
      window.checks = 0;
      window.verifySession = async () => false;
      window.login = window.sdk.mountSeerLogin(document.querySelector("#host"), {
        action: "/login",
        timeoutMs: 30_000,
        verify(signal) {
          window.checks++;
          return window.verifySession(signal);
        },
        onChange({ phase }) {
          window.changes.push(phase);
          return window.observe?.(phase);
        },
      });
    });
    return page;
  }
  async function start(page) {
    const opening = page.context().waitForEvent("page", { timeout: 5000 });
    await page.getByRole("button", { name: "使用 SEER 登录", exact: true }).click();
    const popup = await opening;
    await popup.getByText("Approval window").waitFor();
    return { popup, id: opened.at(-1) };
  }
  async function send(page, id, payload) {
    await page.evaluate(
      ([name, data]) => {
        const bc = new BroadcastChannel(name);
        bc.postMessage(data);
        bc.close();
      },
      [channelName(id), payload],
    );
  }
  const phase = (page, name) => page.locator(`.seer-embed[data-phase="${name}"]`).waitFor();
  await t.test(
    "rejects non-local actions, missing verifiers and unbounded timeouts",
    async (scenario) => {
      const page = await host(scenario);
      const results = await page.evaluate(() => {
        const base = { action: "/login", verify: async () => true };
        const cases = [
          "http://elsewhere.test/",
          "//elsewhere.test",
          "/a/../b",
          "/x?y=2",
          "/x#next",
          "/\\test",
        ].map((action) => ({ action }));
        return [
          ...cases,
          { verify: null },
          { timeoutMs: Infinity },
          { timeoutMs: 999 },
          { timeoutMs: 600001 },
        ].every((input) => {
          try {
            window.sdk.createSeerLogin({ ...base, ...input });
            return false;
          } catch (e) {
            return e instanceof TypeError;
          }
        });
      });
      assert.equal(results, true);
    },
  );
  await t.test(
    "a success message cannot sign in without a positive host check",
    async (scenario) => {
      const page = await host(scenario);
      const { id, popup } = await start(page);
      await page.evaluate(() => window.login.start());
      assert.equal(page.context().pages().length, 2);
      await send(page, "1".repeat(32), { status: "signed-in" });
      await send(page, id, { status: "unexpected" });
      await send(page, id, { status: "signed-in" });
      await phase(page, "unconfirmed");
      assert.equal(await page.evaluate(() => window.checks), 1);
      assert.deepEqual(await page.evaluate(() => window.changes), [
        "waiting",
        "checking",
        "unconfirmed",
      ]);
      await popup.close();
      await page.evaluate(() => {
        window.verifySession = async () => true;
      });
      const retry = await start(page);
      assert.notEqual(retry.id, id);
      await send(page, id, { status: "denied" });
      await send(page, retry.id, { status: "signed-in" });
      await phase(page, "signed-in");
      assert.equal(await page.evaluate(() => window.checks), 2);
    },
  );
  await t.test(
    "observer errors and browsers without AbortSignal.timeout cannot interrupt cancellation or verification",
    async (scenario) => {
      const page = await host(scenario);
      await page.evaluate(() => {
        AbortSignal.timeout = undefined;
        window.reported = [];
        window.reportError = (error) => window.reported.push(error.message);
        window.verifySession = async () => true;
        window.observe = (phase) => {
          if (phase === "cancelling") throw new Error(phase);
          if (phase === "checking") return Promise.reject(new Error(phase));
        };
      });
      const first = await start(page);
      await page.getByRole("button", { name: "取消登录" }).click();
      await phase(page, "cancelled");
      assert.equal(cancelled.at(-1), first.id);
      const retry = await start(page);
      await send(page, retry.id, { status: "signed-in" });
      await phase(page, "signed-in");
      assert.deepEqual(await page.evaluate(() => window.reported), ["cancelling", "checking"]);
    },
  );
  await t.test("network errors never claim a successful cancellation", async (scenario) => {
    const page = await host(scenario);
    await page.route("**/login?seer_cancel=*", (route) => route.fulfill({ status: 503 }));
    await start(page);
    await page.getByRole("button", { name: "取消登录" }).click();
    await phase(page, "cancel-unconfirmed");
    assert.equal(await page.evaluate(() => window.checks), 0);
  });
  await t.test(
    "disposing an active widget cancels only once, without new UI events",
    async (scenario) => {
      const page = await host(scenario);
      const first = await start(page);
      const complete = page.waitForResponse(
        (res) => new URL(res.url()).searchParams.get("seer_cancel") === first.id,
      );
      await page.evaluate(() => {
        window.login.dispose();
        window.login.dispose();
      });
      await complete;
      assert.equal(cancelled.filter((id) => id === first.id).length, 1);
      assert.deepEqual(await page.evaluate(() => window.changes), ["waiting"]);
      assert.equal(await page.locator(".seer-embed").count(), 0);
    },
  );
  await t.test(
    "closing a window permits an explicit cancel and expiry revokes only its own transaction",
    async (scenario) => {
      const page = await host(scenario);
      await page.clock.install();
      const first = await start(page);
      await first.popup.close();
      await page.clock.fastForward(1200);
      await phase(page, "detached");
      await page.getByRole("button", { name: "取消登录" }).click();
      await phase(page, "cancelled");
      assert.equal(cancelled.at(-1), first.id);
      const second = await start(page);
      await page.clock.fastForward(30_100);
      await phase(page, "expired");
      assert.equal(cancelled.at(-1), second.id);
    },
  );
  await t.test(
    "a verifier ignoring abort still times out and dispose prevents late updates",
    async (scenario) => {
      const page = await host(scenario);
      await page.clock.install();
      await page.evaluate(() => {
        window.verifySession = (signal) =>
          new Promise((resolve) => {
            window.complete = resolve;
            window.signal = signal;
          });
      });
      const first = await start(page);
      await send(page, first.id, { status: "signed-in" });
      await phase(page, "checking");
      await page.clock.fastForward(15_100);
      await phase(page, "unconfirmed");
      assert.ok(await page.evaluate(() => window.signal.aborted));
      await first.popup.close();
      const retry = await start(page);
      await send(page, retry.id, { status: "signed-in" });
      await phase(page, "checking");
      await page.evaluate(() => {
        window.login.dispose();
        window.complete(true);
      });
      assert.equal(await page.locator(".seer-embed").count(), 0);
      assert.ok(
        await page.evaluate(() => window.signal.aborted && !window.changes.includes("signed-in")),
      );
    },
  );
});
