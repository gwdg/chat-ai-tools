# Chrome Web Store item — fields to enter

Copy/paste sheet for the Chrome Web Store Developer Dashboard item for
**Chat AI Browser Control (MCP)**, version 0.96.

Package to upload: `dist/chromium-mcp-extension.zip` (built with
`npm run build:store`). The dev/preview build keeps the fixed unpacked id and
local origins; the store build has no `key` and allows the Chat AI origins plus
localhost for development tests.

## Store listing

**Name (max. 45 characters):**
```
Chat AI Browser Control
```

**Summary (max. 132 characters):**
```
Lets Chat AI read and control tabs in your browser after you approve each action and tab. No local helper needed.
```

**Description:**
```
Chat AI Browser Control connects the Chat AI web application (and, optionally,
a local MCP client) to your Chromium browser so the assistant can work with the
pages you already have open.

Features:
• Open, read and navigate pages, click, type and fill forms, scroll and wait
  for content, take screenshots (viewport, element or full page), extract clean
  Markdown, tables, links and images, hover, drag and drop, upload files to file
  inputs, and use the clipboard.
• Manage tabs and windows, read console/network information and an
  accessibility outline, and (when you allow it) search bookmarks and history,
  list downloads and restore recently closed tabs.
• Chat AI asks for your permission per action and per page category: existing
  pages ask first by default, pages opened by the assistant are allowed by
  default. Every action can be set to Ask first, Allow or Never, and blocked or
  always-ask site rules can be configured.
• Optional strict mode asks in the extension window for every tab access,
  regardless of Chat AI's settings.
• Works directly with Chat AI on https://chat-ai.academiccloud.de (and local
  development origins) without a local relay or helper process. An optional
  local MCP relay remains available for other MCP clients.

No account is created by the extension, no analytics are collected and no
page data is sent to a developer server. Page content is only returned to the
Chat AI page or MCP client that the user is using; Chat AI then processes it
according to its own privacy policy.
```

**Category:** Productivity (primary); optionally Communication / Developer tools
as secondary if the dashboard offers it.

**Language:** English (add German listing if desired — draft below).

**Visibility:** Public

**Website / Support URL:** `https://chat-ai.academiccloud.de/`

**Privacy policy URL:** `<PUBLIC_URL_TO_PRIVACY.md>` (host `PRIVACY.md` publicly;
replace the placeholder `<maintainer contact / imprint URL>` inside it first)

**Developer / publisher contact:** GWDG / `<imprint or support email>`

## German listing (optional, if you add Deutsch)

**Name:**
```
Chat AI Browser Control
```

**Summary:**
```
Erlaubt Chat AI, Tabs im Browser zu lesen und zu steuern, nachdem Sie jede Aktion und jeden Tab freigegeben haben. Kein lokaler Helfer nötig.
```

**Beschreibung (Kurzfassung für das deutsche Listing):**
```
Chat AI Browser Control verbindet die Chat-AI-Webanwendung (und optional einen
lokalen MCP-Client) mit Ihrem Chromium-Browser, damit der Assistent mit den
geöffneten Seiten arbeiten kann.

Der Assistent kann Seiten öffnen, lesen und bedienen, Formulare ausfüllen,
Screenshots (Ansicht, Element oder ganze Seite) aufnehmen, Inhalte als
Markdown/Tabellen/Links/Bilder extrahieren, schweben, ziehen, Dateien in
Dateifelder hochladen und die Zwischenablage nutzen. Dazu kommen Tab- und
Fensterverwaltung, Konsolen-/Netzwerkdaten, eine Accessibility-Übersicht sowie
mit Freigabe Lesezeichen, Verlauf, Downloads und zuletzt geschlossene Tabs.

Chat AI fragt pro Aktion und Seitenkategorie um Erlaubnis: bestehende Seiten
fragen standardmäßig zuerst, vom Assistenten geöffnete Seiten sind erlaubt.
Jede Aktion kann auf „Zuerst fragen“, „Erlauben“ oder „Nie“ gestellt werden;
gesperrte Websites und „Immer fragen“-Regeln sind konfigurierbar. Der optionale
strenge Modus der Erweiterung fragt für jeden Tab im Fenster der Erweiterung.

Die Erweiterung arbeitet direkt mit Chat AI auf https://chat-ai.academiccloud.de
(auch lokale Entwicklungs-Origins) ohne lokalen Relay. Es werden keine Konten
angelegt, keine Analysedaten gesammelt und keine Seitendaten an einen
Entwickler-Server gesendet.
```

## Privacy practices / data-use form

Answer in the dashboard's **Privacy practices** tab:

