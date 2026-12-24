// Content script for the Firefox build of Chat AI Browser Control.
//
// Firefox has no externally_connectable. This script runs on the allowed Chat
// AI origins and forwards page messages to the extension background through
// the internal runtime channel.

const PAGE_SOURCE = "chatai-page-bridge";
const EXTENSION_SOURCE = "chatai-extension-bridge";

window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  if (event.origin !== window.location.origin) return;
  const data = event.data;
  if (
    !data ||
    typeof data !== "object" ||
    data.source !== PAGE_SOURCE ||
    typeof data.id !== "string"
  ) {
    return;
  }

  const reply = (response) => {
    try {
      window.postMessage(
        { source: EXTENSION_SOURCE, id: data.id, response },
        window.location.origin,
      );
    } catch {
      // The page went away while the request was running.
    }
  };

  Promise.resolve(
    browser.runtime.sendMessage({
      type: "direct-bridge",
      message: data.message,
    }),
  )
    .then((response) => {
      reply(
        response ?? {
          ok: false,
          error: "The browser extension did not answer.",
        },
      );
    })
    .catch((error) => {
      reply({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    });
});
