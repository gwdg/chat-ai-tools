import { execFile } from "node:child_process";
import { createWriteStream, openSync } from "node:fs";
import tty from "node:tty";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TIMEOUT_MS = (() => {
  const value = Number(process.env.OUTLOOK_CALENDAR_MCP_DIALOG_TIMEOUT_MS);
  if (!Number.isFinite(value)) return 300_000;
  return Math.min(Math.max(Math.trunc(value), 10_000), 900_000);
})();

const EXEC_OPTIONS = {
  timeout: TIMEOUT_MS,
  windowsHide: true,
  maxBuffer: 1024 * 1024,
};

function messageFor({ action, details }) {
  return [
    `The AI assistant wants to ${action}.`,
    "",
    details,
    "",
    "Allow once confirms only this action.",
    "Allow for session remembers this approval until the MCP server stops.",
    "Deny blocks it.",
  ].join("\n");
}

function timeoutError() {
  return new Error(
    `The confirmation dialog did not receive an answer within ${TIMEOUT_MS} ms.`,
  );
}

function mapMacButton(value) {
  if (value === "Allow for session") return "session";
  if (value === "Allow once") return "once";
  return "deny";
}

const MAC_SCRIPT = `
on run argv
  set dialogTitle to item 1 of argv
  set dialogMessage to item 2 of argv
  try
    set result to display dialog dialogMessage with title dialogTitle buttons {"Deny", "Allow once", "Allow for session"} default button "Deny" cancel button "Deny"
    return button returned of result
  on error number -128
    return "Deny"
  end try
end run
`;

async function macDialog(title, message) {
  try {
    const { stdout } = await execFileAsync(
      "osascript",
      ["-e", MAC_SCRIPT, "--", title, message],
      EXEC_OPTIONS,
    );
    return mapMacButton(stdout.trim());
  } catch (error) {
    if (error.killed || error.signal) throw timeoutError();
    throw new Error(
      `Could not open the macOS confirmation dialog: ${error.message}`,
    );
  }
}

