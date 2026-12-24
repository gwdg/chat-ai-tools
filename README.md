# Chat AI Tools

Reusable, dependency-free tools for using **Chat AI** and **SAIA** in other
solutions.

The repository is useful when you want to add a chatbot to your own webpage,
call a SAIA endpoint from a small app, or share a predefined assistant
configuration without copying the whole Chat AI front end.

## What is included

| Path | Purpose |
|---|---|
| `src/chat-ai-client.js` | Framework-agnostic OpenAI-compatible client with streaming and non-streaming calls |
| `src/chat-ai-widget.js` | `<chat-ai-widget>` custom element: a small embeddable chat UI |
| `examples/embedded-chatbot/` | Example webpage with a predefined SAIA assistant configuration |
| `examples/popup-chatbot/` | Same widget in popup/launcher mode |
| `examples/docked-chatbot/` | Same widget docked into the bottom of the page layout |
| `examples/proxy/server.mjs` | Minimal Node proxy that keeps the SAIA API key on the server |
| `tools/local-folder-mcp/` | Read-only MCP server for local folders; new clients are confirmed once per session |
| `tools/thunderbird-mcp/` | Local Thunderbird MCP server + privileged extension; connection confirmation, optional per-action dialogs |
| `tools/crm-mcp/` | Local-first CRM MCP server backed by SQLite; connection confirmation and audit log |
| `tools/browser-mcp/` | Local MCP server for headless Chrome: open and read pages, click, type, scroll, and screenshot |
| `tools/chromium-mcp/` | Chromium extension for controlling the user's browser: direct Chat AI access via `externally_connectable` (no relay), plus an optional local MCP relay; per-tab consent, store and enterprise packaging |
| `tools/firefox-mcp/` | Firefox build of the browser-control extension: content-script direct bridge for Chat AI (Firefox has no `externally_connectable`), same tools and permissions as `chromium-mcp` |
| `tools/calendar-mcp/` | CalDAV calendar MCP server; connection confirmation and optional per-change dialogs |
| `tools/outlook-calendar-mcp/` | Outlook/Exchange EWS calendar MCP server; connection confirmation and optional per-change dialogs |
| `mAIld/` | GTK4/libadwaita desktop mail assistant (nested repository; Python + PyGObject) |
| `build/windows/local-folder-mcp/` | Standalone Windows executable (Node SEA) and Inno Setup installer |
| `build/windows/browser-mcp/` | Linux cross-build for the browser MCP Windows executable and NSIS installer |
| `build/windows/thunderbird-mcp/` | Linux cross-build for the Thunderbird MCP Windows executable, extension XPI, and NSIS installer |
| `build/windows/chromium-mcp/` | Linux cross-build for the Chromium MCP relay Windows executable and NSIS installer |
| `build/windows/calendar-mcp/` | Linux cross-build for the CalDAV calendar MCP Windows executable and NSIS installer |
| `build/windows/outlook-calendar-mcp/` | Linux cross-build for the Outlook EWS calendar MCP Windows executable and NSIS installer |
| `build/linux/chromium-mcp/` | Linux packaging for the Chromium extension (ZIP and optional CRX) |
| `README-Windows.txt` | Complete Windows build, install, and troubleshooting guide |
| `assets/eu-ai-icons/` | Official EU “fully AI-generated” badge, black and white variants |
| `scripts/serve.mjs` | Static server for local development |
| `tests/` | `node:test` suites for the client logic |

The JavaScript tools have no build step, no bundler, and no runtime
dependencies. Browser code works in modern browsers; Node code requires Node.js
18 or newer. `mAIld/` is the exception: it is a Python GTK4 desktop app in its
own repository and needs PyGObject plus a display.

## Quick start

1. Create the proxy configuration and add your SAIA API key:

   ```bash
   cp secrets/back.json.example secrets/back.json
   # edit secrets/back.json and replace <your SAIA API key>
   ```

2. Start the proxy:

   ```bash
   npm run proxy
   # http://127.0.0.1:8081 -> https://chat-ai.academiccloud.de/v1
   ```

3. Start the static server in a second terminal:

   ```bash
   npm run dev
   ```

4. Open an example:

   - Embedded: <http://127.0.0.1:8080/examples/embedded-chatbot/>
   - Popup: <http://127.0.0.1:8080/examples/popup-chatbot/>
   - Docked: <http://127.0.0.1:8080/examples/docked-chatbot/>

The API key stays in `secrets/back.json`; it is never sent to the browser.

Both the proxy and the development server bind to **127.0.0.1 only**. A
non-loopback `HOST` value is refused. The MCP server uses stdio and opens no
network port at all.

## How the example works

```
browser page
  └─ <chat-ai-widget>
       └─ POST http://127.0.0.1:8081/chat/completions
            └─ examples/proxy/server.mjs
                 └─ POST https://chat-ai.academiccloud.de/v1/chat/completions
```

