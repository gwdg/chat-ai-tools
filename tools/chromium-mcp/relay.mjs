#!/usr/bin/env node
// Local MCP relay for the Chromium browser-control extension.
// MCP clients talk HTTP (or stdio); the extension talks WebSocket.

import {
  createHash,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { realpathSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

import {
  TOOLS,
  SERVER_INFO,
  PROTOCOL_VERSION,
  createMcpHandler,
} from "./extension/mcpServer.js";

export { TOOLS, SERVER_INFO, PROTOCOL_VERSION, createMcpHandler };

const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];
const DEFAULT_HTTP_PORT = 8766;
const DEFAULT_COMMAND_TIMEOUT_MS = 180_000;

function hashValue(value) {
  return createHash("sha256").update(String(value)).digest();
}

function tokenMatches(provided, expected) {
  return timingSafeEqual(hashValue(provided), hashValue(expected));
}

export function createRelay({
  extensionToken = "",
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  suppressConsent = false,
  autoApprove = true,
  observe = false,
  observeDelayMs = 900,
  logger = () => {},
} = {}) {
  const wsServer = new WebSocketServer({ noServer: true });
  const pending = new Map();
  const modes = {
    suppressConsent: suppressConsent === true,
    autoApprove: autoApprove === true,
    observe: observe === true,
    observeDelayMs: Math.min(
      Math.max(Math.trunc(Number(observeDelayMs) || 900), 100),
      10_000,
    ),
  };
  let active = null;
  let closed = false;

  function rejectPending(message) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    pending.clear();
  }

  function rejectSocket(socket, status, message) {
    try {
      socket.write(
        `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(
          message,
        )}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${message}`,
      );
    } catch {
      // Ignore write errors.
    }
    socket.destroy();
  }

  function handleUpgrade(request, socket, head) {
    let pathname;
    try {
      pathname = new URL(request.url || "/", "http://localhost").pathname;
    } catch {
      rejectSocket(socket, "400 Bad Request", "Bad request");
      return;
    }
    if (pathname !== "/extension") {
      rejectSocket(socket, "404 Not Found", "Not found");
      return;
    }

    const origin = request.headers.origin || "";
    const extensionOrigin = origin.startsWith("chrome-extension://");
    if (!extensionOrigin && !(extensionToken && !origin)) {
      rejectSocket(
        socket,
        "403 Forbidden",
        "WebSocket connections must come from the Chromium extension.",
      );
      return;
    }

    wsServer.handleUpgrade(request, socket, head, (ws) => {
      accept(ws, origin);
    });
  }

  function accept(ws, origin) {
    let ready = false;
    let identity = null;
    let heartbeatTimer = null;
    let lastPong = Date.now();

    const handshakeTimer = setTimeout(() => {
      if (!ready) ws.close(4408, "hello timeout");
    }, 10_000);
    handshakeTimer.unref?.();

    ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (!ready) {
        if (message.type !== "hello") {
          ws.close(4400, "hello required");
          return;
        }
        if (extensionToken && !tokenMatches(message.token || "", extensionToken)) {
          try {
            ws.send(
              JSON.stringify({
                type: "hello-error",
                message: "Extension token rejected.",
              }),
            );
          } catch {
            // Closing below is enough.
          }
          ws.close(4401, "extension token rejected");
          return;
        }

        clearTimeout(handshakeTimer);
        ready = true;
        identity = {
          version:
            typeof message.version === "string" ? message.version : "unknown",
          origin,
          connectedAt: Date.now(),
          ws,
        };

        if (active && active.ws !== ws) {
          rejectPending("The browser extension connection was replaced.");
          try {
            active.ws.close(4409, "replaced by a newer browser connection");
          } catch {
            // Ignore.
          }
        }
        active = identity;
        ws.send(
          JSON.stringify({
            type: "hello-ok",
            version: SERVER_INFO.version,
            modes,
          }),
        );
        logger(
          `extension connected (version ${identity.version}, origin ${origin || "unknown"})`,
        );

        lastPong = Date.now();
        heartbeatTimer = setInterval(() => {
          if (Date.now() - lastPong > 90_000) {
            logger("extension heartbeat timeout");
            try {
              ws.terminate();
            } catch {
              // The close handler cleans up.
            }
            return;
          }
          try {
            ws.send(JSON.stringify({ type: "ping", time: Date.now() }));
          } catch {
            // The close handler cleans up.
          }
        }, 20_000);
        heartbeatTimer.unref?.();
        return;
      }

      if (message.type === "pong") {
        lastPong = Date.now();
        return;
      }

      if (message.type === "ping") {
        try {
          ws.send(
            JSON.stringify({
              type: "pong",
              time: typeof message.time === "number" ? message.time : Date.now(),
            }),
          );
        } catch {
          // The close handler cleans up.
        }
        return;
      }

      if (message.type === "result" || message.type === "error") {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message.result);
        else {
          entry.reject(
            new Error(message.message || "The browser command failed."),
          );
        }
      }
    });

    const cleanup = (code, reason) => {
      clearTimeout(handshakeTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      if (active && active.ws === ws) {
        active = null;
        rejectPending("The browser extension disconnected.");
        const detail = reason ? reason.toString() : "";
        logger(
          `extension disconnected (code ${code ?? "unknown"}${
            detail ? `, ${detail}` : ""
          })`,
        );
      }
    };

    ws.on("close", (code, reason) => cleanup(code, reason));
    ws.on("error", () => {
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
    });
  }

  async function call(method, params = {}) {
    if (closed) throw new Error("The relay is closed.");
    if (!active) {
      throw new Error(
        "The Chromium extension is not connected. Load the extension and open its options to connect to this relay.",
      );
    }

    const id = randomUUID();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `The browser did not answer within ${Math.round(
              commandTimeoutMs / 1000,
            )} seconds.`,
          ),
        );
      }, commandTimeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });

      try {
        active.ws.send(JSON.stringify({ type: "command", id, method, params }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  function status() {
    return {
      connected: Boolean(active),
      version: active?.version ?? null,
      connectedAt: active?.connectedAt ?? null,
      origin: active?.origin ?? null,
      modes: { ...modes },
    };
  }

  async function close() {
    closed = true;
    rejectPending("The relay is shutting down.");
    const current = active;
    active = null;
    if (current) {
      try {
        current.ws.close(1001, "relay shutting down");
      } catch {
        // Ignore.
      }
    }
    wsServer.close();
  }

  return {
    handleUpgrade,
    call,
    status,
    close,
  };
}

function resolveCorsOrigins(value) {
  return String(value || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

const DEFAULT_CORS_ORIGINS = ["*.chat-ai.academiccloud.de"];

function originMatchesPattern(origin, pattern) {
  if (pattern === "*" || pattern === origin) return true;
  if (!pattern.startsWith("*.")) return false;
  try {
    const { protocol, hostname } = new URL(origin);
    if (protocol !== "https:") return false;
    const suffix = pattern.slice(2).toLowerCase();
    const host = hostname.toLowerCase();
    return host === suffix || host.endsWith(`.${suffix}`);
  } catch {
    return false;
  }
}

function isOriginAllowed(origin, corsOrigins) {
  if (!origin) return false;
  const patterns = corsOrigins.length ? corsOrigins : DEFAULT_CORS_ORIGINS;
  if (patterns.some((pattern) => originMatchesPattern(origin, pattern))) {
    return true;
  }
  if (corsOrigins.length) return false;
  try {
    const { hostname } = new URL(origin);
    return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
  } catch {
    return false;
  }
}

function setHttpCors(request, response, corsOrigins) {
  const origin = request.headers.origin;
  if (isOriginAllowed(origin, corsOrigins)) {
    response.setHeader(
      "Access-Control-Allow-Origin",
      corsOrigins.includes("*") ? "*" : origin,
    );
    response.setHeader("Vary", "Origin");
  }
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  response.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  );
  response.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
  response.setHeader("Access-Control-Max-Age", "600");
  if (request.headers["access-control-request-private-network"] === "true") {
    response.setHeader("Access-Control-Allow-Private-Network", "true");
  }
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(body);
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_HTTP_BODY_BYTES) {
        reject(new Error("Request body is too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function requireBearer(request, token) {
  if (!token) return true;
  const header = request.headers.authorization;
  if (typeof header !== "string") return false;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  return tokenMatches(match[1].trim(), token);
}

export function createHttpServer({ relay, mcp, token = "", corsOrigins } = {}) {
  if (!relay || typeof relay.handleUpgrade !== "function") {
    throw new Error("createHttpServer needs a relay");
  }
  if (!mcp || typeof mcp.handle !== "function") {
    throw new Error("createHttpServer needs an MCP handler");
  }

  const bearerToken = typeof token === "string" ? token.trim() : "";
  const origins =
    corsOrigins ??
    resolveCorsOrigins(process.env.MCP_CHROMIUM_CORS_ORIGIN || "");

  const server = http.createServer(async (request, response) => {
    const url = new URL(
      request.url || "/",
      `http://${request.headers.host || "127.0.0.1"}`,
    );
    setHttpCors(request, response, origins);

    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, {
        ok: true,
        extension: relay.status().connected,
      });
      return;
    }

    if (url.pathname !== "/mcp") {
      sendJson(response, 404, { error: "Not found" });
      return;
    }

    if (!requireBearer(request, bearerToken)) {
      response.setHeader("WWW-Authenticate", 'Bearer realm="chromium-mcp"');
      response.setHeader("Cache-Control", "no-store");
      sendJson(response, 401, { error: "Unauthorized" });
      return;
    }

    if (request.method === "GET") {
      response.writeHead(405, { Allow: "POST, DELETE, OPTIONS" });
      response.end();
      return;
    }

    if (request.method === "DELETE") {
      response.writeHead(204);
      response.end();
      return;
    }

    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST, DELETE, OPTIONS" });
      response.end();
      return;
    }

    let rawBody;
    try {
      rawBody = await readRequestBody(request);
    } catch (error) {
      sendJson(response, 413, { error: error.message });
      return;
    }

    let message;
    try {
      message = JSON.parse(rawBody.toString("utf8"));
    } catch {
      sendJson(response, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    if (
      !message ||
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string"
    ) {
      sendJson(response, 400, {
        jsonrpc: "2.0",
        id: message?.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      });
      return;
    }

    if (message.id === undefined) {
      response.writeHead(202);
      response.end();
      return;
    }

    try {
      const result = await mcp.handle(message.method, message.params || {});
      sendJson(response, 200, {
        jsonrpc: "2.0",
        id: message.id,
        result,
      });
    } catch (error) {
      sendJson(response, 200, {
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: Number.isFinite(error?.code) ? error.code : -32603,
          message: error?.message || String(error),
        },
      });
    }
  });

  server.on("upgrade", (request, socket, head) => {
    relay.handleUpgrade(request, socket, head);
  });

  return server;
}

export function createExtensionServer({ relay } = {}) {
  if (!relay || typeof relay.handleUpgrade !== "function") {
    throw new Error("createExtensionServer needs a relay");
  }
  const server = http.createServer((request, response) => {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("This endpoint only accepts the extension WebSocket.\n");
  });
  server.on("upgrade", (request, socket, head) => {
    relay.handleUpgrade(request, socket, head);
  });
  return server;
}

function parsePort(value, fallback) {
  const parsed = Number(value || fallback);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535
    ? parsed
    : fallback;
}

function mainHttp(options) {
  const requestedHost = process.env.HOST || "127.0.0.1";
  if (!LOOPBACK_HOSTS.includes(requestedHost)) {
    console.error(
      `Refusing to listen on ${requestedHost}: chromium-mcp only binds to loopback (${LOOPBACK_HOSTS.join(", ")}).`,
    );
    process.exit(1);
  }
  const host = requestedHost === "[::1]" ? "::1" : requestedHost;
  const port = parsePort(process.env.MCP_CHROMIUM_HTTP_PORT, DEFAULT_HTTP_PORT);
  const corsOrigins = resolveCorsOrigins(
    process.env.MCP_CHROMIUM_CORS_ORIGIN || "",
  );
  const token = (process.env.MCP_CHROMIUM_TOKEN || "").trim();
  const extensionToken = (process.env.MCP_CHROMIUM_EXTENSION_TOKEN || "").trim();
  const commandTimeoutMs =
    Number(process.env.MCP_CHROMIUM_COMMAND_TIMEOUT_MS) ||
    DEFAULT_COMMAND_TIMEOUT_MS;

  const relay = createRelay({
    extensionToken,
    commandTimeoutMs,
    suppressConsent: options.suppressConsent,
    autoApprove: !options.askConfirmation,
    observe: options.observe,
    observeDelayMs: options.observeDelayMs,
    logger: console.error,
  });
  const mcp = createMcpHandler(relay, {
    confirmApplication: async (request) => {
      if (!relay.status().connected) {
        throw new Error(
          "Open the Chromium extension and connect it to the relay to confirm a new application.",
        );
      }
      const result = await relay.call("app.confirm", {
        purpose: request.action,
        title: request.details,
        url: "",
        origin: "",
      });
      return result.choice === "deny" ? "deny" : "once";
    },
  });
  const server = createHttpServer({ relay, mcp, token, corsOrigins });

  server.on("error", (error) => {
    console.error(`chromium-mcp HTTP server error: ${error.message}`);
    process.exit(1);
  });

  server.listen(port, host, () => {
    const address = server.address();
    const actualPort =
      typeof address === "object" && address ? address.port : port;
    const displayHost = host === "::1" ? "[::1]" : host;

    console.log(
      `chromium-mcp HTTP server listening on ${displayHost}:${actualPort}`,
    );
    console.log("Use the following MCP endpoint in Chat AI:");
    console.log(`http://${displayHost}:${actualPort}/mcp`);
    console.log("Extension WebSocket:");
    console.log(`ws://${displayHost}:${actualPort}/extension`);
    console.log(
      corsOrigins.length
        ? `CORS origins: ${corsOrigins.join(", ")}`
        : "CORS origins: localhost/127.0.0.1 and *.chat-ai.academiccloud.de",
    );
    console.log(
      token
        ? "Authentication: Bearer token required"
        : "Authentication: disabled (set MCP_CHROMIUM_TOKEN to require a Bearer token)",
    );
    console.log(
      extensionToken
        ? "Extension authentication: token required"
        : "Extension authentication: chrome-extension origin only",
    );
    console.log(
      `Consent: ${
        options.askConfirmation
          ? options.suppressConsent
            ? "required, except for tabs opened by the assistant"
            : "required for every tab access"
          : "not required; set --ask-confirmation or CHAT_AI_TOOLS_CONFIRMATION=true to ask"
      }. Every new application connection asks.`,
    );
    console.log(
      `Observer mode: ${
        options.observe
          ? `on (visible cursor, ${options.observeDelayMs} ms delay)`
          : "off"
      }`,
    );
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(() => {
      relay.close().finally(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function mainStdio(options) {
  const port = parsePort(
    process.env.MCP_CHROMIUM_EXTENSION_PORT,
    DEFAULT_HTTP_PORT,
  );
  const extensionToken = (process.env.MCP_CHROMIUM_EXTENSION_TOKEN || "").trim();
  const commandTimeoutMs =
    Number(process.env.MCP_CHROMIUM_COMMAND_TIMEOUT_MS) ||
    DEFAULT_COMMAND_TIMEOUT_MS;

  const relay = createRelay({
    extensionToken,
    commandTimeoutMs,
    suppressConsent: options.suppressConsent,
    autoApprove: !options.askConfirmation,
    observe: options.observe,
    observeDelayMs: options.observeDelayMs,
    logger: console.error,
  });
  const mcp = createMcpHandler(relay, {
    confirmApplication: async (request) => {
      if (!relay.status().connected) {
        throw new Error(
          "Open the Chromium extension and connect it to the relay to confirm a new application.",
        );
      }
      const result = await relay.call("app.confirm", {
        purpose: request.action,
        title: request.details,
        url: "",
        origin: "",
      });
      return result.choice === "deny" ? "deny" : "once";
    },
  });
  const server = createExtensionServer({ relay });

  server.on("error", (error) => {
    console.error(`chromium-mcp extension server error: ${error.message}`);
    process.exit(1);
  });

  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    const actualPort =
      typeof address === "object" && address ? address.port : port;
    console.error(
      `Extension WebSocket: ws://127.0.0.1:${actualPort}/extension`,
    );
    console.error("chromium-mcp ready (stdio). Extension must be connected.");
    console.error(
      `Consent: ${
        options.askConfirmation
          ? options.suppressConsent
            ? "required, except for tabs opened by the assistant"
            : "required for every tab access"
          : "not required; set --ask-confirmation or CHAT_AI_TOOLS_CONFIRMATION=true to ask"
      }. Every new application connection asks.`,
    );
    console.error(
      `Observer mode: ${
        options.observe
          ? `on (visible cursor, ${options.observeDelayMs} ms delay)`
          : "off"
      }`,
    );
  });

  process.stdin.setEncoding("utf8");
  let buffer = "";
  let queue = Promise.resolve();

  const send = (message) => {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  };

  const handleLine = async (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    if (
      !message ||
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string"
    ) {
      if (message?.id !== undefined) {
        send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32600, message: "Invalid Request" },
        });
      }
      return;
    }

    if (message.id === undefined) return;

    try {
      const result = await mcp.handle(message.method, message.params || {});
      if (result !== undefined) {
        send({ jsonrpc: "2.0", id: message.id, result });
      }
    } catch (error) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: Number.isFinite(error?.code) ? error.code : -32603,
          message: error?.message || String(error),
        },
      });
    }
  };

  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      queue = queue.then(() => handleLine(line)).catch((error) => {
        console.error(`chromium-mcp: ${error?.message || error}`);
      });
    }
  });

  process.stdin.on("end", () => {
    queue.finally(() => {
      server.close(() => {
        relay.close().finally(() => process.exit(0));
      });
    });
  });

  process.stdout.on("error", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      server.close(() => {
        relay.close().finally(() => process.exit(0));
      });
    });
  }
}

