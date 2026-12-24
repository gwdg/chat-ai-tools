import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, "../scripts/build-extension.mjs");

test("production build strips the development key and uses configured origins", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "chromium-mcp-build-"));
  try {
    const out = path.join(dir, "extension");
    execFileSync(
      process.execPath,
      [script, "--prod", "--out", out],
      {
        env: { ...process.env, CHROMIUM_MCP_ALLOWED_ORIGINS: "https://chat.example.test/*" },
      },
    );
    const manifest = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8"));
    assert.equal("key" in manifest, false);
    assert.deepEqual(manifest.externally_connectable, {
      matches: ["https://chat.example.test/*"],
    });
    assert.ok(manifest.icons["128"]);
    assert.ok(manifest.permissions.includes("scripting"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("development build keeps the fixed key and local origins", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "chromium-mcp-dev-"));
  try {
    const out = path.join(dir, "extension");
    execFileSync(process.execPath, [script, "--out", out]);
    const manifest = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8"));
    assert.equal(typeof manifest.key, "string");
    assert.ok(manifest.externally_connectable.matches.includes("http://localhost/*"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
