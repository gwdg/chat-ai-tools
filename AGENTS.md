# AGENTS.md

Guidance for AI coding agents working in `chat-ai-tools`.

## What this repository is

Reusable, dependency-free tools for using Chat AI / SAIA in other solutions.

The repository currently contains:

- a framework-agnostic client for OpenAI-compatible chat endpoints,
- a `<chat-ai-widget>` custom element for embedding a chatbot in a webpage,
- a minimal Node proxy that keeps the API key on the server,
- a static example page with a predefined SAIA configuration,
- local MCP servers for folders, Thunderbird, CRM, browsers, and calendars,
- tests for the client logic,
- `mAIld/`, a GTK4/libadwaita desktop mail assistant in its own repository.

The JavaScript tools have no build step, no bundler, and no runtime dependency.
They target modern browsers and Node.js 18 or newer. `mAIld/` is Python with
PyGObject and needs GTK 4, libadwaita, and a display; its own `AGENTS.md` and
`README.md` cover it.

## Layout

```
chat-ai-tools/
├── src/
│   ├── chat-ai-client.js      OpenAI-compatible client, streaming + JSON
│   └── chat-ai-widget.js      <chat-ai-widget> custom element
├── examples/
│   ├── embedded-chatbot/      Example page + predefined configuration
│   ├── popup-chatbot/         Popup/launcher example
│   ├── docked-chatbot/        Bottom-docked example in the page layout
│   └── proxy/
│       ├── server.mjs         Minimal server-side proxy for Chat AI / SAIA
│       └── request-policy.mjs Builds the backend-enforced chat request
├── tools/local-folder-mcp/    Read-only local folder MCP server + native dialogs
├── tools/thunderbird-mcp/     Thunderbird MCP server + privileged extension
├── tools/crm-mcp/             Local-first CRM MCP server backed by SQLite
├── tools/browser-mcp/         Headless Chrome MCP server (puppeteer-core)
├── tools/chromium-mcp/        Chromium extension for the user's browser (direct mode + optional MCP relay)
├── tools/firefox-mcp/         Firefox extension build (content-script direct bridge, same tools/permissions)
├── tools/calendar-mcp/        CalDAV calendar MCP server with change confirmation
├── tools/outlook-calendar-mcp/ Outlook/Exchange EWS calendar MCP server with change confirmation
├── mAIld/                     GTK4/libadwaita desktop mail assistant (nested git repo)
├── assets/eu-ai-icons/        Official EU fully AI-generated badge (black/white)
├── scripts/serve.mjs          Static server for local development
├── tests/                     node:test suites
├── secrets/
│   └── back.json.example      Proxy configuration template
├── package.json
├── README.md
└── AGENTS.md
```

## Architecture

Recommended flow for a public webpage:

```
browser page → <chat-ai-widget> → local/deployed proxy → SAIA
```

- The widget talks to an OpenAI-compatible endpoint and can render inline, as a
  fixed popup launcher, or docked into the bottom of the page layout.
- The proxy holds the long-lived SAIA API key and forwards only the model list
  and chat completion requests.
- The proxy builds the final request from `secrets/back.json`: model, system
  prompt, sampling values, and limits. A client cannot override them.
- The browser never receives the API key.

Direct browser-to-SAIA calls are possible with a short-lived user token, but
CORS may block them and any token in browser code is visible to visitors.
Prefer the proxy.

## API contract

The client uses the OpenAI-compatible endpoints:

- `GET  <base>/models`
- `POST <base>/chat/completions`

`<base>` usually ends in `/v1`, for example
`https://chat-ai.academiccloud.de/v1`.

Request fields used by the client:

```json
{
  "model": "...",
  "messages": [{ "role": "system|user|assistant", "content": "..." }],
  "temperature": 0.5,
  "top_p": 0.8,
  "max_tokens": 1024,
  "stream": true
}
```

The client may send its own model, system prompt, sampling values, and tools, but
the included proxy ignores them. `prepareChatRequest()` in
`examples/proxy/request-policy.mjs` rebuilds the request:

- it drops all client `system`, `developer`, and `tool` messages,
- it keeps only `user` and `assistant` text messages,
- it prepends the `systemPrompt` from `back.json`,
- it pins `model`, `temperature`, `top_p`, and `max_tokens` from `back.json`,
- it drops tools and unknown fields,
- it limits history to `maxMessages` and input to `maxInputChars`.

Do not move this policy back into the client. The browser is not a trust
boundary. If the proxy is bypassed (for example by pointing the widget directly
at the Chat AI back service), the backend prompt is not enforced.

Streaming responses use server-sent events: `data: {json}` lines terminated by a
blank line, ending with `data: [DONE]`. The client yields the text deltas.

If a `token` is configured, the client sends `Authorization: Bearer <token>`.
It also sends `inference-portal: <serviceName>` when `serviceName` is set. The
proxy injects the real `Authorization` header and ignores a client-supplied one.

**SAIA quirk:** `/models` can answer with HTTP 200 and an error body such as
`{"message":"Unauthorized"}`. `ChatAIClient.listModels()` treats that as an
error instead of returning an empty list. Keep this behavior; do not trust the
status code alone.

## Security invariants

- Never commit `secrets/back.json` or any real key. Only
  `secrets/back.json.example` belongs in the repository.
- Public pages must not contain long-lived API keys. Use the proxy.
- A `token` in browser code is visible to every visitor; use only short-lived,
  per-user tokens for direct mode.
- Treat model output as untrusted. The widget writes it with `textContent` and
  must not switch to `innerHTML` for model output. Assistant Markdown is rendered
  by building DOM nodes in `src/chat-ai-widget-markdown.js`; raw HTML stays text
  and links are limited to absolute `http:`/`https:` URLs with
  `rel="noopener noreferrer"`. User messages stay plain text.
- Every embedded chatbot must show an AI disclosure above the conversation and
  a **Data privacy** link next to the EU AI-generated badge. The link opens the
  full statement in a dialog inside the widget. Configuring the texts is allowed
  for localization or organization-specific wording, but the defaults must not
  be removed silently. The AI notice must clearly say that the user is talking
  to an AI assistant; the privacy statement must explain where messages are
  processed and warn against entering personal or confidential data. Render
  `privacyDetails` as plain text, never as HTML.
- Use the official EU “fully AI-generated” badge next to the assistant title.
  Keep the black variant for light mode and the white variant for dark mode, and
  keep the alt text (`aiIconAlt`). Do not replace it with a custom badge. The
  source and licence note are in `assets/eu-ai-icons/README.md`. The badge does
  not by itself establish AI Act compliance.
- In popup mode the launcher must be keyboard accessible, have a visible focus
  state, an `aria-label`, and `aria-expanded`. Opening and minimizing must not
  drop the conversation. The panel must keep the AI disclosure, EU badge, and
  Data privacy link.
- In docked mode the panel stays in normal page flow at the bottom; it must not
  become a fixed overlay and must not show the launcher. The AI disclosure, EU
  badge, and Data privacy link stay visible. Collapsing may hide the welcome,
  messages, composer, and status, but must keep the header and AI disclosure
  visible. `dock` takes precedence over `popup` when both are set. The dock may
  be resized with the pointer or keyboard; height and collapsed state may use
  `sessionStorage` per element id, never persistent storage. The docked example
  reserves its space with a flex column whose main area scrolls; do not replace
  that with a fixed panel.
- Keep the system prompt in `secrets/back.json`, not in browser code. The proxy
  must drop client system/developer messages and rebuild the request. Never log
  the system prompt or message content.
- The proxy forwards only `/models` and `/chat/completions` (plus their `/v1`
  aliases) and `/health`. Do not turn it into an open forward proxy.
- The proxy and development server bind to loopback only (`127.0.0.1` or
  `::1`). Refuse non-loopback `HOST` values; do not add a `0.0.0.0` option.
- CORS defaults to localhost/127.0.0.1 origins. `CORS_ORIGIN=*` lets any website
  call the local proxy and must not be used without an explicit reason.