The predefined configuration lives in
`examples/embedded-chatbot/config.js`:

```js
export const chatConfig = {
  endpoint: "http://127.0.0.1:8081",
  // Fallback for a plain Chat AI back service; the proxy overrides it when
  // secrets/back.json contains a model.
  model: "qwen3-30b-a3b-instruct-2507",
  // The proxy enforces the system prompt, sampling values, and limits from
  // secrets/back.json.
  title: "SAIA Assistant",
  aiDisclosure:
    "You are chatting with an AI assistant. Responses are generated automatically and may be inaccurate.",
  privacyLinkLabel: "Data privacy",
  privacyDetails: "…", // full statement in examples/embedded-chatbot/config.js
  welcome: "Hello! I am a small demo chatbot backed by SAIA…",
  placeholder: "Ask the SAIA assistant…",
  height: "30rem",
};
```

The SAIA endpoint, model, system prompt, sampling values, and limits are
configured in `secrets/back.json`:

```json
{
  "port": 8081,
  "host": "127.0.0.1",
  "apiEndpoint": "https://chat-ai.academiccloud.de/v1",
  "apiKey": "<your SAIA API key>",
  "model": "qwen3-30b-a3b-instruct-2507",
  "systemPrompt": "You are a helpful assistant embedded on a university webpage…",
  "temperature": 0.4,
  "topP": 0.8,
  "maxTokens": 1200,
  "maxMessages": 40,
  "maxInputChars": 30000,
  "serviceName": "Chat AI Tools",
  "authToken": "",
  "rateLimit": 0,
  "rateWindowMs": 60000,
  "maxBodyBytes": 2097152,
  "upstreamTimeoutMs": 120000
}
```

`authToken` is an optional shared Bearer token for clients. `rateLimit: 0`
disables rate limiting; a positive number allows that many requests per client
and `rateWindowMs`. `maxBodyBytes` and `upstreamTimeoutMs` bound request size and
upstream latency.

### Backend-enforced request policy

The proxy builds the final chat request itself. It:

- drops every client `system`, `developer`, and `tool` message,
- keeps only `user` and `assistant` text messages,
- prepends the `systemPrompt` from `back.json`,
- pins `model`, `temperature`, `top_p`, and `max_tokens` from `back.json`,
- drops tools and unknown request fields,
- keeps at most `maxMessages` messages and rejects input above `maxInputChars`.

Client-side widget settings are UX defaults only. A user can still edit them in
the browser, but the proxy ignores them. To change the assistant’s prompt or
sampling behaviour, edit `secrets/back.json` and restart the proxy.

### Proxy access limits

The example proxy also has opt-in guards for shared or semi-public deployments:

- **Bearer token** (`authToken` / `PROXY_AUTH_TOKEN`): when set, `/models` and
  `/chat/completions` require `Authorization: Bearer <token>`. `/health` and CORS
  preflight stay unauthenticated. Compare is constant-time, and the token is
  never logged.
- **Rate limit** (`rateLimit`, `rateWindowMs` / `PROXY_RATE_LIMIT`,
  `PROXY_RATE_WINDOW_MS`): a fixed-window limit per client address. Exceeding it
  returns `429` with `Retry-After` and `X-RateLimit-*` headers. Set the limit to
  `0` to disable it.
- **Request size** (`maxBodyBytes` / `PROXY_MAX_BODY_BYTES`): oversized bodies
  are answered with `413` instead of being buffered.
- **Upstream timeout** (`upstreamTimeoutMs` / `PROXY_UPSTREAM_TIMEOUT_MS`): a
  slow upstream is answered with `504`.

A bearer token in browser code is visible to visitors, so it is only a coarse
shared-secret guard. Use per-user authentication at a reverse proxy for public
sites.

### Using an existing Chat AI back service

If you already run the Chat AI `back` service, you can skip `npm run proxy` and
point the widget at it:

```js
endpoint: "http://127.0.0.1:8081"
```

This bypasses the backend-enforced prompt and sampling policy of this
repository’s proxy. The Chat AI back service forwards the client request; it
does not enforce a server-side system prompt. Use the included proxy when the
prompt must not be changeable by the user.

The client appends `/chat/completions` and `/models`, which match the Chat AI
back service routes. The proxy in this repository supports the same routes and
also the `/v1/...` aliases. It enforces the model, system prompt, sampling
values, and limits from `back.json`; see the request policy above.

If port `8081` is already taken by the Chat AI back service, either use that
service directly (as above) or start this proxy on another port, for example:

```bash
PORT=8091 npm run proxy
```

Then set `endpoint: "http://127.0.0.1:8091"` in
`examples/embedded-chatbot/config.js`.

## Using the widget

