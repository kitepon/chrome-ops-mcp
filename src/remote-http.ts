import { createHash, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { ChromeBridgeClient } from "./bridge.js";

export const REMOTE_SERVER_VERSION = "0.6.0-alpha.0";
export const DEFAULT_REMOTE_HOST = "127.0.0.1";
export const DEFAULT_REMOTE_PORT = 32147;
export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

export interface RemoteBridgeLike {
  status(): Promise<unknown>;
  call(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface RemoteHttpOptions {
  host?: string;
  port?: number;
  /** 64 lowercase hex SHA-256 digest of the Bearer token. Plaintext token never enters config. */
  tokenSha256?: string;
  bridge?: RemoteBridgeLike;
  /** Optional allowlist of hostnames allowed past the LAN/SSRF guard (for explicit local testing only). */
  allowPrivateHosts?: string[];
  /** Injectable DNS lookup for testing DNS-rebinding defense. */
  dnsLookup?: DnsLookupFn;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isBlockedIpv6(raw: string): boolean {
  const ip = raw.toLowerCase().split("%")[0];
  if (ip === "::" || ip === "::1") return true;
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    if (isIP(mapped) === 4) return isBlockedIpv4(mapped);
    const hexParts = mapped.split(":");
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isBlockedIpv4(ipv4);
      }
    }
    return true;
  }
  const firstHextet = parseInt(ip.split(":")[0] || "0", 16);
  if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

export function assertRemoteNavigationUrl(
  raw: string,
  options: { allowBlank?: boolean; allowPrivateHosts?: readonly string[] } = {},
): string {
  const trimmed = raw.trim();
  if (options.allowBlank && trimmed === "about:blank") return "about:blank";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) throw new Error("URL hostname is required");

  const allowSet = new Set((options.allowPrivateHosts ?? []).map(h => h.toLowerCase()));
  if (allowSet.has(host)) return parsed.href;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "host.docker.internal"
  ) {
    throw new Error(`Navigation to local/private host is blocked: ${host}`);
  }

  const ipVersion = isIP(host);
  if (ipVersion === 0 && !host.includes(".")) {
    throw new Error(`Navigation to single-label host is blocked: ${host}`);
  }
  if (ipVersion === 4 && isBlockedIpv4(host)) {
    throw new Error(`Navigation to private/loopback IPv4 address is blocked: ${host}`);
  }
  if (ipVersion === 6 && isBlockedIpv6(host)) {
    throw new Error(`Navigation to private/loopback IPv6 address is blocked: ${host}`);
  }

  return parsed.href;
}