- Optional client authentication uses a shared Bearer token (`authToken` or
  `PROXY_AUTH_TOKEN`), compared in constant time. It protects `/models` and
  `/chat/completions`; `/health` and CORS preflight stay unauthenticated. Never
  log the token. A browser-held shared token is only a coarse guard, not real
  user authentication.
- Rate limiting is opt-in (`rateLimit`/`rateWindowMs`) and per client address.
  Over-limit requests return `429` with `Retry-After`. Requests over
  `maxBodyBytes` return `413`, and an upstream timeout returns `504`.
- Do not log message content, request bodies, tokens, or API keys. The proxy logs
  only method, path, status, and duration.
- Real authentication, per-user authorization, and tuned rate limits still belong
  in front of the proxy before exposing it on the public internet.

## MCP servers

All local MCP servers share one security boundary: every new application
connection is confirmed once per session, through a native dialog, when it
initializes. If the user allows it, that client may call the server's tools for
the rest of the session. A denied connection is refused and no tools are
available. The connection confirmation cannot be disabled. Per-action dialogs
are an optional stricter mode (`--ask-confirmation` or
`CHAT_AI_TOOLS_CONFIRMATION=true`), not the default and not part of the shared
boundary.

`tools/local-folder-mcp/` is an MCP server with stdio and local HTTP transports. Its invariants:

- **Local transports only.** Use stdio for clients that spawn a child process,
  or Streamable HTTP bound to `127.0.0.1` for URL-based clients such as Chat AI.
  Never bind `0.0.0.0` and never add a public listener.
- **stdout is protocol only in stdio mode.** Write JSON-RPC to stdout and logs
  to stderr. Any debug `console.log` breaks the client connection.
- **HTTP mode prints its endpoint.** On startup it prints the IP, port, and
  `Use the following MCP endpoint in Chat AI:` followed by
  `http://127.0.0.1:<port>/mcp`. Keep that output stable.
- **HTTP CORS is local by default.** Accept localhost/127.0.0.1 origins; allow
  `MCP_FOLDER_CORS_ORIGIN` overrides only for a specific local origin.
- **Read-only.** Do not add write, delete, rename, or execute tools without a
  separate design and explicit approval.
- **Folder access follows the shared connection boundary.** After the client is
  confirmed at initialize, folder access is granted for the session. Start the
  server with `--ask-confirmation` or `CHAT_AI_TOOLS_CONFIRMATION=true` to add
  the native per-folder dialog as an optional stricter mode. A new application
  connection always asks first, regardless of this setting.
- **Session-only grants.** Allowed folders live in process memory and disappear
  on restart. Do not persist them.
- **Resolve real paths.** Use `realpath`; check containment against granted roots
  with `path.relative` (not a string prefix). Symlinks that escape a granted root
  must trigger a new confirmation when the confirmation policy is enabled.
- **Default to deny.** When the dialog is shown, Windows/macOS use Deny as the
  default button; Linux dialogs default to Deny/No.
- **Show all three options without scrolling.** Keep the message area scrollable
  and the action buttons fixed. Do not shrink the dialog so that "Allow for
  session", "Allow once", or "Deny" fall below the visible area.
- **Platform support:** Windows PowerShell/WinForms, macOS `osascript`, Linux
  `zenity` or `kdialog`. If no dialog is available, fail closed with a clear
  error.
- Tests must use a fake dialog and temporary folders; CI must not open native
  windows. Keep `npm test` green.

When changing the server, update `tools/local-folder-mcp/README.md` and the
root README.

`tools/browser-mcp/` is a local headless-browser MCP server with stdio and
local HTTP transports. Its invariants:

- **Local transports only.** HTTP mode binds to `127.0.0.1` and refuses any
  non-loopback `HOST`. Never add a public listener.
- **stdout is protocol only in stdio mode.** Write JSON-RPC to stdout and logs
  to stderr.
- **HTTP mode prints its endpoint.** It prints the same
  `Use the following MCP endpoint in Chat AI:` block followed by
  `http://127.0.0.1:<port>/mcp`. Keep that output stable.
- **HTTP CORS is local by default.** Accept localhost/127.0.0.1 origins; allow
  `MCP_BROWSER_CORS_ORIGIN` overrides only for a specific local origin.
- **Optional bearer authentication.** No token is required by default. When
  `MCP_BROWSER_TOKEN` is set, every `/mcp` request must send
  `Authorization: Bearer <token>`; compare in constant time. Keep `/health` and
  CORS preflight (`OPTIONS`) unauthenticated. Never log the token.
- **Tool access follows the shared connection boundary.** After the client is
  confirmed at initialize, tool runs are allowed for the session. Start the
  server with `--ask-confirmation` or `CHAT_AI_TOOLS_CONFIRMATION=true` to add a
  native per-tool dialog as an optional stricter mode. A new application
  connection always asks first; a denied connection is refused.
- **Navigation is http(s) only.** `file:`, `javascript:`, `data:`, and other
  schemes are rejected before Chrome sees them. Keep
  `BROWSER_MCP_ALLOWED_HOSTS` as an optional host allowlist.
- **No browser download.** Use `puppeteer-core` with an installed Chrome,
  Chromium, or Edge executable. `BROWSER_MCP_CHROME_PATH` selects it.
- **Sandbox first.** Launch with the sandbox when the platform supports it.
  Only retry with `--no-sandbox` on Linux after a sandbox/namespace failure, and
  print a warning. `BROWSER_MCP_NO_SANDBOX=1` is an explicit opt-out.
- **Page context only.** `browser_evaluate` runs JavaScript in the page, never
  in Node. Do not expose Node APIs, files, or environment variables to it.
- **Human-like by default, no CAPTCHA bypass.** Tabs use a non-headless Chrome
  user agent, system locale/timezone, `Accept-Language`, a `navigator.webdriver`
  override, curved mouse movement, per-character typing delays, and wheel
  scrolling. `BROWSER_MCP_HUMANIZE=0` disables this. Do not add CAPTCHA solving
  or claim that it defeats anti-bot systems.
- **Per-chat sessions.** HTTP mode assigns a `Mcp-Session-Id` on initialize and
  keeps separate browser contexts, tabs, and active-tab state per session. One
  session must never reach another session's tabs. Only clients that omit the
  header share a single fallback session. Sessions expire after the idle
  timeout and are capped by `MCP_BROWSER_MAX_SESSIONS`.
- **Temporary profile by default.** Only persist cookies and sessions when
  `BROWSER_MCP_USER_DATA_DIR` is set; document that it is sensitive. With a
  persistent profile, sessions still use separate tabs but share the profile's
  cookies and storage.
- Tests must not require Chrome on machines without it; the end-to-end test
  skips when `puppeteer-core` or Chrome is unavailable.
- When changing the server, update `tools/browser-mcp/README.md` and the root
  README.

`tools/chromium-mcp/` is a local MCP relay plus a Manifest V3 Chromium extension
that controls the user's own browser. Its invariants:

- **Local only.** The MCP HTTP endpoint and extension WebSocket bind to
  `127.0.0.1`. Refuse non-loopback `HOST` values.
- **Tab access follows the shared connection boundary.** After the client is
  confirmed at initialize, tab access is granted for the session; the relay sends
  `autoApprove: true` and every tool still goes through the same access path.
  Start the relay with `--ask-confirmation` or
  `CHAT_AI_TOOLS_CONFIRMATION=true` to add the per-tab window with Allow once,
  Allow for session, and Deny as an optional stricter mode. A new application
  connection always asks first, even when tab confirmation is off.
- **Consent suppression is narrow.** With `--ask-confirmation`, `--suppress-consent`
  / `MCP_CHROMIUM_SUPPRESS_CONSENT=1` may skip confirmation only for tabs the
  assistant itself created and tracks as managed. Existing user tabs must keep
  the normal confirmation/session-grant behavior. Never auto-approve a tab just
  because its URL or opener looks familiar.
