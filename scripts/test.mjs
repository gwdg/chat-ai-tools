#!/usr/bin/env node
// Run only the top-level test suite. `node --test` with no arguments also
// discovers fixtures and helper scripts inside the nested tool directories.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const testsDir = new URL("../tests/", import.meta.url);
const files = readdirSync(testsDir)
  .filter((name) => name.endsWith(".test.mjs"))
  .sort()
  .map((name) => fileURLToPath(new URL(name, testsDir)));

if (files.length === 0) {
  console.error("No top-level test files found in tests/.");
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
});

process.exit(result.status ?? 1);
