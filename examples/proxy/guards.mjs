// Small, dependency-free guards for the example proxy.
//
// These helpers are pure so the proxy can be tested without a network. They
// never log tokens or request bodies.

import { timingSafeEqual } from "node:crypto";

/**
 * Extract a Bearer token from an Authorization header.
 * Returns an empty string when the header is missing or malformed.
 */
export function bearerToken(header) {
  if (typeof header !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : "";
}

/**
 * Compare a provided token with the configured one in constant time.
 * An empty expected token disables authentication.
 */
export function tokensMatch(provided, expected) {
  if (!expected) return true;
  if (typeof provided !== "string" || !provided) return false;

  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Fixed-window rate limiter keyed by an arbitrary string (the client address).
 *
 * A limit of 0 disables limiting. Expired buckets are pruned lazily so a
 * long-running proxy cannot grow without bound.
 */
export function createFixedWindowLimiter({
  limit = 0,
  windowMs = 60_000,
  now = () => Date.now(),
} = {}) {
  const normalizedLimit = Number.isFinite(limit) ? Math.trunc(limit) : 0;
  const normalizedWindow = Number.isFinite(windowMs) ? Math.trunc(windowMs) : 0;
  const enabled = normalizedLimit > 0 && normalizedWindow > 0;
  const buckets = new Map();

  function prune(nowMs) {
    if (buckets.size < 1024) return;
    for (const [key, bucket] of buckets) {
      if (nowMs >= bucket.resetAt) buckets.delete(key);
    }
  }

  return {
    enabled,
    limit: enabled ? normalizedLimit : 0,
    windowMs: enabled ? normalizedWindow : 0,

    check(key) {
      if (!enabled) {
        return { allowed: true, limit: 0, remaining: 0, retryAfterSeconds: 0 };
      }

      const nowMs = now();
      let bucket = buckets.get(key);
      if (!bucket || nowMs >= bucket.resetAt) {
        bucket = { count: 0, resetAt: nowMs + normalizedWindow };
        buckets.set(key, bucket);
        prune(nowMs);
      }

      if (bucket.count >= normalizedLimit) {
        return {
          allowed: false,
          limit: normalizedLimit,
          remaining: 0,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((bucket.resetAt - nowMs) / 1000),
          ),
        };
      }

      bucket.count += 1;
      return {
        allowed: true,
        limit: normalizedLimit,
        remaining: Math.max(0, normalizedLimit - bucket.count),
        retryAfterSeconds: 0,
      };
    },

    reset() {
      buckets.clear();
    },
  };
}

/**
 * Read a request body with a hard size cap.
 * Rejects with `error.status = 413` when the cap is exceeded.
 */
export function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (message) => {
      if (settled) return;
      settled = true;
      const error = new Error(message);
      error.status = 413;
      reject(error);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail("Request body is too large");
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}
