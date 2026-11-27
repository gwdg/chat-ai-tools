// Docked-bottom variant of the embedded chatbot example.
//
// `dock: true` keeps the panel in the page layout at the bottom instead of
// floating it over the page. It takes precedence over `popup` when both are set.

import { chatConfig } from "../embedded-chatbot/config.js";

export const dockedConfig = {
  ...chatConfig,
  dock: true,
  height: "26rem",
  welcome:
    "Hello! I am the docked SAIA assistant. I stay at the bottom of the page and share the layout with the content above.",
};
