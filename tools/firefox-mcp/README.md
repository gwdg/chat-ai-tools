# Firefox browser control extension

Firefox build of the Chat AI Browser Control extension. It shares the tools,
permission model and UI with `tools/chromium-mcp/extension` (browser tab tools,
per-action permissions for existing / self-created pages, optional strict mode,
optional MCP relay), but uses a Firefox-specific direct bridge:

- Firefox has no `externally_connectable`, so a content script (`bridge.js`) is
  injected on the allowed Chat AI origins (`content_scripts.matches`). The Chat
  AI page talks to it with `window.postMessage`; the content script forwards to
  the background event page through `browser.runtime.sendMessage`.
- The background uses Firefox's Promise-based `browser.*` namespace (generated
  from the Chromium sources by `scripts/build-extension.mjs`).
- Manifest V3 with `background.scripts` + `type: "module"` (Firefox event page;
  Firefox has no MV3 service worker).

## Install for development

1. Open `about:debugging#/runtime/this-firefox`.
2. Choose **Load Temporary Add-on…** and select `extension/manifest.json`.
3. Reload the Chat AI page so the content script is injected.
4. In Chat AI open **Settings → Chat preferences**; Firefox is detected through
   the content script without a configured extension id. Switch on
   **Use browser extension** once; the sidebar's “Browser extension” block and
   the GWDG Tools toggle then appear.

Device/Enterprise: build a ZIP/XPI and load it as a temporary add-on or submit it
to addons.mozilla.org (the gecko id is `browser-control@chat-ai.gwdg.de`).
Because Firefox does not provide a store-independent add-on id like Chrome's
extension id, no `front.json` extension id is required for Firefox.

## Build

```bash
cd tools/firefox-mcp
npm run build:extension   # regenerate extension/ from ../chromium-mcp/extension
npm run build:prod        # dist/store + dist/firefox-mcp-extension.zip
npm test
```

Allowed direct origins default to `chat-ai.academiccloud.de` and its
subdomains; the development build also allows `http://localhost/*` and
`http://127.0.0.1/*`. Override production origins with
`FIREFOX_MCP_ALLOWED_ORIGINS="https://chat.example.org/*"`.

The extension version is shared with the Chromium extension (currently 0.96).
Strict mode is read from the extension options; direct calls follow the
per-action permissions Chat AI sends (`existing` / `selfCreated`).