- **One managed background window.** New tabs from `browser_open` default to a
  single unfocused window tracked in `chrome.storage.session`; create or reuse
  it without user confirmation and recreate it after the user closes it. Tabs
  the extension creates there are managed and skip Ask/strict confirmation, but
  blocked sites, always-ask site rules and `Never` still apply. Only treat tabs
  as background-managed when both the window id and managed-tab record match;
  never mark a user tab. `background: false` opens in the active window, and
  `browser_windows` with `action: "create", background: true` creates or reuses
  the same window. Managed tabs use a per-tab `AI` toolbar badge and title, and
  the popup reports the current tab's managed state and the background window's
  managed-tab count. The options page controls the background-window default
  (`backgroundWindowDefault`, on unless false) and auto-closing managed tabs
  after a Chat AI run (`autoCloseManagedTabs`); Chat AI signals that with a
  `run-end` direct message from its send hook.
- **Pause, local site rules and audit.** `controlPaused` in local storage blocks
  both direct MCP calls and relay commands and shows an `OFF` badge. Local
  `siteRules` (`allowed`, `alwaysAsk`, `blocked`) take precedence over Chat AI
  per-server site rules; `Never` tool policies still block. A local always-ask
  rule bypasses session grants too. The popup's background-window actions must
  only close tracked managed tabs/windows, and audit entries may store only
  safe summaries (action, origin, tab/window ids), never typed text or page
  content.
- **Session grants are volatile and scoped.** When confirmation is enabled, store
  them in `chrome.storage.session`, keyed by tab id and origin. Do not write them
  to disk. Revoke on tab removal and expose a revoke action in the extension
  popup. A tab that navigates to another origin requires a new confirmation.
- **Do not leak unapproved tabs.** When confirmation is enabled, `browser_tabs`
  must not return titles or URLs for tabs that are not approved for the session.
  With the default auto-approve mode, the user has already accepted that the
  assistant can see their tabs.
- **Extension origin and tokens.** WebSocket upgrades must come from a
  `chrome-extension://` origin unless `MCP_CHROMIUM_EXTENSION_TOKEN` is set and
  the hello token matches. MCP Bearer auth is optional via
  `MCP_CHROMIUM_TOKEN`; compare tokens in constant time.
- **http(s) only.** Navigation and control are limited to http/https tabs.
  `chrome://`, `edge://`, `about:`, `file:`, and other schemes are rejected.
- **DOM actions, not trusted input.** Clicking and typing use synthetic DOM
  events; do not claim CAPTCHA solving or trusted OS-level input. Page CSP may
  block `browser_evaluate`. Observer mode (`--observe`) is a visual in-page
  cursor, target highlight/ripple, and delays, not trusted OS input.
- **Form fill limits.** `browser_fill_form` may fill text fields, selects,
  checkboxes, radios, and contenteditable fields with one tab approval. File
  inputs must stay unsupported because browsers do not allow scripts to
  populate them.
- **One browser connection.** A newer extension connection replaces the older
  one. Do not silently multiplex commands across browsers.
- Tests must not require Chrome. Cover the relay, URL policy, and grant keys;
  document that the confirmation window requires manual browser testing.
- When changing the server or extension, update
  `tools/chromium-mcp/README.md` and the root README.

`tools/crm-mcp/` also renders local HTML timeline reports:

- Escape every CRM field before interpolation. Never put raw names, notes, or
  message bodies into HTML.
- Writing a report file requires native confirmation and inserts an audit-log
  entry. The audit entry stores the filename only.
- Reports default to `./reports` relative to the server working directory.
  `CRM_REPORT_DIR` overrides it. The server may create that configured report
  directory with mode `0700`, but must not create missing parents for an
  arbitrary `output_path`.
- Tool results return only the report filename, never an absolute or full path.
- Reports are self-contained: no external assets, scripts, or network requests.

`tools/calendar-mcp/` is a local CalDAV MCP server. Its invariants:

- **Local transports only.** HTTP mode binds to loopback and refuses a
  non-loopback `HOST`; stdio keeps stdout for JSON-RPC only.
- **Calendar writes follow the shared connection boundary.** After the client is
  confirmed at initialize, `create_event` and `respond_to_event` are allowed for
  the session. Start the server with `--ask-confirmation` or
  `CHAT_AI_TOOLS_CONFIRMATION=true` to add the dialog, where Allow once, Allow
  for session, and Deny are the only choices, as an optional stricter mode. A
  new application connection always asks first. Session approvals live in
  memory and disappear on restart.
- **Credentials stay server-side.** The CalDAV password comes from
  `secrets/calendar.json` (or `CALENDAR_CONFIG`), is never logged, and is never
  included in tool results, dialogs, or audits.
- **HTTPS only except loopback.** Refuse `http` CalDAV URLs outside
  localhost/127.0.0.1. Never send credentials to another origin; reject event
  URLs outside the configured origin.
- **Reads are free, writes are gated.** Listing calendars/events and getting an
  event are read-only. Do not add delete, arbitrary update, or bulk operations
  without a separate design and confirmation.
- **iCalendar and XML are untrusted.** Escape or serialize with the libraries;
  never inject event text into HTML or logs.
- **UTC dates.** Store date-times in UTC; date-only events use `VALUE=DATE` with
  an exclusive end date. Do not add VTIMEZONE handling without tests.
- The CalDAV server sends invitations; this tool does not send email itself.
  Document that scheduling/iTIP must be enabled on the server.
- Tests must use a mock CalDAV server and a fake dialog; they must never contact
  a real calendar.
- When changing the server, update `tools/calendar-mcp/README.md` and the root
  README.

`tools/outlook-calendar-mcp/` is a local Outlook/Exchange EWS calendar MCP
server. Its invariants:

- **Local transports only.** HTTP mode binds to loopback and refuses a
  non-loopback `HOST`; stdio keeps stdout for JSON-RPC only.
- **HTTPS only except loopback.** Refuse an `http` EWS URL outside
  localhost/127.0.0.1. Reject credentials embedded in `ewsUrl`.
- **Calendar writes follow the shared connection boundary.** After the client is
  confirmed at initialize, `create_event` and `respond_to_event` are allowed for
  the session. Start the server with `--ask-confirmation` or
  `CHAT_AI_TOOLS_CONFIRMATION=true` to add the dialog, where Allow once, Allow
  for session, and Deny are the only choices, as an optional stricter mode. A
  new application connection always asks first. Session approvals live in
  memory and disappear on restart.
- **Credentials stay server-side.** The EWS password or access token comes from
  `secrets/outlook-calendar.json` (or `OUTLOOK_CALENDAR_CONFIG`), is never
  logged, and is never included in tool results, dialogs, or audits.
- **Reads are free, writes are gated.** Listing calendars/events and getting an
  event are read-only. `readOnly` refuses both writes. Do not add delete,
  arbitrary update, or bulk operations without a separate design.
- **EWS XML is untrusted.** Escape every value, parse with a capped response
  size, and never return raw XML or SOAP faults in tool results.
- **UTC date-times.** Serialize non-all-day start/end as UTC with `Z`; all-day
  events use date-only values with an exclusive end.
- **NTLM is not supported.** Node `fetch` only speaks Basic or Bearer. Document
  Basic over HTTPS, an access token, or a reverse proxy; do not claim NTLM
  support.
- Exchange sends the invitations when it creates the meeting; this tool does
  not send email itself.
- Tests must use a fake local EWS server and a fake dialog; they must never
  contact a real Exchange server.
- When changing the server, update `tools/outlook-calendar-mcp/README.md` and
  the root README.

`mAIld/` is a GTK4/libadwaita desktop mail assistant in a nested git repository.
Its invariants:

- **No send path.** mAIld creates drafts and changes flags; it never sends mail.
  Do not add SMTP or a send tool.
- **Writes keep an in-app approval and an optional MCP confirmation.** Every
  write starts with an in-app action. The MCP server adds its native
  confirmation when it is started with `--ask-confirmation` or
  `CHAT_AI_TOOLS_CONFIRMATION=true`; without it, the CRM and Thunderbird
  servers apply the write without their own dialog (still audited). Do not add a
  silent in-app write path.
