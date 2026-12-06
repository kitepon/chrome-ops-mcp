import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadWorker(overrides = {}) {
  const noop = () => {};
  const event = { addListener: noop };
  const calls = [];
  const tabs = {
    create: async opts => { calls.push(["tabs.create", opts]); return { id: 42, url: opts.url, title: "Example" }; },
    remove: async id => { calls.push(["tabs.remove", id]); },
    query: async () => [],
    update: async () => ({}),
    ...overrides.tabs,
  };
  const dbg = {
    onDetach: event,
    onEvent: event,
    attach: async (target, version) => { calls.push(["debugger.attach", target, version]); },
    detach: async target => { calls.push(["debugger.detach", target]); },
    sendCommand: async (target, method, params) => {
      calls.push(["debugger.sendCommand", target, method, params]);
      if (overrides.sendCommand) return overrides.sendCommand(target, method, params);
      if (method === "Page.navigate") return { frameId: "frame-1" };
      if (method === "Page.captureScreenshot") return { data: "ZmFrZQ==" };
      if (method === "Runtime.evaluate") return { result: { value: { url: "https://example.com/", title: "Ex", text: "Hello", interactive: [] } } };
      return {};
    },
  };
  const context = vm.createContext({
    URL,
    WebSocket: class {},
    clearTimeout: noop,
    clearInterval: noop,
    chrome: {
      runtime: { onStartup: event, onInstalled: event },
      action: { onClicked: event },
      alarms: { create: noop, onAlarm: event },
      debugger: dbg,
      tabs,
    },
  });
  vm.runInContext(readFileSync(new URL("../extension/service-worker.js", import.meta.url), "utf8"), context);
  const dispatch = async (method, params) => JSON.parse(JSON.stringify(await context.dispatch(method, params)));
  return { context, dispatch, calls };
}

test("tabs.create and page.navigate allow http/https and reject other schemes", async () => {
  const { dispatch, calls } = loadWorker();
  const created = await dispatch("tabs.create", { url: "https://example.com/a" });
  assert.deepEqual(created, { tabId: 42, url: "https://example.com/a", title: "Example" });

  const nav = await dispatch("page.navigate", { tabId: 42, url: "http://example.com/b" });
  assert.deepEqual(nav, { tabId: 42, url: "http://example.com/b", frameId: "frame-1" });
  assert.ok(calls.some(c => c[0] === "debugger.sendCommand" && c[2] === "Page.navigate" && c[3].url === "http://example.com/b"));

  for (const bad of ["chrome://extensions", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "not-a-url"]) {
    await assert.rejects(() => dispatch("tabs.create", { url: bad }), /Only http and https URLs are allowed/);
    await assert.rejects(() => dispatch("page.navigate", { tabId: 42, url: bad }), /Only http and https URLs are allowed/);
  }
});

test("tabs.close detaches debugger and removes the tab, while refusing audit tabs", async () => {
  const { context, dispatch, calls } = loadWorker();
  await dispatch("devtools.attach", { tabId: 7 });
  const closed = await dispatch("tabs.close", { tabId: 7 });
  assert.deepEqual(closed, { closed: true, tabId: 7 });
  assert.ok(calls.some(c => c[0] === "debugger.detach" && c[1].tabId === 7));
  assert.ok(calls.some(c => c[0] === "tabs.remove" && c[1] === 7));

  vm.runInContext("auditTabs.add(99);", context);
  for (const [method, params] of [
    ["tabs.close", { tabId: 99 }],
    ["page.navigate", { tabId: 99, url: "https://example.com" }],
    ["page.snapshot", { tabId: 99 }],
    ["page.interact", { tabId: 99, action: "press", key: "Enter" }],
    ["page.screenshot", { tabId: 99 }],
  ]) {
    await assert.rejects(() => dispatch(method, params), /Audit tabs are private/);
  }
});

test("page.snapshot returns the bounded snapshot shape and surfaces Runtime.evaluate exceptions", async () => {
  const { dispatch } = loadWorker();
  const snap = await dispatch("page.snapshot", { tabId: 10 });
  assert.deepEqual(snap, { url: "https://example.com/", title: "Ex", text: "Hello", interactive: [] });

  const failing = loadWorker({
    sendCommand: (_t, method) => method === "Runtime.evaluate"
      ? { exceptionDetails: { text: "Uncaught", exception: { description: "Error: boom" } } }
      : {},
  });
  await assert.rejects(() => failing.dispatch("page.snapshot", { tabId: 10 }), /Error: boom/);
});

test("page.interact dispatches click, type, press, and scroll and validates inputs", async () => {
  const { dispatch, calls } = loadWorker();

  assert.deepEqual(await dispatch("page.interact", { tabId: 5, action: "click", selector: "#go" }), { ok: true });
  assert.ok(calls.some(c => c[0] === "debugger.sendCommand" && c[2] === "Runtime.evaluate" && c[3].expression.includes('"#go"')));

  assert.deepEqual(await dispatch("page.interact", { tabId: 5, action: "click", x: 10, y: 20 }), { ok: true });
  assert.ok(calls.some(c => c[0] === "debugger.sendCommand" && c[2] === "Input.dispatchMouseEvent" && c[3].type === "mousePressed" && c[3].x === 10 && c[3].y === 20));
  assert.ok(calls.some(c => c[0] === "debugger.sendCommand" && c[2] === "Input.dispatchMouseEvent" && c[3].type === "mouseReleased" && c[3].x === 10 && c[3].y === 20));

  assert.deepEqual(await dispatch("page.interact", { tabId: 5, action: "type", selector: "#q", text: "hello" }), { ok: true });
  assert.ok(calls.some(c => c[0] === "debugger.sendCommand" && c[2] === "Input.insertText" && c[3].text === "hello"));

  assert.deepEqual(await dispatch("page.interact", { tabId: 5, action: "press", key: "Enter" }), { ok: true });
  assert.ok(calls.some(c => c[0] === "debugger.sendCommand" && c[2] === "Input.dispatchKeyEvent" && c[3].type === "keyDown" && c[3].windowsVirtualKeyCode === 13));

  assert.deepEqual(await dispatch("page.interact", { tabId: 5, action: "scroll", deltaY: 500 }), { ok: true });
  assert.ok(calls.some(c => c[0] === "debugger.sendCommand" && c[2] === "Input.dispatchMouseEvent" && c[3].type === "mouseWheel" && c[3].deltaY === 500));

  await assert.rejects(() => dispatch("page.interact", { tabId: 5, action: "click" }), /click requires selector or numeric x and y/);
  await assert.rejects(() => dispatch("page.interact", { tabId: 5, action: "type" }), /type requires text or selector/);
  await assert.rejects(() => dispatch("page.interact", { tabId: 5, action: "hover" }), /Unsupported interact action/);
});

test("page.screenshot defaults to jpeg quality 75 and supports png", async () => {
  const { dispatch, calls } = loadWorker();
  const jpg = await dispatch("page.screenshot", { tabId: 8 });
  assert.deepEqual(jpg, { mime: "image/jpeg", base64: "ZmFrZQ==" });
  assert.ok(calls.some(c => c[0] === "debugger.sendCommand" && c[2] === "Page.captureScreenshot" && c[3].format === "jpeg" && c[3].quality === 75));

  const png = await dispatch("page.screenshot", { tabId: 8, format: "png" });
  assert.deepEqual(png, { mime: "image/png", base64: "ZmFrZQ==" });
  assert.ok(calls.some(c => c[0] === "debugger.sendCommand" && c[2] === "Page.captureScreenshot" && c[3].format === "png" && c[3].quality === undefined));
});
