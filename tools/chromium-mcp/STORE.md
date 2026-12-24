# Publishing the Chromium extension

The extension ships in two ways from the same package:

- **Chrome Web Store (public):** users install it from the store; Chat AI talks
  to it directly through `externally_connectable` (no relay).
- **Enterprise force-install:** the Chrome policy points at the same Web Store
  item, so the extension id and updates are identical in both channels.

## Build the store package

```bash
cd tools/chromium-mcp
npm run build:store
# -> dist/store/                      staged files
# -> dist/chromium-mcp-extension.zip  upload this file
```

`npm run build:store` removes the development `key` from `manifest.json` (the
store assigns the published id) and restricts `externally_connectable` to the
production origins:

```
https://chat-ai.academiccloud.de/*
https://*.chat-ai.academiccloud.de/*
http://localhost/*
http://127.0.0.1/*
```

The localhost origins are kept for development/testing instances (Chrome match
patterns ignore ports).

For another deployment host, pass its origins as match patterns:

```bash
CHROMIUM_MCP_ALLOWED_ORIGINS="https://chat.example.org/*" npm run build:store
```

The origins in this list are the only web pages that may call the extension.
Do not add `<all_urls>` or unrelated sites.

> Developer builds keep the fixed public `key` of the development manifest, so
> `chrome://extensions` shows the stable id
> `bknpgnjodjmejhlbenhmppbhkbfcglfo` for unpacked installs. It is useful in
> `secrets/front.json` (`chromiumMcpExtensionId`) while testing locally. After
> the first store upload, put the store's extension id there instead and rebuild
> Chat AI.

## After publishing

1. Copy the extension id from the Chrome Web Store developer dashboard (or the
   store URL) into `secrets/front.json`:
   ```json
   "chromiumMcpExtensionId": "<32-character-id>"
   ```
2. Rebuild (or restart the dev server for) Chat AI. The MCP add dialog then
   offers **Add browser extension** when the extension is installed and allows
   the current page.
3. The user switches on "Use browser extension" in Chat preferences once; the
   sidebar block and the "Browser extensions" toggle in GWDG Tools then let
   them configure per-action permissions and self-created pages. By default the
   extension follows Chat AI's settings; strict mode in the extension options
   asks for every tab in the extension window instead.

## Store listing

**Name:** Chat AI Browser Control  
**Summary:** Lets Chat AI read and control tabs in your browser after you
approve each tab. Requires no local helper.

**Single purpose:** This extension gives the Chat AI web application (and,
optionally, a local MCP client) browser tools — opening, reading, navigating and
interacting with tabs — with explicit per-tab user consent.

**Permissions justification:**

- `tabs`: enumerate tabs and read the active tab's URL/title only for tabs the
  user approved; open, activate and close approved tabs.
- `scripting`: inject the scripts that read and interact with page content on
  approved tabs.
- `storage`: remember the optional relay URL/token and the strict-mode option;
  session grants live in memory (`storage.session`) and are cleared when the
  browser closes.
- `alarms`: reconnect the optional local relay after the service worker wakes.
- `bookmarks`, `history`, `downloads`, `sessions`, `clipboardRead`, `clipboardWrite`:
  opt-in browser-data and clipboard actions; each is a configurable action row in
  the extension's permissions dialog (existing pages ask first by default), and
  site rules can block sites or force confirmation.
- `host_permissions` (`http://*/*`, `https://*/*`): the user can approve any
  ordinary web page they have open; the extension only touches a page after the
  user approves that tab and origin. Chrome-internal pages, `file:` URLs and
  other non-http(s) pages are refused.
- `externally_connectable`: only the listed Chat AI origins may call the
  extension; every other website is rejected by Chrome and re-checked in the
  service worker.

**Privacy practices:** see [PRIVACY.md](PRIVACY.md). The extension has no
developer server, collects no analytics and sends page content only to the
approved local MCP client / the Chat AI page the user is using. Page content
that Chat AI reads is then processed according to Chat AI's own privacy policy,
including sending it to the configured language model.

**Assets to upload:**

- icon: `extension/icons/icon128.png`
- screenshots: the confirmation window on a sample page and the toolbar popup
  showing the connected extension; 1280×800 or 640×400.
- category: Productivity → Developer tools / Communication (pick one).

## Enterprise force-install

The same Web Store item is used; no self-hosted CRX is needed. The update URL
for Chrome Web Store items is
`https://clients2.google.com/service/update2/crx`.

Policy examples are in [enterprise/](enterprise/). The minimum is an
`ExtensionInstallForcelist` entry:

```
<extension-id>;https://clients2.google.com/service/update2/crx
```

`ExtensionSettings` lets an admin also pin the toolbar icon and block
uninstalling. Force-installed users still approve each tab in the extension
window; enterprise policy does not grant page access.

If the admin forces the extension and also configures `chromiumMcpExtensionId`
in the Chat AI deployment, users install nothing else: Chrome installs the
extension, Chat AI detects it and adds the browser server in one click.

## Verification checklist before publishing

- [ ] `npm test` (relay, direct MCP catalogue, manifest build) passes.
- [ ] `npm run build:store`, then load `dist/store/` unpacked once to check
      `manifest.json` has no `key` and only the production origins.
- [ ] Real Chrome: load the dev extension (stable id
      `bknpgnjodjmejhlbenhmppbhkbfcglfo`), set `chromiumMcpExtensionId` in
      `secrets/front.json`, rebuild dev, add the browser server in Chat AI, and
      confirm a tab permission window appears and the tool call succeeds.
- [ ] Revoke a grant in the popup and check the next access asks again.
- [ ] Open the production origin with the store build: no console errors and a
      non-allowed origin cannot message the extension.
- [ ] Store dashboard: privacy policy URL, permission justifications, screenshots,
      data-use form checked.
