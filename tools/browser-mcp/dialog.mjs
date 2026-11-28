import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TIMEOUT_MS = (() => {
  const value = Number(process.env.CHAT_AI_TOOLS_DIALOG_TIMEOUT_MS);
  if (!Number.isFinite(value)) return 300_000;
  return Math.min(Math.max(Math.trunc(value), 10_000), 900_000);
})();

const EXEC_OPTIONS = {
  timeout: TIMEOUT_MS,
  windowsHide: true,
  maxBuffer: 1024 * 1024,
};

function timeoutError() {
  return new Error(
    `The confirmation dialog did not receive an answer within ${TIMEOUT_MS} ms.`,
  );
}

function messageFor({ action, details }) {
  return [
    `The AI assistant wants to ${action}.`,
    details ? `\n${details}` : "",
    "",
    "Only allow this if you started the request in Chat AI.",
  ].join("\n");
}

async function macDialog(title, message) {
  const script = `
on run argv
  set dialogTitle to item 1 of argv
  set dialogMessage to item 2 of argv
  try
    set result to display dialog dialogMessage with title dialogTitle buttons {"Deny", "Allow"} default button "Deny" cancel button "Deny"
    return button returned of result
  on error number -128
    return "Deny"
  end try
end run
`;
  try {
    const { stdout } = await execFileAsync(
      "osascript",
      ["-e", script, "--", title, message],
      EXEC_OPTIONS,
    );
    return stdout.trim() === "Allow" ? "once" : "deny";
  } catch (error) {
    if (error.killed || error.signal) throw timeoutError();
    throw new Error(`Could not open the macOS confirmation dialog: ${error.message}`);
  }
}

async function windowsDialog(title, message) {
  const script = `
Add-Type -AssemblyName System.Windows.Forms
$result = [System.Windows.Forms.MessageBox]::Show(
  $env:CHAT_AI_DIALOG_MESSAGE,
  $env:CHAT_AI_DIALOG_TITLE,
  [System.Windows.Forms.MessageBoxButtons]::YesNo,
  [System.Windows.Forms.MessageBoxIcon]::Question,
  [System.Windows.Forms.MessageBoxDefaultButton]::Button2
)
if ($result -eq [System.Windows.Forms.DialogResult]::Yes) { Write-Output "Allow" } else { Write-Output "Deny" }
`;
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        ...EXEC_OPTIONS,
        env: {
          ...process.env,
          CHAT_AI_DIALOG_TITLE: title,
          CHAT_AI_DIALOG_MESSAGE: message,
        },
      },
    );
    return stdout.trim() === "Allow" ? "once" : "deny";
  } catch (error) {
    if (error.killed || error.signal) throw timeoutError();
    throw new Error(`Could not open the Windows confirmation dialog: ${error.message}`);
  }
}

async function linuxDialog(title, message) {
  try {
    await execFileAsync(
      "zenity",
      [
        "--question",
        "--title",
        title,
        "--text",
        message,
        "--ok-label",
        "Allow",
        "--cancel-label",
        "Deny",
        "--default-cancel",
      ],
      EXEC_OPTIONS,
    );
    return "once";
  } catch (error) {
    if (error.code === 1) return "deny";
    if (error.killed || error.signal) throw timeoutError();
    if (error.code !== "ENOENT") {
      // Fall through to kdialog when zenity exists but cannot show a dialog.
    }
  }

  try {
    await execFileAsync(
      "kdialog",
      ["--title", title, "--yesno", message, "--default", "no"],
      EXEC_OPTIONS,
    );
    return "once";
  } catch (error) {
    if (error.code === 1) return "deny";
    if (error.killed || error.signal) throw timeoutError();
    if (error.code === "ENOENT") {
      throw new Error(
        "No confirmation dialog is available. Install zenity or kdialog.",
      );
    }
    throw new Error(`Could not open the Linux confirmation dialog: ${error.message}`);
  }
}

/**
 * Ask the user to confirm one tool run or a new application connection.
 * Returns "once" or "deny".
 */
export async function confirmAction({
  title = "Chat AI tool confirmation",
  action,
  details = "",
} = {}) {
  const message = messageFor({ action, details });
  if (process.platform === "darwin") return macDialog(title, message);
  if (process.platform === "win32") return windowsDialog(title, message);
  return linuxDialog(title, message);
}
