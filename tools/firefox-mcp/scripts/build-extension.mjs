#!/usr/bin/env node
// Stages the Firefox extension from the shared Chromium sources.
//
//   node scripts/build-extension.mjs --out extension
//   node scripts/build-extension.mjs --out dist/store --prod --zip dist/firefox-mcp-extension.zip
//
// The UI/background scripts are shared with tools/chromium-mcp/extension and
// translated to Firefox's Promise-based `browser.*` namespace. Firefox has no
// externally_connectable, so the manifest adds a content script (bridge.js) on
// the allowed Chat AI origins and a background event page.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(here, "../extension");
const sourceDir = path.resolve(here, "../../chromium-mcp/extension");
const bridgeSource = path.resolve(here, "../bridge.js");

const DEFAULT_PROD_ORIGINS = [
  "https://chat-ai.academiccloud.de/*",
  "https://*.chat-ai.academiccloud.de/*",
];
const DEV_EXTRA_ORIGINS = ["http://localhost/*", "http://127.0.0.1/*"];
const GECKO_ID = "browser-control@chat-ai.gwdg.de";

function parseArgs(argv) {
  const args = { out: extensionDir, prod: false, zip: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--prod") args.prod = true;
    else if (value === "--out") args.out = path.resolve(argv[++i] || args.out);
    else if (value === "--zip") args.zip = path.resolve(argv[++i] || "");
    else if (value === "--help" || value === "-h") {
      console.log("Usage: build-extension.mjs [--prod] [--out DIR] [--zip FILE]");
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${value}`);
      process.exit(1);
    }
  }
  return args;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function walk(directory, base = directory) {
  const out = [];
  for (const entry of readdir(directory)) {
    const full = path.join(directory, entry.name);
    const rel = path.relative(base, full).split(path.sep).join("/");
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      out.push(...walk(full, base));
    } else if (entry.name !== ".DS_Store") {
      out.push({ full, rel });
    }
  }
  return out;
}

function readdir(directory) {
  return readdirSync(directory, { withFileTypes: true });
}

/** Minimal uncompressed ZIP writer: deterministic order, no external tools. */
function writeZip(files, zipPath) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.rel, "utf8");
    const data = readFileSync(file.full);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0o644 << 16, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  mkdirSync(path.dirname(zipPath), { recursive: true });
  writeFileSync(zipPath, Buffer.concat([...localParts, centralDir, eocd]));
}

const args = parseArgs(process.argv.slice(2));
if (!existsSync(path.join(sourceDir, "background.js"))) {
  console.error("Chromium extension source not found at " + sourceDir);
  process.exit(1);
}

rmSync(args.out, { recursive: true, force: true });
cpSync(sourceDir, args.out, {
  recursive: true,
  filter: (source) => !/node_modules|\.DS_Store|\.git$/.test(source),
});
// Firefox has no use for the Chromium-only manifest/i18n files; the manifest
// is generated below. Keep shared files and UI assets.
cpSync(bridgeSource, path.join(args.out, "bridge.js"));
const chromiumManifest = JSON.parse(
  readFileSync(path.join(sourceDir, "manifest.json"), "utf8"),
);

for (const entry of walk(args.out)) {
  if (!entry.rel.endsWith(".js")) continue;
  if (entry.rel === "bridge.js") continue;
  const source = readFileSync(entry.full, "utf8");
  const translated = source.replace(/\bchrome\./g, "browser.");
  if (translated !== source) writeFileSync(entry.full, translated);
}

const configured = String(process.env.FIREFOX_MCP_ALLOWED_ORIGINS || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const prodOrigins = configured.length ? configured : DEFAULT_PROD_ORIGINS;
const matches = args.prod
  ? prodOrigins
  : [...prodOrigins, ...DEV_EXTRA_ORIGINS];

const manifest = {
  manifest_version: 3,
  name: chromiumManifest.name,
  version: chromiumManifest.version,
  description:
    "Lets Chat AI or a local MCP client control this Firefox browser, with per-action permissions.",
  browser_specific_settings: {
    gecko: {
      id: GECKO_ID,
      strict_min_version: "127.0",
    },
  },
  icons: chromiumManifest.icons,
  permissions: [
    "tabs",
    "scripting",
    "storage",
    "alarms",
    "bookmarks",
    "history",
    "downloads",
    "clipboardRead",
    "clipboardWrite",
  ],
  host_permissions: ["http://*/*", "https://*/*"],
  content_scripts: [
    {
      matches,
      js: ["bridge.js"],
      run_at: "document_start",
    },
  ],
  background: {
    scripts: ["background.js"],
    type: "module",
  },
  action: chromiumManifest.action,
  options_ui: chromiumManifest.options_ui,
};
writeFileSync(
  path.join(args.out, "manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
console.log(`Firefox content script origins: ${matches.join(", ")}`);

if (args.zip) {
  const files = walk(args.out);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  writeZip(files, args.zip);
  console.log(`Wrote ${args.zip} (${files.length} files)`);
}
console.log(`Staged Firefox extension at ${args.out}`);