```html
<script type="module" src="/src/chat-ai-widget.js"></script>

<chat-ai-widget id="chat"></chat-ai-widget>

<script type="module">
  await customElements.whenDefined("chat-ai-widget");
  document.querySelector("#chat").configure({
    endpoint: "http://127.0.0.1:8081",
    model: "qwen3-30b-a3b-instruct-2507",
    systemPrompt: "You are a helpful assistant.",
    title: "SAIA Assistant",
  });
</script>
```

The widget provides:

- an AI disclosure above the conversation,
- the official EU “fully AI-generated” badge next to the assistant title (black/white for light/dark mode),
- a **Data privacy** link next to the badge that opens the full statement in an in-widget dialog,
- optional popup mode with a fixed chat icon that opens and minimizes the panel,
- optional docked mode that keeps the panel at the bottom of the page layout
  without a floating window or launcher,
- safe Markdown in assistant answers (paragraphs, lists, code, links) built
  with DOM nodes and `textContent`,
- streaming responses,
- a stop button,
- a “New chat” button,
- Enter to send, Shift+Enter for a newline,
- light/dark styling via `prefers-color-scheme`,
- safe rendering with `textContent` (model output is never injected as HTML).

### Configuration

| Key | Default | Meaning |
|---|---|---|
| `endpoint` | `http://127.0.0.1:8081` | Base URL of the proxy or OpenAI-compatible endpoint |
| `model` | `""` | Model id. Leave empty when the proxy supplies it; the example sets a fallback. |
| `systemPrompt` | `""` | Optional client-side system message for direct mode; the included proxy ignores it and uses `back.json`. |
| `temperature` | `0.5` | Sampling temperature for direct mode; the included proxy pins it from `back.json`. |
| `topP` | `0.8` | Nucleus sampling for direct mode; the included proxy pins it from `back.json`. |
| `maxTokens` | `1024` | Maximum completion tokens for direct mode; the included proxy pins it from `back.json`. |
| `token` | `""` | Optional bearer token for direct mode. Prefer the proxy. |
| `serviceName` | `""` | Optional `inference-portal` header value |
| `title` | `SAIA Assistant` | Widget header text |
| `aiDisclosure` | Built-in AI notice | Text that clearly says the user is talking to an AI assistant |
| `privacyLinkLabel` | `Data privacy` | Label of the link/button next to the badge that opens the full statement |
| `privacyDetails` | Built-in privacy statement | Full statement shown in the dialog; paragraphs separated by blank lines |
| `aiIconAlt` | `AI-generated content` | Alt text for the EU AI-generated badge |
| `welcome` | `Hello! How can I help you today?` | Intro text shown before the first message |
| `placeholder` | `Type your message…` | Composer placeholder |
| `height` | `32rem` | Widget height |
| `popup` | `false` | Render as a fixed chat icon that opens/minimizes the widget panel |
| `dock` | `false` | Keep the panel in the page layout at the bottom instead of floating it. Takes precedence over `popup`. |
| `dockCollapsible` | `true` | Show a collapse/expand button in docked mode. The AI disclosure stays visible while collapsed. |
| `dockResizable` | `true` | Show a drag/keyboard resize handle in docked mode. Height is stored per element id in `sessionStorage`. |

String settings can also be passed as kebab-case attributes:

```html
<chat-ai-widget
  endpoint="http://127.0.0.1:8081"
  model="qwen3-30b-a3b-instruct-2507"
  system-prompt="You are a helpful assistant."
  title="SAIA Assistant"
></chat-ai-widget>
```

Sampling values (`temperature`, `topP`, `maxTokens`) and `token` are best set
with `configure()`. When using the included proxy, the model, system prompt,
sampling values, and limits are enforced from `secrets/back.json` and the client
values are ignored. The AI disclosure is rendered above the conversation. A
**Data privacy** link next to the EU AI-generated badge opens the full statement
in a dialog inside the widget. If a configured value is empty, the built-in
default is used, so the notice is never silently removed. The dialog renders
`privacyDetails` as plain text, never as HTML.

## Popup mode

Set `popup: true` with `configure()`, or use the boolean attribute:

```html
<chat-ai-widget popup endpoint="http://127.0.0.1:8081"></chat-ai-widget>
```

In popup mode the widget renders a fixed chat icon in the bottom-right corner.
Clicking the icon opens the panel; clicking it again minimizes the panel back to
the icon. The conversation stays in memory while minimized. The launcher has an
accessible label and `aria-expanded`, and the panel keeps the AI disclosure, EU
badge, and Data privacy link.

See `examples/popup-chatbot/` for a complete page.

## Docked mode

Set `dock: true` with `configure()`, or use the boolean attribute:

```html
<chat-ai-widget dock endpoint="http://127.0.0.1:8081"></chat-ai-widget>
```

