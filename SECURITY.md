# Security

Chrome Ops is intentionally powerful developer tooling. The Chrome extension can attach the Chrome DevTools Protocol to tabs, inspect network activity, evaluate JavaScript, and manage supported browser settings. The Windows and macOS helpers can operate a narrow subset of `chrome://extensions` developer controls.

## Local boundaries

- Host WebSockets bind only to `127.0.0.1`.
- The Chrome endpoint accepts WebSocket handshakes only from a Chrome extension origin; the MCP client endpoint rejects browser Origin headers. This prevents a web page from using the localhost Host as an MCP client. Local non-browser processes are within the user's trust boundary.
- Neither helper exposes an arbitrary shell, click, keypress, URL, or filesystem API.
- Developer extension operations are scoped by exact extension id where applicable and destructive removal is verified after confirmation.
- Network event output redacts Cookie, Set-Cookie, Authorization, Proxy-Authorization and cookie value fields before crossing the extension boundary.
- Page-operation tools (`tab_open`, `tab_close`, `page_navigate`, `page_snapshot`, `page_interact`, `page_screenshot`) accept only `http:` and `https:` pages (plus `about:blank` for initial tab creation), evaluate DOM snapshots in an isolated world with `<input type="password">` values redacted, and refuse `chrome://`, `chrome-extension://`, `devtools://`, `file://`, and audit-owned tabs.
- The restricted remote HTTP entrypoint (`bin/chrome-ops-remote.js`) physically excludes `runtime_evaluate`, all DevTools/Console/Network/WebSocket/EventSource capture tools (including `network_response_body`), all extension management / native helper tools, `content_setting_*`, and `audit.read`. It binds to `127.0.0.1` only, rejects foreign `Host` or any `Origin` headers (DNS-rebinding defense), sets `Cache-Control: no-store`, fails closed when `CHROME_OPS_TOKEN_SHA256` is unset, and enforces the private/loopback/incognito URL guard across `tab_open`, `page_navigate`, `page_reload`, `page_snapshot`, `page_interact`, `page_screenshot`, `tab_activate`, `tab_close`, and `tabs_list` via pre-operation tab/DNS checks and post-navigation URL checks. The `main-server` OAuth 2.1 gate (`bin/chrome-ops-gate.js`) requires explicit consent via `POST /authorize` with a one-time CSRF token bound to the verified Cloudflare Access identity (never issuing codes on `GET /authorize`) and fails closed when auth/upstream secrets are unset. Chrome's own DNS cache (including DNS rebinding between Node's pre-check and Chrome's fetch), cross-origin iframes captured in `page_screenshot`, and sub-millisecond check-to-operation TOCTOU remain browser-level residuals outside the MCP pre-check.
- The macOS helper uses Accessibility authorization for Chrome developer controls. It does not use Screen Recording APIs. Its permission-only doctor check does not inspect Chrome windows.

## Important limitation

The separate `bin/audit-read.js` entry accepts only fixed audit service names,
uses Bridge-owned read projections and new background tabs, and enables no
Runtime/Log/Network event capture. It closes its own tabs and retains only failed
cleanup IDs in `storage.session`. It exposes no MCP tools and is intended for a
restricted SSH key, not as a sandbox for an unrestricted SSH account. See
[`docs/AUDIT_READ.md`](docs/AUDIT_READ.md) for its data and lifecycle boundaries.

`network_response_body` intentionally returns captured response bodies. Application payloads can themselves contain API keys, tokens, personal data, or other secrets. Chrome Ops does **not** attempt to guess and redact arbitrary secrets inside response bodies. Use the tool only on applications and sessions whose data you are authorized to inspect.

## Reporting

Do not publish suspected vulnerabilities as a public issue until the maintainer has had a reasonable opportunity to assess them. Use the repository's private security reporting feature when available.