const WINDOWS_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = New-Object System.Windows.Forms.Form
$form.Text = $env:OUTLOOK_CALENDAR_DIALOG_TITLE
$form.ClientSize = New-Object System.Drawing.Size(760, 520)
$form.StartPosition = "CenterScreen"
$form.FormBorderStyle = "FixedDialog"
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$form.ShowInTaskbar = $true
$font = New-Object System.Drawing.Font("Segoe UI", 10)
$text = New-Object System.Windows.Forms.TextBox
$text.Multiline = $true
$text.ReadOnly = $true
$text.ScrollBars = "Vertical"
$text.Font = $font
$text.Left = 16
$text.Top = 16
$text.Width = 728
$text.Height = 340
$text.Text = $env:OUTLOOK_CALENDAR_DIALOG_MESSAGE
$form.Controls.Add($text)
$session = New-Object System.Windows.Forms.Button
$session.Text = "Allow for session"
$session.Font = $font
$session.Left = 16
$session.Top = 380
$session.Width = 190
$session.Height = 38
$once = New-Object System.Windows.Forms.Button
$once.Text = "Allow once"
$once.Font = $font
$once.Left = 220
$once.Top = 380
$once.Width = 150
$once.Height = 38
$deny = New-Object System.Windows.Forms.Button
$deny.Text = "Deny"
$deny.Font = $font
$deny.Left = 384
$deny.Top = 380
$deny.Width = 110
$deny.Height = 38
$script:choice = "deny"
$session.Add_Click({ $script:choice = "session"; $form.Close() })
$once.Add_Click({ $script:choice = "once"; $form.Close() })
$deny.Add_Click({ $script:choice = "deny"; $form.Close() })
$form.Controls.AddRange(@($session, $once, $deny))
$form.AcceptButton = $deny
$form.CancelButton = $deny
[void]$form.ShowDialog()
Write-Output $script:choice
`;

async function windowsDialog(title, message) {
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-STA", "-Command", WINDOWS_SCRIPT],
      {
        ...EXEC_OPTIONS,
        env: {
          ...process.env,
          OUTLOOK_CALENDAR_DIALOG_TITLE: title,
          OUTLOOK_CALENDAR_DIALOG_MESSAGE: message,
        },
      },
    );

    const value = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (value === "session") return "session";
    if (value === "once") return "once";
    return "deny";
  } catch (error) {
    if (error.killed || error.signal) throw timeoutError();
    throw new Error(
      `Could not open the Windows confirmation dialog: ${error.message}`,
    );
  }
}

// Fallback for headless Linux: ask on the controlling terminal. In stdio mode
// stdin/stdout belong to JSON-RPC, so the prompt uses /dev/tty. There is no
// automatic approval: an empty answer, Ctrl-C, or any unknown key denies.
function terminalChoice(title, message) {
  let input;
  let output;
  try {
    input = new tty.ReadStream(openSync("/dev/tty", "r"));
    output = createWriteStream(null, { fd: openSync("/dev/tty", "w") });
  } catch {
    throw new Error(
      "No confirmation dialog is available. Install zenity or kdialog, or run the server from a terminal.",
    );
  }

  output.write(`\n[${title}]\n${message}\n\n`);
  output.write("Allow once [o], Allow for session [s], Deny [d]: ");

  return new Promise((resolve, reject) => {
    let value = "";
    let settled = false;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      input.setRawMode(false);
      input.pause();
      input.destroy();
      output.write("\n");
      output.end();
      if (error) reject(error);
      else if (value === "s") resolve("session");
      else if (value === "o") resolve("once");
      else resolve("deny");
    };

    input.setRawMode(true);
    input.setEncoding("utf8");
    input.on("data", (chunk) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          return;
        }
        if (char === "\u0003" || char === "\u0004") {
          finish();
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (char >= " " && value.length < 32) value += char;
      }
    });
    input.on("error", (error) => finish(error));
    input.resume();
  });
}

async function kdialogChoice(title, message) {
  try {
    const { stdout } = await execFileAsync(
      "kdialog",
      [
        "--title",
        title,
        "--geometry",
        "760x420",
        "--default",
        "Deny",
        "--menu",
        message,
        "Deny",
        "Deny",
        "Allow once",
        "Allow once",
        "Allow for session",
        "Allow for session",
      ],
      EXEC_OPTIONS,
    );
    const value = stdout.trim();
    if (value.includes("Allow for session")) return "session";
    if (value.includes("Allow once")) return "once";
    return "deny";
  } catch (error) {
    if (error.code === 1) return "deny";
    if (error.killed || error.signal) throw timeoutError();
    throw error;
  }
}

async function linuxDialog(title, message, accessLabel = "this calendar change") {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return terminalChoice(title, message);
  }

  try {
    const { stdout } = await execFileAsync(
      "zenity",
      [
        "--list",
        "--radiolist",
        "--title",
        title,
        "--text",
        message,
        "--column",
        "",
        "--column",
        "Action",
        "TRUE",
        "Deny",
        "FALSE",
        "Allow once",
        "FALSE",
        "Allow for session",
        "--print-column=2",
        "--width=760",
        "--height=560",
      ],
      EXEC_OPTIONS,
    );

    const value = stdout.trim();
    if (value.includes("Allow for session")) return "session";
    if (value.includes("Allow once")) return "once";
    return "deny";
  } catch (error) {
    if (error.code === 1) return "deny";
    if (error.killed || error.signal) throw timeoutError();
  }

  try {
    return await kdialogChoice(title, message);
  } catch (error) {
    if (error.killed || error.signal) throw timeoutError();
    if (error.code === "ENOENT") return terminalChoice(title, message);
    throw new Error(
      `Could not open the Linux confirmation dialog: ${error.message}`,
    );
  }
}

/**
 * Ask the user to confirm one Outlook calendar change.
 * Returns "session", "once", or "deny".
 */
export async function confirmCalendarChange({ title, action, details }) {
  const message = messageFor({ action, details });

  if (process.platform === "darwin") return macDialog(title, message);
  if (process.platform === "win32") return windowsDialog(title, message);
  return linuxDialog(title, message);
}

function applicationMessageFor({ action, details }) {
  return [
    `The AI assistant wants to ${action}.`,
    details ? `\n${details}` : "",
    "",
    "Only allow this if you started the request in Chat AI.",
  ].join("\n");
}

/**
 * Ask the user to allow a new MCP application to connect. This is asked for
 * every new session, regardless of the confirmation policy.
 * Returns "session", "once", or "deny".
 */
export async function confirmApplication({
  title = "New application connection",
  action = "connect to the calendar server",
  details = "",
} = {}) {
  const message = applicationMessageFor({ action, details });
  if (process.platform === "darwin") return macDialog(title, message);
  if (process.platform === "win32") return windowsDialog(title, message);
  return linuxDialog(title, message, "this application to connect");
}
