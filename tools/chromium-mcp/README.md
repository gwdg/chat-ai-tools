# Chromium MCP browser control

A Chromium extension that lets Chat AI control the browser you are already
using. There are two ways to connect it:

```
Chat AI page -- chrome.runtime messaging (externally_connectable) -->
                                                     Chromium extension --> tabs

MCP client -- HTTP /mcp --> chromium-mcp relay --WebSocket--> Chromium extension --> tabs
```

- **Direct mode (recommended for Chat AI):** the web app talks to the installed
  extension through `externally_connectable`; no relay process or local port is
  needed. This is the mode the Chrome Web Store package uses.
- **Relay mode:** a local Node relay exposes the same tools as an MCP server for
  any MCP client, and optionally drives the extension over a WebSocket.

Direct calls follow the per-action, per-page-category permissions Chat AI sends
(Ask first / Allow / Never for existing pages and for self-created pages): by
default existing pages ask first and self-created pages are allowed. Site rules
(blocked sites / always ask), an audit log in the toolbar popup and a simple
rate limit (120 direct requests per minute) are applied on top. `browser_status`
is only offered in relay mode, where the relay also lists tools while the
extension is disconnected; direct Chat AI access already implies a
connection. In relay mode it is always allowed and is not configurable. The
extension enforces them per tab; "Never" blocks the action, "Ask first" opens
the extension confirmation window, "Allow" runs directly. The extension still
has a strict mode in its options: when enabled it asks in the extension window
for every tab (Allow once / Allow for session / Deny), overriding Allow/Ask. Session grants live in memory and are cleared when the browser
closes. In relay mode every new application connection is confirmed; per-tab
confirmation is on with `--ask-confirmation` (or
`CHAT_AI_TOOLS_CONFIRMATION=true`) and off by default for backwards
compatibility.

## Direct mode in Chat AI

1. Install the extension (store package or the unpacked `extension/` folder; see
   [STORE.md](STORE.md) for publishing and enterprise force-install).
2. In the Chat AI deployment's `secrets/front.json`, set
   `"chromiumMcpExtensionId"` to the extension id (for the unpacked dev build:
   `bknpgnjodjmejhlbenhmppbhkbfcglfo`). For a custom host, build the extension
   with that origin in `externally_connectable`.
3. Open **Settings → MCP Servers → Add**; when the extension is detected the
   dialog offers **Add browser extension**. Save it, then enable MCP tools in a
   chat as usual.
4. Chat AI's extension dialog configures per-action permissions (Ask / Allow /
   Never) and the self-created-pages category (relaxed by default). The
   extension follows those settings; enable **Strict mode** in the extension
   options to ask for every tab in the extension window instead.

The browser server appears as `chrome-extension://<extension-id>/mcp` in the MCP
list. It can be tested and inspected like any other MCP server, is covered by
the MCP tool policy (`ask` / `always` / `never`) and by the brand's
`external.mcp` restriction.

### Background window

New tabs opened by `browser_open` default to a single unfocused window owned by
the extension, so the user can distinguish extension-managed tabs from their own
window. The window id is kept in session storage; if the user closes it, the
next call creates a replacement without asking. Tabs the extension creates there
are tracked as managed and skip Ask/strict confirmation, while blocked sites,
always-ask site rules and `Never` still apply. Pass `background: false` to open a
new tab in the active window; `newTab: false` keeps navigating the active tab.
`browser_windows` with `action: "create", background: true` creates or reuses
that window, and `action: "list"` marks it with `background: true`.
Managed tabs show an **AI** badge and managed title on the toolbar icon, and the
popup reports whether the current tab is managed and how many managed tabs are
in the background window.

The extension options toggle whether new `browser_open` tabs default to the
background window (on by default) and can auto-close all managed tabs after a
Chat AI run. Chat AI sends `{type: "run-end"}` from its send hook when a chat
turn finishes; the extension closes only tabs it created. The popup also has
**Focus**, **Close window** and **Close managed tabs** controls for the
background window.

### Pause, site rules and audit

The popup has a persisted **Pause control** switch (`controlPaused` in local
storage). While paused, direct MCP calls and relay commands are refused, Chat AI
reports the paused state, and the toolbar badge shows `OFF`.

