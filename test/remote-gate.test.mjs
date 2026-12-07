import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createRemoteGateServer, unwrapViaAuthSocket } from "../dist/remote-gate.js";
import { createRemoteHttpServer, sha256Hex } from "../dist/remote-http.js";

function req(port, { method = "GET", path = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path, headers }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    r.on("error", reject);
    if (body != null) r.write(body);
    r.end();
  });
}

test("rejects 0.0.0.0 bind and non-loopback upstream", () => {
  assert.throws(() => createRemoteGateServer({ host: "0.0.0.0" }), /loopback or an explicit private IPv4/);
  assert.throws(() => createRemoteGateServer({ upstreamUrl: "http://192.168.1.99:32148" }), /upstream must be loopback/);
});

test("OAuth 2.1 PKCE S256 + RFC 9728 + RFC 8707 + CF Access + no token passthrough + macbook_offline", async () => {
  const upstreamSecret = "per-hop-macbook-secret";
  const receivedUpstreamAuth = [];

  const remoteBridge = {
    async status() { return { host: true, connected: true, bridgeCount: 1 }; },
    async call(method) {
      if (method === "tabs.list") return [{ id: 1, url: "https://example.com/", title: "Ex", active: true }];
      return { ok: true };
    },
  };
  const upstream = createRemoteHttpServer({
    tokenSha256: sha256Hex(upstreamSecret),
    bridge: remoteBridge,
  });
  const origEmit = upstream.emit.bind(upstream);
  upstream.emit = (ev, ...args) => {
    if (ev === "request") receivedUpstreamAuth.push(args[0].headers.authorization);
    return origEmit(ev, ...args);
  };
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamPort = upstream.address().port;

  const gate = createRemoteGateServer({
    publicUrl: "https://chrome-ops.kitepon.dev",
    upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
    upstreamToken: upstreamSecret,
    allowedClients: [{ clientId: "gemini-client", redirectUris: ["https://gemini.google.com/callback"] }],
    access: {
      teamDomain: "rapid-mode-47f9.cloudflareaccess.com",
      aud: "test-aud",
      verifyJwt: async jwt => {
        if (jwt !== "valid-cf-jwt") throw new Error("bad jwt");
        return "owner@kitepon.dev";
      },
    },
  });
  gate.listen(0, "127.0.0.1");
  await once(gate, "listening");
  const gatePort = gate.address().port;

  try {
    // Discovery endpoints (RFC 9728 + RFC 8414) & /register disabled (no open DCR)
    const prm = await req(gatePort, { path: "/.well-known/oauth-protected-resource" });
    assert.equal(prm.status, 200);
    assert.equal(JSON.parse(prm.text).resource, "https://chrome-ops.kitepon.dev/mcp");

    const asMeta = await req(gatePort, { path: "/.well-known/oauth-authorization-server" });
    assert.equal(asMeta.status, 200);
    assert.deepEqual(JSON.parse(asMeta.text).code_challenge_methods_supported, ["S256"]);

    assert.equal((await req(gatePort, { method: "POST", path: "/register" })).status, 403);

    // /health reports macbook_online: true
    const health1 = await req(gatePort, { path: "/health" });
    assert.equal(health1.status, 200);
    assert.equal(JSON.parse(health1.text).macbook_online, true);

    // Unauthenticated /mcp returns 401 with resource_metadata
    const unauth = await req(gatePort, { method: "POST", path: "/mcp", body: "{}" });
    assert.equal(unauth.status, 401);
    assert.ok(unauth.headers["www-authenticate"].includes("oauth-protected-resource"));

    // /authorize requires valid CF Access JWT and strict RFC 8707 resource
    const verifier = "a".repeat(64);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authQs = new URLSearchParams({
      client_id: "gemini-client",
      redirect_uri: "https://gemini.google.com/callback",
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "https://chrome-ops.kitepon.dev/mcp",
      state: "xyz",
    }).toString();

    assert.equal((await req(gatePort, { path: `/authorize?${authQs}` })).status, 401);

    // SEC-190: GET /authorize must render consent HTML (200) and NEVER auto-issue a code on GET
    const consentRes = await req(gatePort, {
      path: `/authorize?${authQs}`,
      headers: { "cf-access-jwt-assertion": "valid-cf-jwt" },
    });
    assert.equal(consentRes.status, 200);
    assert.equal(consentRes.headers["x-frame-options"], "DENY");
    assert.equal(consentRes.headers["cache-control"], "no-store");
    assert.ok(
      consentRes.headers["content-security-policy"]?.includes("form-action 'self' https://gemini.google.com"),
      "CSP form-action must allow exact redirect_uri origin so Chromium allows 302 redirect after POST",
    );
    const csrfMatch = consentRes.text.match(/name="csrf" value="([^"]+)"/);
    assert.ok(csrfMatch, "consent page must include one-time CSRF token");
    const csrf = csrfMatch[1];
    const setCookie = Array.isArray(consentRes.headers["set-cookie"]) ? consentRes.headers["set-cookie"][0] : consentRes.headers["set-cookie"];
    assert.ok(setCookie && setCookie.includes(`chrome_ops_csrf=${csrf}`), "consent page must set HttpOnly CSRF cookie");

    // Boundary: POST /authorize without CSRF cookie or with mismatched CSRF is refused (403)
    const badPostBody = new URLSearchParams({ csrf, decision: "approve" }).toString();
    const noCookiePost = await req(gatePort, {
      method: "POST",
      path: "/authorize",
      headers: {
        "cf-access-jwt-assertion": "valid-cf-jwt",
        "content-type": "application/x-www-form-urlencoded",
        "content-length": Buffer.byteLength(badPostBody),
      },
      body: badPostBody,
    });
    assert.equal(noCookiePost.status, 403);

    // Normal: POST /authorize with matching one-time CSRF + cookie issues code
    const authRes = await req(gatePort, {
      method: "POST",
      path: "/authorize",
      headers: {
        "cf-access-jwt-assertion": "valid-cf-jwt",
        cookie: `chrome_ops_csrf=${csrf}`,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": Buffer.byteLength(badPostBody),
      },
      body: badPostBody,
    });
    assert.equal(authRes.status, 302);
    const code = new URL(authRes.headers.location).searchParams.get("code");
    assert.ok(code);

    // Boundary: replaying the same one-time CSRF token fails (403)
    const replayPost = await req(gatePort, {
      method: "POST",
      path: "/authorize",
      headers: {
        "cf-access-jwt-assertion": "valid-cf-jwt",
        cookie: `chrome_ops_csrf=${csrf}`,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": Buffer.byteLength(badPostBody),
      },
      body: badPostBody,
    });
    assert.equal(replayPost.status, 403);

    // Exchange code with PKCE verifier -> access_token
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: "gemini-client",
      redirect_uri: "https://gemini.google.com/callback",
      code,
      code_verifier: verifier,
      resource: "https://chrome-ops.kitepon.dev/mcp",
    }).toString();
    const tokenRes = await req(gatePort, {
      method: "POST",
      path: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(tokenBody) },
      body: tokenBody,
    });
    assert.equal(tokenRes.status, 200);
    const { access_token } = JSON.parse(tokenRes.text);
    assert.ok(access_token);

    // Call /mcp with client OAuth token -> proxied with per-hop upstream token (NEVER client token!)
    const rpcBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const mcpRes = await req(gatePort, {
      method: "POST",
      path: "/mcp",
      headers: {
        authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "content-length": Buffer.byteLength(rpcBody),
      },
      body: rpcBody,
    });
    assert.equal(mcpRes.status, 200);
    assert.equal(mcpRes.headers["cache-control"], "no-store");
    assert.equal(JSON.parse(mcpRes.text).result.tools.length, 10);
    assert.equal(receivedUpstreamAuth[receivedUpstreamAuth.length - 1], `Bearer ${upstreamSecret}`);
    assert.notEqual(receivedUpstreamAuth[receivedUpstreamAuth.length - 1], `Bearer ${access_token}`);

    // Close upstream to simulate MacBook sleep -> /health stays 200 (macbook_online: false) & /mcp returns 503 macbook_offline
    upstream.close();
    const health2 = await req(gatePort, { path: "/health" });
    assert.equal(health2.status, 200);
    assert.equal(JSON.parse(health2.text).macbook_online, false);

    const sleepRes = await req(gatePort, {
      method: "POST",
      path: "/mcp",
      headers: {
        authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "content-length": Buffer.byteLength(rpcBody),
      },
      body: rpcBody,
    });
    assert.equal(sleepRes.status, 503);
    assert.ok(JSON.parse(sleepRes.text).error.message.includes("macbook_offline"));
  } finally {
    gate.close();
    upstream.close();
  }
});