- **Session-only AI consent.** Consent lives in `MaildService._consent_granted`
  in memory. Do not persist it in config, SQLite, or secrets. Without consent,
  triage falls back to local rules and summaries/drafts stay disabled.
- **No tools for the model.** The LLM receives text and returns text or JSON.
  mAIld decides which MCP calls to make.
- **Similar mail is read-only.** The transient sidebar category merges the
  thread, same-sender mail, a bounded subject-word search, and a bounded body
  search for a few distinctive words, excludes the open message, and may
  include read mail. The body query skips quoted lines and subject words.
  Reuse a thread that is already loaded and stop the broader searches once the
  result limit is full. The category lives only in memory. Its checkboxes and
  **Select similar messages** select the results for a bulk action; the
  category's **Mark all read** uses the normal bulk path, so every message
  keeps its own backup and Thunderbird confirmation. Clicking a similar row
  opens the message even when it is not in the unread list.
- **Failed AI triage stays visible without blocking.** Messages the model did
  not answer for keep their local rule cluster and also appear in the transient
  **AI triage failed** category, grouped locally by repeated sender, shared
  subject words, and Other. The grouping never calls a model and never replaces
  a cluster. A persisted `llm_failed` marker makes the next load retry the AI;
  a manual override is never retried. **Mark all read** uses the normal bulk
  path with one backup and one Thunderbird confirmation per message.
- **Temporary subfolders are a local view, not mailbox folders.** The **Group**
  menu classifies the unread mail already loaded from the selected folder by
  sender and topic, by sender, or by topic (`maild/subfolders.py`). The groups
  live only in memory in `MainWindow._subfolders`, are rebuilt from the fresh
  summaries on reload, and are dropped on a folder change or **Clear temporary
  subfolders**. Never create, rename, move, or delete a Thunderbird folder for
  them, fetch extra mail, or call a model. Only real cluster rows are drop
  targets. **Mark all read** uses the normal bulk path with one backup and one
  Thunderbird confirmation per message.
- **The MCP status probe is read-only.** The three header dots come from
  `maild/mcp_status.py`, which opens a fresh short-timeout MCP session, calls
  `initialize` and `tools/list`, closes it, and reports green, amber (missing
  tools), or red (unreachable) for Thunderbird, CRM, and Outlook calendar. It
  must never reuse or disturb the app's long-lived sessions, read mail, call the
  LLM, or write anything. No token, subject, or address may be logged.
- **The thread parent owns the read expansion.** A conversation is ordered
  locally oldest first; the earliest message is the thread start. The
  **Conversation** list is a read-only view that opens any message in the
  thread, including read replies.
  Marking the thread start read also marks the unread replies, through the
  in-app confirmation and the normal bulk path, so each message keeps its own
  backup and native dialog. A reply, or a message without a loaded
  conversation, marks only itself.
- **The person profile is read-only.** `person_context` may call only
  `search_contacts`, `get_contact`, and `list_activities`. It must never call
  `log_activity` or `update_contact`; CRM writes stay in the CrmWindow flow.
  The inline **CRM** card uses `crm_card_for`, which reads the contact and
  `recent_context` only, and refreshes after a confirmed automatic or manual
  write without reading the mail again.
  The inbox assistant may request `similar` or `crm` through a validated plan
  action, never a tool call. Neither action changes a flag, and an action must
  not be combined with a flag request. Every flag target is filtered against
  the ids of the loaded inbox (`assistant.known_only`), so the assistant can
  never change mail outside the messages mAIld already shows.
- **Appointment detection is local and the card is a preview.** On open,
  `maild/appointment.py` looks for a meeting word, a scheduling phrase, or an
  `.ics`/`text/calendar` attachment and asks whether the mail also names a date
  or an explicit time range. It never calls a model or an MCP server. Detection
  is conservative: the slot must sit in a paragraph that also asks for a
  meeting, a suggestion needs body intent rather than only a subject,
  quoted replies and the signature are ignored, and an unanchored deadline does
  not become the slot. Cancellations, meeting notes/minutes, post-meeting
  thank-yous, and calls for papers stay undetected unless a reschedule phrase
  and a new slot are present; a past slot is history. The agenda prefers an
  explicit agenda/topic block and excludes greetings, filler, quotes, and the
  signature; an empty agenda is better than arbitrary body text. An event
  announcement (a lecture, talk, celebration, or party invitation) is detected
  when a paragraph names a concrete date or time range plus an event word or a
  place phrase, and the mail also invites attendance or says the event takes
  place; it uses **Add to Outlook**, keeps the physical room, and adds the
  event to the user's own calendar with no attendees. Month-name dates,
  12-hour times, and inline venues are parsed locally. The card above the
  message shows the proposed title, time, location, invitees, and agenda;
  **Add to Outlook** appears for a confirmed slot and **Create new
  appointment and send invitation…** for a suggested meeting. A location that
  is empty or names only an online platform is replaced by the configured
  `calendar.online_meeting_url` (`MAILD_CALENDAR_ONLINE_URL`); a physical room
  or an explicit `http(s)` link is kept. Saving first checks the exact slot with
  the read-only `find_free_busy` tool; an overlap raises a conflict before any
  write, and only an explicit **Create anyway** retries with `force=True`. A
  failed availability check blocks the write. Both buttons open the normal
  editable `InviteWindow`; creating still goes through `create_event` and its
  native Allow once / Allow for session / Deny confirmation. Exchange sends the
  invitations; mAIld has no send path.
- **Local tasks are persistent; calendar todos stay gated.** **Create task**
  extracts a title from the cleaned subject, an optional explicit future due
  date, the triage priority, the sender, and a bounded excerpt locally, and
  stores the task in the SQLite `tasks` table. Extraction never calls a model
  and never changes mail. Completing, reopening, or deleting a task changes only
  local state; the tasks table and its `done`/`calendar_created` flags survive a
  restart, and only one open task may exist per message. The **Tasks** window
  opens a task's message only when it is already in the loaded list; it must not
  search the rest of the mailbox. **Add todo** / **Add to calendar** builds an
  all-day `create_event` entry with a `TODO:` title, an exclusive end date, no
  attendees (so no invitation is sent), and a reminder, then still goes through
  the Outlook calendar server's native confirmation. The calendar result is
  remembered on the task (`calendar_created`, `calendar_event_id`). mAIld still
  has no send path.
- **Open loops are read-only; their snooze is local.** **Waiting for** lists
  recent Sent messages whose conversation the user wrote last, after loading and
  checking the newest message of up to 40 conversations. It never changes a
  flag, folder, or server state and never calls a model. **Create task** reads
  the sent message only; **Snooze** and **Hide** store a date in the local
  `waiting_state` table keyed by conversation id. Do not merge Sent mail into
  the inbox or create a Thunderbird folder for the tracker.
- **Briefing, focus mode, and digest are local.** **Daily briefing** is built
  from the loaded summaries, stored triage results, open tasks, and waiting
  items without extra mail, model calls, or writes. **Focus mode** only defers
  the coalesced automatic `_schedule_reload`; explicit **Reload inbox**,
  immediate row updates, backups, and native confirmations still work.
  **Digest** is extractive, keeps the original sentence and sender, skips quoted
  replies and signatures, caps its input and output, and never summarizes with a
  model or stores the result.
- **Mail questions are grounded and consent-gated.** **Ask my mail** answers only
  from `RagIndex.context` chunks inside the escaped `<retrieved_context>` block
  and must raise `ConsentRequired` without session consent. It shows the source
  excerpts and sends no tools. Attachments stay metadata-only; do not imply that
  their content is searched.
- **Fail-closed backups.** Read/unread, answered/unanswered, priority changes,
  and draft-with-mark-answered write a local snapshot first. If backups are
  disabled or the snapshot cannot be written or indexed, abort the change.