In docked mode the panel stays in normal page flow at the bottom instead of
floating over the content. There is no launcher. The panel keeps the AI
disclosure, EU badge, and Data privacy link.

By default the dock has a collapse/expand button and a resize handle. Collapsing
keeps the header and the AI disclosure visible and hides the conversation and
composer. Drag the top edge to resize, or focus it and use the arrow keys
(Home resets to the configured height, End expands). Height and collapsed state
are stored per element id in `sessionStorage`, so they survive a reload but never
leave the browser tab. Disable either control with
`dockCollapsible: false` / `dockResizable: false` or the
`dock-collapsible="false"` / `dock-resizable="false"` attributes.

`dock` takes precedence over `popup` when both are set. A page that wants a
persistent bottom bar should reserve the space in its layout, for example with a
flex column whose main area scrolls. That keeps the dock from covering the page
without a fixed overlay:

```css
html, body { height: 100%; }
body {
  margin: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
main { flex: 1; min-height: 0; overflow-y: auto; }
chat-ai-widget { flex: none; width: 100%; }
```

The dock is capped at `85vh`, or `100dvh` on narrow screens, and can grow up to
90% of the viewport when resized. Set `height` to change the initial size.

See `examples/docked-chatbot/` for a complete page.

## Assistant Markdown

Assistant answers are parsed as a small, safe Markdown subset: paragraphs,
headings, ordered/unordered lists, fenced and inline code, bold, italic,
blockquotes, horizontal rules, and links. Raw HTML is shown as text. Links are
limited to absolute `http:`/`https:` URLs and open with
`rel="noopener noreferrer"`. The renderer builds DOM nodes and uses
`textContent`; it never passes model output to `innerHTML`. User messages stay
plain text.

## AI-generated content badge

The widget displays the official EU badge for **fully AI-generated content**
next to the assistant title. The **Data privacy** link sits next to the badge:

- `assets/eu-ai-icons/label-ai-generated-black.svg` for light mode,
- `assets/eu-ai-icons/label-ai-generated-white.svg` for dark mode.

