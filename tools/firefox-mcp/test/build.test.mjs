import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, "../scripts/build-extension.mjs");

test("Firefox development build has content script origins and module background", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "firefox-mcp-dev-"));
  try {
    const out = path.join(dir, "extension");
    execFileSync(process.execPath, [script, "--out", out]);
    const manifest = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8"));
    assert.equal(manifest.manifest_version, 3);
    assert.ok(manifest.content_scripts[0].matches.includes("http://localhost/*"));
    assert.deepEqual(manifest.background, { scripts: ["background.js"], type: "module" });
    assert.ok(existsSync(path.join(out, "bridge.js")));
    const background = readFileSync(path.join(out, "background.js"), "utf8");
    assert.ok(background.includes("browser.runtime.onMessage"));
    assert.equal(background.includes("chrome."), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Firefox production build drops local origins and uses the configured origins", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "firefox-mcp-prod-"));
  try {
    const out = path.join(dir, "extension");
    execFileSync(process.execPath, [script, "--prod", "--out", out], {
      env: { ...process.env, FIREFOX_MCP_ALLOWED_ORIGINS: "https://chat.example.test/*" },
    });
    const manifest = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.content_scripts[0].matches, [
      "https://chat.example.test/*",
    ]);
    assert.equal(manifest.browser_specific_settings.gecko.id, "browser-control@chat-ai.gwdg.de");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