- **Additive CRM writes.** Match by exact email, then name. Never create a
  contact automatically and never overwrite a non-empty CRM field. Automatic
  updates on open apply only to non-mailing-list mail from an existing contact,
  skip messages that already have a CRM link, honor `crm.auto_update`, and still
  use the CRM server's native confirmation.
- **Assessment values are local learning samples.** Each message shows urgency
  (1–5), importance (1–5), whether it is addressed to the user, and the CRM
  person importance (0–5). Slider changes append to `mail_signals`; the newest
  sample per message wins. The sender address is stored only as an HMAC-SHA256
  with the per-install `meta.mail_signal_salt`, never in clear text;
  `features_json` keeps bounded local context (`maild/signals.py`) for later
  pattern learning. Defaults derive from `TriageResult.priority`/`cluster` and
  `addressed_directly`.
- **CRM person importance is additive and confirmed.**
  `custom_fields.maild_importance` carries the value and
  `CrmService.set_importance` merges it into the existing custom fields before
  `update_contact`, so the CRM server's native confirmation stays. A malformed
  custom-field value aborts; never replace it with `{}`.
- **Read state is reflected immediately.** A confirmed mark-read removes the
  message from the unread list and from the session-only Recently read undo
  box, whose Undo writes a backup and asks Thunderbird before marking it unread.
  Never add a silent read or undo path, and never persist the Recently read
  list.
- **Directly addressed mail is never a plain FYI.** `clusters.addressed_directly`
  uses `mail.user_email` for an exact **To** match and `mail.user_name` /
  `mail.user_title` for a greeting that starts the line (`Hello Julian`,
  `Dear Professor`, `Dear Mr. Kunkel`); common honorifics are accepted before
  the configured name, and a name that only appears later in the line does not
  count. `fyi` is upgraded to `needs_reply` and a low priority becomes normal.
  `mailing_lists`/`low` marketing branches and manual or learned clusters keep
  precedence. The LLM payload carries `addressed_to_user` and the prompt must
  not return `fyi` for such mail.
- **Colleagues comes from CRM membership.** A sender is a colleague only on an
  exact email or full-name match in the CRM contact directory. Mailing-list mail
  is never a colleague, and specific clusters keep precedence. `Needs
  signature`, `Mailing lists`, and `Göttingen Anträge` are deterministic local
  clusters: signing requests, `List-*`/`Precedence` bulk mail, and University of
  Göttingen Anträge/forms. Every cluster stays visible in the sidebar so it can
  receive a drag-and-drop.
- **Drag-and-drop moves mail and feeds local rules.** An email row is a
  `Gtk.DragSource` and only real cluster rows are `Gtk.DropTarget`s; **All
  unread** and **Similar mail** are views, not targets. Dropping calls the
  normal correction/manual-override path, updates the list immediately, and uses
  the same local feedback as the wrong-category dialog. The dialog applies a
  real cluster as soon as it is selected and has no second confirm click; its
  button only records without moving.
- **Category feedback is local and small.** Wrong-category reports live in the
  local `category_corrections` table with the predicted and chosen cluster, the
  prediction source, an optional note, and a bounded copy of the signal text.
  `maild/learning.py` derives exact-sender and subject-word rules: at least two
  agreeing reports and a 75 % majority, sender rules win, conflicts never
  become a rule, manual overrides stay, and learned mail skips the LLM.
  `triage.learn_from_corrections` disables it; `maild --rules` shows the rules
  and `maild --clear-corrections` removes the feedback. Nothing leaves the
  machine and no model is called.
- **Local triage policy stays private.** `maild/policy.py` reads user-authored
  rules from `~/.config/maild/local_rules.json` (or `triage.local_rules` /
  `MAILD_LOCAL_RULES`), outside the repository. Real addresses, subjects, and
  organization names must never be committed; the example uses `example.org`
  only. The file is optional and written as `0600` in a `0700` directory; a
  malformed file is logged by error type only and ignored. Precedence is manual
  override > local policy > learned rules > CRM/direct-address signals >
  deterministic rules > LLM. A policy `match` is an AND over sender globs,
  domains, subject phrases, `to_me`, `cc_only`, mailing-list headers, and
  attachments; a recipient test fails closed without `mail.user_email`.
  Editing the file reclassifies cached mail on the next load.
  `--suggest-local-rules` is read-only, calls no model, uses only sender
  addresses and cluster names (never subjects or bodies), needs three messages
  and a 75 % majority, and writes an inactive `local_rules.suggested.json` with
  `0600` for review.
- **Mark-read stays responsive.** The row leaves the list immediately and only
  affected widgets are updated; the backup may reuse a cached body (prior flags
  from the live summary) and the full reconcile is coalesced. The backup and
  native Thunderbird confirmation still happen before the flag changes.
- **Cancel stops at a safe point.** The **Cancel** button next to **Run** sets
  `maild/cancel.py`'s token, closes the in-flight MCP or LLM response, and
  workers check it between pages, batches, and bulk messages. A cancelled flag
  change keeps every message it already wrote, including its backup and native
  confirmation, and only skips the next one. The token is re-armed only after
  the last worker of that operation has delivered its result.
- **Mail bodies use only the safe rich-text renderer.** `maild/richtext.py`
  converts HTML and Markdown to escaped Pango markup for the body label; raw
  HTML never goes to a web view. Only absolute `http`/`https` URLs become links,
  the visible link text is always the URL (never the anchor title), and clicks
  go through the system browser. Scripts, styles, forms, iframes, and remote
  images are dropped, and size and depth are capped. CRM values, metadata, model
  output, and all other untrusted text stay plain GTK text. Escape closing tags
  in prompts.
- **Local state.** The SQLite file is `0600` in a `0700` directory; backup files
  are `0600`. Never commit `mAIld/secrets/saia.json`.
- **MCP is loopback HTTP only.** mAIld reaches Thunderbird, CRM, and calendar
  through `http://`/`https://` URLs on `127.0.0.1`, `::1`, or `localhost`. It
  has no stdio transport; `McpServerConfig.validate` and `McpClient` reject a
  remote host and a non-HTTP URL, so a command-like `stdio://` value cannot
  start a process.
- **No secrets in logs.** Never log keys, tokens, message bodies, subjects, or
  addresses. The logger writes to stderr only.
- **One GTK thread.** MCP and LLM work runs in `maild/ui/worker.py`; only
  `GLib.idle_add` callbacks touch widgets.
- **Keep the AI disclosure and Data privacy statement.** The main window must
  state that the user is working with an AI assistant and offer the full
  privacy text.
- Tests use `unittest`, fake MCP clients, and a fake LLM; they must not need a
  display, PyGObject, Thunderbird, a real CRM, or network access. The UI import
  test stubs `gi` and is not a real GTK test.
- There is no Windows or macOS package because the app needs GTK4/libadwaita and
  the Linux-first native dialogs. Document that instead of silently skipping a
  Windows build. The MCP servers keep their own Windows packages.

## Linux packaging

Every Linux-packaged tool has its own subfolder under `build/linux/<tool>/`.
`build/linux/Makefile` builds every package the host supports;
`make -C build/linux` runs the `chromium` target.

`build/linux/chromium-mcp/` validates and packages the Chromium extension:

- `make -C build/linux/chromium-mcp` creates
  `build/linux/chromium-mcp/out/chromium-mcp-extension.zip` with `manifest.json`
  at the root, suitable for the Chrome Web Store or unpacked installation.
- `make -C build/linux/chromium-mcp crx` uses Chrome/Chromium to create a signed
  CRX. The generated key lives in `build/linux/chromium-mcp/.keys/` and must
  stay private and be reused for updates.
- `build/linux/chromium-mcp/out/` and `.keys/` are ignored by git. Never commit
  a `.pem` key.
- `CHROME`, `CHROME_FLAGS`, and `KEY` override the auto-detected browser, launch
  flags, and signing key.
- The relay itself needs no Linux build; run it with `npm run mcp:chromium`.

## Windows packaging

