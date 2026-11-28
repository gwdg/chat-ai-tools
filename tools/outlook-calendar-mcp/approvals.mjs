import { confirmCalendarChange } from "./dialog.mjs";

/**
 * In-memory session approvals. Allow once is never remembered. Session
 * approvals disappear when the MCP server stops.
 */
export class ActionApprovals {
  constructor({ dialog = confirmCalendarChange, askConfirmation = false } = {}) {
    this.dialog = dialog;
    this.askConfirmation = askConfirmation === true;
    this.approved = new Set();
  }

  async require(actionKey, action, details) {
    if (this.approved.has(actionKey)) return "session";
    if (!this.askConfirmation) return "once";

    const choice = await this.dialog({
      title: "Outlook calendar change",
      action,
      details,
    });

    if (choice === "session") {
      this.approved.add(actionKey);
      return "session";
    }
    if (choice === "once") return "once";

    const error = new Error("The action was denied by the user.");
    error.code = "ACCESS_DENIED";
    throw error;
  }

  list() {
    return [...this.approved].sort();
  }
}