export async function assertRemoteNavigationUrlWithDns(
  raw: string,
  options: { allowBlank?: boolean; allowPrivateHosts?: readonly string[]; dnsLookup?: DnsLookupFn } = {},
): Promise<string> {
  const safeHref = assertRemoteNavigationUrl(raw, options);
  if (safeHref === "about:blank") return safeHref;
  const host = new URL(safeHref).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const allowSet = new Set((options.allowPrivateHosts ?? []).map(h => h.toLowerCase()));
  if (allowSet.has(host) || isIP(host) !== 0) return safeHref;

  const lookup = options.dnsLookup ?? (h => dnsLookup(h, { all: true }));
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(host);
  } catch {
    throw new Error(`DNS resolution failed for navigation target: ${host}`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for: ${host}`);
  }
  for (const rec of records) {
    const ver = isIP(rec.address);
    if (ver === 4 && isBlockedIpv4(rec.address)) {
      throw new Error(`DNS resolved ${host} to blocked IPv4 address: ${rec.address}`);
    }
    if (ver === 6 && isBlockedIpv6(rec.address)) {
      throw new Error(`DNS resolved ${host} to blocked IPv6 address: ${rec.address}`);
    }
  }
  return safeHref;
}

const textResult = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});

const errorResult = (code: string, message: string) => ({
  isError: true as const,
  content: [{ type: "text" as const, text: JSON.stringify({ error: code, message }) }],
});

async function callBridgeSafe(bridge: RemoteBridgeLike, method: string, params?: unknown) {
  try {
    return { ok: true as const, value: await bridge.call(method, params) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const offline =
      /ECONNREFUSED|timed out|not connected|closed/i.test(message) ? "macbook_offline" : "bridge_error";
    return { ok: false as const, code: offline, message };
  }
}

async function assertRemoteTabAllowed(
  bridge: RemoteBridgeLike,
  tabId: number,
  options: { allowBlank?: boolean; allowPrivateHosts?: readonly string[]; dnsLookup?: DnsLookupFn },
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const tabRes = await callBridgeSafe(bridge, "tabs.get", { tabId });
  if (!tabRes.ok) return { ok: false, code: tabRes.code, message: tabRes.message };
  const tab = tabRes.value as { url?: string; pendingUrl?: string; incognito?: boolean };
  if (tab?.incognito) {
    return { ok: false, code: "incognito_blocked", message: "Remote operations are refused on incognito tabs" };
  }
  const urls = [tab?.url, tab?.pendingUrl].filter((u): u is string => typeof u === "string" && u.length > 0);
  if (urls.length === 0) {
    return { ok: false, code: "ssrf_blocked", message: "Target tab has no operable public HTTP(S) URL" };
  }
  for (const u of urls) {
    try {
      await assertRemoteNavigationUrlWithDns(u, options);
    } catch (err) {
      return { ok: false, code: "ssrf_blocked", message: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: true };
}

export function createRemoteMcpServer(
  bridge: RemoteBridgeLike,
  options: { allowPrivateHosts?: readonly string[]; dnsLookup?: DnsLookupFn } = {},
): McpServer {
  const server = new McpServer({
    name: "chrome-ops-remote",
    version: REMOTE_SERVER_VERSION,
  });

  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const readPage = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const writePage = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

  server.registerTool(
    "chrome_status",
    {
      description: "Check whether the MacBook Chrome Ops Host and Chrome Bridge extension are currently online.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => textResult(await bridge.status()),
  );

  server.registerTool(
    "tabs_list",
    {
      description: "List open public HTTP(S) Chrome tabs with their tabId, URL, title, and active state (incognito and private/internal tabs are omitted).",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      const res = await callBridgeSafe(bridge, "tabs.list");
      if (!res.ok) return errorResult(res.code, res.message);
      const list = Array.isArray(res.value) ? res.value : [];
      const filtered = list.filter(item => {
        const t = item as { url?: string; incognito?: boolean };
        if (t?.incognito || typeof t?.url !== "string") return false;
        try {
          assertRemoteNavigationUrl(t.url, { allowBlank: true, allowPrivateHosts: options.allowPrivateHosts });
          return true;
        } catch {
          return false;
        }
      });
      return textResult(filtered);
    },
  );

  server.registerTool(
    "tab_open",
    {
      description: "Open a new public HTTP(S) or about:blank tab in the connected Chrome profile (background by default).",
      inputSchema: {
        url: z.string().min(1),
        active: z.boolean().optional(),
      },
      annotations: writePage,
    },
    async ({ url, active }) => {
      let safeUrl: string;
      try {
        safeUrl = await assertRemoteNavigationUrlWithDns(url, {
          allowBlank: true,
          allowPrivateHosts: options.allowPrivateHosts,
          dnsLookup: options.dnsLookup,
        });
      } catch (err) {
        return errorResult("ssrf_blocked", err instanceof Error ? err.message : String(err));
      }
      const res = await callBridgeSafe(bridge, "tabs.open", { url: safeUrl, active });
      if (!res.ok) return errorResult(res.code, res.message);
      const opened = res.value as { tabId?: number; url?: string };
      if (typeof opened?.url === "string" && opened.url && opened.url !== "about:blank") {
        try {
          assertRemoteNavigationUrl(opened.url, { allowBlank: true, allowPrivateHosts: options.allowPrivateHosts });
        } catch (err) {
          if (Number.isInteger(opened.tabId)) {
            await callBridgeSafe(bridge, "tabs.close", { tabId: opened.tabId });
          }
          return errorResult("ssrf_redirect_blocked", err instanceof Error ? err.message : String(err));
        }
      }
      return textResult(res.value);
    },
  );

  server.registerTool(
    "tab_activate",
    {
      description: "Activate (focus) a Chrome tab by id. On macOS Chrome, activate a tab before dispatching mouse clicks with page_interact.",
      inputSchema: { tabId: z.number().int() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ tabId }) => {
      const check = await assertRemoteTabAllowed(bridge, tabId, {
        allowBlank: true,
        allowPrivateHosts: options.allowPrivateHosts,
        dnsLookup: options.dnsLookup,
      });
      if (!check.ok) return errorResult(check.code, check.message);
      const res = await callBridgeSafe(bridge, "tabs.activate", { tabId });
      return res.ok ? textResult(res.value) : errorResult(res.code, res.message);
    },
  );

  server.registerTool(
    "tab_close",
    {
      description: "Close an HTTP(S) or about:blank Chrome tab by id.",
      inputSchema: { tabId: z.number().int() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ tabId }) => {
      const check = await assertRemoteTabAllowed(bridge, tabId, {
        allowBlank: true,
        allowPrivateHosts: options.allowPrivateHosts,
        dnsLookup: options.dnsLookup,
      });
      if (!check.ok) return errorResult(check.code, check.message);
      const res = await callBridgeSafe(bridge, "tabs.close", { tabId });
      return res.ok ? textResult(res.value) : errorResult(res.code, res.message);
    },
  );

  server.registerTool(
    "page_navigate",
    {
      description: "Navigate an existing HTTP(S) or about:blank tab to a public HTTP(S) URL.",
      inputSchema: {
        tabId: z.number().int(),
        url: z.string().url(),
        waitUntilComplete: z.boolean().optional(),
      },
      annotations: writePage,
    },
    async ({ tabId, url, waitUntilComplete }) => {
      let safeUrl: string;
      try {
        safeUrl = await assertRemoteNavigationUrlWithDns(url, {
          allowBlank: false,
          allowPrivateHosts: options.allowPrivateHosts,
          dnsLookup: options.dnsLookup,
        });
      } catch (err) {
        return errorResult("ssrf_blocked", err instanceof Error ? err.message : String(err));
      }
      const res = await callBridgeSafe(bridge, "page.navigate", { tabId, url: safeUrl, waitUntilComplete });
      if (!res.ok) return errorResult(res.code, res.message);
      const nav = res.value as { url?: string };
      if (typeof nav?.url === "string" && nav.url) {
        try {
          assertRemoteNavigationUrl(nav.url, { allowBlank: false, allowPrivateHosts: options.allowPrivateHosts });
        } catch (err) {
          await callBridgeSafe(bridge, "tabs.close", { tabId });
          return errorResult("ssrf_redirect_blocked", err instanceof Error ? err.message : String(err));
        }
      }
      return textResult(res.value);
    },
  );

  server.registerTool(
    "page_reload",
    {
      description: "Reload an inspected public HTTP(S) tab.",
      inputSchema: {
        tabId: z.number().int(),
        ignoreCache: z.boolean().optional(),
      },
      annotations: writePage,
    },
    async ({ tabId, ignoreCache }) => {
      const check = await assertRemoteTabAllowed(bridge, tabId, {
        allowBlank: false,
        allowPrivateHosts: options.allowPrivateHosts,
        dnsLookup: options.dnsLookup,
      });
      if (!check.ok) return errorResult(check.code, check.message);
      const res = await callBridgeSafe(bridge, "page.reload", { tabId, ignoreCache });
      return res.ok ? textResult(res.value) : errorResult(res.code, res.message);
    },
  );

  server.registerTool(
    "page_snapshot",
    {
      description: "Read a structured DOM/interactive snapshot of an HTTP(S) tab in an isolated world (password input values are redacted).",
      inputSchema: {
        tabId: z.number().int(),
        maxTextLength: z.number().int().min(200).max(50000).optional(),
        maxInteractive: z.number().int().min(1).max(200).optional(),
      },
      annotations: readPage,
    },
    async args => {
      const check = await assertRemoteTabAllowed(bridge, args.tabId, {
        allowBlank: false,
        allowPrivateHosts: options.allowPrivateHosts,
        dnsLookup: options.dnsLookup,
      });
      if (!check.ok) return errorResult(check.code, check.message);
      const res = await callBridgeSafe(bridge, "page.snapshot", args);
      return res.ok ? textResult(res.value) : errorResult(res.code, res.message);
    },
  );

  server.registerTool(
    "page_interact",
    {
      description:
        "Perform trusted click, type, press, or scroll actions on an HTTP(S) tab. On macOS Chrome, call tab_activate first (or open with active: true) when dispatching mouse clicks.",
      inputSchema: {
        tabId: z.number().int(),
        action: z.enum(["click", "type", "press", "scroll"]),
        selector: z.string().min(1).optional(),
        text: z.string().optional(),
        key: z.string().min(1).optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        deltaX: z.number().optional(),
        deltaY: z.number().optional(),
        clear: z.boolean().optional(),
      },
      annotations: writePage,
    },
    async args => {
      const check = await assertRemoteTabAllowed(bridge, args.tabId, {
        allowBlank: false,
        allowPrivateHosts: options.allowPrivateHosts,
        dnsLookup: options.dnsLookup,
      });
      if (!check.ok) return errorResult(check.code, check.message);
      const res = await callBridgeSafe(bridge, "page.interact", args);
      return res.ok ? textResult(res.value) : errorResult(res.code, res.message);
    },
  );

  server.registerTool(
    "page_screenshot",
    {
      description: "Capture a screenshot of an HTTP(S) tab and return it as a multimodal image block plus metadata.",
      inputSchema: {
        tabId: z.number().int(),
        format: z.enum(["jpeg", "png", "webp"]).optional(),
        quality: z.number().int().min(1).max(100).optional(),
        fullPage: z.boolean().optional(),
      },
      annotations: readPage,
    },
    async args => {
      const check = await assertRemoteTabAllowed(bridge, args.tabId, {
        allowBlank: false,
        allowPrivateHosts: options.allowPrivateHosts,
        dnsLookup: options.dnsLookup,
      });
      if (!check.ok) return errorResult(check.code, check.message);
      const res = await callBridgeSafe(bridge, "page.screenshot", {
        ...args,
        format: args.format ?? "jpeg",
        quality: args.quality ?? 75,
      });
      if (!res.ok) return errorResult(res.code, res.message);
      const shot = res.value as { tabId?: number; mime?: string; base64?: string };
      const data = typeof shot?.base64 === "string" ? shot.base64 : "";
      const mimeType = typeof shot?.mime === "string" ? shot.mime : "image/jpeg";
      const bytes = Math.floor((data.length * 3) / 4);
      if (!data) return errorResult("screenshot_empty", "Chrome returned an empty screenshot");
      if (bytes > MAX_SCREENSHOT_BYTES) {
        return errorResult("screenshot_too_large", `Screenshot exceeds ${MAX_SCREENSHOT_BYTES} byte limit (${bytes} bytes); retry with lower quality or format=jpeg`);
      }
      return {
        content: [
          { type: "image" as const, data, mimeType },
          { type: "text" as const, text: JSON.stringify({ tabId: shot.tabId ?? args.tabId, mimeType, bytes }) },
        ],
      };
    },
  );

  return server;
}

function verifyBearer(req: IncomingMessage, expectedSha256: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== "string") return false;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const actual = Buffer.from(sha256Hex(match[1].trim()), "hex");
  const expected = Buffer.from(expectedSha256, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : undefined);
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function isLoopbackHostHeader(raw: string | undefined): boolean {
  if (!raw) return false;
  const host = raw.trim().toLowerCase();
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/.test(host);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

export function createRemoteHttpServer(options: RemoteHttpOptions = {}): Server {
  const bindHost = options.host ?? DEFAULT_REMOTE_HOST;
  if (bindHost !== "127.0.0.1" && bindHost !== "::1") {
    throw new Error(`chrome-ops-remote must bind to loopback only (got ${bindHost})`);
  }
  const tokenSha256 = (options.tokenSha256 ?? process.env.CHROME_OPS_TOKEN_SHA256 ?? "").trim().toLowerCase();
  if (tokenSha256 && !/^[0-9a-f]{64}$/.test(tokenSha256)) {
    throw new Error("CHROME_OPS_TOKEN_SHA256 must be 64 lowercase hex characters");
  }
  const bridge: RemoteBridgeLike = options.bridge ?? new ChromeBridgeClient();

  return createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (req.headers.origin !== undefined || !isLoopbackHostHeader(req.headers.host)) {
      return sendJson(res, 403, { jsonrpc: "2.0", error: { code: -32003, message: "Forbidden host or origin" }, id: null });
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/health") {
      const status = (await bridge.status()) as { host?: boolean; connected?: boolean };
      return sendJson(res, 200, {
        ok: true,
        service: "chrome-ops-remote",
        version: REMOTE_SERVER_VERSION,
        host: Boolean(status?.host),
        connected: Boolean(status?.connected),
      });
    }

    if (url.pathname === "/mcp") {
      if (req.method === "GET" || req.method === "DELETE") {
        return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
      }
      if (req.method !== "POST") {
        return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
      }
      if (tokenSha256 && !verifyBearer(req, tokenSha256)) {
        return sendJson(
          res,
          401,
          { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null },
          { "www-authenticate": 'Bearer realm="chrome-ops-remote"' },
        );
      }

      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req);
      } catch (err) {
        const status = (err as { statusCode?: number })?.statusCode ?? 400;
        return sendJson(res, status, {
          jsonrpc: "2.0",
          error: { code: -32700, message: err instanceof Error ? err.message : "Bad request" },
          id: null,
        });
      }

      const server = createRemoteMcpServer(bridge, {
        allowPrivateHosts: options.allowPrivateHosts,
        dnsLookup: options.dnsLookup,
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        void transport.close();
        void server.close();
      };
      res.once("close", cleanup);
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
      } catch (err) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: err instanceof Error ? err.message : "Internal server error" },
          id: null,
        });
        cleanup();
      }
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });
}

export function startRemoteHttpServer(): Server {
  const host = process.env.CHROME_OPS_REMOTE_HOST ?? DEFAULT_REMOTE_HOST;
  const port = Number(process.env.CHROME_OPS_REMOTE_PORT ?? DEFAULT_REMOTE_PORT);
  const tokenSha256 = (process.env.CHROME_OPS_TOKEN_SHA256 ?? "").trim().toLowerCase();
  if (!tokenSha256 && process.env.CHROME_OPS_ALLOW_UNAUTHENTICATED !== "1") {
    throw new Error("CHROME_OPS_TOKEN_SHA256 is required (fail-closed; set CHROME_OPS_ALLOW_UNAUTHENTICATED=1 only for local tests)");
  }
  const server = createRemoteHttpServer({ host, port, tokenSha256 });
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    console.error(`Chrome Ops Remote MCP listening on http://${host}:${actualPort}/mcp (health: /health)`);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startRemoteHttpServer();
}
