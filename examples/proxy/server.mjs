#!/usr/bin/env node
// Minimal proxy for Chat AI / SAIA.
//
// It keeps the API key on the server, adds CORS headers for local development,
// and forwards only the model list and chat completion endpoints.
//
// Configuration: secrets/back.json (see secrets/back.json.example), or set
// CONFIG_LOCATION to another file. PORT, HOST, CORS_ORIGIN, PROXY_AUTH_TOKEN,
// PROXY_RATE_LIMIT, PROXY_RATE_WINDOW_MS, and PROXY_UPSTREAM_TIMEOUT_MS can
// override the config.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { prepareChatRequest } from "./request-policy.mjs";
import {
  bearerToken,
  createFixedWindowLimiter,
  readBody,
  tokensMatch,
} from "./guards.mjs";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000;

function positiveInteger(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null;
}

function optionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export function resolveConfigPath(value) {
  return value
    ? path.resolve(value)
    : path.resolve(process.cwd(), "secrets", "back.json");
}

export function readConfigFile(location) {
  const configPath = resolveConfigPath(location);
  try {
    return { configPath, raw: JSON.parse(fs.readFileSync(configPath, "utf8")) };
  } catch (error) {
    throw new Error(`Cannot read ${configPath}: ${error.message}`);
  }
}

export function normalizeConfig(raw, env = process.env) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("The proxy config must be a JSON object.");
  }

  const apiEndpoint = String(raw.apiEndpoint || "").replace(/\/+$/, "");
  const apiKey = String(raw.apiKey || "").trim();
  const model = String(raw.model || "").trim();
  const serviceName = String(raw.serviceName || "Chat AI Tools");

  if (!apiEndpoint) {
    throw new Error(
      "back.json needs an apiEndpoint, e.g. https://chat-ai.academiccloud.de/v1",
    );
  }
  if (!apiKey) {
    throw new Error("back.json needs an apiKey");
  }
  if (!model) {
    throw new Error(
      "back.json needs a model; the proxy does not accept a client model",
    );
  }

  const requestedHost = String(env.HOST || raw.host || "127.0.0.1").trim();
  const host = requestedHost === "localhost" ? "127.0.0.1" : requestedHost;
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Refusing to listen on ${requestedHost}. This proxy only binds to localhost (127.0.0.1 or ::1).`,
    );
  }

  const portValue =
    env.PORT !== undefined && env.PORT !== "" ? env.PORT : raw.port;
  const port = portValue === undefined || portValue === null || portValue === ""
    ? 8081
    : Number(portValue);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid proxy port: ${portValue}`);
  }

  const corsOrigins = String(env.CORS_ORIGIN || raw.corsOrigin || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  const authToken = String(
    env.PROXY_AUTH_TOKEN !== undefined
      ? env.PROXY_AUTH_TOKEN
      : raw.authToken || "",
  ).trim();

  const rateLimit = positiveInteger(
    env.PROXY_RATE_LIMIT !== undefined
      ? env.PROXY_RATE_LIMIT
      : raw.rateLimit,
  );
  const rateWindowMs = positiveInteger(
    env.PROXY_RATE_WINDOW_MS !== undefined
      ? env.PROXY_RATE_WINDOW_MS
      : raw.rateWindowMs,
  );
  const maxBodyBytes = positiveInteger(
    env.PROXY_MAX_BODY_BYTES !== undefined
      ? env.PROXY_MAX_BODY_BYTES
      : raw.maxBodyBytes,
  );
  const upstreamTimeoutMs = positiveInteger(
    env.PROXY_UPSTREAM_TIMEOUT_MS !== undefined
      ? env.PROXY_UPSTREAM_TIMEOUT_MS
      : raw.upstreamTimeoutMs,
  );

  return {
    apiEndpoint,
    apiKey,
    model,
    serviceName,
    host,
    port,
    corsOrigins,
    authToken,
    rateLimit: rateLimit ?? 0,
    rateWindowMs: rateWindowMs ?? 60_000,
    maxBodyBytes: maxBodyBytes || DEFAULT_MAX_BODY_BYTES,
    upstreamTimeoutMs: upstreamTimeoutMs || DEFAULT_UPSTREAM_TIMEOUT_MS,
  };
}

function isAllowedOrigin(config, origin) {
  if (!origin) return false;
  if (config.corsOrigins.includes("*")) return true;
  if (config.corsOrigins.length) {
    return config.corsOrigins.includes(origin);
  }

  try {
    const { hostname } = new URL(origin);
    return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
  } catch {
    return false;
  }
}

function setCors(config, req, res) {
  const origin = req.headers.origin;
  if (isAllowedOrigin(config, origin)) {
    res.setHeader(
      "Access-Control-Allow-Origin",
      config.corsOrigins.includes("*") ? "*" : origin,
    );
    res.setHeader("Vary", "Origin");
  }

  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept",
  );
  res.setHeader("Access-Control-Max-Age", "600");
}

function setSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function forward(config, req, res, target, body) {
  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
    "inference-portal": config.serviceName,
  };
  if (body !== null) {
    headers["Content-Type"] = req.headers["content-type"] || "application/json";
  }
  if (req.headers.accept) headers.Accept = req.headers.accept;

  let upstream;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body,
      signal: AbortSignal.timeout(config.upstreamTimeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw Object.assign(new Error("Upstream request timed out"), {
        status: 504,
      });
    }
    throw error;
  }

  res.statusCode = upstream.status;

  for (const [key, value] of upstream.headers) {
    const name = key.toLowerCase();
    if (["content-type", "cache-control"].includes(name)) {
      res.setHeader(key, value);
    }
  }

  if (!upstream.body) {
    res.end();
    return;
  }

  Readable.fromWeb(upstream.body).pipe(res);
}

export function createProxyServer(config, { logger = console } = {}) {
  const limiter = createFixedWindowLimiter({
    limit: config.rateLimit,
    windowMs: config.rateWindowMs,
  });

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    setCors(config, req, res);
    setSecurityHeaders(res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(
      req.url || "/",
      `http://${req.headers.host || "localhost"}`,
    );

    try {
      if (
        req.method === "GET" &&
        ["/health", "/v1/health"].includes(url.pathname)
      ) {
        json(res, 200, { ok: true });
        return;
      }

      const isModels =
        req.method === "GET" &&
        ["/models", "/v1/models"].includes(url.pathname);
      const isChat =
        req.method === "POST" &&
        ["/chat/completions", "/v1/chat/completions"].includes(url.pathname);

      if (!isModels && !isChat) {
        json(res, 404, { error: "Not found" });
        return;
      }

      if (
        config.authToken &&
        !tokensMatch(bearerToken(req.headers.authorization), config.authToken)
      ) {
        res.setHeader("WWW-Authenticate", "Bearer");
        json(res, 401, { error: "Unauthorized" });
        return;
      }

      const limit = limiter.check(req.socket.remoteAddress || "local");
      if (limit.limit > 0) {
        res.setHeader("X-RateLimit-Limit", String(limit.limit));
        res.setHeader("X-RateLimit-Remaining", String(limit.remaining));
      }
      if (!limit.allowed) {
        res.setHeader("Retry-After", String(limit.retryAfterSeconds));
        json(res, 429, {
          error: "Too many requests",
          retryAfterSeconds: limit.retryAfterSeconds,
        });
        return;
      }

      if (isModels) {
        await forward(config, req, res, `${config.apiEndpoint}/models`, null);
        return;
      }

      const rawBody = await readBody(req, config.maxBodyBytes);
      let body;
      try {
        body = prepareChatRequest(rawBody, config);
      } catch (error) {
        json(res, error.status || 400, { error: error.message });
        return;
      }
      await forward(
        config,
        req,
        res,
        `${config.apiEndpoint}/chat/completions`,
        body,
      );
    } catch (error) {
      if (!res.headersSent) {
        if (error?.status === 413) res.setHeader("Connection", "close");
        json(res, error?.status || 502, {
          error: error?.message || String(error),
        });
      } else {
        res.destroy();
      }
    } finally {
      logger.log(
        `${req.method} ${url.pathname} -> ${res.statusCode} (${Date.now() - startedAt} ms)`,
      );
    }
  });

  return { server, limiter, config };
}

export async function startProxy({
  config: raw,
  env = process.env,
  logger = console,
} = {}) {
  const config = normalizeConfig(raw, env);
  const { server, limiter } = createProxyServer(config, { logger });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.port, config.host);
  });

  const address = server.address();
  const boundPort =
    address && typeof address === "object" ? address.port : config.port;

  return { server, limiter, config: { ...config, port: boundPort } };
}

function logStartup(config) {
  const displayHost = config.host.includes(":") ? `[${config.host}]` : config.host;
  console.log(`Chat AI proxy listening on http://${displayHost}:${config.port}`);
  console.log(`Forwarding to ${config.apiEndpoint}`);
  console.log(`Model: ${config.model}`);
  console.log("Prompt, sampling, and limits: enforced by back.json");
  console.log(
    config.corsOrigins.length
      ? `CORS origins: ${config.corsOrigins.join(", ")}`
      : "CORS origins: localhost/127.0.0.1 only",
  );
  if (config.authToken) console.log("Client authentication: Bearer token required");
  if (config.rateLimit > 0) {
    console.log(
      `Rate limit: ${config.rateLimit} requests per ${config.rateWindowMs} ms`,
    );
  }
  console.log(`Max request body: ${config.maxBodyBytes} bytes`);
}

async function main() {
  let raw;
  try {
    ({ raw } = readConfigFile(process.env.CONFIG_LOCATION));
  } catch (error) {
    console.error(error.message);
    console.error(
      "Copy secrets/back.json.example to secrets/back.json and add your API key.",
    );
    process.exit(1);
  }

  if (String(process.env.CORS_ORIGIN || raw.corsOrigin || "").includes("*")) {
    console.warn(
      "Warning: CORS_ORIGIN=* allows every website to call this local proxy.",
    );
  }

  try {
    const { config } = await startProxy({ config: raw, env: process.env });
    logStartup(config);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) main();
