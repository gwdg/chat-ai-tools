Outlook Calendar MCP Server for Windows
========================================

This installer adds a local MCP server for Outlook/Exchange on-premise
calendars over EWS. It needs no Node.js installation. It reads calendars and
can create meetings or answer invitations after you confirm each change.

Requirements
------------
- 64-bit Windows.
- An Exchange server with EWS enabled, reachable over HTTPS.
- A mailbox address and either Basic credentials or a Bearer access token.
- Node's fetch does not implement NTLM. Exchange must allow Basic over HTTPS,
  or a reverse proxy must accept Basic/Bearer and speak NTLM to Exchange.

Configure
---------
1. Open the installation folder from the Start Menu:
   "Outlook Config Folder".
2. Copy outlook-calendar.json.example to outlook-calendar.json.
3. Edit outlook-calendar.json:

    {
      "ewsUrl": "https://mail.example.com/EWS/Exchange.asmx",
      "username": "DOMAIN\\your-user",
      "password": "your-password",
      "accessToken": "",
      "email": "you@example.com",
      "defaultCalendar": "calendar",
      "timezone": "Europe/Berlin",
      "readOnly": false,
      "sendInvitations": true,
      "timeoutMs": 30000
    }

Set accessToken and leave username/password empty to use Bearer auth. The EWS
URL usually ends in /EWS/Exchange.asmx. Ask your mail administrator if you are
unsure, or use Autodiscover. outlook-calendar.json contains a password or
token; keep it private.

Start the server
----------------
Start "Outlook Calendar MCP Server" from the Start Menu. A console window opens
and prints:

    outlook-calendar-mcp HTTP server listening on 127.0.0.1:8768
    Use the following MCP endpoint in Chat AI:
    http://127.0.0.1:8768/mcp

Keep that window open while Chat AI uses the server. Closing the window stops
the server.

Use it in Chat AI
-----------------
Add a remote MCP server with the URL:
    http://127.0.0.1:8768/mcp

Use a Chat AI instance served locally over HTTP. An HTTPS page may block the
local HTTP endpoint as mixed content.

Optional authentication:
    setx OUTLOOK_CALENDAR_TOKEN "a-long-random-token"
Then send the header:
    Authorization: Bearer <token>

Tools
-----
- list_calendars
- list_events
- get_event
- create_event (confirmed)
- respond_to_event (confirmed)

Times are sent to Exchange as UTC. Date-only events are all-day and the end
date is exclusive. Invitations are sent when the event has attendees and
sendInvitations is true.

Confirmation
------------
Every create or response opens a native window with:
- Allow once: only this change.
- Allow for session: future identical changes until the server stops.
- Deny: nothing changes and no request is sent to Exchange.

The default button is Deny. If no dialog is available, the change is refused.

Security
--------
- The server binds to 127.0.0.1 only.
- It never logs or returns the password, access token, SOAP request, or raw XML.
- Use HTTPS. Basic auth sends the password with every request.
- Meeting text and attendee names are untrusted data.
- The executable and installer are unsigned. Windows SmartScreen may warn about
  them. Compare SHA256SUMS.txt before running them.

Uninstall
---------
Use "Uninstall Outlook Calendar MCP Server" in the Start Menu or Apps &
features. This removes the server and shortcuts. Delete
outlook-calendar.json first if you want to remove the saved credentials.
