# Chrome Ops architecture

Chrome Ops is developer-only tooling for AI coding agents. It is not general browser automation.

## Trust boundaries

1. **MCP server** — exposes developer-oriented tools to the AI client.
2. **Chrome extension** — owns privileged Chrome extension APIs and CDP (`chrome.debugger`).
3. **Chrome helper** — narrow native component for operations Chrome does not expose to extensions, especially developer-mode extension lifecycle actions.

The helper MUST NOT become a generic desktop automation or arbitrary command-execution API. Its allowlist is intentionally small:

- `extension.dev.load(path)`
- `extension.dev.reload(extensionId)`
- `extension.dev.errors(extensionId)`
- `extension.dev.remove(extensionId)`

Paths passed to `load` must resolve to a directory containing `manifest.json`. The helper reports the exact resolved path before/with the operation result.

## Chrome-side tools

The separate account-audit entry (`bin/audit-read.js` → `src/audit-read.ts`) sends
only `audit.read({service})` to the local Host. The Bridge owns fixed URLs and
read projections, uses a new background tab, evaluates in an explicit top-frame
isolated world without enabling capture, waits for bounded SPA rendering,
and closes only its new tab. This entry starts no MCP server and adds no MCP
tool. Failed cleanup retains tab IDs only in `storage.session`. The output and
failure contract are documented in [`AUDIT_READ.md`](AUDIT_READ.md).

The extension remains responsible for tabs, page operations (`tab_open`, `tab_close`, `page_navigate`, `page_snapshot`, `page_interact`, `page_screenshot`), CDP attach/detach, Runtime, Console, Network, WebSocket/SSE, installed-extension metadata, and supported Chrome settings.

Network secrets are redacted before crossing from the extension to the MCP process.

## Function & public port map

| Component | File(s) | Responsibility | Public port / interface |
| --- | --- | --- | --- |
| MCP server (local stdio) | `src/index.ts` | Validates MCP tool arguments (Zod), routes Bridge calls and developer helper operations | Stdio MCP (`bin/chrome-ops-mcp.js`): 30 tools (`chrome_status`, `tabs_*`, `tab_*`, `page_*`, `devtools_*`, `console_read`, `network_*`, `websocket_messages`, `eventsource_messages`, `runtime_evaluate`, `extensions_*`, `extension_*`, `content_setting_*`) |
| Remote OAuth 2.1 gate (`main-server`) | `src/remote-gate.ts` | Always-on loopback/private-IPv4 OAuth 2.1 gate (PKCE `S256`, RFC 9728, RFC 8707 `resource`, CF Access JWT + CSRF consent on `/authorize`, no open DCR, no client token passthrough); unwraps per-hop upstream token in memory via optional `CHROME_OPS_AUTH_SOCK` + `CHROME_OPS_UPSTREAM_TOKEN_WRAPPED` (or `CHROME_OPS_UPSTREAM_TOKEN[_FILE]`) and returns `macbook_offline` on sleep | Loopback/private-IPv4 HTTP (`bin/chrome-ops-gate.js`, `127.0.0.1:32147` or explicit private IPv4 -> upstream `127.0.0.1:32148`): `GET /health`, `GET /.well-known/oauth-*`, `GET/POST /authorize`, `POST /token`, `POST /mcp` |
| Remote HTTP MCP (restricted) | `src/remote-http.ts` | Stateless Streamable HTTP entrypoint (`node:http`) exposing ONLY 10 safe page-operation tools with Bearer SHA-256 auth, SSRF/LAN block, tool annotations, and multimodal image block for `page_screenshot` | Loopback HTTP (`bin/chrome-ops-remote.js`, `127.0.0.1:32147` on MacBook): `POST /mcp`, `GET /health`; physically excludes `runtime_evaluate`, `devtools_*`, `network_*`, `extension_*`, `content_setting_*`, `audit.read` |
| Bridge client | `src/bridge.ts` | Loopback WebSocket RPC client (`15s` per-call timeout) | `ws://127.0.0.1:32146` (`CHROME_OPS_HOST_URL`) |
| Persistent Host | `src/host.ts` | Loopback-only WebSocket broker; enforces `Origin` checks and single-Bridge uniqueness | Extension port `127.0.0.1:32145`, client port `127.0.0.1:32146` |
| Bridge extension | `extension/service-worker.js` | Owns Chrome extension APIs and CDP 1.3 (`chrome.debugger`); isolates `auditTabs`; redacts Network secrets & password inputs | Bridge RPC methods (`tabs.*`, `page.*`, `devtools.*`, `network.*`, `extensions.*`, `settings.*`, `audit.read`) |
| Native helper | `src/helper.ts`, `helper/`, `src/os/linux-helper.ts` | Narrow unpacked-extension developer operations only | `extension.dev.{load,reload,errors,remove}` |
| Account audit entry | `bin/audit-read.js`, `src/audit-read.ts` | Standalone non-MCP read-only audit CLI | stdin service name -> bounded JSON (`audit.read`) |