For the active http(s) site, the popup offers **Allow**, **Ask**, **Block** and
**Always ask**. Local extension rules are stored in `siteRules` and take
precedence over Chat AI's per-server site rules for that hostname; explicit
`Never` tool policies still block. **Revoke this tab** clears session grants for
just the active tab, alongside the existing global revoke button.

The audit log records both direct and relay actions with source, tool, status,
safe detail (action, origin, tab/window ids) and error, supports copying and
clearing, and never stores typed text or page content.

## Requirements

- Chromium, Google Chrome, or Microsoft Edge version 116 or newer.
- For direct mode: nothing else; the extension and the Chat AI page are enough.
- For relay mode: Node.js 20 or newer and the extension.

## Start the relay

```bash
cd tools/chromium-mcp
npm install
npm start
# or from the repository root:
npm run mcp:chromium
```

It prints:

```text
chromium-mcp HTTP server listening on 127.0.0.1:8766
Use the following MCP endpoint in Chat AI:
http://127.0.0.1:8766/mcp
Extension WebSocket:
ws://127.0.0.1:8766/extension
```

For MCP clients that spawn a child process, use `npm run stdio` in this folder or
`npm run mcp:chromium:stdio` from the repository root. In stdio mode the
extension still connects over the WebSocket port (default `8766`).

### Make targets

A Makefile runs the relay and extension port from this folder:

```bash
make            # install deps if needed, then run HTTP + WebSocket
make start      # same as make
make stop       # stop the pidfile process or anything on PORT
make restart    # stop, then start
make status     # show pidfile and /health
make install    # install the ws dependency
make test       # run the chromium-mcp tests
make stdio      # run the MCP relay over stdio (extension still uses PORT)
make clean      # remove the pidfile
```

Options:

```bash
make start PORT=9000
make start HOST=::1
make start MCP_TOKEN=secret EXTENSION_TOKEN=ext-secret
make start CORS_ORIGIN=http://localhost:8080
make start COMMAND_TIMEOUT=300000
make start SUPPRESS_CONSENT=1
make start OBSERVE=1 OBSERVE_DELAY=1200
```

After starting, the extension connects to `ws://127.0.0.1:8766/extension`
(or the configured port).

## Load the extension for development

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select:
   `tools/chromium-mcp/extension/`
4. The toolbar popup shows the allowed direct-mode origins. Direct mode works
   immediately.

For the optional relay, open the extension's **Options** page, keep the default
relay URL `ws://127.0.0.1:8766/extension` (or change it to match the relay), and
choose **Save and connect**. The toolbar popup then shows **Connected** and the
badge shows `ON`. If the relay sets `MCP_CHROMIUM_EXTENSION_TOKEN`, enter the
same token on the options page; it is separate from the MCP bearer token.

## Store package, privacy and enterprise force-install

`npm run build:store` produces the upload ZIP and strips the development key and
local origins. [STORE.md](STORE.md) contains the listing copy, permission
justifications and verification checklist; [PRIVACY.md](PRIVACY.md) is the
privacy statement for the store listing; [enterprise/](enterprise/) has the
force-install policy examples for the same Chrome Web Store item.

## Use it in Chat AI

Add a remote MCP server:

```json
{
  "type": "remote",
  "url": "http://127.0.0.1:8766/mcp"
}
```

If `MCP_CHROMIUM_TOKEN` is set on the relay, add:

```json
{
  "headers": { "Authorization": "Bearer <token>" }
}
```

Use a Chat AI instance served over HTTP on localhost. An HTTPS page may block the
local HTTP MCP endpoint as mixed content.

## Confirmation model

Every tool that reads or controls a tab asks the user first when confirmation
is enabled. The confirmation
window shows the purpose, tab title, site origin, and URL, with three choices:

- **Allow once** — applies only to the current request.
- **Allow for session** — grants this tab and site until the browser closes.
  Grants are kept in `chrome.storage.session`, are never written to disk, and
  can be revoked from the toolbar popup.
- **Deny** — the tool call fails and nothing is read or changed.

Grants are keyed by tab id **and origin**. If the tab navigates to another site,
a new confirmation is required even if the tab was previously approved.

`browser_tabs` does not reveal titles or URLs for tabs that are not approved. It
shows only the tab id and whether the tab is active or restricted. This means the
assistant must request access to a tab before it can see what the tab contains.

