export const SNAPSHOT_ATTR = "data-chromium-mcp-id";
export const SESSION_GRANTS_KEY = "grants";

export function originOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function tabGrantKey(tabId, url) {
  const origin = originOf(url);
  if (!Number.isInteger(tabId) || !origin) return null;
  return `${tabId}|${origin}`;
}

export function isControllableUrl(url) {
  return originOf(url) !== null;
}

export function normalizeNavigationUrl(input) {
  if (typeof input !== "string" || !input.trim()) {
    throw new Error("The url argument is required.");
  }
  let parsed;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new Error("Use an absolute http:// or https:// URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Blocked URL scheme "${parsed.protocol}". Only http and https are allowed.`,
    );
  }
  return parsed.toString();
}

export function canAutoApproveTab({ suppressConsent, managed }) {
  return suppressConsent === true && managed === true;
}

/**
 * Whether a page origin is covered by an `externally_connectable` match pattern.
 * Chrome ignores ports in match patterns; so does this check.
 */
export function originMatchesMatchPattern(pattern, origin) {
  try {
    // Parse the match pattern manually: Chrome's URL parser percent-encodes the
    // host wildcard "*" as "%2A", which would break subdomain matching.
    const text = String(pattern);
    const schemeEnd = text.indexOf("://");
    if (schemeEnd <= 0) return false;
    const scheme = text.slice(0, schemeEnd).toLowerCase();
    const host = text
      .slice(schemeEnd + 3)
      .split("/", 1)[0]
      .toLowerCase();
    const parsedOrigin = new URL(origin);
    if (`${scheme}:` !== parsedOrigin.protocol) return false;
    const target = parsedOrigin.hostname.toLowerCase();
    if (host.startsWith("*.")) {
      const suffix = host.slice(2);
      return target === suffix || target.endsWith(`.${suffix}`);
    }
    return host === target;
  } catch {
    return false;
  }
}
