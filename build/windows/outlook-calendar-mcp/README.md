# Windows installer for outlook-calendar-mcp, built on Linux

This folder cross-builds a Windows executable and NSIS installer for
`tools/outlook-calendar-mcp/` from Linux or macOS. The executable is a Node SEA
binary with the Outlook/Exchange EWS server and `fast-xml-parser` bundled in.

## Prerequisites

- Node.js 20 or newer.
- `curl`, `tar`, and root `npm` dependencies.
- `makensis` from NSIS:

  ```bash
  sudo apt install nsis
  ```

  Without NSIS, use `ZIP_ONLY=1`.

## Build

```bash
npm install
npm --prefix tools/outlook-calendar-mcp install
bash build/windows/outlook-calendar-mcp/build-installer.sh
```

Artifacts in `build/windows/outlook-calendar-mcp/out/`:

| File | Purpose |
|---|---|
| `outlook-calendar-mcp.exe` | Standalone Windows executable |
| `outlook-calendar-mcp-setup.exe` | Per-user NSIS installer |
| `outlook-calendar-mcp-windows.zip` | Portable ZIP |
| `outlook-calendar.json.example` | Configuration template |
| `SHA256SUMS.txt` | Checksums |

## Options

| Variable | Meaning |
|---|---|
| `ZIP_ONLY=1` | Skip NSIS |
| `SKIP_TESTS=1` | Skip the pre-build tests |
| `NODE_VERSION=22.22.1` | Build against a specific Node.js version |

## Notes

- The executable and installer are unsigned; `postject` invalidates the Node.js
  signature. Sign them before broad distribution.
- No Exchange server is bundled. The target machine must be able to reach yours
  over HTTPS.
- Node's fetch does not implement NTLM. The server supports Basic auth over
  HTTPS or a Bearer access token, optionally through a reverse proxy.
- The installer includes `outlook-calendar.json.example` but does not create or
  copy a real `outlook-calendar.json`; the user must create it with their
  credentials or token.
- The launcher starts
  `outlook-calendar-mcp.exe --http --config outlook-calendar.json` on
  `127.0.0.1:8768`.
