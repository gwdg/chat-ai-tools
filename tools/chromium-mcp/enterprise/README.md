# Enterprise force-install

Publish the extension in the Chrome Web Store (public or unlisted) and point
the Chrome policy at that store item. The extension id and updates are then the
same for store users and managed devices.

Replace `<extension-id>` with the id shown in the Chrome Web Store developer
dashboard after the first upload.

## Chrome Browser Cloud Management / JSON policy

Use [extension-policy.json](extension-policy.json) on the **Extensions** page
of the Admin console (Chrome > Apps & extensions > Users & browsers).

## Windows Group Policy (registry)

`HKLM\Software\Policies\Google\Chrome\ExtensionInstallForcelist\1` (String):
```
<extension-id>;https://clients2.google.com/service/update2/crx
```

## macOS configuration profile

In the Chrome `ExtensionInstallForcelist` array, add:
```
<extension-id>;https://clients2.google.com/service/update2/crx
```

## Linux JSON policy

`/etc/opt/chrome/policies/managed/chat-ai-browser-control.json`:
```json
{
  "ExtensionInstallForcelist": [
    "<extension-id>;https://clients2.google.com/service/update2/crx"
  ]
}
```

## Chat AI deployment

Set the same id in the deployment's `secrets/front.json` so the web app can
detect the extension and offer the browser server:

```json
"chromiumMcpExtensionId": "<extension-id>"
```

No local relay or installation on the user's machine is required. Users still
approve each tab in the extension's confirmation window.

If the deployment uses a host other than `chat-ai.academiccloud.de`, build the
package with that origin in `externally_connectable`
(`CHROMIUM_MCP_ALLOWED_ORIGINS="https://chat.example.org/*" npm run build:store`)
and publish that build.