function envFlag(value) {
  return value === "1" || String(value).toLowerCase() === "true";
}

export function parseCliOptions(argv) {
  const options = {
    http:
      argv.includes("--http") ||
      process.env.MCP_CHROMIUM_TRANSPORT === "http",
    suppressConsent: envFlag(process.env.MCP_CHROMIUM_SUPPRESS_CONSENT),
    askConfirmation: envFlag(process.env.CHAT_AI_TOOLS_CONFIRMATION),
    observe: envFlag(process.env.MCP_CHROMIUM_OBSERVE),
    observeDelayMs:
      Number(process.env.MCP_CHROMIUM_OBSERVE_DELAY_MS) || 900,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--http") {
      options.http = true;
    } else if (arg === "--suppress-consent") {
      options.suppressConsent = true;
    } else if (arg === "--ask-confirmation") {
      options.askConfirmation = true;
    } else if (arg === "--observe") {
      options.observe = true;
    } else if (arg === "--observe-delay" && argv[index + 1]) {
      options.observeDelayMs = Number(argv[index + 1]) || 900;
      options.observe = true;
      index += 1;
    } else if (arg.startsWith("--observe-delay=")) {
      options.observeDelayMs = Number(arg.slice(16)) || 900;
      options.observe = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: relay.mjs [--http] [--ask-confirmation] [--suppress-consent] [--observe] [--observe-delay MS]",
      );
      console.log("");
      console.log(
        "--ask-confirmation  Ask before each tab access and before a new application connects.",
      );
      console.log(
        "--suppress-consent  Skip confirmations for tabs opened by the assistant; existing tabs still ask.",
      );
      console.log(
        "--observe           Show an in-page cursor and slow actions for observation.",
      );
      console.log(
        "--observe-delay MS  Delay between observed actions in milliseconds (default 900).",
      );
      process.exit(0);
    }
  }

  options.observeDelayMs = Math.min(
    Math.max(Math.trunc(Number(options.observeDelayMs) || 900), 100),
    10_000,
  );
  return options;
}

function main() {
  const options = parseCliOptions(process.argv.slice(2));
  if (options.http) mainHttp(options);
  else mainStdio(options);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(path.resolve(process.argv[1])) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (process.env.MCP_SEA === "1") main();
else if (isMainModule()) main();
