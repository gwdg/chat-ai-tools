#!/usr/bin/env node
// Stages the Chromium extension for distribution.
//
//   node scripts/build-extension.mjs --out dist/store --prod --zip dist/chromium-mcp-extension.zip
//
// The production manifest drops the development `key` (the Chrome Web Store
// assigns the published ID) and restricts externally_connectable to the
// deployment origins. Override them with CHROMIUM_MCP_ALLOWED_ORIGINS
// (comma-separated match patterns) when a deployment uses another host.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(here, "../extension");

const DEFAULT_PROD_ORIGINS = [
  "https://chat-ai.academiccloud.de/*",
  "https://*.chat-ai.academiccloud.de/*",
  // Development/test instances served on localhost; ports are ignored by
  // Chrome match patterns.
  "http://localhost/*",
  "http://127.0.0.1/*",
];

function parseArgs(argv) {
  const args = { out: path.resolve(here, "../dist/store"), prod: false, zip: "" };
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
    if (full === base) continue;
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
    local.writeUInt16LE(0, 8); // stored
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
if (!existsSync(path.join(extensionDir, "manifest.json"))) {
  console.error("Extension manifest not found.");
  process.exit(1);
}

rmSync(args.out, { recursive: true, force: true });
cpSync(extensionDir, args.out, {
  recursive: true,
  filter: (source) => !/node_modules|\.DS_Store|\.git$/.test(source),
});

const manifestPath = path.join(args.out, "manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (args.prod) {
  delete manifest.key;
  const configured = String(process.env.CHROMIUM_MCP_ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const matches = configured.length ? configured : DEFAULT_PROD_ORIGINS;
  manifest.externally_connectable = { matches };
  console.log(`Production manifest: externally_connectable matches ${matches.join(", ")}`);
} else {
  console.log("Development manifest kept (fixed key and local origins).");
}
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

if (args.zip) {
  const files = walk(args.out);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  writeZip(files, args.zip);
  console.log(`Wrote ${args.zip} (${files.length} files)`);
}
console.log(`Staged extension at ${args.out}`);
