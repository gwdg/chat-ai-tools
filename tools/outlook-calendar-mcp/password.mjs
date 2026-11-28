// Asks for the Exchange password on the controlling terminal. In stdio mode
// stdin/stdout belong to JSON-RPC, so the prompt uses /dev/tty and never
// touches the MCP transport. Typed characters are not echoed and the password
// is only kept in memory for the lifetime of the process.

import { createWriteStream, openSync } from "node:fs";
import tty from "node:tty";

export const PASSWORD_ENV = "OUTLOOK_CALENDAR_PASSWORD";

export function passwordFromEnvironment() {
  const value = process.env[PASSWORD_ENV];
  return typeof value === "string" ? value : "";
}

export function promptForPassword({ username = "", ewsUrl = "" } = {}) {
  let input;
  let output;
  try {
    input = new tty.ReadStream(openSync("/dev/tty", "r"));
    output = createWriteStream(null, { fd: openSync("/dev/tty", "w") });
  } catch {
    throw new Error(
      `No terminal is available to ask for the Exchange password. Set ${PASSWORD_ENV} or add "password" to the config.`,
    );
  }

  const who = username ? ` for ${username}` : "";
  const where = ewsUrl ? ` (${ewsUrl})` : "";
  output.write(`Exchange password${who}${where}: `);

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
      else if (!value) reject(new Error("No Exchange password was entered."));
      else resolve(value);
    };

    input.setRawMode(true);
    input.setEncoding("utf8");
    input.on("data", (chunk) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          return;
        }
        if (char === "\u0003") {
          finish(new Error("Password prompt cancelled."));
          return;
        }
        if (char === "\u0004") {
          finish(value ? undefined : new Error("Password prompt cancelled."));
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (char >= " ") value += char;
      }
    });
    input.on("error", (error) => finish(error));
    input.resume();
  });
}
