import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { parseHTML } from "linkedom";

const source = readFileSync(resolve("extension/service-worker.js"), "utf8");

function createBridgeFixture({ tabs = [], windows = [{ id: 1, incognito: false }], last = { id: 1, incognito: false }, incognito = false, domHtml = "" } = {}) {
  const cdpCalls = [];
  const tabMap = new Map(tabs.map(t => [t.id, { ...t }]));
  let nextTabId = 50;
  const listener = { addListener() {} };
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = FakeWebSocket.CONNECTING;
  }

  const chrome = {
    runtime: { onStartup: listener, onInstalled: listener },
    action: { onClicked: listener },
    alarms: { create() {}, onAlarm: listener },
    extension: { inIncognitoContext: incognito },
    windows: {
      async getAll() { return windows; },
      async getLastFocused() { return last; },
      async create(opts) { return { id: 9, ...opts }; },
      async update() {},
    },
    tabs: {
      async get(id) {
        const t = tabMap.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        return { ...t };
      },
      async query(q) {
        return [...tabMap.values()].filter(t => q?.windowId == null || t.windowId === q.windowId);
      },
      async create(opts) {
        const created = { id: nextTabId++, windowId: opts.windowId ?? 1, url: opts.url, title: opts.url, active: Boolean(opts.active), status: "complete", incognito: false };
        tabMap.set(created.id, created);
        return created;
      },
      async update(id, opts) {
        const t = tabMap.get(id);
        if (t) Object.assign(t, opts);
        return t;
      },
      async remove(id) { tabMap.delete(id); },
    },
    debugger: {
      onDetach: listener,
      onEvent: listener,
      async attach() {},
      async detach() {},
      async sendCommand({ tabId }, method, params = {}) {
        cdpCalls.push({ tabId, method, params });
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main-frame" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 77 };
        if (method === "Page.navigate") {
          const t = tabMap.get(tabId);
          if (t) { t.url = params.url; t.status = "complete"; }
          return { frameId: "main-frame" };
        }
        if (method === "Page.captureScreenshot") return { data: "c2NyZWVuc2hvdA==" };
        if (method === "Runtime.evaluate") {
          const { document, window } = parseHTML(domHtml || '<!doctype html><html><head><title>Fixture</title></head><body><button id="login-btn">Sign in</button><input name="pw" type="password" value="super-secret-pw" placeholder="Password"></body></html>');
          for (const el of document.querySelectorAll("*")) {
            el.getClientRects = () => [{ width: 80, height: 24 }];
            el.getBoundingClientRect = () => ({ x: 10, y: 20, left: 10, top: 20, width: 80, height: 24 });
          }
          const evalCtx = { document, location: { href: tabMap.get(tabId)?.url || "https://example.com/" }, Event: window.Event, CSS: { escape: s => s } };
          const value = vm.runInNewContext(params.expression, evalCtx);
          return { result: { value } };
        }
        return {};
      },
    },
  };

  const context = {
    URL,
    chrome,
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
    WebSocket: FakeWebSocket,
    clearTimeout() {},
    clearInterval() {},
    setTimeout(fn) { fn(); },
    setInterval() {},
    console,
  };
  vm.runInNewContext(source, context);
  return { dispatch: (m, p) => context.dispatch(m, p), cdpCalls, tabMap };
}

test("tabs.open opens background HTTP(S) tabs and refuses chrome:// or file:// URLs", async () => {
  const fx = createBridgeFixture();
  const opened = await fx.dispatch("tabs.open", { url: "https://example.com/app" });
  assert.equal(opened.url, "https://example.com/app");
  assert.equal(opened.active, false);

  await assert.rejects(fx.dispatch("tabs.open", { url: "chrome://extensions" }), /Unsupported URL protocol/);
  await assert.rejects(fx.dispatch("tabs.open", { url: "file:///etc/passwd" }), /Unsupported URL protocol/);
});

test("page.navigate, page.snapshot, page.interact, page.screenshot, and tabs.close enforce HTTP(S) boundaries and redact password values", async () => {
  const fx = createBridgeFixture({
    tabs: [
      { id: 10, windowId: 1, url: "about:blank", title: "Blank", status: "complete", incognito: false },
      { id: 11, windowId: 1, url: "chrome://settings/passwords", title: "Passwords", status: "complete", incognito: false },
    ],
  });

  // Refuses operating on internal chrome:// tabs
  await assert.rejects(fx.dispatch("page.snapshot", { tabId: 11 }), /refused on chrome: tabs/);
  await assert.rejects(fx.dispatch("page.screenshot", { tabId: 11 }), /refused on chrome: tabs/);
  await assert.rejects(fx.dispatch("tabs.close", { tabId: 11 }), /refused on chrome: tabs/);

  // Navigates about:blank -> https://example.com/login
  const nav = await fx.dispatch("page.navigate", { tabId: 10, url: "https://example.com/login" });
  assert.equal(nav.url, "https://example.com/login");

  // Snapshot runs in isolated world and redacts password input values
  const snap = await fx.dispatch("page.snapshot", { tabId: 10 });
  assert.equal(snap.title, "Fixture");
  assert.ok(!JSON.stringify(snap).includes("super-secret-pw"), "password value must never leave page.snapshot");
  const pwInput = snap.interactive.find(item => item.type === "password");
  assert.equal(pwInput.value, "[REDACTED]");

  // Interact dispatches trusted CDP mouse + insertText + key events
  await fx.dispatch("page.interact", { tabId: 10, action: "click", selector: "#login-btn" });
  await fx.dispatch("page.interact", { tabId: 10, action: "type", selector: 'input[name="pw"]', text: "hunter2", clear: true });
  await fx.dispatch("page.interact", { tabId: 10, action: "press", key: "Enter" });
  assert.ok(fx.cdpCalls.some(c => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed" && c.params.x === 50 && c.params.y === 32));
  assert.ok(fx.cdpCalls.some(c => c.method === "Input.insertText" && c.params.text === "hunter2"));
  assert.ok(fx.cdpCalls.some(c => c.method === "Input.dispatchKeyEvent" && c.params.windowsVirtualKeyCode === 13));

  // Screenshot returns base64 JPEG
  const shot = await fx.dispatch("page.screenshot", { tabId: 10, format: "jpeg", quality: 70 });
  assert.equal(shot.mime, "image/jpeg");
  assert.equal(shot.base64, "c2NyZWVuc2hvdA==");

  // Close cleans up and removes the tab
  const closed = await fx.dispatch("tabs.close", { tabId: 10 });
  assert.equal(closed.closed, true);
  assert.equal(fx.tabMap.has(10), false);
});