Source: [EU Icons for labelling AI-generated content](https://digital-strategy.ec.europa.eu/en/policies/eu-icons-labelling-ai-generated-content).
The European Commission makes these icons freely available without a requirement
to attribute the Commission or the AI Office. Using the badge does not by itself
establish compliance with Article 50 of the AI Act.

The widget sets the icon’s alt text from `aiIconAlt` (or `ai-icon-alt`) and
switches between the black and white variants using `prefers-color-scheme`.
Deploy `assets/eu-ai-icons/` together with `src/chat-ai-widget.js`.

## Using the client directly

```js
import { ChatAIClient } from "./src/chat-ai-client.js";

const client = new ChatAIClient({
  endpoint: "http://127.0.0.1:8081",
  // token: "…", // only for direct endpoints
});

for await (const token of client.streamChat(
  [
    { role: "system", content: "You are a helpful assistant." },
    { role: "user", content: "What is SAIA?" },
  ],
  { model: "qwen3-30b-a3b-instruct-2507" },
)) {
  process.stdout.write(token);
}
```

The client also provides `chat()` for a single non-streaming answer and
`listModels()` for the model catalogue. It throws `ChatAIError` with `status` and
`body` when the endpoint fails. `listModels()` also rejects when a deployment
returns HTTP 200 with an error body, as SAIA can do when credentials are wrong.

## Local folder MCP server

`tools/local-folder-mcp/` provides a small, dependency-free Model Context
Protocol server for local folders. It is read-only. Every new application
connection is confirmed once per session in a native dialog; after approval the
client can use these tools:

- `request_folder_access`
- `list_folder`
- `read_file`
- `list_allowed_folders`

`--ask-confirmation` or `CHAT_AI_TOOLS_CONFIRMATION=true` adds a native dialog
before each new folder, offering **Allow for session**, **Allow once**, or
**Deny**. Session grants are remembered in memory until the server stops. On
Linux, install `zenity` or `kdialog`; Windows uses PowerShell/WinForms and macOS
uses `osascript`.

For Chat AI, start the URL-based HTTP mode:

```bash
npm run mcp:folder
```

It prints:

```text
local-folder-mcp HTTP server listening on 127.0.0.1:3921
Use the following MCP endpoint in Chat AI:
http://127.0.0.1:3921/mcp
```

Paste that URL into Chat AI’s MCP server settings. The HTTP mode binds to
`127.0.0.1` only. For MCP clients that spawn a child process, use
`node tools/local-folder-mcp/server.mjs` (stdio) or `npm run mcp:folder:stdio`.

See [tools/local-folder-mcp/README.md](tools/local-folder-mcp/README.md) for the
MCP client configuration and security notes.

### Windows installation

The MCP server can be shipped as a single `local-folder-mcp.exe` with no Node.js
installation. Windows PowerShell (built into Windows) provides the confirmation
dialogs; `zenity`/`kdialog` are not needed on Windows.

See [README-Windows.txt](README-Windows.txt) for the complete build, install,
configuration, update, uninstall, and troubleshooting guide.

Build it **on Windows** (the script copies the running `node.exe`):

```powershell
npm ci
npm run build:windows
```

Then install Inno Setup 6 and build the per-user installer:

```powershell
& "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" build\windows\local-folder-mcp\installer.iss
```

Artifacts:

- `build/windows/local-folder-mcp/out/local-folder-mcp.exe` — standalone executable.
- `build/windows/local-folder-mcp/out/local-folder-mcp-setup.exe` — installer.

The installer installs into `%LOCALAPPDATA%` and adds a Start Menu shortcut. The
shortcut starts the server in HTTP mode and prints the Chat AI endpoint, for
example `http://127.0.0.1:3921/mcp`.

You can also run the **Build Windows installer** GitHub Actions workflow
manually and download the artifact. The executable and installer are unsigned;
sign them before distributing them broadly to avoid SmartScreen warnings.

Use the endpoint from a Chat AI instance served locally over HTTP
(`http://localhost` or `http://127.0.0.1`). An HTTPS-hosted Chat AI page may block
the local HTTP MCP endpoint as mixed content.

## Thunderbird MCP server

`tools/thunderbird-mcp/` is a separate local MCP server that reads Thunderbird
mail and creates drafts through a privileged Thunderbird extension. It never
sends mail, never uses IMAP/SMTP credentials, and supports stdio or a localhost
Streamable HTTP endpoint.

Mail access follows the shared connection boundary: every new application
connection is confirmed once per session, then the client can read mail and change
flags. `--ask-confirmation` or `CHAT_AI_TOOLS_CONFIRMATION=true` adds the
per-mailbox and per-action dialogs, where the user can allow once, allow for the
session, or deny.
`read_email` returns attachment metadata by default and the attachment bytes as
base64 only when `includeAttachments` is set, subject to size limits.
See [tools/thunderbird-mcp/README.md](tools/thunderbird-mcp/README.md) and
[RUNNING.md](tools/thunderbird-mcp/RUNNING.md).

### Windows installer from Linux

`build/windows/thunderbird-mcp/build-installer.sh` cross-builds a standalone
`thunderbird-mcp.exe` (Node SEA with dependencies bundled) and an NSIS installer
from Linux. It also packages the privileged Thunderbird extension as an XPI and
as an unpacked folder, and the launcher generates a random Bearer token.

```bash
npm install
npm --prefix tools/thunderbird-mcp install
sudo apt install nsis   # provides makensis
npm run build:thunderbird:windows
```

Artifacts land in `build/windows/thunderbird-mcp/out/`. Use `ZIP_ONLY=1` to skip
NSIS. See [build/windows/thunderbird-mcp/README.md](build/windows/thunderbird-mcp/README.md)
for details.

## CRM MCP server

`tools/crm-mcp/` is a local-first CRM MCP server backed by a single SQLite file.
It exposes contacts, companies, deals, activities, tasks, tags, pipeline
reporting, resources, and prompts without exposing SQL to the model.

Every write is saved to an immutable audit log with actor, action, confirmation
mode, and before/after values. `--ask-confirmation` or
`CHAT_AI_TOOLS_CONFIRMATION=true` adds a native dialog before each write. It
requires Node.js 22 or newer for the built-in `node:sqlite` module. The HTTP mode
uses the same Bearer authentication model,
listens on port `8766` by default, and allows localhost CORS origins.

```bash
cd tools/crm-mcp
npm install
npm run build
node dist/index.js --http --port 8766 --db ~/crm/crm.db
```

`generate_timeline_html` renders a self-contained timeline page for a deal,
contact, or company, including every linked activity and its message body. It
writes the page to `./reports` by default and adds the write to the audit log.
With `--ask-confirmation`, the write is confirmed first. The tool returns only
the relative filename, never the full path. Use `make start OUTPUT=~/crm-reports`
in `tools/crm-mcp/` to override the default directory.

See [tools/crm-mcp/README.md](tools/crm-mcp/README.md) and
[RUNNING.md](tools/crm-mcp/RUNNING.md).

## mAIld mail assistant

`mAIld/` is a separate GTK4/libadwaita desktop app that uses the Thunderbird and
CRM MCP servers. It groups unread mail from one selected Thunderbird folder into
clusters, summarizes and drafts with SAIA after session-only consent, logs real
contacts to the CRM, and backs up every read/unread, answered/unanswered, and
priority change for undo, including bulk changes where every selected message
keeps its own backup. An **Urgent** cluster collects mail whose
subject or snippet says it is urgent or names a deadline. It reads every unread
message in the selected folder by paging `list_emails`, marks a single row read
with one click or Space, and offers a bottom-center inbox assistant that turns
natural-language requests into a local selection, filter, or approved flag
change. Message bodies render HTML and Markdown locally as escaped Pango markup;
only absolute `http(s)` links are clickable, and they always show the URL
itself, so an anchor title cannot hide its target. Scripts and remote images are
not loaded. A message whose AI triage failed keeps its rule cluster and also
appears in a temporary **AI triage failed** category, grouped locally by sender
and subject; the next load retries the AI. The **Group** menu can also classify
the loaded unread mail of the selected folder into temporary subfolders by
sender and topic, sender, or topic. Those groups are a local in-memory view, not
Thunderbird folders: nothing is created, moved, or written, and no model is
called. Three coloured dots in the header report whether the Thunderbird, CRM,
and Outlook calendar MCP servers are reachable with the required tools (green),
missing tools (amber), or unreachable (red); clicking them shows each server's
URL, tool count, and last check time. Opening a message shows its conversation,
and marking the thread start read also marks the unread replies, each with its
own backup. The **Cancel** button next to **Run**
stops a running load, search, or flag change at the next safe point; a
cancelled bulk change keeps every message it already wrote, including its
backup. Opening a message also runs local appointment
detection with no model call: when the mail names a meeting and a date or time,
a card above the body previews the title, time, location, invitees, and agenda
with **Add to Outlook**; a suggested meeting also offers **Create new
appointment and send invitation…** with a proposed agenda. Both open the
editable invite dialog, and nothing is created until the Outlook calendar server
handles the request, which confirms it when the confirmation policy is enabled.
**Create task** stores a persistent local task with an
optional explicit due date, the triage priority, the sender, and a short
excerpt; the **Tasks** window can complete, reopen, delete, or open the source
mail, and **Add todo** creates an all-day Outlook entry without inviting
anyone. Tasks survive a restart, and only the calendar path writes, through the
calendar server (with its confirmation when the confirmation policy is enabled).
A read-only **Waiting for** view lists
conversations whose newest message is from you; **Create task**, **Snooze**, and
**Hide** change only local state. **Daily briefing** combines the loaded inbox,
tasks, and open loops locally, and **Focus mode** pauses automatic refreshes
until it is turned off. **Digest** extracts deadlines, questions, decisions,
commitments, and requests from a conversation without a model, and **Ask my
mail** answers questions from the local search index with session consent. The
inbox assistant only changes flags on mail already loaded in mAIld. It never
sends mail, and every write needs the app's approval plus the MCP server's
native dialog.

```bash
cd mAIld
make deps                # Ubuntu 26.04: GTK4, PyGObject, Node.js, npm, zenity
make build               # builds both MCP servers and compiles mAIld
cp secrets/saia.example.json secrets/saia.json
chmod 600 secrets/saia.json
```

Start each MCP server in its own terminal:

```bash
cd mAIld
make serve-thunderbird   # http://127.0.0.1:8765/mcp
```

```bash
cd mAIld
make serve-crm           # http://127.0.0.1:8766/mcp
```

Then launch the app:

```bash
cd mAIld
make run
```

`make setup` runs dependencies, build, tests, and the per-user install in one
step. From the repository root, the manual npm commands remain available:

```bash
npm --prefix tools/thunderbird-mcp ci && npm --prefix tools/thunderbird-mcp run build
npm --prefix tools/crm-mcp ci && npm --prefix tools/crm-mcp run build
npm run mcp:thunderbird
npm run mcp:crm
```

The GUI needs GTK 4, libadwaita, and PyGObject. Headless diagnostics and triage
work without a display:

```bash
python3 -m maild --check
python3 -m maild --folders
python3 -m maild --triage
python3 -m maild --index
```

`mAIld/` is its own git repository so its history and secrets stay separate.
See [mAIld/README.md](mAIld/README.md) for configuration, approval/backup
details, privacy, and tests.

## Calendar MCP server

`tools/calendar-mcp/` is a local CalDAV MCP server. It lists calendars and
events, reads details, creates meetings with invited attendees, and accepts or
declines invitations.

```bash
cp secrets/calendar.json.example secrets/calendar.json
# edit the CalDAV URL, username, app password, and email
npm --prefix tools/calendar-mcp install
npm run mcp:calendar
# MCP: http://127.0.0.1:8767/mcp
```

Every new application connection is confirmed once per session. After approval,
the client can create meetings and respond to invitations.
`--ask-confirmation` adds a native dialog with **Allow once**, **Allow for
session**, or **Deny**. Invitations are sent by the CalDAV server's scheduling
support. The config contains credentials and lives under the gitignored
`secrets/` folder.

See [tools/calendar-mcp/README.md](tools/calendar-mcp/README.md) for setup,
tools, and security notes.

## Outlook calendar MCP server

`tools/outlook-calendar-mcp/` is a local MCP server for Outlook/Exchange
on-premise calendars over EWS. It lists calendars and events, reads details,
creates meetings with invited attendees, and accepts/declines/tentatively
accepts invitations.

```bash
cp secrets/outlook-calendar.json.example secrets/outlook-calendar.json
# edit ewsUrl, username/password (or accessToken), and email
npm --prefix tools/outlook-calendar-mcp install
npm run mcp:outlook-calendar
# MCP: http://127.0.0.1:8768/mcp
```

Every new application connection is confirmed once per session. After approval,
the client can create meetings and respond to invitations.
`--ask-confirmation` adds a native dialog with **Allow once**, **Allow for
session**, or **Deny**. Exchange sends the invitations when the meeting is
created. The config contains a password or token and lives under the gitignored
`secrets/` folder.

Node's `fetch` does not implement NTLM. Use Basic auth over HTTPS, an access
token, or a reverse proxy that accepts Basic/Bearer and speaks NTLM to Exchange.
See [tools/outlook-calendar-mcp/README.md](tools/outlook-calendar-mcp/README.md)
for setup, tools, and security notes.

## Browser MCP server

`tools/browser-mcp/` gives an assistant a local headless Chrome browser. It
opens `http(s)` pages, reads their text and links, lists interactive elements,
clicks, types, presses keys, scrolls, waits for content, evaluates JavaScript in
the page, takes screenshots, and manages tabs. Chrome starts lazily on the first
`browser_open` call.

It drives the Chrome/Chromium already installed on the machine through
`puppeteer-core`; it does not download a browser.

```bash
cd tools/browser-mcp
npm install
npm start
# or: make start [PORT=3922] [CHROME=/path/to/chrome]
```

It prints:

```text
browser-mcp HTTP server listening on 127.0.0.1:3922
Use the following MCP endpoint in Chat AI:
http://127.0.0.1:3922/mcp
```

The HTTP mode binds to `127.0.0.1` only. Each `Mcp-Session-Id` gets its own
isolated browser context, so separate chats have separate tabs, cookies, and
active tabs while sharing one Chrome process. Idle sessions expire after 30
minutes by default and the session count is capped. Browsing is human-like by
default: normal Chrome user agent, system locale/timezone, curved mouse
movement, typing delays, and wheel scrolling. Set `BROWSER_MCP_HUMANIZE=0` to
disable it. Set `MCP_BROWSER_TOKEN` to require a Bearer token on `/mcp`; no
authentication is used by default.

For MCP clients that spawn a child process, use `npm run stdio` in the tool
folder or `npm run mcp:browser:stdio` from the repository root. Set
`BROWSER_MCP_CHROME_PATH` if Chrome is not in a standard location, and
`BROWSER_MCP_ALLOWED_HOSTS` to restrict navigation.

### Windows installer from Linux

`build/windows/browser-mcp/build-installer.sh` cross-builds a standalone
`browser-mcp.exe` (Node SEA with `puppeteer-core` bundled) and an NSIS installer
from Linux. The target machine needs Chrome, Chromium, or Edge; the browser is
not bundled.

```bash
npm install
npm --prefix tools/browser-mcp install
sudo apt install nsis   # provides makensis
npm run build:browser:windows
```

Artifacts land in `build/windows/browser-mcp/out/`. Use `ZIP_ONLY=1` to skip
NSIS and build only the portable ZIP. See
[build/windows/browser-mcp/README.md](build/windows/browser-mcp/README.md) for
details.

See [tools/browser-mcp/README.md](tools/browser-mcp/README.md) for all tools,
configuration, and security notes.

## Chromium browser control

`tools/chromium-mcp/` controls the Chromium/Chrome/Edge browser you are already
using. It has two parts:

```
Chat AI -- HTTP /mcp --> chromium-mcp relay -- WebSocket --> Chromium extension --> tabs
```

Start the relay:

```bash
cd tools/chromium-mcp && npm install
npm start
# or from the repository root:
npm run mcp:chromium
# or use the tool Makefile:
make -C tools/chromium-mcp
```

It prints `http://127.0.0.1:8766/mcp` and
`ws://127.0.0.1:8766/extension`.

Load `tools/chromium-mcp/extension/` as an unpacked extension in
`chrome://extensions`, open its options, and connect it to the printed
WebSocket URL. Then add `http://127.0.0.1:8766/mcp` to Chat AI.

Every new application connection asks in the extension. After approval, the
client can read and control tabs for the session. Start the relay with
`--ask-confirmation` to add the per-tab window and choose **Allow once**, **Allow
for session**, or **Deny**. Session grants are kept in memory for the browser
session and can be revoked from the extension popup; a tab must be approved
again if it navigates to another site. In that mode, tabs that are not approved
hide their title and URL from `browser_tabs`.

With `--ask-confirmation`, `--suppress-consent` skips prompts only for tabs the
assistant opens; existing tabs still ask. `--observe` shows an in-page cursor and slows
clicks, typing, and scrolling for observation. `browser_fill_form` fills text
fields, selects, checkboxes, radios, and contenteditable fields in one action;
file inputs are not supported.

See [tools/chromium-mcp/README.md](tools/chromium-mcp/README.md) for the full
tool list, configuration, and security notes.

Package the extension on Linux:

```bash
make -C build/linux        # Web Store ZIP
make -C build/linux crx    # signed CRX (key stored in build/linux/chromium-mcp/.keys/)
```

Windows executables and an NSIS installer can be built on Linux under
`build/windows/chromium-mcp/`.

## Direct SAIA access

For a direct connection, set:

```js
endpoint: "https://chat-ai.academiccloud.de/v1"
token: "<short-lived user token>"
```

Caveats:

- A token in browser code is visible to every visitor. Use the proxy for public
  pages.
- Direct browser calls can be blocked by CORS. The local proxy avoids that.
- Do not put a long-lived API key in a webpage.

## Development

```bash
npm test                  # client and server tests
npm run dev               # static server on :8080
npm run proxy             # proxy on :8081
npm run mcp:folder        # local folder MCP server over HTTP
npm run mcp:folder:stdio  # local folder MCP server over stdio
npm run mcp:browser       # headless browser MCP server over HTTP
npm run mcp:browser:stdio # headless browser MCP server over stdio
npm run mcp:chromium      # Chromium browser-control relay over HTTP
npm run mcp:chromium:stdio # Chromium relay over stdio (extension still uses the WebSocket port)
npm run mcp:calendar      # CalDAV calendar MCP server over HTTP
npm run mcp:calendar:stdio # CalDAV calendar MCP server over stdio
npm run mcp:outlook-calendar      # Outlook/Exchange EWS calendar MCP server over HTTP
npm run mcp:outlook-calendar:stdio # Outlook/Exchange EWS calendar MCP server over stdio
npm run mcp:thunderbird   # Thunderbird MCP server over HTTP on :8765
npm run mcp:thunderbird:stdio # Thunderbird MCP server over stdio
npm run build:browser:windows     # Windows exe + installer from Linux (needs nsis)
npm run build:thunderbird:windows # Windows exe + installer + extension XPI from Linux
npm run build:chromium:windows    # Chromium relay exe + installer + extension from Linux
npm run build:calendar:windows    # CalDAV calendar exe + installer from Linux
npm run build:outlook-calendar:windows # Outlook EWS calendar exe + installer from Linux
make -C build/windows             # build every Windows package this host supports
make -C build/linux               # Chromium extension ZIP (make ... crx for CRX)
```

Environment overrides:

- `PORT` — static server or proxy port.
- `HOST` — loopback bind address. Only `127.0.0.1` or `::1` is accepted;
  anything else is refused.
- `CORS_ORIGIN` — comma-separated allowed origins. By default, localhost and
  127.0.0.1 browser origins are accepted. `*` allows every website to call the
  local proxy and should not be used.
- `CONFIG_LOCATION` — proxy config path (default `secrets/back.json`).
- `PROXY_AUTH_TOKEN` — optional Bearer token required on `/models` and
  `/chat/completions`.
- `PROXY_RATE_LIMIT` — requests allowed per client per window (`0` disables).
- `PROXY_RATE_WINDOW_MS` — rate-limit window in milliseconds (default `60000`).
- `PROXY_MAX_BODY_BYTES` — maximum request body size (default `2097152`).
- `PROXY_UPSTREAM_TIMEOUT_MS` — upstream request timeout in milliseconds
  (default `120000`).

The static server redirects `/` to the example page. It serves the repository
root, so module imports such as `../../src/chat-ai-widget.js` work without a
build step.

## Production notes

The example proxy is intentionally small and intended for local development. It
refuses non-loopback hosts and accepts only local browser origins by default.
For remote access, put a properly authenticated service behind a TLS-terminating
reverse proxy; do not change this proxy to listen on `0.0.0.0`.

Additional production hardening:

- real user authentication and authorization at a reverse proxy (the optional
  shared bearer token is not a substitute),
- rate limiting and request-size limits tuned for your traffic (built in, but
  loopback-only by design),
- logging that never includes message content or secrets.

## Adding a tool

Reusable code belongs in `src/`, examples in `examples/<name>/`, and tests in
`tests/`. Every new tool or example must be documented and exercised. See
[AGENTS.md](AGENTS.md) for the full checklist and security invariants.
