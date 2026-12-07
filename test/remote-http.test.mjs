import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { once } from "node:events";
import {
  assertRemoteNavigationUrl,
  assertRemoteNavigationUrlWithDns,
  createRemoteHttpServer,
  sha256Hex,
} from "../dist/remote-http.js";

function createFakeBridge(overrides = {}) {
  const calls = [];
  const tabMap = new Map(
    (overrides.tabs ?? [{ id: 1, url: "https://example.com/", title: "Ex", active: true, incognito: false }]).map(t => [t.id, t]),
  );
  return {
    calls,
    async status() {
      return overrides.status ?? { host: true, connected: true, bridgeCount: 1 };
    },
    async call(method, params) {
      calls.push({ method, params });
      if (overrides.call) return overrides.call(method, params);
      if (method === "tabs.list") return [...tabMap.values()];
      if (method === "tabs.get") {
        const t = tabMap.get(params.tabId);
        if (!t) throw new Error(`No tab ${params.tabId}`);
        return { pendingUrl: "", incognito: false, ...t };
      }
      if (method === "tabs.open") return { tabId: 2, windowId: 1, url: params.url, title: "", active: Boolean(params.active) };
      if (method === "tabs.close") return { closed: true, tabId: params.tabId };
      if (method === "page.navigate") return { tabId: params.tabId, url: params.url, title: "Nav", frameId: "f1" };
      if (method === "page.reload") return { reloading: true, tabId: params.tabId };
      if (method === "page.snapshot") return { tabId: params.tabId, url: "https://example.com/", title: "Ex", text: "ok", interactive: [] };
      if (method === "page.screenshot") return { tabId: params.tabId, mime: "image/jpeg", base64: "ZmFrZS1qcGVn" };
      return { ok: true };
    },
  };
}

