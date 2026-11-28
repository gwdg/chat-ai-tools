import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_TIMEOUT_MS = 30_000;

export function resolveConfigPath(value) {
  return path.resolve(
    value || process.env.OUTLOOK_CALENDAR_CONFIG || "./secrets/outlook-calendar.json",
  );
}

export function assertAllowedEwsUrl(value, field = "ewsUrl") {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} is required.`);
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${field} must be an absolute URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${field} must use http or https.`);
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(
      `${field} must use https, except for localhost/127.0.0.1 testing.`,
    );
  }
  if (url.username || url.password) {
    throw new Error(`${field} must not contain credentials.`);
  }
  return url.toString();
}

export function assertAllowedTimezone(value, field = "timezone") {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} is required.`);
  }
  const timezone = value.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
  } catch {
    throw new Error(`${field} must be a valid IANA timezone.`);
  }
  return timezone;
}

function optionalNonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function parseTimeout(raw) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error("timeoutMs must be a number.");
  }
  const timeoutMs = Math.trunc(value);
  if (timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(
      `timeoutMs must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`,
    );
  }
  return timeoutMs;
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Outlook calendar config must be a JSON object.");
  }

  const ewsUrl = assertAllowedEwsUrl(raw.ewsUrl);
  const requestedAuthType = optionalNonEmpty(raw.authType).toLowerCase();
  if (
    requestedAuthType &&
    !["basic", "ntlm", "bearer"].includes(requestedAuthType)
  ) {
    throw new Error("authType must be basic, ntlm, or bearer.");
  }
  const accessToken = optionalNonEmpty(raw.accessToken);
  if (accessToken && requestedAuthType && requestedAuthType !== "bearer") {
    throw new Error("accessToken cannot be combined with authType basic or ntlm.");
  }
  if (requestedAuthType === "bearer" && !accessToken) {
    throw new Error("accessToken is required for authType bearer.");
  }
  const authType = accessToken ? "bearer" : requestedAuthType || "basic";
  const username = optionalNonEmpty(raw.username);
  const password = optionalNonEmpty(raw.password);

  if (authType !== "bearer") {
    if (!username) throw new Error("username is required without an accessToken.");
    if (!password) throw new Error("password is required without an accessToken.");
  }

  const email = optionalNonEmpty(raw.email);
  if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new Error("email must be a valid email address.");
  }

  const timeoutMs = parseTimeout(raw.timeoutMs);
  const timezone = optionalNonEmpty(raw.timezone)
    ? assertAllowedTimezone(raw.timezone)
    : "Europe/Berlin";

  return {
    ewsUrl,
    authType,
    username: authType === "bearer" ? "" : username,
    password: authType === "bearer" ? "" : password,
    accessToken,
    ntlmDomain: authType === "ntlm" ? optionalNonEmpty(raw.ntlmDomain) : "",
    ntlmWorkstation:
      authType === "ntlm" ? optionalNonEmpty(raw.ntlmWorkstation) : "",
    email: email.toLowerCase(),
    defaultCalendar: optionalNonEmpty(raw.defaultCalendar) || "calendar",
    timezone,
    readOnly: raw.readOnly === true,
    sendInvitations: raw.sendInvitations !== false,
    timeoutMs,
  };
}

function readRawConfig(configPath) {
  if (!existsSync(configPath)) {
    throw new Error(
      `Outlook calendar config not found: ${configPath}. Copy secrets/outlook-calendar.example.json and edit it, or run make.`,
    );
  }
  try {
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not parse Outlook calendar config ${configPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function loadConfig(location) {
  const configPath = resolveConfigPath(location);
  return { ...validateConfig(readRawConfig(configPath)), configPath };
}

/**
 * Load the config for a server start. When the file has a username but no
 * password (and no access token), a password supplied by the caller or an
 * interactive prompt is used for this process only. Nothing is written back to
 * disk.
 */
export async function loadConfigForStartup(
  location,
  { password = "", promptPassword } = {},
) {
  const configPath = resolveConfigPath(location);
  const raw = readRawConfig(configPath);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const useToken = optionalNonEmpty(raw.accessToken);
    if (!useToken && !optionalNonEmpty(raw.password)) {
      const provided = optionalNonEmpty(password);
      if (provided) {
        raw.password = provided;
      } else if (typeof promptPassword === "function") {
        raw.password = await promptPassword({
          username: optionalNonEmpty(raw.username),
          ewsUrl: typeof raw.ewsUrl === "string" ? raw.ewsUrl : "",
        });
      }
    }
  }
  return { ...validateConfig(raw), configPath };
}

/**
 * Safe configuration summary for logs and tool output. Never includes
 * credentials or the access token.
 */
export function summarizeConfig(config = {}) {
  return {
    ewsUrl: typeof config.ewsUrl === "string" ? config.ewsUrl : "",
    authType: config.authType || "",
    email: config.email || "",
    defaultCalendar: config.defaultCalendar || "calendar",
    timezone: config.timezone || "Europe/Berlin",
    readOnly: config.readOnly === true,
    sendInvitations: config.sendInvitations !== false,
    timeoutMs: config.timeoutMs || DEFAULT_TIMEOUT_MS,
    configPath: config.configPath || "",
  };
}
