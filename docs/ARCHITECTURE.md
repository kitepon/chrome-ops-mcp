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

The extension remains responsible for tabs, page control (`tab_create`, `tab_close`, `page_navigate`, `page_snapshot`, `page_interact`, `page_screenshot`), CDP attach/detach, Runtime, Console, Network, WebSocket/SSE, installed-extension metadata, and supported Chrome settings.

Network secrets are redacted before crossing from the extension to the MCP process.

## Function & public port map

| Component | File(s) | Responsibility | Public port / interface |
| --- | --- | --- | --- |
| MCP server | `src/index.ts` | Validates MCP tool arguments (Zod), routes Bridge calls and developer helper operations | Stdio MCP (`bin/chrome-ops-mcp.js`): 30 tools (`chrome_status`, `tabs_*`, `tab_*`, `page_*`, `devtools_*`, `console_read`, `network_*`, `websocket_messages`, `eventsource_messages`, `runtime_evaluate`, `extensions_*`, `extension_*`, `content_setting_*`) |
| Bridge client | `src/bridge.ts` | Loopback WebSocket RPC client (`15s` per-call timeout) | `ws://127.0.0.1:32146` (`CHROME_OPS_HOST_URL`) |
| Persistent Host | `src/host.ts` | Loopback-only WebSocket broker; enforces `Origin` checks and single-Bridge uniqueness | Extension port `127.0.0.1:32145`, client port `127.0.0.1:32146` |
| Bridge extension | `extension/service-worker.js` | Owns Chrome extension APIs and CDP 1.3 (`chrome.debugger`); isolates `auditTabs`; redacts Network secrets | Bridge RPC methods (`tabs.*`, `page.*`, `devtools.*`, `network.*`, `extensions.*`, `settings.*`, `audit.read`) |
| Native helper | `src/helper.ts`, `helper/`, `src/os/linux-helper.ts` | Narrow unpacked-extension developer operations only | `extension.dev.{load,reload,errors,remove}` |
| Account audit entry | `bin/audit-read.js`, `src/audit-read.ts` | Standalone non-MCP read-only audit CLI | stdin service name -> bounded JSON (`audit.read`) |

### Page-control ports (standalone & external browser consumers)

| MCP tool | Bridge method | Input | Output | Boundary / guard |
| --- | --- | --- | --- | --- |
| `tab_create` | `tabs.create` | `{ url }` (`http:`/`https:` only) | `{ tabId, url, title }` | Rejects non-`http(s)` schemes before `chrome.tabs.create` |
| `tab_close` | `tabs.close` | `{ tabId }` | `{ closed: true, tabId }` | Refuses `auditTabs`; detaches debugger and clears tab caches before `chrome.tabs.remove` |
| `page_navigate` | `page.navigate` | `{ tabId, url }` (`http:`/`https:` only) | `{ tabId, url, frameId }` | Refuses `auditTabs`; rejects non-`http(s)` schemes; CDP `Page.navigate` |
| `page_snapshot` | `page.snapshot` | `{ tabId }` | `{ url, title, text, interactive }` | Refuses `auditTabs`; CDP `Runtime.evaluate` (`text` <= 12000 chars, `interactive` <= 80 items) |
| `page_interact` | `page.interact` | `{ tabId, action, selector?, text?, key?, x?, y?, deltaX?, deltaY? }` | `{ ok: true }` | Refuses `auditTabs`; `action` allowlist (`click`/`type`/`press`/`scroll`) via CDP `Runtime.evaluate` / `Input.*` |
| `page_screenshot` | `page.screenshot` | `{ tabId, format?, quality? }` | `{ mime, base64 }` | Refuses `auditTabs`; CDP `Page.captureScreenshot` (default `jpeg`, quality `75`) |

## Data-flow diagram

```
AI / External Consumer (e.g. Claude/Codex/Cursor/Grok or BellTeam browser external mode)
  │  MCP JSON-RPC over stdio (bin/chrome-ops-mcp.js)
  ▼
src/index.ts (Zod schema & URL-scheme validation)
  ├──► src/bridge.ts ──(ws://127.0.0.1:32146, no Origin)──► src/host.ts
  │                                                            │
  │                      (ws://127.0.0.1:32145, chrome-extension:// Origin, single Bridge)
  │                                                            ▼
  │                                              extension/service-worker.js
  │                                                ├── chrome.tabs.* (list/activate/create/close)
  │                                                ├── chrome.debugger CDP 1.3 (attach/detach/reload/
  │                                                │     navigate/snapshot/interact/screenshot/evaluate/
  │                                                │     console & redacted network capture)
  │                                                ├── chrome.management.* / chrome.contentSettings.*
  │                                                └── auditTabs (isolated; never exposed to general calls)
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