### Page-operation ports (standalone & external browser consumers)

| MCP tool | Bridge method | Input | Output | Boundary / guard |
| --- | --- | --- | --- | --- |
| `tab_open` | `tabs.open` | `{ url, active? }` (`http:`/`https:`/`about:blank`, default `active: false`) | `{ tabId, windowId, url, title, active }` | Opens in normal non-incognito profile window; rejects non-`http(s)`/`about:blank` schemes |
| `tab_close` | `tabs.close` | `{ tabId }` | `{ closed: true, tabId }` | Refuses `auditTabs`, incognito, and non-`http(s)`/`about:blank` tabs; detaches debugger & clears tab caches |
| `page_navigate` | `page.navigate` | `{ tabId, url, waitUntilComplete? }` (`http:`/`https:` only) | `{ tabId, url, title, frameId }` | Refuses `auditTabs`/incognito/restricted tabs; CDP `Page.navigate` with bounded completion wait |
| `page_snapshot` | `page.snapshot` | `{ tabId, maxTextLength?, maxInteractive? }` | `{ tabId, url, title, text, interactive }` | Isolated world (`chrome-ops-page`), `<input type="password">` values `[REDACTED]`; refuses restricted/incognito/`auditTabs` |
| `page_interact` | `page.interact` | `{ tabId, action, selector?, text?, key?, x?, y?, deltaX?, deltaY?, clear? }` | `{ ok: true, tabId, action }` | Selector resolution in isolated world + trusted CDP `Input.*` (`click`/`type`/`press`/`scroll`); refuses restricted/incognito/`auditTabs` |
| `page_screenshot` | `page.screenshot` | `{ tabId, format?, quality?, fullPage? }` | `{ tabId, mime, base64 }` | CDP `Page.captureScreenshot` (`jpeg`/`png`/`webp`, default `jpeg` quality `75`); refuses restricted/incognito/`auditTabs` |

## Data-flow diagram

```
AI / External Consumer (e.g. Claude/Codex/Cursor/Grok or BellTeam browser external mode)
  │  MCP JSON-RPC over stdio (bin/chrome-ops-mcp.js)
  ▼
src/index.ts (Zod schema validation, all 30 tools)
  ├──► src/bridge.ts ──(ws://127.0.0.1:32146, no Origin)──► src/host.ts
  │                                                            ▲
Remote HTTPS Consumer (e.g. Gemini Custom MCP via reverse proxy / reverse SSH tunnel)
  │  POST /mcp (Bearer SHA-256) / GET /health
  ▼
src/remote-http.ts (bin/chrome-ops-remote.js, 10 safe tools only, SSRF/LAN block, image block)
  └──► src/bridge.ts ──(ws://127.0.0.1:32146, no Origin)───────┘
                                                               │
                        (ws://127.0.0.1:32145, chrome-extension:// Origin, single Bridge)
                                                               ▼
                                                 extension/service-worker.js
  │                                                ├── chrome.tabs.* (list/activate/open/close; normal window only)
  │                                                ├── chrome.debugger CDP 1.3 (attach/detach/reload/
  │                                                │     navigate/isolated-world snapshot+interact/screenshot/
  │                                                │     evaluate/console & redacted network capture)
  │                                                ├── chrome.management.* / chrome.contentSettings.*
  │                                                └── auditTabs / incognito / chrome:// tabs (refused for page-ops)
  │
  └──► src/helper.ts ──► OS native helper (macOS Swift / Windows PS7 / Linux unix socket)
                           └── extension.dev.{load,reload,errors,remove} only
```

## Developer workflow target

`edit -> extension_dev_reload -> extension_dev_errors -> console/network inspection -> fix -> repeat`

Initial `Load unpacked` is a helper operation because Chrome's public extension APIs do not expose arbitrary unpacked-directory loading.