function rawHttpRequest(port, { method = "GET", path = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function mcpPost(port, token, payload) {
  const body = JSON.stringify(payload);
  const res = await rawHttpRequest(port, {
    method: "POST",
    path: "/mcp",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "content-length": Buffer.byteLength(body),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body,
  });
  let parsed = null;
  if (res.headers["content-type"]?.includes("text/event-stream")) {
    const dataLine = res.text.split("\n").find(line => line.startsWith("data: "));
    if (dataLine) parsed = JSON.parse(dataLine.slice(6));
  } else if (res.text) {
    try { parsed = JSON.parse(res.text); } catch {}
  }
  return { ...res, json: parsed };
}

test("rejects non-loopback bind host", () => {
  assert.throws(() => createRemoteHttpServer({ host: "0.0.0.0", bridge: createFakeBridge() }), /loopback only/);
});

test("assertRemoteNavigationUrl blocks private IPv4/IPv6, single-label hosts, credentials, and non-http(s) schemes", async () => {
  assert.equal(assertRemoteNavigationUrl("https://example.com/path"), "https://example.com/path");
  assert.equal(assertRemoteNavigationUrl("about:blank", { allowBlank: true }), "about:blank");
  assert.throws(() => assertRemoteNavigationUrl("about:blank", { allowBlank: false }), /Unsupported URL protocol/);

  const blocked = [
    "http://localhost/test",
    "http://sub.localhost/test",
    "http://printer.local/",
    "http://service.internal/",
    "http://host.docker.internal/",
    "http://router/admin",
    "http://127.0.0.1:8080/",
    "http://0.0.0.0/",
    "http://10.0.0.1/",
    "http://172.16.5.1/",
    "http://192.168.1.2/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/",
    "http://[::1]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:192.168.1.1]/",
    "https://user:pass@example.com/",
    "chrome://extensions",
    "chrome-extension://abcdef/index.html",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,hi",
    "view-source:https://example.com/",
  ];
  for (const bad of blocked) {
    assert.throws(() => assertRemoteNavigationUrl(bad, { allowBlank: true }), `expected blocked: ${bad}`);
  }

  // DNS rebinding defense: public hostname resolving to private IP is rejected
  await assert.rejects(
    () => assertRemoteNavigationUrlWithDns("https://rebind.example.com/", {
      dnsLookup: async () => [{ address: "192.168.1.2", family: 4 }],
    }),
    /blocked IPv4/,
  );
  await assert.rejects(
    () => assertRemoteNavigationUrlWithDns("https://rebind6.example.com/", {
      dnsLookup: async () => [{ address: "fd00::1", family: 6 }],
    }),
    /blocked IPv6/,
  );
  const okUrl = await assertRemoteNavigationUrlWithDns("https://example.com/ok", {
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(okUrl, "https://example.com/ok");
});

test("HTTP server enforces Bearer SHA-256 auth, Host/Origin rebinding guard, Cache-Control, and 10-tool allowlist", async () => {
  const secret = "test-remote-secret-token";
  const bridge = createFakeBridge();
  const server = createRemoteHttpServer({
    tokenSha256: sha256Hex(secret),
    bridge,
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;

  try {
    // /health is open and sets Cache-Control: no-store
    const health = await rawHttpRequest(port, { path: "/health" });
    assert.equal(health.status, 200);
    assert.equal(health.headers["cache-control"], "no-store");
    assert.equal(JSON.parse(health.text).connected, true);

    // Foreign Host or any Origin header is rejected (403)
    const badHost = await rawHttpRequest(port, { path: "/health", headers: { host: "evil.example.com" } });
    assert.equal(badHost.status, 403);
    const badOrigin = await rawHttpRequest(port, { path: "/health", headers: { origin: "https://evil.example.com" } });
    assert.equal(badOrigin.status, 403);

    // GET / DELETE /mcp return 405
    assert.equal((await rawHttpRequest(port, { method: "GET", path: "/mcp" })).status, 405);
    assert.equal((await rawHttpRequest(port, { method: "DELETE", path: "/mcp" })).status, 405);

    // POST /mcp without or with wrong Bearer returns 401
    const noAuth = await mcpPost(port, null, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.equal(noAuth.status, 401);
    const wrongAuth = await mcpPost(port, "wrong-token", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.equal(wrongAuth.status, 401);

    // Valid Bearer returns exactly the 10 safe tools with annotations and physically excludes high-privilege tools
    const listRes = await mcpPost(port, secret, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers["cache-control"], "no-store");
    const tools = listRes.json.result.tools;
    assert.equal(tools.length, 10);
    const names = new Set(tools.map(t => t.name));
    for (const allowed of [
      "chrome_status", "tabs_list", "tab_open", "tab_activate", "tab_close",
      "page_navigate", "page_reload", "page_snapshot", "page_interact", "page_screenshot",
    ]) {
      assert.ok(names.has(allowed), `missing allowed tool ${allowed}`);
    }
    for (const forbidden of [
      "runtime_evaluate", "devtools_attach", "network_response_body", "network_read",
      "console_read", "extension_dev_load", "extensions_list", "content_setting_set", "audit_read",
    ]) {
      assert.ok(!names.has(forbidden), `forbidden tool exposed: ${forbidden}`);
    }
    for (const tool of tools) {
      assert.equal(typeof tool.annotations?.readOnlyHint, "boolean", `missing readOnlyHint on ${tool.name}`);
      assert.equal(typeof tool.annotations?.destructiveHint, "boolean", `missing destructiveHint on ${tool.name}`);
    }

    // page_screenshot returns multimodal image block + metadata text block
    const shotRes = await mcpPost(port, secret, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "page_screenshot", arguments: { tabId: 1 } },
    });
    assert.equal(shotRes.status, 200);
    const content = shotRes.json.result.content;
    assert.equal(content[0].type, "image");
    assert.equal(content[0].mimeType, "image/jpeg");
    assert.equal(content[0].data, "ZmFrZS1qcGVn");
    assert.equal(content[1].type, "text");
    assert.equal(JSON.parse(content[1].text).mimeType, "image/jpeg");

    // SSRF block returns structured error without calling bridge
    const beforeCalls = bridge.calls.length;
    const ssrfRes = await mcpPost(port, secret, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "page_navigate", arguments: { tabId: 1, url: "http://192.168.1.2/" } },
    });
    assert.equal(ssrfRes.json.result.isError, true);
    assert.equal(JSON.parse(ssrfRes.json.result.content[0].text).error, "ssrf_blocked");
    assert.equal(bridge.calls.length, beforeCalls);
  } finally {
    server.close();
  }
});

test("post-navigation 3xx redirect to private IP closes tab and returns ssrf_redirect_blocked", async () => {
  const bridge = createFakeBridge({
    call: async (method, params) => {
      if (method === "page.navigate") return { tabId: params.tabId, url: "http://127.0.0.1:9999/secret", title: "", frameId: "f1" };
      if (method === "tabs.close") return { closed: true, tabId: params.tabId };
      return { ok: true };
    },
  });
  const server = createRemoteHttpServer({
    bridge,
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;

  try {
    const res = await mcpPost(port, null, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "page_navigate", arguments: { tabId: 7, url: "https://example.com/redir" } },
    });
    assert.equal(res.json.result.isError, true);
    assert.equal(JSON.parse(res.json.result.content[0].text).error, "ssrf_redirect_blocked");
    assert.ok(bridge.calls.some(c => c.method === "tabs.close" && c.params.tabId === 7));
  } finally {
    server.close();
  }
});

test("SEC-191: enforces private-address and incognito checks on read/operate/reload/tab tools and filters tabs_list", async () => {
  const bridge = createFakeBridge({
    tabs: [
      { id: 1, url: "https://example.com/", title: "Public", active: true, incognito: false },
      { id: 2, url: "http://192.168.1.2/admin", title: "LAN", active: false, incognito: false },
      { id: 3, url: "https://example.com/private", title: "Incog", active: false, incognito: true },
      { id: 4, url: "chrome://settings/", title: "Chrome", active: false, incognito: false },
    ],
  });
  const server = createRemoteHttpServer({
    bridge,
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;

  try {
    // tabs_list omits LAN, incognito, and chrome:// tabs
    const listRes = await mcpPost(port, null, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tabs_list", arguments: {} } });
    const tabs = JSON.parse(listRes.json.result.content[0].text);
    assert.deepEqual(tabs.map(t => t.id), [1]);

    // Every read/operate/reload/tab tool refuses LAN tab (2), incognito tab (3), and chrome:// tab (4)
    const callsToTest = [
      ["page_snapshot", tabId => ({ tabId })],
      ["page_interact", tabId => ({ tabId, action: "press", key: "Enter" })],
      ["page_screenshot", tabId => ({ tabId })],
      ["page_reload", tabId => ({ tabId })],
      ["tab_activate", tabId => ({ tabId })],
      ["tab_close", tabId => ({ tabId })],
    ];
    for (const [toolName, makeArgs] of callsToTest) {
      for (const [tabId, expectedCode] of [[2, "ssrf_blocked"], [3, "incognito_blocked"], [4, "ssrf_blocked"]]) {
        const before = bridge.calls.length;
        const r = await mcpPost(port, null, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: toolName, arguments: makeArgs(tabId) } });
        assert.equal(r.json.result.isError, true, `${toolName} should fail on tab ${tabId}`);
        assert.equal(JSON.parse(r.json.result.content[0].text).error, expectedCode);
        // Only tabs.get was called; the underlying operation was never dispatched
        assert.deepEqual(bridge.calls.slice(before).map(c => c.method), ["tabs.get"]);
      }
    }

    // Public tab (1) still succeeds cleanly (no session lock after refusals)
    const okReload = await mcpPost(port, null, { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "page_reload", arguments: { tabId: 1 } } });
    assert.equal(okReload.json.result.isError, undefined);
    assert.ok(bridge.calls.some(c => c.method === "page.reload" && c.params.tabId === 1));
  } finally {
    server.close();
  }
});

for (const [bin, envKey] of [
  ["bin/chrome-ops-remote.js", "CHROME_OPS_REMOTE_PORT"],
  ["bin/chrome-ops-gate.js", "CHROME_OPS_GATE_PORT"],
]) {
  test(`SEC-192: ${bin} fails closed when auth env vars are unset, and binds when configured`, async () => {
    // Fail-closed check: without auth env vars (and without CHROME_OPS_ALLOW_UNAUTHENTICATED=1), must exit non-zero
    const failChild = spawn(process.execPath, [bin], {
      env: { PATH: process.env.PATH, [envKey]: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exitCode = await new Promise(resolve => failChild.once("exit", resolve));
    assert.notEqual(exitCode, 0, `${bin} must fail closed when auth env is unset`);

    // Configured check: with CHROME_OPS_ALLOW_UNAUTHENTICATED=1 (local test opt-in), binds and serves /health
    const child = spawn(process.execPath, [bin], {
      env: { PATH: process.env.PATH, [envKey]: "0", CHROME_OPS_ALLOW_UNAUTHENTICATED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const port = await new Promise((resolve, reject) => {
        let stderr = "";
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${bin}: ${stderr}`)), 8000);
        child.stderr.on("data", chunk => {
          stderr += chunk.toString();
          const m = stderr.match(/http:\/\/127\.0\.0\.1:(\d+)/);
          if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        });
        child.once("exit", code => { clearTimeout(timer); reject(new Error(`${bin} exited early (${code}): ${stderr}`)); });
      });
      const res = await rawHttpRequest(port, { path: "/health" });
      assert.equal(res.status, 200);
      assert.equal(JSON.parse(res.text).ok, true);
    } finally {
      child.kill();
    }
  });
}
