import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import { pathToFileURL } from "node:url";
import { MAX_BODY_BYTES, REMOTE_SERVER_VERSION, sha256Hex } from "./remote-http.js";

export const DEFAULT_GATE_HOST = "127.0.0.1";
export const DEFAULT_GATE_PORT = 32147;
export const DEFAULT_UPSTREAM_URL = "http://127.0.0.1:32148";

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const JWKS_TTL_MS = 10 * 60 * 1000;

export interface StaticOAuthClient {
  clientId: string;
  redirectUris: string[];
}

export interface AccessJwtConfig {
  teamDomain: string;
  aud: string;
  emails?: string[];
  /** Injectable verifier for unit tests. */
  verifyJwt?: (jwt: string) => Promise<string>;
}

export interface RemoteGateOptions {
  host?: string;
  port?: number;
  publicUrl?: string;
  upstreamUrl?: string;
  /** Per-hop Bearer token sent ONLY to MacBook chrome-ops-remote (never the client's OAuth token). */
  upstreamToken?: string;
  /** Optional 64-hex SHA-256 digest for direct Bearer auth on /mcp. */
  gateTokenSha256?: string;
  /** Pre-registered static OAuth clients (no open DCR). */
  allowedClients?: StaticOAuthClient[];
  access?: AccessJwtConfig;
  upstreamTimeoutMs?: number;
}

interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  subject: string;
  expiresAt: number;
}

interface TokenRecord {
  clientId: string;
  resource: string;
  scope: string;
  subject: string;
  expiresAt: number;
}

interface ConsentRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  state: string;
  subject: string;
  expiresAt: number;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => {
    switch (ch) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });
}

function parseCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function renderConsentPage(params: { clientId: string; redirectUri: string; scope: string; subject: string; csrf: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize chrome-ops-mcp</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}main{background:#1c1c1c;padding:24px;border-radius:12px;width:min(460px,92vw)}code{word-break:break-all;color:#9cf}form{display:flex;gap:12px;margin-top:16px}button{padding:10px 16px;border:0;border-radius:8px;font-weight:600;cursor:pointer}.ok{background:#4ade80;color:#111}.no{background:#444;color:#eee}</style>
</head><body><main>
<h1>Authorize Chrome Ops Remote</h1>
<p>Signed in as <code>${escapeHtml(params.subject)}</code>.</p>
<p>Client: <code>${escapeHtml(params.clientId)}</code></p>
<p>Redirect URI: <code>${escapeHtml(params.redirectUri)}</code></p>
<p>Scope: <code>${escapeHtml(params.scope)}</code></p>
<p>Allow this client to inspect and operate public HTTP(S) tabs in your connected MacBook Chrome profile?</p>
<form method="post" action="/authorize">
  <input type="hidden" name="csrf" value="${escapeHtml(params.csrf)}">
  <button class="ok" type="submit" name="decision" value="approve">Approve</button>
  <button class="no" type="submit" name="decision" value="deny">Deny</button>
</form>
</main></body></html>`;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function constantTimeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  return timingSafeEqual(Buffer.from(aHex, "hex"), Buffer.from(bHex, "hex"));
}

function base64UrlDecode(segment: string): Buffer {
  const pad = segment.length % 4 === 0 ? "" : "=".repeat(4 - (segment.length % 4));
  return Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64");
}

function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

function createCfAccessVerifier(cfg: AccessJwtConfig): (jwt: string) => Promise<string> {
  if (cfg.verifyJwt) return cfg.verifyJwt;
  const issuer = `https://${cfg.teamDomain.replace(/^https:\/\//, "").replace(/\/+$/, "")}`;
  const certsUrl = `${issuer}/cdn-cgi/access/certs`;
  const allowedEmails = (cfg.emails ?? []).map(e => e.toLowerCase()).filter(Boolean);
  let cachedKeys: { fetchedAt: number; keys: Map<string, ReturnType<typeof createPublicKey>> } | null = null;

  async function getKey(kid: string) {
    const now = Date.now();
    if (!cachedKeys || now - cachedKeys.fetchedAt > JWKS_TTL_MS || !cachedKeys.keys.has(kid)) {
      const resp = await fetch(certsUrl, { signal: AbortSignal.timeout(5000) });
      if (!resp.ok) throw new Error(`Failed to fetch Cloudflare Access JWKS (${resp.status})`);
      const data = (await resp.json()) as { keys?: Array<Record<string, unknown>> };
      const map = new Map<string, ReturnType<typeof createPublicKey>>();
      for (const jwk of data.keys ?? []) {
        if (typeof jwk.kid === "string") {
          map.set(jwk.kid, createPublicKey({ key: jwk as JsonWebKey, format: "jwk" }));
        }
      }
      cachedKeys = { fetchedAt: now, keys: map };
    }
    const key = cachedKeys.keys.get(kid);
    if (!key) throw new Error("Unknown Cloudflare Access JWT kid");
    return key;
  }

  return async (jwt: string) => {
    const parts = jwt.split(".");
    if (parts.length !== 3) throw new Error("Malformed JWT");
    const header = JSON.parse(base64UrlDecode(parts[0]).toString("utf8")) as { alg?: string; kid?: string };
    const payload = JSON.parse(base64UrlDecode(parts[1]).toString("utf8")) as {
      iss?: string;
      aud?: string | string[];
      exp?: number;
      nbf?: number;
      email?: string;
    };
    if (header.alg !== "RS256" || !header.kid) throw new Error("Unsupported JWT alg or missing kid");
    const pubKey = await getKey(header.kid);
    const sig = base64UrlDecode(parts[2]);
    const valid = cryptoVerify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"), pubKey, sig);
    if (!valid) throw new Error("Invalid Cloudflare Access JWT signature");
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= nowSec) throw new Error("Expired Cloudflare Access JWT");
    if (typeof payload.nbf === "number" && payload.nbf > nowSec + 30) throw new Error("Not-yet-valid JWT");
    if (payload.iss !== issuer) throw new Error("Invalid Cloudflare Access JWT issuer");
    const auds = Array.isArray(payload.aud) ? payload.aud : typeof payload.aud === "string" ? [payload.aud] : [];
    if (!auds.includes(cfg.aud)) throw new Error("Invalid Cloudflare Access JWT audience");
    const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
    if (allowedEmails.length > 0 && !allowedEmails.includes(email)) throw new Error("Access identity not allowed");
    return email || "owner";
  };
}

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function proxyHttpRequest(
  upstreamBase: URL,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: Buffer | null,
  timeoutMs: number,
): Promise<{ status: number; contentType: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: upstreamBase.hostname,
        port: upstreamBase.port || 80,
        path,
        method,
        headers,
        timeout: timeoutMs,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 502,
            contentType: String(res.headers["content-type"] ?? "application/json; charset=utf-8"),
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("timeout", () => req.destroy(new Error("Upstream timeout")));
    req.on("error", reject);
    if (body && body.length > 0) req.write(body);
    req.end();
  });
}

function parseStaticClientsFromEnv(raw: string | undefined): StaticOAuthClient[] {
  if (!raw?.trim()) return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error("CHROME_OPS_GATE_ALLOWED_CLIENTS must be a JSON array");
  return parsed.map(item => {
    const obj = item as { clientId?: unknown; redirectUris?: unknown };
    if (typeof obj?.clientId !== "string" || !obj.clientId || !Array.isArray(obj.redirectUris)) {
      throw new Error("Each allowed client requires clientId and redirectUris[]");
    }
    return {
      clientId: obj.clientId,
      redirectUris: obj.redirectUris.filter((u): u is string => typeof u === "string" && u.length > 0),
    };
  });
}

function loadUpstreamToken(options: RemoteGateOptions): string {
  if (options.upstreamToken !== undefined) return options.upstreamToken;
  const filePath = process.env.CHROME_OPS_UPSTREAM_TOKEN_FILE?.trim();
  if (filePath) return readFileSync(filePath, "utf8").trim();
  return (process.env.CHROME_OPS_UPSTREAM_TOKEN ?? "").trim();
}