Restricted pages (`chrome://`, `edge://`, `about:`, `file:`, and other non-http
schemes) cannot be controlled.

## Tools

| Tool | What it does |
|---|---|
| `browser_status` | Check whether the extension is connected (relay mode only) |
| `browser_tabs` | List tabs (details only for approved tabs) |
| `browser_open` | Open a URL in the extension's background window by default (`background: false` opens in the active window), or navigate an existing tab |
| `browser_read` | Read text or HTML, optionally from a selector |
| `browser_snapshot` | List interactive elements with stable ids |
| `browser_click` | Click by snapshot id, selector, or visible text |
| `browser_type` | Fill one field and optionally submit with Enter |
| `browser_fill_form` | Fill multiple fields in one action and optionally submit |
| `browser_press` | Send a key to the focused element |
| `browser_scroll` | Scroll or bring an element into view |
| `browser_wait_for` | Wait for a selector or page text |
| `browser_evaluate` | Evaluate JavaScript in the page |
| `browser_screenshot` | Capture the visible tab as PNG/JPEG |
| `browser_activate_tab` | Switch to a tab |
| `browser_close_tab` | Close a tab |
| `browser_close_tabs` | Close several tabs, or every tab the assistant opened, each after approval |
| `browser_extract` | Clean Markdown, selection, links, images or tables (optionally all frames) |
| `browser_hover`, `browser_drag` | Hover or drag elements; `browser_press` supports modifier keys |
| `browser_screenshot` | Viewport, element or stitched full-page screenshots |
| `browser_upload_file` | Attach base64 data to a file input (site-dependent) |
| `browser_clipboard` | Read or write the clipboard from an approved tab |
| `browser_console`, `browser_network` | Captured console messages/errors, fetch/XHR requests and resource timings |
| `browser_accessibility` | Simplified landmarks/headings/controls outline |
| `browser_manage_tabs`, `browser_windows` | Pin/mute/duplicate tabs, move to a window; list/focus/create/close windows (`background: true` creates or reuses the single extension background window) |
| `browser_bookmarks`, `browser_search_history`, `browser_downloads`, `browser_recently_closed` | Bookmarks, history search, recent downloads and recently closed tabs (Chrome) |
| `browser_extract` / `browser_wait_for` | `urlContains`, `textGone`/hidden states and frame extraction |
| `browser_history` | Go back, forward, or reload |

Actions use the page's DOM, not trusted OS-level input. Some sites may ignore
synthetic key events. `browser_evaluate` can be blocked by a page's Content
Security Policy. Screenshots capture the visible viewport, not the full page.

### Form filling

`browser_fill_form` fills several fields with one tab approval:

```json
{
  "fields": [
    { "text": "Name", "value": "Ada Lovelace" },
    { "name": "email", "value": "ada@example.com" },
    { "selector": "#country", "value": "DE" },
    { "selector": "#subscribe", "checked": true }
  ],
  "submit": true
}
```

It supports text inputs, textareas, selects, checkboxes, radios, and
contenteditable fields. File inputs are rejected because browsers do not allow
scripts to populate them. Submission either presses Enter / submits the form or
clicks `submit_selector` / `submit_text` when provided.

### Consent suppression

Start the relay with:

```bash
npm run mcp:chromium -- --suppress-consent
# or via Make:
make -C tools/chromium-mcp start SUPPRESS_CONSENT=1
```

In this mode, tabs opened by the assistant itself (via `browser_open` with a new
tab) are accessed without a confirmation dialog. Tabs that already existed in
your browser still use the normal confirmation and session-grant behavior. The
flag is intentionally limited to assistant-created tabs.

### Observer mode

```bash
npm run mcp:chromium -- --observe
# optional delay in milliseconds (default 900):
npm run mcp:chromium -- --observe --observe-delay 1200
# or via Make:
make -C tools/chromium-mcp start OBSERVE=1 OBSERVE_DELAY=1200
```

Observer mode injects a visible in-page cursor, moves it to the target before
clicking, surrounds the target with a labeled highlight box ("click", "open", or "fill")
and a click ripple, keeps it visible for a few seconds, types character by
character, and scrolls in small steps with delays. When
`browser_open` navigates an existing tab, it outlines a matching link on the
current page before navigating. New tabs get a brief viewport border and an
"Opened <host>" badge. It is a presentation aid: the actual actions are still DOM
events, not trusted OS-level mouse or keyboard input. The cursor is not shown on
restricted pages because those tabs cannot be controlled.

