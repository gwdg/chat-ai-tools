import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import {
  bearerToken,
  createFixedWindowLimiter,
  tokensMatch,
} from "../examples/proxy/guards.mjs";
import { startProxy } from "../examples/proxy/server.mjs";

const silentLogger = { log() {}, warn() {}, error() {} };

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function startUpstream({ delayMs = 0, onRequest } = {}) {
  const server = http.createServer((req, res) => {
    onRequest?.(req);
    if (delayMs > 0) {
      setTimeout(() => respond(req, res), delayMs);
      return;
    }
    respond(req, res);
  });
  const port = await listen(server);
  return { server, port };
}

function respond(req, res) {
  if ((req.url || "").endsWith("/models")) {
    const body = JSON.stringify({
      data: [{ id: "upstream-model", object: "model" }],
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
    return;
  }

  if ((req.url || "").endsWith("/chat/completions")) {
    req.resume();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
    );
    return;
  }

  res.writeHead(404);
  res.end();
}

function request(port, pathname, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function startTestProxy({ upstreamPort, env = {}, raw = {} } = {}) {
  const started = await startProxy({
    config: {
      apiEndpoint: `http://127.0.0.1:${upstreamPort}/v1`,
      apiKey: "test-key",
      model: "test-model",
      systemPrompt: "test",
      maxMessages: 10,
      maxInputChars: 1000,
      ...raw,
    },
    env: { HOST: "127.0.0.1", PORT: "0", ...env },
    logger: silentLogger,
  });
  return started;
}

test("bearerToken parses only Bearer headers", () => {
  assert.equal(bearerToken("Bearer abc"), "abc");
  assert.equal(bearerToken("bearer  abc "), "abc");
  assert.equal(bearerToken("Basic abc"), "");
  assert.equal(bearerToken(undefined), "");
});

test("tokensMatch compares without accepting partial tokens", () => {
  assert.equal(tokensMatch("secret", "secret"), true);
  assert.equal(tokensMatch("secre", "secret"), false);
  assert.equal(tokensMatch("", "secret"), false);
  assert.equal(tokensMatch("anything", ""), true);
});

test("fixed-window limiter allows, denies, and resets", () => {
  let now = 1000;
  const limiter = createFixedWindowLimiter({
    limit: 2,
    windowMs: 5000,
    now: () => now,
  });

  assert.equal(limiter.check("client").allowed, true);
  assert.equal(limiter.check("client").allowed, true);
  const denied = limiter.check("client");
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterSeconds, 5);

  now += 5001;
  assert.equal(limiter.check("client").allowed, true);
});

test("health stays public and requires no authentication", async (t) => {
  const upstream = await startUpstream();
  const proxy = await startTestProxy({
    upstreamPort: upstream.port,
    env: { PROXY_AUTH_TOKEN: "secret" },
  });
  t.after(async () => {
    await close(proxy.server);
    await close(upstream.server);
  });

  const response = await request(proxy.config.port, "/health");
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { ok: true });
});

test("configured bearer token protects models and chat", async (t) => {
  let upstreamCalls = 0;
  const upstream = await startUpstream({
    onRequest: () => {
      upstreamCalls += 1;
    },
  });
  const proxy = await startTestProxy({
    upstreamPort: upstream.port,
    env: { PROXY_AUTH_TOKEN: "secret" },
  });
  t.after(async () => {
    await close(proxy.server);
    await close(upstream.server);
  });

  const unauthorized = await request(proxy.config.port, "/models");
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers["www-authenticate"], "Bearer");
  assert.equal(upstreamCalls, 0);

  const authorized = await request(proxy.config.port, "/models", {
    headers: { Authorization: "Bearer secret" },
  });
  assert.equal(authorized.status, 200);
  assert.equal(upstreamCalls, 1);
});

test("rate limit returns 429 and ignores health requests", async (t) => {
  const upstream = await startUpstream();
  const proxy = await startTestProxy({
    upstreamPort: upstream.port,
    env: { PROXY_RATE_LIMIT: "2", PROXY_RATE_WINDOW_MS: "60000" },
  });
  t.after(async () => {
    await close(proxy.server);
    await close(upstream.server);
  });

  assert.equal((await request(proxy.config.port, "/models")).status, 200);
  assert.equal((await request(proxy.config.port, "/models")).status, 200);

  for (let i = 0; i < 5; i += 1) {
    assert.equal((await request(proxy.config.port, "/health")).status, 200);
  }

  const limited = await request(proxy.config.port, "/models");
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
  assert.equal(JSON.parse(limited.body).error, "Too many requests");
});

test("oversized request bodies return 413", async (t) => {
  const upstream = await startUpstream();
  const proxy = await startTestProxy({
    upstreamPort: upstream.port,
    env: { PROXY_MAX_BODY_BYTES: "256" },
  });
  t.after(async () => {
    await close(proxy.server);
    await close(upstream.server);
  });

  const response = await request(proxy.config.port, "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "x".repeat(1024) }] }),
  });
  assert.equal(response.status, 413);
});

test("a slow upstream returns 504", async (t) => {
  const upstream = await startUpstream({ delayMs: 300 });
  const proxy = await startTestProxy({
    upstreamPort: upstream.port,
    env: { PROXY_UPSTREAM_TIMEOUT_MS: "50" },
  });
  t.after(async () => {
    await close(proxy.server);
    await close(upstream.server);
  });

  const response = await request(proxy.config.port, "/models");
  assert.equal(response.status, 504);
});

test("CORS preflight stays unauthenticated", async (t) => {
  const upstream = await startUpstream();
  const proxy = await startTestProxy({
    upstreamPort: upstream.port,
    env: { PROXY_AUTH_TOKEN: "secret" },
  });
  t.after(async () => {
    await close(proxy.server);
    await close(upstream.server);
  });

  const response = await request(proxy.config.port, "/chat/completions", {
    method: "OPTIONS",
    headers: {
      Origin: "http://127.0.0.1:8080",
      "Access-Control-Request-Method": "POST",
    },
  });
  assert.equal(response.status, 204);
  assert.equal(
    response.headers["access-control-allow-origin"],
    "http://127.0.0.1:8080",
  );
});