Every packaged tool has its own subfolder under `build/windows/<tool>/`. New
tools must provide a Windows build that can be produced on Linux; see
[Adding a tool or example](#adding-a-tool-or-example). `build/windows/Makefile`
builds every package the current host supports; `make -C build/windows` runs the
`browser` and `thunderbird` cross-builds and skips `local-folder` outside
Windows.

The local folder MCP server can be built as a standalone Windows executable and
an Inno Setup installer.

- Build files live in `build/windows/local-folder-mcp/`.
- `npm run build:windows` bundles the server with esbuild and creates a Node SEA
  executable. Run it on Windows; it copies the running `node.exe`, so it cannot
  cross-build a Windows executable from Linux or macOS.
- The SEA bundle sets `MCP_SEA=1` through an esbuild banner. The bottom of
  `server.mjs` calls `main()` when that variable is set. Do not remove this guard
  or the bundle will fail to start.
- `build/windows/local-folder-mcp/installer.iss` creates a per-user installer
  in `%LOCALAPPDATA%` and a Start Menu shortcut that runs `--http`. Keep it
  `PrivilegesRequired=lowest`; there is no machine-wide install.
- `esbuild` and `postject` are build-only dev dependencies. The emitted
  executable has no runtime dependencies; Windows PowerShell provides the native
  dialogs.
- `.github/workflows/build-windows-installer.yml` builds the tests, executable,
  and installer on `windows-latest` and uploads the artifacts. Run it with
  `workflow_dispatch`.
- Do not commit `node_modules/` or `build/windows/local-folder-mcp/out/`.
- The executable and installer are unsigned by default. Sign them with an
  organization certificate before broad distribution to avoid SmartScreen.
- Keep `build/windows/local-folder-mcp/installer-readme.txt` in sync with the
  actual endpoint output and access model.

The browser MCP server has a separate Linux cross-build under
`build/windows/browser-mcp/`:

- `build-installer.sh` downloads matching Linux and Windows Node.js runtimes,
  verifies their checksums, bundles `server.mjs` plus `puppeteer-core` with
  esbuild, creates the SEA blob with the matching Linux Node.js binary, injects
  it into the Windows `node.exe` with `postject`, and compiles the NSIS
  installer with `makensis`.
- The esbuild banner sets `MCP_SEA=1`. Keep the
  `if (process.env.MCP_SEA === "1") main();` guard at the bottom of
  `tools/browser-mcp/server.mjs`.
- `npm run build:browser:windows` runs the script. `ZIP_ONLY=1` skips NSIS and
  builds only the portable ZIP; `SKIP_TESTS=1` skips the pre-build tests.
- Outputs are `browser-mcp.exe`, `browser-mcp-setup.exe`,
  `browser-mcp-windows.zip`, and `SHA256SUMS.txt` in
  `build/windows/browser-mcp/out/`. Do not commit `out/` or `.cache/`.
- `makensis` (NSIS) is required for the installer. The artifacts are unsigned,
  and Chrome/Chromium/Edge is not bundled; the target machine must provide it.
- Keep `build/windows/browser-mcp/installer.nsi` and `installer-readme.txt` in
  sync with the endpoint, authentication, and browser requirements.

The Thunderbird MCP server has a Linux cross-build under
`build/windows/thunderbird-mcp/`:

- `build-installer.sh` builds the TypeScript server, downloads matching Linux
  and Windows Node.js runtimes, bundles `dist/index.js` with esbuild, creates the
  SEA blob with the Linux binary, injects it into the Windows `node.exe` with
  `postject`, packages the extension as an XPI and unpacked folder, and compiles
  the NSIS installer with `makensis`.
- The installer adds a launcher that generates a random Bearer token on first
  run and stores it in `token.txt`; do not replace it with a shared default
  password.
- Windows profile detection must include `%APPDATA%\Thunderbird`. Keep
  `profileBaseDirs()` in `tools/thunderbird-mcp/src/profile.ts` platform-aware.
- Windows uses the file bridge; the optional Unix socket transport is
  Linux/macOS-only. Do not make the file bridge require Unix sockets.
- `npm run build:thunderbird:windows` runs the script. `ZIP_ONLY=1` skips NSIS;
  `SKIP_TESTS=1` skips the pre-build tests.
- Outputs are `thunderbird-mcp.exe`, `thunderbird-mcp-setup.exe`,
  `thunderbird-mcp-extension.xpi`, `thunderbird-mcp-windows.zip`, and
  `SHA256SUMS.txt` in `build/windows/thunderbird-mcp/out/`. Do not commit
  `out/` or `.cache/`.
- The extension is privileged and must be loaded or installed in Thunderbird;
  the installer does not silently modify the Thunderbird profile.
- Keep `build/windows/thunderbird-mcp/installer.nsi` and `installer-readme.txt`
  in sync with the server options, profile detection, and extension steps.

The Outlook EWS calendar MCP server has a Linux cross-build under
`build/windows/outlook-calendar-mcp/`:

- `build-installer.sh` downloads matching Linux and Windows Node.js runtimes,
  bundles `server.mjs` plus `fast-xml-parser` with esbuild, creates the SEA blob
  with the Linux binary, injects it into the Windows `node.exe` with
  `postject`, and compiles the NSIS installer with `makensis`.
- The esbuild banner sets `MCP_SEA=1`. Keep the
  `if (process.env.MCP_SEA === "1") main();` guard at the bottom of
  `tools/outlook-calendar-mcp/server.mjs`.
- `npm run build:outlook-calendar:windows` runs the script. `ZIP_ONLY=1` skips
  NSIS; `SKIP_TESTS=1` skips the pre-build tests.
- Outputs are `outlook-calendar-mcp.exe`, `outlook-calendar-mcp-setup.exe`,
  `outlook-calendar-mcp-windows.zip`, `outlook-calendar.json.example`, and
  `SHA256SUMS.txt` in `build/windows/outlook-calendar-mcp/out/`. Do not commit
  `out/` or `.cache/`.
- The installer does not create a real `outlook-calendar.json`; the user must
  copy the example and enter the EWS URL and credentials.
- Keep `build/windows/outlook-calendar-mcp/installer.nsi` and
  `installer-readme.txt` in sync with the EWS config, tools, and confirmation
  model.

The Chromium MCP relay has a Linux cross-build under
`build/windows/chromium-mcp/`:

- `build-installer.sh` downloads matching Linux and Windows Node.js runtimes,
  bundles `relay.mjs` plus `ws` with esbuild, creates the SEA blob with the
  Linux binary, injects it into the Windows `node.exe` with `postject`, copies
  the unpacked extension, and compiles the NSIS installer with `makensis`.
- The esbuild banner sets `MCP_SEA=1`. Keep the
  `if (process.env.MCP_SEA === "1") main();` guard at the bottom of
  `tools/chromium-mcp/relay.mjs`.
- `npm run build:chromium:windows` runs the script. `ZIP_ONLY=1` skips NSIS;
  `SKIP_TESTS=1` skips the pre-build tests.
- Outputs are `chromium-mcp.exe`, `chromium-mcp-setup.exe`,
  `chromium-mcp-windows.zip`, and `SHA256SUMS.txt` in
  `build/windows/chromium-mcp/out/`. Do not commit `out/` or `.cache/`.
- The extension is loaded unpacked from the installed `extension/` folder; the
  installer does not silently modify the browser profile.
- Keep `build/windows/chromium-mcp/installer.nsi` and `installer-readme.txt` in
  sync with the relay options, confirmation model, and extension setup.

The CalDAV calendar MCP server has a Linux cross-build under
`build/windows/calendar-mcp/`:

- `build-installer.sh` downloads matching Linux and Windows Node.js runtimes,
  bundles `server.mjs` plus `fast-xml-parser` and `ical.js` with esbuild, creates
  the SEA blob with the Linux binary, injects it into the Windows `node.exe`
  with `postject`, and compiles the NSIS installer with `makensis`.
- The esbuild banner sets `MCP_SEA=1`. Keep the
  `if (process.env.MCP_SEA === "1") main();` guard at the bottom of
  `tools/calendar-mcp/server.mjs`.
- `npm run build:calendar:windows` runs the script. `ZIP_ONLY=1` skips NSIS;
  `SKIP_TESTS=1` skips the pre-build tests.
- Outputs are `calendar-mcp.exe`, `calendar-mcp-setup.exe`,
  `calendar-mcp-windows.zip`, `calendar.json.example`, and `SHA256SUMS.txt` in
  `build/windows/calendar-mcp/out/`. Do not commit `out/` or `.cache/`.
- The installer does not create a real `calendar.json`; the user must copy the
  example and enter the CalDAV app password.
- Keep `build/windows/calendar-mcp/installer.nsi` and `installer-readme.txt` in
  sync with the calendar config, tools, and confirmation model.

## Adding a tool or example

Every new tool or example must be documented. A feature is not complete until:

1. Reusable code lives in `src/` or `tools/`, examples live in `examples/<name>/`.
2. The README (or a local README) explains purpose, configuration, and how to
   run it.
3. Logic has at least one test in `tests/` using `node:test` (or `unittest`
   for `mAIld/`).
4. Example configuration contains no secrets.
5. `npm test` passes, and `cd mAIld && make test` passes when `mAIld/` changed.
6. The example has been started with `npm run dev` / `npm run proxy` and
   exercised, not just compiled.
7. `AGENTS.md` is updated only with constraints verified in the code.
8. A new tool also includes a Windows installer that can be built on Linux,
   under `build/windows/<tool>/`, following `build/windows/browser-mcp/`. The
   cross-build downloads matching Linux and Windows Node.js runtimes, bundles
   the server with esbuild, creates a Node SEA executable with `postject`, and
   compiles an NSIS installer with `makensis`. It produces the `.exe`, the
   installer, a portable ZIP, and `SHA256SUMS.txt`. Add an npm script, document
   prerequisites and artifacts, and keep the installer readme in sync. If a tool
   cannot be packaged this way, document why in its README and in `AGENTS.md`
   instead of silently skipping it.

Do not add a dependency when a built-in browser or Node API is sufficient.

## Public API and conventions

Keep these names stable unless a breaking change is intentional:

- `ChatAIClient`, `ChatAIError`, `completionsUrl`, `modelsUrl`
- `ChatAIWidget`, the `chat-ai-widget` custom element
- Widget configuration keys: `endpoint`, `model`, `systemPrompt`,
  `temperature`, `topP`, `maxTokens`, `token`, `serviceName`, `title`,
  `aiDisclosure`, `privacyLinkLabel`, `privacyDetails`, `aiIconAlt`,
  `welcome`, `placeholder`, `height`, `popup`, `dock`, `dockCollapsible`,
  `dockResizable`
- String attributes use kebab-case (`system-prompt`, `service-name`).
  Sampling values (`temperature`, `topP`, `maxTokens`) are for direct mode; the
  included proxy pins them from `back.json`.

Code style:

- Vanilla ES modules, `type: "module"`.
- No build step and no framework.
- Browser code must not use Node built-ins.
- Node code uses `node:` imports.
- Prefer `textContent` over HTML injection.
- Keep the client and widget usable without the example proxy.

## Commands

```bash
npm test            # node:test suite
npm run dev         # static server on :8080, redirects / to the example
npm run proxy       # proxy on :8081, reads secrets/back.json
npm run mcp:folder       # local folder MCP server over HTTP (prints endpoint)
npm run mcp:folder:stdio # local folder MCP server over stdio
npm run mcp:browser       # headless browser MCP server over HTTP (prints endpoint)
npm run mcp:browser:stdio # headless browser MCP server over stdio
npm run mcp:chromium      # Chromium control relay over HTTP (prints endpoint)
npm run mcp:chromium:stdio # Chromium control relay over stdio
npm run mcp:calendar      # CalDAV calendar MCP server over HTTP (prints endpoint)
npm run mcp:calendar:stdio # CalDAV calendar MCP server over stdio
npm run mcp:outlook-calendar      # Outlook/Exchange EWS calendar MCP server over HTTP
npm run mcp:outlook-calendar:stdio # Outlook/Exchange EWS calendar MCP server over stdio
npm run mcp:thunderbird   # Thunderbird MCP server over HTTP (default :8765)
npm run mcp:thunderbird:stdio # Thunderbird MCP server over stdio
cd mAIld && make test    # mAIld unittest suite (fake MCP + fake LLM)
cd mAIld && python3 -m maild --check # resolved mAIld configuration
npm run build:browser:windows # Windows exe + NSIS installer from Linux
npm run build:thunderbird:windows # Windows exe + installer + extension XPI from Linux
npm run build:chromium:windows # Chromium relay exe + installer + extension from Linux
npm run build:calendar:windows # CalDAV calendar exe + installer from Linux
npm run build:outlook-calendar:windows # Outlook EWS calendar exe + installer from Linux
make -C build/windows             # build every Windows package this host supports
make -C build/linux               # Chromium extension ZIP (add crx target for CRX)
```

Environment overrides:

- `CHAT_AI_TOOLS_CONFIRMATION` — `1` or `true` adds the optional per-action
  native dialogs to the local MCP servers. Each new application connection is
  confirmed once per session regardless; `--ask-confirmation` enables the same
  optional mode per server.
- `PORT` — port for the static server or proxy.
- `HOST` — loopback bind address. Only `127.0.0.1` and `::1` are accepted.
- `MCP_FOLDER_HTTP_PORT` — local folder MCP HTTP port (default `3921`).
- `MCP_FOLDER_CORS_ORIGIN` — comma-separated local origins for the MCP HTTP
  mode; defaults to localhost/127.0.0.1.
- `MCP_BROWSER_HTTP_PORT` — browser MCP HTTP port (default `3922`).
- `MCP_BROWSER_CORS_ORIGIN` — comma-separated local origins for the browser MCP
  HTTP mode; defaults to localhost/127.0.0.1.
- `MCP_BROWSER_TOKEN` — Bearer token required on `/mcp` when set (default: no
  authentication).
- `MCP_BROWSER_SESSION_IDLE_MS` — idle session timeout (default `1800000`; `0`
  disables expiry).
- `MCP_BROWSER_MAX_SESSIONS` — maximum concurrent sessions (default `20`).
- `BROWSER_MCP_CHROME_PATH` — Chrome/Chromium/Edge executable to drive.
- `BROWSER_MCP_HUMANIZE` — `0` disables human-like UA, locale, and input timing.
- `BROWSER_MCP_USER_AGENT` — override the generated Chrome user agent.
- `BROWSER_MCP_LOCALE` — override locale for `navigator.language` and `Accept-Language`.
- `BROWSER_MCP_TIMEZONE` — override the IANA timezone.
- `BROWSER_MCP_ALLOWED_HOSTS` — optional comma-separated host allowlist.
- `BROWSER_MCP_USER_DATA_DIR` — persistent browser profile (sensitive).
- `BROWSER_MCP_NO_SANDBOX` — `1` forces `--no-sandbox`; avoid unless required.
- `MCP_CHROMIUM_HTTP_PORT` — Chromium relay HTTP/WebSocket port (default `8766`).
- `MCP_CHROMIUM_EXTENSION_PORT` — WebSocket-only port in stdio mode (default `8766`).
- `MCP_CHROMIUM_CORS_ORIGIN` — comma-separated local origins for the relay HTTP
  mode; defaults to localhost/127.0.0.1.
- `MCP_CHROMIUM_TOKEN` — Bearer token required on `/mcp` when set (default: no
  authentication).
- `MCP_CHROMIUM_EXTENSION_TOKEN` — token required in the extension hello message
  when set.
- `MCP_CHROMIUM_COMMAND_TIMEOUT_MS` — browser command timeout (default `180000`).
- `MCP_CHROMIUM_SUPPRESS_CONSENT` — `1` skips consent only for assistant-opened tabs.
- `MCP_CHROMIUM_OBSERVE` — `1` enables the visible cursor and slow actions.
- `MCP_CHROMIUM_OBSERVE_DELAY_MS` — delay between observed actions (default `900`).
- `CALENDAR_MCP_HTTP_PORT` — calendar MCP HTTP port (default `8767`).
- `CALENDAR_MCP_CORS_ORIGIN` — comma-separated local origins for the calendar
  MCP HTTP mode; defaults to localhost/127.0.0.1.
- `CALENDAR_MCP_TOKEN` — Bearer token required on `/mcp` when set (default: no
  authentication).
- `CALENDAR_CONFIG` — path to the CalDAV config (default
  `./secrets/calendar.json`).
- `OUTLOOK_CALENDAR_CONFIG` — path to the EWS config (default
  `./secrets/outlook-calendar.json`).
- `OUTLOOK_CALENDAR_HTTP_PORT` — Outlook EWS calendar MCP HTTP port (default
  `8768`).
- `OUTLOOK_CALENDAR_TOKEN` — Bearer token required on `/mcp` when set (default:
  no authentication).
- `OUTLOOK_CALENDAR_CORS_ORIGIN` — comma-separated local origins for the EWS
  calendar MCP HTTP mode.
- `CALENDAR_MCP_DIALOG_TIMEOUT_MS` — native confirmation timeout (default
  `300000`).
- `CORS_ORIGIN` — comma-separated allowed origins; defaults to localhost and
  127.0.0.1 origins.
- `CONFIG_LOCATION` — path to the proxy config (default `secrets/back.json`).

## Definition of done

- [ ] `npm test` passes.
- [ ] The example page loads through `npm run dev`.
- [ ] The proxy answers `/models` and `/chat/completions`.
- [ ] The AI disclosure is visible in the widget.
- [ ] The Data privacy link is next to the EU badge and opens the full statement
      in the dialog.
- [ ] The popup example opens and minimizes from the launcher icon and keeps its
      messages while minimized.
- [ ] The docked example keeps the panel in the page layout at the bottom, with
      no launcher and no fixed overlay, and keeps the AI disclosure, EU badge,
      and Data privacy link visible.
- [ ] The official EU fully AI-generated badge is next to the assistant title,
      visible, and has alt text.
- [ ] The backend model, system prompt, sampling values, and limits from
      `secrets/back.json` override the client request.
- [ ] Every local MCP server confirms each new application connection once per
      session and refuses it on deny; after approval the client can use the
      server's tools. Per-action dialogs stay optional.
- [ ] The local folder MCP server remains read-only, grants folders through the
      shared connection boundary, and either uses stdio or binds its HTTP mode to
      `127.0.0.1` only.
- [ ] The browser MCP server accepts only http(s) navigation, confirms each new
      application connection, and either uses stdio or binds its HTTP mode to
      `127.0.0.1` only.
- [ ] The browser MCP HTTP endpoint requires `Authorization: Bearer` when
      `MCP_BROWSER_TOKEN` is set, and works without a token by default.
- [ ] The Chromium extension confirms each new application connection, grants
      tab access for the session after approval, and can still enable Allow once
      / Allow for session / Deny per tab with `--ask-confirmation`.
- [ ] Chromium WebSocket upgrades require a `chrome-extension://` origin (or the
      configured extension token), and only http(s) tabs can be controlled.
- [ ] With confirmation enabled, `--suppress-consent` skips confirmation only for
      assistant-created tabs; existing tabs still ask. Observer mode uses a
      visible in-page cursor and never claims trusted OS input.
- [ ] `browser_fill_form` fills supported fields with one tab approval and
      rejects file inputs.
- [ ] The calendar MCP server confirms each new application connection, allows
      meetings for the session after approval, and never logs CalDAV credentials.
      The Allow once / Allow for session / Deny dialog remains available as an
      optional stricter mode.
- [ ] The Outlook EWS calendar MCP server follows the same connection boundary,
      refuses non-loopback binds, and never logs or returns EWS credentials or
      raw XML.
- [ ] HTTP mode prints the endpoint in the documented form.
- [ ] The proxy and development server bind to loopback only.
- [ ] Client `system`/`developer` messages and tool fields are dropped by the
      proxy.
- [ ] The proxy returns `401` when a configured bearer token is missing, `429`
      after the configured rate limit, `413` for oversized bodies, and `504` for
      an upstream timeout; `/health` and `OPTIONS` stay unauthenticated.
- [ ] Assistant Markdown keeps raw HTML as text, rejects non-http(s) links, and
      is rendered without `innerHTML`.
- [ ] The dock can collapse and resize with the keyboard, keeps the AI
      disclosure visible while collapsed, and persists only in `sessionStorage`.
- [ ] No secret is present in tracked files.
- [ ] `mAIld` tests pass with `cd mAIld && make test`, and no AI consent is
      persisted across launches.
- [ ] Every `mAIld` flag change writes a backup first or aborts.
- [ ] `mAIld` local triage rules live outside the repository, are optional and
      `0600`, never log their contents, and reclassify cached mail after an
      edit; `--suggest-local-rules` is read-only and copies no subject or body.
- [ ] `mAIld` temporary subfolders stay in memory, create no Thunderbird folder,
      call no model, and mark read through the normal bulk path.
- [ ] `mAIld` shows green/amber/red MCP server dots, and the status probe uses a
      fresh read-only session without touching mail, the LLM, or the app's
      long-lived sessions.
- [ ] `mAIld` Cancel stops a running operation at the next safe point, keeps
      every backup and confirmed write that already ran, and is insensitive
      when nothing is pending.
- [ ] `mAIld` detects a local appointment without a model call, shows the card
      with the proposed title, time, location, invitees, and agenda, and offers
      **Add to Outlook** plus **Create new appointment and send invitation…**
      without writing anything until the calendar server confirms.
- [ ] `mAIld` offers **Add to Outlook** for an event announcement (for example
      a lecture invitation with `December 15, 2026`, `5:00 p.m.`, and an inline
      venue), parses those dates, times, and venues locally, and adds the event
      without inviting the announcement's recipients.
- [ ] `mAIld` checks the exact invite slot with `find_free_busy` before
      `create_event`, blocks on a conflict until **Create anyway**, blocks a
      failed check, and fills an empty or online-only location from
      `calendar.online_meeting_url` while keeping a physical room or explicit
      meeting URL.
- [ ] `mAIld` assistant flag changes touch only ids of the loaded inbox, and a
      misspelled or unsupported action cannot become a flag change.
- [ ] `mAIld` tasks survive a restart, completing or deleting one changes no
      mail, and an all-day calendar todo invites nobody and is written only
      after the Outlook calendar server's native confirmation.
- [ ] `mAIld` **Waiting for** loads recent Sent mail read-only, closes a loop
      when someone replies, and keeps **Snooze**/**Hide** in the local
      `waiting_state` table only.
- [ ] `mAIld` **Daily briefing** uses no extra fetch, model call, or write, and
      **Focus mode** defers only the automatic reload while **Reload inbox**
      still works.
- [ ] `mAIld` **Digest** is extractive, keeps the original sentence and sender,
      and calls no model; **Ask my mail** requires consent, sends only retrieved
      excerpts, and keeps the sources visible.
- [ ] Every new local tool has a Linux-buildable Windows installer under
      `build/windows/<tool>/`, or a documented reason why it cannot be packaged.
- [ ] New Windows builds are wired into `build/windows/Makefile`.
- [ ] The Chromium extension can be packaged on Linux with
      `make -C build/linux` (ZIP) and `make -C build/linux crx`.
- [ ] New configuration and usage are documented in `README.md`.
- [ ] Model output is written with `textContent`, never injected as HTML.
- [ ] The change still works without the local proxy (for example against an
      existing Chat AI back service or a direct endpoint).

## Maintaining this file

Add rules only after verifying them in the repository. Keep this file to facts
and requirements, not task logs, plans, or status updates. If a rule becomes
wrong, fix it instead of working around it.