Both flags are also available as `MCP_CHROMIUM_SUPPRESS_CONSENT=1`,
`MCP_CHROMIUM_OBSERVE=1`, and `MCP_CHROMIUM_OBSERVE_DELAY_MS=...`.

## Configuration

| Variable | Meaning |
|---|---|
| `MCP_CHROMIUM_HTTP_PORT` | HTTP/WebSocket port (default `8766`) |
| `MCP_CHROMIUM_EXTENSION_PORT` | WebSocket-only port in stdio mode (default `8766`) |
| `HOST` | Loopback bind address: `127.0.0.1`, `localhost`, or `::1` only |
| `MCP_CHROMIUM_CORS_ORIGIN` | Comma-separated allowed browser origins; supports `*` and `*.domain` wildcards (default: localhost/127.0.0.1 and `*.chat-ai.academiccloud.de`) |
| `MCP_CHROMIUM_TOKEN` | Require this Bearer token on `/mcp` (default: no authentication) |
| `MCP_CHROMIUM_EXTENSION_TOKEN` | Require this token in the extension hello message |
| `MCP_CHROMIUM_COMMAND_TIMEOUT_MS` | Browser command timeout (default `180000`) |
| `MCP_CHROMIUM_SUPPRESS_CONSENT` | `1` suppresses consent for assistant-opened tabs only |
| `MCP_CHROMIUM_OBSERVE` | `1` enables the visible cursor and slow actions |
| `MCP_CHROMIUM_OBSERVE_DELAY_MS` | Delay between observed actions (default `900`) |
| `MCP_CHROMIUM_TRANSPORT` | Set to `http` to start HTTP mode without `--http` |

## Security notes

- The relay binds to `127.0.0.1` only and refuses a non-loopback `HOST`.
- WebSocket connections must come from a `chrome-extension://` origin. A local
  non-browser client that omits the origin is accepted only when
  `MCP_CHROMIUM_EXTENSION_TOKEN` is set and the token matches.
- Set `MCP_CHROMIUM_TOKEN` if other local users or processes can reach localhost.
- Only one browser extension is active at a time. A newer connection replaces the
  older one.
- Grants are browser-wide, not per Chat AI conversation. A tab approved for the
  session can be used by any MCP client connected to the same relay until the
  browser closes or the grants are revoked.
- Treat page content and model output as untrusted. The extension does not read
  local files or Chrome-internal pages.

## Troubleshooting disconnects

Chrome can suspend Manifest V3 service workers when they are idle. This version
sends an application-level heartbeat from the relay every 20 seconds and runs a
one-minute `chrome.alarms` reconnect check, so brief reconnects should recover on
their own.

The relay now logs close codes:

- `4401` — the extension token was rejected. Fix the token in the options page.
- `4408` — the extension did not send its hello in time.
- `4409` — another browser/extension connection replaced this one.
- `1006` / other — the socket dropped. The extension reconnects automatically.

If disconnects persist:

1. Confirm the relay is still running: `make status` or
   `curl http://127.0.0.1:8766/health`.
2. Check the relay console for the close code.
3. Open `chrome://extensions`, find the extension, and inspect its service worker
   console for `[chromium-mcp]` messages.
4. Do not keep two browsers or two extension instances connected at the same
   time; the newest connection replaces the older one.
5. Use Chromium/Chrome 116 or newer.

## Tests

```bash
cd tools/chromium-mcp
npm test
```

The tests cover URL and grant-key logic, MCP tool routing, WebSocket origin and
token checks, bearer authentication, and error handling. Loading the extension
and clicking the confirmation window require a normal browser session and are
not covered by the automated tests.

## Packaging

Package the extension on Linux:

```bash
make -C build/linux        # Web Store ZIP
make -C build/linux crx    # signed CRX
```

See [build/linux/chromium-mcp/README.md](../../build/linux/chromium-mcp/README.md).

For the Windows relay executable and NSIS installer, see
[build/windows/chromium-mcp/README.md](../../build/windows/chromium-mcp/README.md).
The installer places the unpacked extension next to the relay; load it with
**Load unpacked**.
