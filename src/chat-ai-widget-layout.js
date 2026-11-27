// Layout mode resolution for <chat-ai-widget>.
//
// The widget supports three layouts:
//   inline  - normal block in the page flow (default)
//   popup   - fixed launcher plus a floating panel
//   dock    - fixed-in-flow bottom panel with no launcher
//
// `dock` wins over `popup` when both are set, so a page that switches a popup
// widget to a docked one cannot accidentally keep a floating panel.

export function resolveWidgetLayout(config = {}) {
  const dock = config.dock === true;
  const popup = !dock && config.popup === true;
  return { dock, popup };
}