function isAllowedGateBindHost(host: string): boolean {
  if (host === "127.0.0.1" || host === "::1") return true;
  // Allow explicit Docker-gateway / LAN host IP (e.g. 172.18.0.1 or 192.168.1.2) for containerized Caddy upstream; never 0.0.0.0 / ::.
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function createRemoteGateServer(options: RemoteGateOptions = {}): Server {
  const bindHost = options.host ?? process.env.CHROME_OPS_GATE_HOST ?? DEFAULT_GATE_HOST;
  if (!isAllowedGateBindHost(bindHost)) {
    throw new Error(`chrome-ops-gate must bind to loopback or an explicit private IPv4 address (got ${bindHost})`);
  }

  const publicUrl = new URL(
    (options.publicUrl ?? process.env.CHROME_OPS_PUBLIC_URL ?? `http://127.0.0.1:${options.port ?? DEFAULT_GATE_PORT}`).replace(/\/+$/, ""),
  );
  const issuer = publicUrl.origin;
  const resourceUri = `${issuer}/mcp`;
  const upstreamBase = new URL(options.upstreamUrl ?? process.env.CHROME_OPS_UPSTREAM_URL ?? DEFAULT_UPSTREAM_URL);
  if (upstreamBase.hostname !== "127.0.0.1" && upstreamBase.hostname !== "localhost" && upstreamBase.hostname !== "::1") {
    throw new Error(`chrome-ops-gate upstream must be loopback only (got ${upstreamBase.hostname})`);
  }
  const upstreamToken = loadUpstreamToken(options);
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 15000;

  const gateTokenSha256 = (options.gateTokenSha256 ?? process.env.CHROME_OPS_GATE_TOKEN_SHA256 ?? "").trim().toLowerCase();
  if (gateTokenSha256 && !/^[0-9a-f]{64}$/.test(gateTokenSha256)) {
    throw new Error("CHROME_OPS_GATE_TOKEN_SHA256 must be 64 lowercase hex characters");
  }

  const clients = new Map<string, StaticOAuthClient>();
  for (const c of options.allowedClients ?? parseStaticClientsFromEnv(process.env.CHROME_OPS_GATE_ALLOWED_CLIENTS)) {
    clients.set(c.clientId, c);
  }

  const accessCfg: AccessJwtConfig | undefined =
    options.access ??
    (process.env.CHROME_OPS_ACCESS_TEAM_DOMAIN && process.env.CHROME_OPS_ACCESS_AUD
      ? {
          teamDomain: process.env.CHROME_OPS_ACCESS_TEAM_DOMAIN,
          aud: process.env.CHROME_OPS_ACCESS_AUD,
          emails: (process.env.CHROME_OPS_ACCESS_EMAILS ?? "").split(",").map(e => e.trim()).filter(Boolean),
        }
      : undefined);
  const verifyAccess = accessCfg ? createCfAccessVerifier(accessCfg) : null;

  const pendingConsents = new Map<string, ConsentRecord>();
  const codes = new Map<string, AuthCodeRecord>();
  const accessTokens = new Map<string, TokenRecord>();
  const refreshTokens = new Map<string, TokenRecord>();

  function verifyClientBearer(req: IncomingMessage): { ok: true; subject: string } | { ok: false } {
    const auth = req.headers.authorization;
    if (typeof auth !== "string") return { ok: false };
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match) return { ok: false };
    const presented = match[1].trim();
    const digest = sha256Hex(presented);

    const rec = accessTokens.get(digest);
    if (rec) {
      if (rec.expiresAt <= Date.now()) {
        accessTokens.delete(digest);
        return { ok: false };
      }
      if (rec.resource !== resourceUri) return { ok: false };
      return { ok: true, subject: rec.subject };
    }

    if (gateTokenSha256 && constantTimeHexEqual(digest, gateTokenSha256)) {
      return { ok: true, subject: "bearer-owner" };
    }
    return { ok: false };
  }

  return createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", issuer);
    const path = reqUrl.pathname;

    if (req.method === "GET" && path === "/health") {
      let macbookOnline = false;
      let chromeConnected = false;
      try {
        const probe = await proxyHttpRequest(upstreamBase, "GET", "/health", { host: upstreamBase.host }, null, 1500);
        if (probe.status === 200) {
          const parsed = JSON.parse(probe.body.toString("utf8")) as { ok?: boolean; connected?: boolean };
          macbookOnline = Boolean(parsed?.ok);
          chromeConnected = Boolean(parsed?.connected);
        }
      } catch {
        macbookOnline = false;
      }
      return sendJson(res, 200, {
        ok: true,
        service: "chrome-ops-gate",
        version: REMOTE_SERVER_VERSION,
        macbook_online: macbookOnline,
        chrome_connected: chromeConnected,
      });
    }

    if (req.method === "GET" && path === "/.well-known/oauth-protected-resource") {
      return sendJson(res, 200, {
        resource: resourceUri,
        authorization_servers: [issuer],
        bearer_methods_supported: ["header"],
      });
    }

    if (req.method === "GET" && path === "/.well-known/oauth-authorization-server") {
      return sendJson(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }

    if (path === "/register") {
      return sendJson(res, 403, { error: "registration_not_supported", error_description: "Open DCR is disabled" });
    }

    if (req.method === "GET" && path === "/authorize") {
      if (!verifyAccess) {
        return sendJson(res, 503, { error: "access_not_configured", error_description: "Cloudflare Access verification is required on /authorize" });
      }
      const cfJwt = req.headers["cf-access-jwt-assertion"];
      if (typeof cfJwt !== "string" || !cfJwt.trim()) {
        return sendJson(res, 401, { error: "access_denied", error_description: "Missing Cloudflare Access assertion" });
      }
      let subject: string;
      try {
        subject = await verifyAccess(cfJwt.trim());
      } catch (err) {
        return sendJson(res, 401, { error: "access_denied", error_description: err instanceof Error ? err.message : "Invalid Access JWT" });
      }

      const clientId = reqUrl.searchParams.get("client_id") ?? "";
      const redirectUri = reqUrl.searchParams.get("redirect_uri") ?? "";
      const responseType = reqUrl.searchParams.get("response_type") ?? "";
      const codeChallenge = reqUrl.searchParams.get("code_challenge") ?? "";
      const codeChallengeMethod = reqUrl.searchParams.get("code_challenge_method") ?? "";
      const state = reqUrl.searchParams.get("state") ?? "";
      const resource = reqUrl.searchParams.get("resource") ?? resourceUri;
      const scope = reqUrl.searchParams.get("scope") ?? "mcp";

      const client = clients.get(clientId);
      if (!client || !client.redirectUris.includes(redirectUri)) {
        return sendJson(res, 400, { error: "invalid_client", error_description: "Unknown client_id or disallowed redirect_uri" });
      }
      if (responseType !== "code") {
        return sendJson(res, 400, { error: "unsupported_response_type" });
      }
      if (codeChallengeMethod !== "S256" || codeChallenge.length < 43) {
        return sendJson(res, 400, { error: "invalid_request", error_description: "PKCE S256 code_challenge is required" });
      }
      if (resource !== resourceUri) {
        return sendJson(res, 400, { error: "invalid_target", error_description: "Invalid RFC 8707 resource" });
      }

      const csrf = randomBytes(32).toString("base64url");
      pendingConsents.set(csrf, {
        clientId,
        redirectUri,
        codeChallenge,
        resource,
        scope,
        state,
        subject,
        expiresAt: Date.now() + CODE_TTL_MS,
      });

      const cookieFlags = [
        `chrome_ops_csrf=${csrf}`,
        "HttpOnly",
        "SameSite=Lax",
        "Path=/authorize",
        `Max-Age=${Math.floor(CODE_TTL_MS / 1000)}`,
        ...(publicUrl.protocol === "https:" ? ["Secure"] : []),
      ].join("; ");
      const html = renderConsentPage({ clientId, redirectUri, scope, subject, csrf });
      const redirectUrl = new URL(redirectUri);
      const formAction = redirectUrl.protocol === "https:" ? "'self' https:" : `'self' ${redirectUrl.origin}`;
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`,
        "set-cookie": cookieFlags,
      });
      res.end(html);
      return;
    }

    if (req.method === "POST" && path === "/authorize") {
      if (!verifyAccess) {
        return sendJson(res, 503, { error: "access_not_configured", error_description: "Cloudflare Access verification is required on /authorize" });
      }
      const cfJwt = req.headers["cf-access-jwt-assertion"];
      if (typeof cfJwt !== "string" || !cfJwt.trim()) {
        return sendJson(res, 401, { error: "access_denied", error_description: "Missing Cloudflare Access assertion" });
      }
      let subject: string;
      try {
        subject = await verifyAccess(cfJwt.trim());
      } catch (err) {
        return sendJson(res, 401, { error: "access_denied", error_description: err instanceof Error ? err.message : "Invalid Access JWT" });
      }

      let raw: Buffer;
      try {
        raw = await readRawBody(req);
      } catch (err) {
        return sendJson(res, (err as { statusCode?: number })?.statusCode ?? 400, { error: "invalid_request" });
      }
      const form = new URLSearchParams(raw.toString("utf8"));
      const csrfForm = form.get("csrf") ?? "";
      const decision = form.get("decision") ?? "";
      const csrfCookie = parseCookie(req.headers.cookie, "chrome_ops_csrf") ?? "";

      if (!csrfForm || !csrfCookie || !constantTimeHexEqual(sha256Hex(csrfForm), sha256Hex(csrfCookie))) {
        return sendJson(res, 403, { error: "invalid_csrf", error_description: "Missing or mismatched CSRF token" });
      }
      const pending = pendingConsents.get(csrfForm);
      pendingConsents.delete(csrfForm); // One-time use: consume immediately.
      if (!pending || pending.expiresAt <= Date.now() || pending.subject !== subject) {
        return sendJson(res, 403, { error: "invalid_csrf", error_description: "Expired, reused, or mismatched consent session" });
      }

      const target = new URL(pending.redirectUri);
      if (pending.state) target.searchParams.set("state", pending.state);
      if (decision !== "approve") {
        target.searchParams.set("error", "access_denied");
        res.writeHead(302, { location: target.href, "cache-control": "no-store" });
        res.end();
        return;
      }

      const code = randomBytes(32).toString("base64url");
      codes.set(code, {
        clientId: pending.clientId,
        redirectUri: pending.redirectUri,
        codeChallenge: pending.codeChallenge,
        resource: pending.resource,
        scope: pending.scope,
        subject: pending.subject,
        expiresAt: Date.now() + CODE_TTL_MS,
      });
      target.searchParams.set("code", code);
      res.writeHead(302, { location: target.href, "cache-control": "no-store" });
      res.end();
      return;
    }

    if (req.method === "POST" && path === "/token") {
      let raw: Buffer;
      try {
        raw = await readRawBody(req);
      } catch (err) {
        return sendJson(res, (err as { statusCode?: number })?.statusCode ?? 400, { error: "invalid_request" });
      }
      const params = new URLSearchParams(raw.toString("utf8"));
      const grantType = params.get("grant_type") ?? "";
      const clientId = params.get("client_id") ?? "";
      const resource = params.get("resource") ?? resourceUri;

      if (!clients.has(clientId)) {
        return sendJson(res, 401, { error: "invalid_client" });
      }
      if (resource !== resourceUri) {
        return sendJson(res, 400, { error: "invalid_target" });
      }

      let subject: string;
      let scope: string;
      if (grantType === "authorization_code") {
        const code = params.get("code") ?? "";
        const redirectUri = params.get("redirect_uri") ?? "";
        const codeVerifier = params.get("code_verifier") ?? "";
        const rec = codes.get(code);
        codes.delete(code);
        if (!rec || rec.expiresAt <= Date.now() || rec.clientId !== clientId || rec.redirectUri !== redirectUri || rec.resource !== resource) {
          return sendJson(res, 400, { error: "invalid_grant" });
        }
        if (!codeVerifier || pkceS256(codeVerifier) !== rec.codeChallenge) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
        }
        subject = rec.subject;
        scope = rec.scope;
      } else if (grantType === "refresh_token") {
        const rt = params.get("refresh_token") ?? "";
        const rtHash = sha256Hex(rt);
        const rec = refreshTokens.get(rtHash);
        refreshTokens.delete(rtHash);
        if (!rec || rec.expiresAt <= Date.now() || rec.clientId !== clientId || rec.resource !== resource) {
          return sendJson(res, 400, { error: "invalid_grant" });
        }
        subject = rec.subject;
        scope = rec.scope;
      } else {
        return sendJson(res, 400, { error: "unsupported_grant_type" });
      }

      const accessToken = randomBytes(32).toString("base64url");
      const refreshToken = randomBytes(32).toString("base64url");
      accessTokens.set(sha256Hex(accessToken), {
        clientId,
        resource,
        scope,
        subject,
        expiresAt: Date.now() + ACCESS_TTL_MS,
      });
      refreshTokens.set(sha256Hex(refreshToken), {
        clientId,
        resource,
        scope,
        subject,
        expiresAt: Date.now() + REFRESH_TTL_MS,
      });

      return sendJson(res, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: Math.floor(ACCESS_TTL_MS / 1000),
        refresh_token: refreshToken,
        scope,
      });
    }

    if (path === "/mcp") {
      if (req.method !== "POST") {
        return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
      }
      const auth = verifyClientBearer(req);
      if (!auth.ok) {
        return sendJson(
          res,
          401,
          { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null },
          {
            "www-authenticate": `Bearer realm="chrome-ops-gate", resource_metadata="${issuer}/.well-known/oauth-protected-resource"`,
          },
        );
      }

      let raw: Buffer;
      try {
        raw = await readRawBody(req);
      } catch (err) {
        return sendJson(res, (err as { statusCode?: number })?.statusCode ?? 400, {
          jsonrpc: "2.0",
          error: { code: -32700, message: err instanceof Error ? err.message : "Bad request" },
          id: null,
        });
      }

      // Strip client OAuth token (never passthrough) and inject dedicated per-hop MacBook Bearer token.
      const upstreamHeaders: Record<string, string> = {
        host: upstreamBase.host,
        "content-type": String(req.headers["content-type"] ?? "application/json"),
        accept: String(req.headers.accept ?? "application/json, text/event-stream"),
        "content-length": String(raw.length),
      };
      if (upstreamToken) {
        upstreamHeaders.authorization = `Bearer ${upstreamToken}`;
      }

      try {
        const upstreamRes = await proxyHttpRequest(upstreamBase, "POST", "/mcp", upstreamHeaders, raw, upstreamTimeoutMs);
        res.writeHead(upstreamRes.status, {
          "content-type": upstreamRes.contentType,
          "cache-control": "no-store",
        });
        res.end(upstreamRes.body);
      } catch {
        return sendJson(res, 503, {
          jsonrpc: "2.0",
          error: { code: -32002, message: "macbook_offline: MacBook is asleep or reverse SSH tunnel is disconnected" },
          id: null,
        });
      }
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });
}

export const DEFAULT_AUTH_KEY_NAME = "chrome-ops-mcp";
export const DEFAULT_UPSTREAM_TOKEN_AAD = "chrome-ops-mcp:hop-token";
const AUTH_RETRY_BACKOFF_MS = [500, 1000, 2000];
const AUTH_DOWN_MESSAGE = "The authentication module is not running.";
const MAX_AUTH_REPLY_BYTES = 64 * 1024;

class AuthModuleDownError extends Error {}

function unwrapOnce(
  socketPath: string,
  request: { op: "unwrap"; name: string; data: string; aad: string },
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(socketPath);
    let buf = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const fail = (err: Error) => {
      sock.destroy();
      finish(() => reject(err));
    };
    sock.setTimeout(timeoutMs, () => fail(new AuthModuleDownError("auth module: timed out")));
    sock.on("connect", () => sock.write(`${JSON.stringify(request)}\n`));
    sock.on("data", chunk => {
      buf += chunk.toString("utf8");
      if (Buffer.byteLength(buf, "utf8") > MAX_AUTH_REPLY_BYTES) {
        fail(new Error("auth module: reply too large"));
      }
    });
    sock.on("error", (err: NodeJS.ErrnoException) => {
      fail(
        err.code === "ENOENT" || err.code === "ECONNREFUSED"
          ? new AuthModuleDownError(`auth module: socket unavailable (${err.code})`)
          : err,
      );
    });
    sock.on("close", () => {
      finish(() => {
        let res: { outcome?: string; error?: string; data?: string };
        try {
          res = JSON.parse(buf.split("\n")[0] ?? "") as { outcome?: string; error?: string; data?: string };
        } catch {
          reject(new Error("auth module: unreadable answer"));
          return;
        }
        if (res.outcome === "granted" && typeof res.data === "string") {
          const plain = Buffer.from(res.data, "base64").toString("utf8").trim();
          if (!plain) {
            reject(new Error("auth module: unwrapped token is empty"));
            return;
          }
          resolve(plain);
          return;
        }
        if (res.error === AUTH_DOWN_MESSAGE) {
          reject(new AuthModuleDownError(`auth module: ${AUTH_DOWN_MESSAGE}`));
          return;
        }
        reject(new Error(`auth module: ${res.outcome ?? "no outcome"}${res.error ? ` (${res.error})` : ""}`));
      });
    });
  });
}

/** Unwraps an AES-256-GCM blob in memory via an auth-mediation Unix socket (zero plaintext on disk). */
export async function unwrapViaAuthSocket(opts: {
  socketPath: string;
  keyName?: string;
  data: string;
  aad?: string;
  timeoutMs?: number;
  backoffMs?: number[];
}): Promise<string> {
  const backoff = opts.backoffMs ?? AUTH_RETRY_BACKOFF_MS;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const request = {
    op: "unwrap" as const,
    name: opts.keyName?.trim() || DEFAULT_AUTH_KEY_NAME,
    data: opts.data.trim(),
    aad: opts.aad ?? DEFAULT_UPSTREAM_TOKEN_AAD,
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return await unwrapOnce(opts.socketPath, request, timeoutMs);
    } catch (err) {
      if (!(err instanceof AuthModuleDownError) || attempt >= backoff.length) throw err;
      await new Promise(r => setTimeout(r, backoff[attempt]));
    }
  }
}

export async function startRemoteGateServer(): Promise<Server> {
  const host = process.env.CHROME_OPS_GATE_HOST ?? DEFAULT_GATE_HOST;
  const port = Number(process.env.CHROME_OPS_GATE_PORT ?? DEFAULT_GATE_PORT);
  const allowUnauth = process.env.CHROME_OPS_ALLOW_UNAUTHENTICATED === "1";
  const hasBearer = Boolean((process.env.CHROME_OPS_GATE_TOKEN_SHA256 ?? "").trim());
  const hasOAuth = Boolean(
    (process.env.CHROME_OPS_ACCESS_TEAM_DOMAIN ?? "").trim() &&
    (process.env.CHROME_OPS_ACCESS_AUD ?? "").trim() &&
    (process.env.CHROME_OPS_GATE_ALLOWED_CLIENTS ?? "").trim(),
  );
  const directUpstream = (process.env.CHROME_OPS_UPSTREAM_TOKEN ?? "").trim();
  const fileUpstream = (process.env.CHROME_OPS_UPSTREAM_TOKEN_FILE ?? "").trim();
  const authSock = (process.env.CHROME_OPS_AUTH_SOCK ?? "").trim();
  const wrappedUpstream = (process.env.CHROME_OPS_UPSTREAM_TOKEN_WRAPPED ?? "").trim();
  const hasUpstreamToken = Boolean(directUpstream || fileUpstream || (authSock && wrappedUpstream));
  if (!allowUnauth && ((!hasBearer && !hasOAuth) || !hasUpstreamToken)) {
    throw new Error(
      "chrome-ops-gate requires configured auth (OAuth Access + allowed clients, or CHROME_OPS_GATE_TOKEN_SHA256) and upstream token (CHROME_OPS_UPSTREAM_TOKEN[_FILE] or CHROME_OPS_AUTH_SOCK + CHROME_OPS_UPSTREAM_TOKEN_WRAPPED) (fail-closed; set CHROME_OPS_ALLOW_UNAUTHENTICATED=1 only for local tests)",
    );
  }
  let upstreamToken: string | undefined;
  if (!directUpstream && !fileUpstream && authSock && wrappedUpstream) {
    upstreamToken = await unwrapViaAuthSocket({
      socketPath: authSock,
      keyName: process.env.CHROME_OPS_AUTH_KEY_NAME ?? DEFAULT_AUTH_KEY_NAME,
      data: wrappedUpstream,
      aad: process.env.CHROME_OPS_UPSTREAM_TOKEN_AAD ?? DEFAULT_UPSTREAM_TOKEN_AAD,
    });
  }
  const server = createRemoteGateServer({ host, port, ...(upstreamToken !== undefined ? { upstreamToken } : {}) });
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    console.error(`Chrome Ops OAuth Gate listening on http://${host}:${actualPort} (upstream: ${process.env.CHROME_OPS_UPSTREAM_URL ?? DEFAULT_UPSTREAM_URL})`);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startRemoteGateServer().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
