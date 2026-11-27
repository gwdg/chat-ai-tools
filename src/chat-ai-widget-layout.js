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

export const DOCK_MIN_HEIGHT = 160;

/**
 * Clamp a requested dock height to a usable range. The upper bound leaves a
 * sliver of the page visible on large screens and can use the full viewport on
 * small ones, where the page already reserves the dock with a flex column.
 */
export function clampDockHeight(value, viewportHeight = 900) {
  const numeric = Number(value);
  const height = Number.isFinite(numeric) ? Math.round(numeric) : DOCK_MIN_HEIGHT;
  const viewport = Number.isFinite(Number(viewportHeight))
    ? Math.max(DOCK_MIN_HEIGHT, Math.round(Number(viewportHeight)))
    : 900;
  const max = Math.max(DOCK_MIN_HEIGHT, Math.round(viewport * 0.9));
  return Math.min(Math.max(height, DOCK_MIN_HEIGHT), max);
}
