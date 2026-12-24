# Chat AI Browser Control — privacy statement

Chat AI Browser Control is a browser extension that gives the Chat AI web
application (and, when configured, a local MCP client on the same computer)
tools to open, read and interact with browser tabs.

## What the extension processes

- **Tab metadata and page content** (title, URL, text, DOM structure, form
  values, screenshots) — only as allowed by the permissions configured in Chat
  AI (per-action Ask/Allow/Never for existing pages and for self-created pages) or, when
  strict mode is enabled in the extension, for a tab the user explicitly
  approves in the extension's confirmation window. Approval can be for one
  request or for the browser session and is stored in memory only.
- **Extension settings** — the optional local relay address and token and the
  strict-mode option are stored in `chrome.storage.local` until the user changes
  them.
- **Browser data actions** — bookmarks, history, downloads, clipboard and
  recently-closed tabs are read or changed only when the model calls the
  corresponding tool and the configured permission allows it. An in-memory audit
  log (last 100 tool calls) is kept in `storage.session` and cleared with the
  browser session.

## Where data goes

The extension has no developer-operated server and no analytics. Tool results
are returned to the page or local MCP client the user initiated the action
from. For Chat AI, the page then handles that content according to Chat AI's
own privacy policy, which may include sending it to the configured language
model. The extension itself does not transmit page content anywhere else.

## What the extension does not do

- It does not collect, store, sell or transmit user data to the developer or any third party.
- It does not have analytics, telemetry, advertising or a developer-operated server.
- It does not read or control tabs that were not approved.
- It does not access `chrome://`, `file:` or other non-http(s) pages.
- It does not use data for advertising, profiling or creditworthiness.
- It does not load remote code.

## User controls

- Each new tab origin needs confirmation unless the user granted "Allow for
  session" for that tab and origin.
- The toolbar popup can revoke all session grants; closing the browser clears
  them.
- Removing the extension deletes its local storage.

## Contact

Maintainer: <maintainer contact / imprint URL>