On macOS and Windows, the Bridge first prepares a fixed management tab in its own Chrome profile. The helper matches that exact tab before using developer controls. The installer has one internal, fixed Bridge-update action for an already connected unpacked Bridge; it is not an MCP tool and does not accept arbitrary URLs or input commands.

## Code layout: shared, OS, harness

Shared code, OS adaptation, and harness adaptation are separated at the file level. Shared files do not branch on `process.platform`; OS files do not know about harnesses; harness files do not know about OSes.

### MCP server (`src/`)

- Shared: `index.ts` (tools), `bridge.ts` (Host client), `host.ts` (persistent Host), `helper.ts` (runs the OS helper and parses its JSON), `protocol.ts`.
- OS: `os/macos.ts`, `os/windows.ts`, `os/linux.ts`, selected by `os/index.ts`. Contract in `os/types.ts`:
  - `unsupportedReason` — `null` when the OS has a developer-operation helper.
  - `reportsLoadedId` — whether the helper reads the new id after Load unpacked. Otherwise the server takes the one new development extension.
  - `usesManagementTab` — whether the Bridge must prepare a chrome://extensions tab before the helper runs (macOS, Windows).
  - `helper(operation, value, token)` — the helper command line.
  - `startBrowser` — starts the Chrome that carries the Bridge when Chrome Ops owns it (Linux); `null` elsewhere.

### Setup (`scripts/`)

- Shared: `chrome-ops.mjs` (entry: `setup`, `uninstall`, `doctor`, `register`), `lib/host-client.mjs`, `lib/bridge-update.mjs`, `lib/registration.mjs`, `lib/process.mjs`.
- OS: `os/macos.mjs` (LaunchAgent, Swift build), `os/windows.mjs` (Scheduled Task, npm-shim resolution), `os/linux.mjs` (systemd user services for the Host and the development Chrome, and its launcher). Each exports:
  - `name`, `stateDir` (backups), `exec(program, args)` (runs a harness CLI), `prepare()`,
  - `installService()` → `{ changed, service }` (idempotent, rolls back on failure), `uninstallService()`, `serviceStatus()`,
  - `developerOperations()` (doctor), `nativeBridgeUpdate(id, activeTabHashes)` or `null`.
- Windows `os/windows-host-launcher.cs` is compiled as a GUI application into the per-user state directory. It starts Node with `CREATE_NO_WINDOW` and atomically assigns the child to a kill-on-close Job Object at creation. The scheduled task supervises the launcher; stopping the task ends the Host and its descendants, and normal completion propagates the Host exit code. No shell reparses the executable or entry-point paths.
- Harness: `harness/claude.mjs`, `harness/codex.mjs`, `harness/cursor.mjs`, `harness/grok.mjs`. See `docs/CLIENTS.md`.

`test/adapters.test.mjs` checks that every OS and harness adapter fills the same contract.

### Native helpers (`helper/`)

`helper/contract.ts` is shared. `helper/macos/` (Swift, Accessibility) and `helper/windows/` (PowerShell 7, UI Automation) implement it by driving the user's Chrome.

### Linux development Chrome

Wayland does not let another program press Chrome's buttons, and Chrome only exposes its pages to AT-SPI when started with `--force-renderer-accessibility`. So on Linux Chrome Ops does not drive the user's Chrome. Instead:

- `src/os/linux-chrome.ts` runs as the `chrome-ops-chrome` systemd user service. It starts Chrome with a dedicated profile, `--remote-debugging-pipe` and `--enable-unsafe-extension-debugging`, turns on developer mode, and loads the Bridge from this checkout (loading again on every start keeps it current). No debugging port is opened.
- It listens on `$XDG_RUNTIME_DIR/chrome-ops/chrome.sock` (user-only). `src/os/linux-helper.ts` is the helper command: it sends one `{operation, value}` request there, starting the service first if needed, and prints the same result JSON as the other helpers.
- Load uses `Extensions.loadUnpacked`, remove uses `Extensions.uninstall` (unpacked only). Reload and errors open chrome://extensions in a background tab and call `chrome.developerPrivate.reload` / `getExtensionInfo`, the same source as the Errors view. Values are an absolute directory or an exact extension id; the expressions are fixed.
- The service is not started at login. `npm run setup`, a developer operation, or the **Chrome Ops Chrome** launcher starts it; closing the last window stops it.
- `src/os/linux-paths.ts` holds the profile, socket and Chrome locations shared by the service, the helper and setup.