- **Single purpose:**
```
This extension gives the Chat AI web application (and, optionally, a local MCP
client) browser tools — opening, reading, navigating and interacting with tabs,
plus explicitly permitted browser-data and clipboard actions — with configurable
per-action and per-page-category user consent.
```

- **Does the extension collect user data?** **No.**
  - The extension has no developer-operated server, no analytics, no telemetry
    and no advertising.
  - It does not store, sell or transmit page content, browsing data, bookmarks,
    history, downloads or clipboard contents to the developer or any third
    party. Those APIs are only read/used locally when the user calls the
    corresponding tool and the configured permissions/site rules allow it, and
    the result is returned to the calling page (Chat AI) or local MCP client.
  - Page content that Chat AI requests is processed locally in the browser and
    returned to the Chat AI page the user is already using; any further
    processing (for example sending it to the configured language model) is
    governed by Chat AI's own privacy policy, not by this extension.
  - Only extension settings (optional relay address/token, strict mode) and
    in-memory session data (grants, last 100 audit-log entries) are stored
    locally in `chrome.storage`; they are not collected by the developer and
    session data is cleared with the browser session.

- **Privacy policy URL:** the public URL of `PRIVACY.md` (see above).

- **Remote code:** No. All JavaScript, HTML and CSS are bundled in the package;
  no remote scripts, eval-driven downloads or remotely hosted code.

## Permission justifications

Enter one justification per requested permission in the dashboard:

| Permission | Justification to paste |
| --- | --- |
| `tabs` | Enumerate tabs, read approved tab title/URL, open, activate, pin, mute, duplicate, move and close approved tabs; needed for browser tab tools. |
| `scripting` | Inject the tools that read and interact with page content on tabs the user has approved (snapshot, click, type, extract, screenshot, etc.). |
| `storage` | Store extension options (optional relay address/token, strict mode) and in-memory session grants/audit log; cleared with the browser session for session data. |
| `alarms` | Reconnect the optional local relay after the event page/service worker wakes. |
| `bookmarks` | List, search and add bookmarks only when the user calls the bookmarks tool and its permission/site rules allow it. |
| `history` | Search browsing history only when the user calls the history tool and its permission allows it. |
| `downloads` | List recent downloads with filename, URL, state and size when the user calls the downloads tool and permits it. |
| `sessions` | List/restore recently closed tabs and windows when the user calls that tool; Chrome-only. |
| `clipboardRead` | Read clipboard text only when the user calls the clipboard read action on an approved tab. |
| `clipboardWrite` | Write clipboard text only when the user calls the clipboard write action on an approved tab. |
| Host permissions (`http://*/*`, `https://*/*`) | The extension is a browser-control tool for arbitrary pages the user chooses to approve; it accesses a tab only after the configured permission/confirmation (or strict mode) allows that tab. Chrome-internal pages, `file:` URLs and other non-http(s) pages are refused. |
| `externally_connectable` (not a permission prompt) | Only the listed Chat AI origins (`https://chat-ai.academiccloud.de/*`, `https://*.chat-ai.academiccloud.de/*`, and localhost/127.0.0.1 for development tests) may message the extension; every other website is rejected by Chrome and re-checked in the service worker. |

## Assets

- **Store icon:** upload `extension/icons/icon128.png` (Chat AI logo, 128×128).
- **Small promo tile (440×280):** optional; use the Chat AI logo on a light background.
- **Screenshots (1280×800 or 640×400, at least one):**
  1. Chat AI chat with GWDG Tools showing the “Browser extensions” toggle.
  2. The sidebar “Browser extension” block and the details dialog with the two permission columns (Existing pages / Self-created pages) and site rules.
  3. The extension confirmation window on a sample page (if strict mode or existing-page ask).
  4. The toolbar popup showing connected status and recent actions/audit log.
  5. Chat AI using `browser_extract` or a screenshot on a page.

## Before pressing “Submit for review”

- [ ] Build the package: `cd tools/chromium-mcp && npm test && npm run build:store`
- [ ] Upload `dist/chromium-mcp-extension.zip`
- [ ] Check `dist/store/manifest.json`: no `key`, version 0.96,
      `externally_connectable` contains the production origins + localhost.
- [ ] Fill listing text, category, screenshots, privacy policy URL and every
      permission justification.
- [ ] Complete the data-use form and confirm “No remote code”.
- [ ] After approval copy the store extension id into `secrets/front.json` and
      any deployment's `secrets/front-local-conf.json` as
      `"chromiumMcpExtensionId"`, then rebuild/restart Chat AI.
- [ ] Optional enterprise: force-install the same store item with
      `ExtensionInstallForcelist`:
      `<store-extension-id>;https://clients2.google.com/service/update2/crx`
      (see `enterprise/README.md`).
