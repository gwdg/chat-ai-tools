# outlook-calendar-mcp

## Confirmation policy

Every new application connection is confirmed once per session in a native
dialog. After the user allows it, that client can create meetings and respond to
invitations for the rest of the session; a denied connection is refused. Start
the server with `--ask-confirmation` or `CHAT_AI_TOOLS_CONFIRMATION=true` to add
the native per-change dialog as an optional stricter mode.

A local [Model Context Protocol](https://modelcontextprotocol.io) server for
**Outlook/Exchange on-premise calendars** over Exchange Web Services (EWS). It
can list calendars and events, read event details, look up free/busy for several
people and suggest common meeting slots, create meetings with invited
attendees, and accept/decline/tentatively accept meeting invitations.

Reads are free. Change confirmation is opt-in through `--ask-confirmation` or
`CHAT_AI_TOOLS_CONFIRMATION=true`; when enabled the native dialog offers **Allow
once**, **Allow for session**, and **Deny**. Every new application connection
always asks first. Session approvals are kept in memory until the server stops.

## Quick start with `make`

The repository contains an example configuration for GWDG's Exchange endpoint.
It stores the username but no password. On startup the server asks for the
password on the terminal and keeps it in memory only.

```bash
make          # install dependencies, create secrets/outlook-calendar.json, start HTTP MCP
make stdio    # same, but speak MCP over stdin/stdout
make test     # run the test suite
```

`make` copies `secrets/outlook-calendar.example.json` to
`secrets/outlook-calendar.json` the first time. The example points at:

- EWS endpoint: `https://email.gwdg.de/EWS/Exchange.asmx`
- Username and mailbox: `example@gwdg.de`

The password prompt uses the controlling terminal (`/dev/tty` on Linux and
macOS), so it still works in stdio mode where stdin/stdout are reserved for
JSON-RPC. On Windows, or when a desktop MCP client launches the server without a
terminal, set `OUTLOOK_CALENDAR_PASSWORD` to skip the prompt:

```bash
OUTLOOK_CALENDAR_PASSWORD='...' make
```

`make PASSWORD='...'` passes the password through as well. The password is
never written to the config file, logs, or tool results.

## Requirements

- Node.js 20 or newer.
- An Exchange server with EWS enabled, reachable over HTTPS.
- A mailbox address and credentials:
  - Basic auth with a username and password,
  - NTLM auth with a username and password (the GWDG example uses this), or
  - a Bearer access token (for Exchange Online or a gateway that accepts OAuth).
- Exchange must allow the chosen authentication method over HTTPS.

## Configuration

Copy the example and edit it:

```bash
cp secrets/outlook-calendar.example.json secrets/outlook-calendar.json
```

```json
{
  "ewsUrl": "https://email.gwdg.de/EWS/Exchange.asmx",
  "authType": "ntlm",
  "username": "example@gwdg.de",
  "email": "example@gwdg.de",
  "defaultCalendar": "calendar",
  "timezone": "Europe/Berlin",
  "readOnly": false,
  "sendInvitations": true,
  "timeoutMs": 30000
}
```

`password` may be omitted. The server then uses
`OUTLOOK_CALENDAR_PASSWORD` if it is set, otherwise it asks on the terminal at
startup. The password is held in memory for the process lifetime and is never
written back to the file. You can still put `"password": "..."` in the config
if the server is started without a terminal and you do not want an environment
variable.

| Field | Meaning |
|---|---|
| `ewsUrl` | Absolute EWS endpoint. Must use `https`, except for localhost/127.0.0.1 testing. |
| `authType` | `basic`, `ntlm`, or `bearer`. Default `basic`; `bearer` requires `accessToken`. |
| `username` / `password` | Basic or NTLM credentials. `password` is optional when it is supplied at startup. |
| `accessToken` | Bearer token. When set, no Basic or NTLM credentials are sent. |
| `ntlmDomain` | Optional NTLM domain. Leave empty for a UPN such as `user@gwdg.de`; `DOMAIN\user` usernames are split automatically. |
| `ntlmWorkstation` | Optional NTLM workstation name. |
| `email` | Your mailbox address. It becomes the organizer and is excluded from the attendee list. |
| `defaultCalendar` | Calendar display name, EWS folder id, or the well-known name `calendar`. Default `calendar`. |
| `timezone` | IANA timezone used for date-only all-day events. Default `Europe/Berlin`. |
| `readOnly` | Refuse `create_event` and `respond_to_event` even if Exchange allows them. |
| `sendInvitations` | Send meeting invitations when attendees are present. Default `true`. |
| `timeoutMs` | EWS request timeout, 1000–120000 ms. Default 30000. |

`OUTLOOK_CALENDAR_CONFIG` or `--config` overrides the config path. The config
(and any password in it) lives under `secrets/`, which is ignored by git. The
server never logs or returns credentials.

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

### Authentication

`authType` selects how the client signs in:

- `basic` (default) uses HTTP Basic. It works only if Exchange offers Basic
  over HTTPS.
- `ntlm` uses an NTLM/NTLMv2 handshake through the `httpntlm` package. This is
  what GWDG's `https://email.gwdg.de/EWS/Exchange.asmx` endpoint requires: it
  advertises `Negotiate` and `NTLM`, not `Basic`. Set `username` to the UPN
  (`user@gwdg.de`) and leave `ntlmDomain` empty, or set both `ntlmDomain` and a
  short username if your server expects a domain account.
- `bearer` uses an OAuth access token in `accessToken`.

NTLM still sends reusable credentials, so use HTTPS and a dedicated account or
app password where possible. Kerberos/Negotiate without a password is not
implemented; use a Bearer token or an NTLM-capable gateway for that.

## Run

### HTTP

```bash
make                      # from this repository, asks for the password
```

or directly:

```bash
npm install
node server.mjs --http --config secrets/outlook-calendar.json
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
make stdio
# or: node server.mjs --config secrets/outlook-calendar.json
```

In stdio mode stdout is reserved for JSON-RPC; logs and the startup password
prompt go to stderr / the controlling terminal.

## Tools

| Tool | Purpose |
|---|---|
| `list_calendars` | List calendar folders under the mailbox root. |
| `list_events` | List events in a time range; filter by calendar, text, and limit. |
| `get_event` | Text body, attendees, organizer, change key, and your response. |
| `find_free_busy` | Busy blocks and common meeting slots for several people. Read-only. |
| `create_event` | Create a meeting and invite attendees. Confirmed. |
| `respond_to_event` | Accept, tentatively accept, or decline an invitation. Confirmed. |

All tool results are JSON text. Unknown arguments and invalid dates are
rejected.

### Find a common time

```json
{
  "attendees": ["alice@example.com", "bob@example.com"],
  "from": "2026-12-01T00:00:00Z",
  "to": "2026-12-05T00:00:00Z",
  "duration_minutes": 30,
  "workday_start": "09:00",
  "workday_end": "17:00",
  "weekdays_only": true,
  "max_results": 5
}
```

Returns each person's busy blocks and common free slots. By default it also
checks your own mailbox (`include_self: true`) and searches the next 7 days
during 09:00–17:00 local time on weekdays. Free/busy visibility depends on
Exchange permissions; private appointments appear only as busy blocks.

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
uses `osascript`; Windows uses PowerShell/WinForms. When no graphical display is
available, Linux falls back to a prompt on the controlling terminal (`o` =
allow once, `s` = allow for session, anything else = deny). The default is
**Deny**. If neither a dialog nor a terminal is available, the write fails
closed.

## Security and limitations

- The server binds to `127.0.0.1` only and refuses a non-loopback `HOST`.
- It never logs or returns the password, access token, SOAP request, or raw XML
  response. EWS faults are reduced to `ResponseCode`/`Message`.
- EWS responses are size-capped, parsed with `fast-xml-parser`, and treated as
  untrusted. Subjects, bodies, locations, and attendee names are plain text.
- All XML text and attribute values are escaped (`& < > " '`); control
  characters are removed.
- Credentials go only to the configured `ewsUrl`. Redirects are refused.
- Basic and NTLM require HTTPS except for loopback testing. Access tokens are
  sent as `Authorization: Bearer`.
- Six tools exist. There is no delete, arbitrary update, or attachment tool, and
  no way to read the contents of other mailboxes. `find_free_busy` reads other
  people's availability only as free/busy data.
- Free/busy visibility depends on the Exchange organization's permissions.
  Private appointments are reported as busy without details, and some
  mailboxes may return no data at all.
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
| `OUTLOOK_CALENDAR_PASSWORD` | Exchange password, used instead of the startup prompt. |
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

1. Copy and edit `secrets/outlook-calendar.json`, or run `make`.
2. Run `node server.mjs --http --config secrets/outlook-calendar.json`.
3. Check `curl http://127.0.0.1:8768/health` returns `{"ok":true}`.
4. Call `initialize`, `tools/list`, and `list_calendars` through an MCP client or
   `curl`.
5. Call `find_free_busy` with two colleagues and a short window; confirm the
   busy blocks and suggested slots match Outlook.
6. Create a short test meeting with yourself as the only attendee and confirm
   the native dialog. Verify it appears in Outlook.
7. Answer a test invitation and verify the organizer sees the response.
8. Set `"readOnly": true` and confirm both write tools are refused without a
   dialog.