test("unwrapViaAuthSocket unwraps blob via Unix socket / named pipe and fails closed on denial", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "chrome-ops-auth-"));
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\chrome-ops-test-${process.pid}-${Date.now()}`
      : path.join(tmpDir, "chrome-ops-mcp.sock");
  const expectedPlain = "unwrapped-per-hop-token-xyz";
  const seen = [];

  const mockBroker = net.createServer(conn => {
    let line = "";
    conn.on("data", chunk => {
      line += chunk.toString("utf8");
      if (!line.includes("\n")) return;
      const reqObj = JSON.parse(line.split("\n")[0]);
      seen.push(reqObj);
      if (reqObj.op === "unwrap" && reqObj.name === "chrome-ops-mcp" && reqObj.data === "WRAPPED_OK" && reqObj.aad === "chrome-ops-mcp:hop-token") {
        conn.end(JSON.stringify({ outcome: "granted", data: Buffer.from(expectedPlain, "utf8").toString("base64") }) + "\n");
      } else {
        conn.end(JSON.stringify({ outcome: "denied", error: "Not granted." }) + "\n");
      }
    });
  });

  await new Promise(resolve => mockBroker.listen(socketPath, resolve));
  try {
    const plain = await unwrapViaAuthSocket({
      socketPath,
      keyName: "chrome-ops-mcp",
      data: "WRAPPED_OK",
      aad: "chrome-ops-mcp:hop-token",
      backoffMs: [],
    });
    assert.equal(plain, expectedPlain);
    assert.equal(seen[0].op, "unwrap");
    assert.equal(seen[0].name, "chrome-ops-mcp");
    assert.equal(seen[0].aad, "chrome-ops-mcp:hop-token");

    await assert.rejects(
      () => unwrapViaAuthSocket({ socketPath, keyName: "chrome-ops-mcp", data: "WRAPPED_BAD", aad: "chrome-ops-mcp:hop-token", backoffMs: [] }),
      /denied.*Not granted/,
    );
  } finally {
    await new Promise(resolve => mockBroker.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
