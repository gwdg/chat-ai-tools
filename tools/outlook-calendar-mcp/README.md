# outlook-calendar-mcp

A local [Model Context Protocol](https://modelcontextprotocol.io) server for
**Outlook/Exchange on-premise calendars** over Exchange Web Services (EWS). It
can list calendars and events, read event details, create meetings with invited
attendees, and accept/decline/tentatively accept meeting invitations.

Reads are free. Every change opens a native confirmation dialog with **Allow
once**, **Allow for session**, and **Deny**, like the other local MCP servers.
Session approvals are kept in memory until the server stops.

## Requirements

- Node.js 20 or newer.
- An Exchange server with EWS enabled, reachable over HTTPS.
- A mailbox address and credentials:
  - Basic auth with a username and password, or
  - a Bearer access token (for Exchange Online or a gateway that accepts OAuth).
- Exchange must allow the chosen authentication method over HTTPS. Node's
  `fetch` does not implement NTLM, so NTLM-only on-premise servers need Basic
  over HTTPS or a reverse proxy that accepts Basic/Bearer and speaks NTLM to
  Exchange.

## Configuration

Copy the example and edit it:

```bash
cp secrets/outlook-calendar.json.example secrets/outlook-calendar.json
```

```json
{
  "ewsUrl": "https://mail.example.com/EWS/Exchange.asmx",
  "username": "DOMAIN\\your-user",
  "password": "your-password",
  "email": "you@example.com",
  "defaultCalendar": "calendar",
  "timezone": "Europe/Berlin",
  "readOnly": false,
  "sendInvitations": true,
  "timeoutMs": 30000
}
```

| Field | Meaning |
|---|---|
| `ewsUrl` | Absolute EWS endpoint. Must use `https`, except for localhost/127.0.0.1 testing. |
| `username` / `password` | Basic auth credentials. Required unless `accessToken` is set. |
| `accessToken` | Bearer token. When set, no Basic credentials are sent. |
| `email` | Your mailbox address. It becomes the organizer and is excluded from the attendee list. |
| `defaultCalendar` | Calendar display name, EWS folder id, or the well-known name `calendar`. Default `calendar`. |
| `timezone` | IANA timezone used for date-only all-day events. Default `Europe/Berlin`. |
| `readOnly` | Refuse `create_event` and `respond_to_event` even if Exchange allows them. |
| `sendInvitations` | Send meeting invitations when attendees are present. Default `true`. |
| `timeoutMs` | EWS request timeout, 1000–120000 ms. Default 30000. |

`OUTLOOK_CALENDAR_CONFIG` or `--config` overrides the config path. The config
contains a password or token. It lives under `secrets/`, which is ignored by
git. The server never logs or returns credentials.

### Finding the EWS URL

The endpoint usually looks like:

```text
https://<mail-server>/EWS/Exchange.asmx
```

Ways to confirm it:

- Try `https://<mail-server>/EWS/Exchange.asmx` and check that it answers with
  an EWS SOAP error rather than a 404.
- Use Autodiscover:
  `https://autodiscover.<domain>/autodiscover/autodiscover.xml`, or the
  `_autodiscover._tcp.<domain>` SRV record.
- On Exchange, run
  `Get-WebServicesVirtualDirectory | Select-Object InternalUrl, ExternalUrl`.
- Ask the mail administrator; many organizations disable EWS externally and
  require VPN.

### Basic auth limitation

Node's built-in `fetch` supports Basic and Bearer auth, but **not NTLM or
Kerberos**. If Exchange only accepts Integrated Windows Authentication, this
server cannot sign in directly. Options:

- Enable Basic auth over HTTPS for this account/mailbox (often disabled by
  default and may be restricted by policy).
- Put a small reverse proxy in front of EWS that accepts Basic or Bearer and
  authenticates to Exchange with NTLM/Kerberos.
- Use an access token through a gateway or Exchange Online.

Basic auth sends the password with every request. Use HTTPS, a dedicated
account, and an app password where your organization supports one.

## Run

### HTTP

```bash
cd tools/outlook-calendar-mcp
npm install
node server.mjs --http --config ../../secrets/outlook-calendar.json
```

- MCP endpoint: `POST http://127.0.0.1:8768/mcp`
- Health: `GET http://127.0.0.1:8768/health`
- Optional bearer auth: set `OUTLOOK_CALENDAR_TOKEN` and send
  `Authorization: Bearer <token>`.
- CORS defaults to localhost/127.0.0.1 origins and `*.chat-ai.academiccloud.de`.
  `OUTLOOK_CALENDAR_CORS_ORIGIN` accepts a comma-separated list and supports `*`
  and `*.domain` wildcards.

Chat AI remote MCP configuration:

```json
{
  "type": "remote",
  "url": "http://127.0.0.1:8768/mcp"
}
```

### stdio

```bash
node server.mjs --config ../../secrets/outlook-calendar.json
```

In stdio mode stdout is reserved for JSON-RPC; logs go to stderr.

## Tools

| Tool | Purpose |
|---|---|
| `list_calendars` | List calendar folders under the mailbox root. |
| `list_events` | List events in a time range; filter by calendar, text, and limit. |
| `get_event` | Text body, attendees, organizer, change key, and your response. |
| `create_event` | Create a meeting and invite attendees. Confirmed. |
| `respond_to_event` | Accept, tentatively accept, or decline an invitation. Confirmed. |

All tool results are JSON text. Unknown arguments and invalid dates are
rejected.

### Create a meeting

```json
{
  "subject": "Project kickoff",
  "start": "2026-12-01T10:00:00Z",
  "end": "2026-12-01T11:00:00Z",
  "location": "Room 4",
  "body": "Agenda: scope and milestones",
  "attendees": [
    { "email": "alice@example.com", "name": "Alice" },
    "bob@example.com"
  ],
  "optional_attendees": ["carol@example.com"],
  "reminder_minutes": 15
}
```

- Date-times are sent to Exchange as UTC with `Z`.
- Date-only values (`2026-12-01`) create all-day events; `end` is exclusive.
  Midnight is interpreted in the configured `timezone` and then converted to
  UTC.
- The organizer is the configured `email`; it is removed from attendee lists.
- With attendees and `sendInvitations: true`, Exchange sends invitations
  (`SendToAllAndSaveCopy`). With invitations disabled, the event is saved
  without sending (`SendToNone` + `MessageDisposition="SaveOnly"`).
- `calendar_id` selects a folder id or display name. Without it,
  `defaultCalendar` is used; the default `calendar` is the well-known Calendar
  folder.

### Respond to an invitation

```json
{
  "event_id": "AAMkAD...",
  "change_key": "DwAAAB...",
  "response": "accept"
}
```

`response` is `accept`, `tentative`, or `decline`. The server sends an EWS
`AcceptItem`, `TentativelyAcceptItem`, or `DeclineItem` with
`MessageDisposition="SendAndSaveCopy"` and the item's change key. If
`change_key` is omitted, the server reads it first. Exchange sends the reply to
the organizer.

## Confirmation

`create_event` and `respond_to_event` call the native dialog before writing.
Choices:

- **Allow once** — only this request.
- **Allow for session** — future identical actions (same event details or same
  event id and response) until the server stops.
- **Deny** — nothing is changed. No request is sent to Exchange.

The dialog shows the meeting title, times, calendar, location, and attendees, or
the invitation being answered. On Linux install `zenity` or `kdialog`; macOS
uses `osascript`; Windows uses PowerShell/WinForms. The default button is
**Deny**. If no dialog is available, the write fails closed.

## Security and limitations

- The server binds to `127.0.0.1` only and refuses a non-loopback `HOST`.
- It never logs or returns the password, access token, SOAP request, or raw XML
  response. EWS faults are reduced to `ResponseCode`/`Message`.
- EWS responses are size-capped, parsed with `fast-xml-parser`, and treated as
  untrusted. Subjects, bodies, locations, and attendee names are plain text.
- All XML text and attribute values are escaped (`& < > " '`); control
  characters are removed.
- Credentials go only to the configured `ewsUrl`. Redirects are refused.
- Basic auth requires HTTPS except for loopback testing. Access tokens are sent
  as `Authorization: Bearer`.
- Only five tools exist. There is no delete, arbitrary update, attachment, or
  free/busy tool, and no way to read other mailboxes.
- `list_calendars` uses a shallow `FindFolder` under `msgfolderroot`, so it lists
  top-level calendar folders only; nested calendars may not appear. Pass a
  folder id directly to use one.
- EWS `CalendarView` expands recurring events for the requested range. This
  server does not rewrite recurrence rules, timezones, or exceptions.
- Meeting invitations depend on Exchange/Outlook behavior and server policy.
  `sendInvitations` only selects the EWS send mode.
- The server does not implement OAuth device-code flow. Supply an access token
  obtained elsewhere if you need OAuth.

## Environment variables

| Variable | Meaning |
|---|---|
| `OUTLOOK_CALENDAR_CONFIG` | Config path (default `./secrets/outlook-calendar.json`). |
| `OUTLOOK_CALENDAR_TRANSPORT` | `http` to use HTTP without `--http`. |
| `OUTLOOK_CALENDAR_HTTP_PORT` | HTTP port (default `8768`). |
| `OUTLOOK_CALENDAR_CORS_ORIGIN` | Comma-separated CORS origins or patterns. |
| `OUTLOOK_CALENDAR_TOKEN` | Require `Authorization: Bearer` on `/mcp`. |
| `OUTLOOK_CALENDAR_MCP_DIALOG_TIMEOUT_MS` | Native dialog timeout (default `300000`). |
| `HOST` | Loopback bind address; only `127.0.0.1`, `localhost`, `::1`. |

## Tests

```bash
npm test
```

Tests use a fake local EWS HTTP server and a fake confirmation dialog. They never
contact a real Exchange server or open native windows.

## Windows build

A standalone Windows executable and NSIS installer can be cross-built on Linux:

```bash
bash build/windows/outlook-calendar-mcp/build-installer.sh
# portable ZIP only:
ZIP_ONLY=1 bash build/windows/outlook-calendar-mcp/build-installer.sh
# skip the pre-build tests:
SKIP_TESTS=1 bash build/windows/outlook-calendar-mcp/build-installer.sh
```

Artifacts land in `build/windows/outlook-calendar-mcp/out/`:
`outlook-calendar-mcp.exe`, `outlook-calendar-mcp-setup.exe`,
`outlook-calendar-mcp-windows.zip`, `outlook-calendar.json.example`, and
`SHA256SUMS.txt`. The installer does not create a real config; copy the example
and add credentials.

## Manual testing

1. Copy and edit `secrets/outlook-calendar.json`.
2. Run `node server.mjs --http --config ../../secrets/outlook-calendar.json`.
3. Check `curl http://127.0.0.1:8768/health` returns `{"ok":true}`.
4. Call `initialize`, `tools/list`, and `list_calendars` through an MCP client or
   `curl`.
5. Create a short test meeting with yourself as the only attendee and confirm
   the native dialog. Verify it appears in Outlook.
6. Answer a test invitation and verify the organizer sees the response.
7. Set `"readOnly": true` and confirm both write tools are refused without a
   dialog.
