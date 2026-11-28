#!/usr/bin/env node
// Local MCP server for Outlook/Exchange on-premise calendars over EWS. Read
// tools are free; changes use a native confirmation dialog with Allow once /
// Allow for session / Deny.

import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ActionApprovals } from "./approvals.mjs";
import { loadConfigForStartup, summarizeConfig } from "./config.mjs";
import { confirmApplication } from "./dialog.mjs";
import { createEwsClient } from "./ews.mjs";
import { passwordFromEnvironment, promptForPassword } from "./password.mjs";

export const SERVER_INFO = { name: "outlook-calendar-mcp", version: "0.2.0" };
export const PROTOCOL_VERSION = "2025-06-18";
export const CONFIRMATION_ENV = "CHAT_AI_TOOLS_CONFIRMATION";

export function askConfirmationEnabled(flag = false) {
  const value = process.env[CONFIRMATION_ENV];
  return (
    flag === true ||
    value === "1" ||
    String(value || "").toLowerCase() === "true"
  );
}

function clientDetails(params = {}) {
  const client = params?.clientInfo || {};
  const lines = [];
  if (client.name) lines.push(`Application: ${client.name}`);
  if (client.version) lines.push(`Version: ${client.version}`);
  lines.push(
    `Transport: ${
      process.env.OUTLOOK_CALENDAR_TRANSPORT === "http" ? "http" : "stdio"
    }`,
  );
  return lines.join("\n");
}

const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];
const DEFAULT_HTTP_PORT = 8768;
const MAX_QUERY_LENGTH = 200;

const TOOLS = [
  {
    name: "list_calendars",
    description:
      "List the Outlook/Exchange calendars available to the configured account. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_events",
    description:
      "List calendar events in a time range, optionally filtered by calendar or text. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        calendar_id: {
          type: "string",
          description:
            "EWS folder id, calendar display name, or the well-known name calendar. Defaults to the configured calendar.",
        },
        from: {
          type: "string",
          description: "Start of the range as ISO-8601. Default now.",
        },
        to: {
          type: "string",
          description: "End of the range as ISO-8601. Default 30 days after from.",
        },
        query: {
          type: "string",
          description:
            "Case-insensitive text filter over subject, location, organizer, and attendees.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Maximum events. Default 100.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_event",
    description:
      "Get one event by event_id, including the text body, attendees, organizer, and change key. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "event_id from list_events." },
      },
      required: ["event_id"],
      additionalProperties: false,
    },
  },
  {
    name: "find_free_busy",
    description:
      "Look up free/busy information for one or more people and suggest common meeting slots. Read-only. By default searches the next 7 days during 09:00-17:00 on weekdays in the configured timezone.",
    inputSchema: {
      type: "object",
      properties: {
        attendees: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: { type: "string", description: "Email address." },
          description: "People whose calendars should be checked.",
        },
        include_self: {
          type: "boolean",
          description:
            "Also check the configured mailbox. Default true.",
        },
        from: {
          type: "string",
          description: "Start of the search window as ISO-8601. Default now.",
        },
        to: {
          type: "string",
          description:
            "End of the search window as ISO-8601. Default 7 days after from.",
        },
        duration_minutes: {
          type: "integer",
          minimum: 5,
          maximum: 1440,
          description: "Meeting length in minutes. Default 30.",
        },
        interval_minutes: {
          type: "integer",
          minimum: 5,
          maximum: 120,
          description: "Slot granularity in minutes. Default 30.",
        },
        workday_start: {
          type: "string",
          description:
            "Earliest local start time as HH:MM in the configured timezone. Default 09:00.",
        },
        workday_end: {
          type: "string",
          description:
            "Latest local end time as HH:MM or 24:00 in the configured timezone. Default 17:00.",
        },
        weekdays_only: {
          type: "boolean",
          description: "Skip Saturday and Sunday. Default true.",
        },
        max_results: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum number of suggested slots. Default 10.",
        },
      },
      required: ["attendees"],
      additionalProperties: false,
    },
  },
  {
    name: "create_event",
    description:
      "Create a meeting and invite attendees. Requires native confirmation. Date-times are sent to Exchange as UTC; date-only values create all-day events and the end date is exclusive.",
    inputSchema: {
      type: "object",
      properties: {
        calendar_id: {
          type: "string",
          description: "Target EWS folder id or calendar name. Defaults to the configured calendar.",
        },
        subject: { type: "string", description: "Meeting title." },
        start: {
          type: "string",
          description: "ISO-8601 date-time or YYYY-MM-DD for an all-day event.",
        },
        end: {
          type: "string",
          description: "ISO-8601 date-time or YYYY-MM-DD (exclusive for all-day).",
        },
        body: { type: "string", description: "Optional text body or agenda." },
        location: { type: "string", description: "Optional location." },
        attendees: {
          type: "array",
          description: "Required people to invite.",
          items: {
            oneOf: [
              { type: "string", description: "Email address" },
              {
                type: "object",
                properties: {
                  email: { type: "string" },
                  name: { type: "string" },
                },
                required: ["email"],
                additionalProperties: false,
              },
            ],
          },
        },
        optional_attendees: {
          type: "array",
          description: "Optional people to invite.",
          items: {
            oneOf: [
              { type: "string", description: "Email address" },
              {
                type: "object",
                properties: {
                  email: { type: "string" },
                  name: { type: "string" },
                },
                required: ["email"],
                additionalProperties: false,
              },
            ],
          },
        },
        is_all_day: {
          type: "boolean",
          description: "Create an all-day event. Requires date-only start and end.",
        },
        reminder_minutes: {
          type: "integer",
          minimum: 0,
          maximum: 40320,
          description: "Reminder minutes before the start. Omit for the server default.",
        },
      },
      required: ["subject", "start", "end"],
      additionalProperties: false,
    },
  },
  {
    name: "respond_to_event",
    description:
      "Accept, tentatively accept, or decline a meeting invitation. Requires native confirmation.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "event_id from list_events." },
        change_key: {
          type: "string",
          description: "Optional change key from get_event/list_events.",
        },
        response: {
          type: "string",
          enum: ["accept", "tentative", "decline"],
          description: "Your response.",
        },
      },
      required: ["event_id", "response"],
      additionalProperties: false,
    },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name));

function textResult(value) {
  const payload =
    typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text: payload }] };
}

function errorResult(message) {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: message }, null, 2) }],
    isError: true,
  };
}

function fieldLines(values) {
  return Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => {
      if (Array.isArray(value)) return `${key}: ${value.join(", ")}`;
      return `${key}: ${String(value)}`;
    })
    .join("\n");
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

const MAX_FREE_BUSY_ATTENDEES = 50;
const MAX_FREE_BUSY_WINDOW_MS = 42 * 24 * 60 * 60 * 1000;

function freeBusyAttendees(value, ownEmail, includeSelf) {
  if (!Array.isArray(value) || !value.length) {
    throw new Error("attendees must be a non-empty array of email addresses.");
  }
  if (value.length > MAX_FREE_BUSY_ATTENDEES) {
    throw new Error(
      `attendees must contain at most ${MAX_FREE_BUSY_ATTENDEES} addresses.`,
    );
  }
  const result = [];
  const seen = new Set();
  const add = (entry) => {
    const email = typeof entry === "string" ? entry.trim() : "";
    if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new Error("attendees contains an invalid email address.");
    }
    const key = email.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(email);
    }
  };
  if (includeSelf && ownEmail) add(ownEmail);
  for (const entry of value) add(entry);
  return result;
}

function freeBusyWindow(args) {
  const from = args.from ? new Date(args.from) : new Date();
  const to = args.to ? new Date(args.to) : addDays(from, 7);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new Error("from and to must be valid ISO-8601 dates.");
  }
  if (to <= from) throw new Error("to must be after from.");
  if (to.getTime() - from.getTime() > MAX_FREE_BUSY_WINDOW_MS) {
    throw new Error("The free/busy window must be at most 42 days.");
  }
  return { from, to };
}

function optionalInteger(value, field, min, max, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

function optionalClock(value, field, fallback, allowEndOfDay = false) {
  if (value === undefined) return fallback;
  if (typeof value !== "string") {
    throw new Error(`${field} must be a time like 09:00 or 17:00.`);
  }
  const text = value.trim();
  if (allowEndOfDay && text === "24:00") return text;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) {
    throw new Error(`${field} must be a time like 09:00 or 17:00.`);
  }
  return text;
}

function requireString(value, name, maxLength = 500) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required.`);
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw new Error(`${name} must be at most ${maxLength} characters.`);
  }
  return text;
}

function optionalString(value, name, maxLength = 500) {
  if (value === undefined || value === null || value === "") return "";
  return requireString(value, name, maxLength);
}

function rejectUnknown(args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown argument: ${key}.`);
    }
  }
}

function isDateOnly(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function assertIsoDate(value, field) {
  const text = requireString(value, field, 64);
  if (isDateOnly(text)) {
    const date = new Date(`${text}T00:00:00Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
      throw new Error(`${field} must be a valid date.`);
    }
    return text;
  }
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`${field} must be a valid ISO-8601 date or timestamp.`);
  }
  return text;
}

function assertAttendees(value, field) {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array.`);
  }
  for (const entry of value) {
    const email =
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object"
          ? entry.email
          : "";
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(email.trim())) {
      throw new Error(`${field} contains an invalid email address.`);
    }
  }
}

function assertReminder(value) {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 0 || value > 40_320) {
    throw new Error(
      "reminder_minutes must be an integer between 0 and 40320.",
    );
  }
}

function attendeeSummary(attendees) {
  if (!Array.isArray(attendees) || !attendees.length) return "(none)";
  return attendees
    .map((entry) =>
      typeof entry === "string" ? entry : entry?.email || "(invalid)",
    )
    .join(", ");
}

function matchesQuery(event, query) {
  if (!query) return true;
  const needle = query.toLowerCase();
  const attendees = Array.isArray(event.attendees)
    ? event.attendees
        .map((attendee) => `${attendee?.name || ""} ${attendee?.email || ""}`)
        .join(" ")
    : "";
  const organizer = event.organizer
    ? `${event.organizer.name || ""} ${event.organizer.email || ""}`
    : "";
  return [
    event.subject,
    event.location,
    organizer,
    attendees,
    event.body,
  ]
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

function signature(parts) {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

function redactSecrets(message, config = {}) {
  let text = message;
  for (const secret of [config.password, config.accessToken]) {
    if (typeof secret === "string" && secret.length >= 4) {
      text = text.split(secret).join("[redacted]");
    }
  }
  return text;
}

export function createOutlookCalendarServer({
  client,
  approvals,
  askConfirmation = false,
  confirmApplication: confirmNewApplication,
  config = {},
} = {}) {
  if (!client || typeof client.listCalendars !== "function") {
    throw new Error("createOutlookCalendarServer needs an Outlook calendar client");
  }
  const actionApprovals =
    approvals || new ActionApprovals({ askConfirmation });

  async function callTool(name, args) {
    if (!TOOL_NAMES.has(name)) return errorResult(`Unknown tool: ${name}`);
    try {
      if (name === "list_calendars") {
        rejectUnknown(args, new Set());
        return textResult({ calendars: await client.listCalendars() });
      }

      if (name === "list_events") {
        rejectUnknown(
          args,
          new Set(["calendar_id", "from", "to", "query", "limit"]),
        );
        const from = args.from ? new Date(args.from) : new Date();
        const to = args.to ? new Date(args.to) : addDays(from, 30);
        if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
          throw new Error("from and to must be valid ISO-8601 dates.");
        }
        if (to <= from) throw new Error("to must be after from.");
        let limit;
        if (args.limit !== undefined) {
          limit = Number(args.limit);
          if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
            throw new Error("limit must be an integer between 1 and 500.");
          }
        }
        const query = optionalString(args.query, "query", MAX_QUERY_LENGTH);
        const result = await client.listEvents({
          calendarId: args.calendar_id
            ? requireString(args.calendar_id, "calendar_id", 2048)
            : undefined,
          start: from.toISOString(),
          end: to.toISOString(),
          limit,
        });
        if (!query) return textResult(result);
        const events = (result.events || []).filter((event) =>
          matchesQuery(event, query),
        );
        return textResult({
          ...result,
          events,
          total: events.length,
          truncated: result.truncated === true,
        });
      }

      if (name === "get_event") {
        rejectUnknown(args, new Set(["event_id"]));
        return textResult(
          await client.getEvent({
            id: requireString(args.event_id, "event_id", 2048),
          }),
        );
      }

      if (name === "find_free_busy") {
        rejectUnknown(
          args,
          new Set([
            "attendees",
            "include_self",
            "from",
            "to",
            "duration_minutes",
            "interval_minutes",
            "workday_start",
            "workday_end",
            "weekdays_only",
            "max_results",
          ]),
        );
        if (
          args.include_self !== undefined &&
          typeof args.include_self !== "boolean"
        ) {
          throw new Error("include_self must be a boolean.");
        }
        if (
          args.weekdays_only !== undefined &&
          typeof args.weekdays_only !== "boolean"
        ) {
          throw new Error("weekdays_only must be a boolean.");
        }
        const includeSelf = args.include_self !== false;
        const weekdaysOnly = args.weekdays_only !== false;
        const attendees = freeBusyAttendees(
          args.attendees,
          includeSelf ? config.email : "",
          includeSelf,
        );
        const { from, to } = freeBusyWindow(args);
        const workdayStart = optionalClock(
          args.workday_start,
          "workday_start",
          "09:00",
        );
        const workdayEnd = optionalClock(
          args.workday_end,
          "workday_end",
          "17:00",
          true,
        );
        if (workdayStart >= workdayEnd) {
          throw new Error("workday_start must be before workday_end.");
        }
        return textResult(
          await client.findFreeBusy({
            attendees,
            start: from.toISOString(),
            end: to.toISOString(),
            durationMinutes: optionalInteger(
              args.duration_minutes,
              "duration_minutes",
              5,
              1440,
              30,
            ),
            intervalMinutes: optionalInteger(
              args.interval_minutes,
              "interval_minutes",
              5,
              120,
              30,
            ),
            workdayStart,
            workdayEnd,
            weekdaysOnly,
            maxResults: optionalInteger(
              args.max_results,
              "max_results",
              1,
              50,
              10,
            ),
          }),
        );
      }

      if (name === "create_event") {
        rejectUnknown(
          args,
          new Set([
            "calendar_id",
            "subject",
            "start",
            "end",
            "body",
            "location",
            "attendees",
            "optional_attendees",
            "is_all_day",
            "reminder_minutes",
          ]),
        );
        if (config.readOnly) {
          throw new Error("The calendar configuration is read-only.");
        }
        const subject = requireString(args.subject, "subject", 500);
        const start = assertIsoDate(args.start, "start");
        const end = assertIsoDate(args.end, "end");
        if (isDateOnly(start) !== isDateOnly(end)) {
          throw new Error(
            "start and end must both be dates or both be date-times.",
          );
        }
        if (new Date(end).getTime() <= new Date(start).getTime()) {
          throw new Error("end must be after start.");
        }
        if (
          args.is_all_day !== undefined &&
          typeof args.is_all_day !== "boolean"
        ) {
          throw new Error("is_all_day must be a boolean.");
        }
        if (args.is_all_day === true && !isDateOnly(start)) {
          throw new Error("is_all_day requires date-only start and end.");
        }
        if (args.is_all_day === false && isDateOnly(start)) {
          throw new Error(
            "is_all_day cannot be false for date-only start and end.",
          );
        }
        assertAttendees(args.attendees, "attendees");
        assertAttendees(args.optional_attendees, "optional_attendees");
        assertReminder(args.reminder_minutes);
        const body = optionalString(args.body, "body", 50_000);
        const location = optionalString(args.location, "location", 1000);
        await actionApprovals.require(
          `create_event:${signature([subject, start, end])}`,
          "create an Outlook calendar meeting",
          fieldLines({
            title: subject,
            start,
            end,
            calendar: args.calendar_id || config.defaultCalendar || "calendar",
            location: args.location,
            attendees: attendeeSummary(args.attendees),
            optional_attendees: attendeeSummary(args.optional_attendees),
            invitations_sent: config.sendInvitations !== false,
          }),
        );
        return textResult(
          await client.createEvent({
            calendarId: args.calendar_id
              ? requireString(args.calendar_id, "calendar_id", 2048)
              : undefined,
            subject,
            start,
            end,
            body,
            location,
            attendees: args.attendees,
            optionalAttendees: args.optional_attendees,
            isAllDay: args.is_all_day,
            reminderMinutes: args.reminder_minutes,
            sendInvitations: config.sendInvitations !== false,
          }),
        );
      }

      if (name === "respond_to_event") {
        rejectUnknown(
          args,
          new Set(["event_id", "change_key", "response"]),
        );
        if (config.readOnly) {
          throw new Error("The calendar configuration is read-only.");
        }
        const eventId = requireString(args.event_id, "event_id", 2048);
        const response = requireString(args.response, "response", 20);
        if (!["accept", "tentative", "decline"].includes(response)) {
          throw new Error("response must be accept, tentative, or decline.");
        }
        let changeKey = optionalString(args.change_key, "change_key", 2048);
        await actionApprovals.require(
          `respond_to_event:${signature([eventId, response])}`,
          "respond to an Outlook calendar invitation",
          fieldLines({ event_id: eventId, response }),
        );
        if (!changeKey) {
          const event = await client.getEvent({ id: eventId });
          changeKey = event.change_key || "";
        }
        return textResult(
          await client.respondToEvent({
            id: eventId,
            changeKey,
            response,
          }),
        );
      }

      return errorResult(`Unknown tool: ${name}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResult(redactSecrets(message, config));
    }
  }

  return {
    async handle(method, params = {}) {
      switch (method) {
        case "initialize": {
          if (confirmNewApplication) {
            const choice = await confirmNewApplication({
              action: "connect to the Outlook calendar server",
              details: clientDetails(params),
            });
            if (choice === "deny") {
              const error = new Error(
                "The user denied the new application connection.",
              );
              error.code = -32000;
              throw error;
            }
          }
          return {
            protocolVersion: params.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions:
              "Outlook/Exchange calendar access over EWS. Reading calendars, events, and other people's free/busy information is free. Creating meetings and responding to invitations follows the ask-confirmation policy. Every new application connection is confirmed separately. Times are sent to Exchange as UTC. Date-only events are all-day and their end date is exclusive. Invitations are optional and follow the server configuration. find_free_busy suggests common slots during local working hours by default.",
          };
        }
        case "ping":
          return {};
        case "tools/list":
          return { tools: TOOLS };
        case "tools/call":
          return callTool(
            params?.name,
            params?.arguments && typeof params.arguments === "object"
              ? params.arguments
              : {},
          );
        default: {
          const error = new Error(`Method not found: ${method}`);
          error.code = -32601;
          throw error;
        }
      }
    },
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

function hashValue(value) {
  return createHash("sha256").update(String(value)).digest();
}

function bearerMatches(request, expected) {
  const header = request.headers.authorization;
  if (typeof header !== "string") return false;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  return timingSafeEqual(hashValue(match[1].trim()), hashValue(expected));
}

/**
 * Resolve a bind address and refuse anything that is not loopback.
 */
export function assertLoopbackHost(value) {
  const requested = value || "127.0.0.1";
  if (!LOOPBACK_HOSTS.includes(requested)) {
    throw new Error(
      `Refusing to listen on ${requested}: outlook-calendar-mcp only binds to loopback.`,
    );
  }
  return requested === "[::1]" ? "::1" : requested;
}

export function createHttpServer({ mcp, token = "", corsOrigins } = {}) {
  if (!mcp || typeof mcp.handle !== "function") {
    throw new Error("createHttpServer needs an MCP handler");
  }
  const bearer = typeof token === "string" ? token.trim() : "";
  const origins =
    corsOrigins ??
    resolveCorsOrigins(process.env.OUTLOOK_CALENDAR_CORS_ORIGIN || "");

  return http.createServer(async (request, response) => {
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
      sendJson(response, 200, { ok: true });
      return;
    }
    if (url.pathname !== "/mcp") {
      sendJson(response, 404, { error: "Not found" });
      return;
    }
    if (bearer && !bearerMatches(request, bearer)) {
      response.setHeader(
        "WWW-Authenticate",
        'Bearer realm="outlook-calendar-mcp"',
      );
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

    let raw;
    try {
      raw = await readRequestBody(request);
    } catch (error) {
      sendJson(response, 413, { error: error.message });
      return;
    }
    let message;
    try {
      message = JSON.parse(raw.toString("utf8"));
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
      sendJson(response, 200, { jsonrpc: "2.0", id: message.id, result });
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
}

function parseCliConfig(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--config" && argv[index + 1]) return argv[index + 1];
    if (argv[index].startsWith("--config=")) return argv[index].slice(9);
  }
  return "";
}

async function loadConfigOrExit(configLocation) {
  try {
    return await loadConfigForStartup(configLocation, {
      password: passwordFromEnvironment(),
      promptPassword: promptForPassword,
    });
  } catch (error) {
    console.error(
      `outlook-calendar-mcp: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}

async function mainHttp(configLocation) {
  let host;
  try {
    host = assertLoopbackHost(process.env.HOST || "127.0.0.1");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const requestedPort = Number(
    process.env.OUTLOOK_CALENDAR_HTTP_PORT || DEFAULT_HTTP_PORT,
  );
  const port =
    Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
      ? requestedPort
      : DEFAULT_HTTP_PORT;
  const corsOrigins = resolveCorsOrigins(
    process.env.OUTLOOK_CALENDAR_CORS_ORIGIN || "",
  );
  const token = (process.env.OUTLOOK_CALENDAR_TOKEN || "").trim();

  const config = await loadConfigOrExit(configLocation);
  const client = createEwsClient(config);
  const askConfirmation = askConfirmationEnabled(
    process.argv.includes("--ask-confirmation"),
  );
  const mcp = createOutlookCalendarServer({
    client,
    config,
    askConfirmation,
    confirmApplication,
  });
  const server = createHttpServer({ mcp, token, corsOrigins });

  server.on("error", (error) => {
    console.error(`outlook-calendar-mcp HTTP server error: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, host, () => {
    const address = server.address();
    const actualPort =
      typeof address === "object" && address ? address.port : port;
    const displayHost = host === "::1" ? "[::1]" : host;
    console.log(
      `outlook-calendar-mcp HTTP server listening on ${displayHost}:${actualPort}`,
    );
    console.log("Use the following MCP endpoint in Chat AI:");
    console.log(`http://${displayHost}:${actualPort}/mcp`);
    console.log(`Outlook calendar config: ${config.configPath}`);
    const authLabel =
      config.authType === "bearer"
        ? "Bearer access token"
        : config.authType === "ntlm"
          ? "NTLM"
          : "Basic";
    console.log(`Authentication to Exchange: ${authLabel}`);
    console.log(
      corsOrigins.length
        ? `CORS origins: ${corsOrigins.join(", ")}`
        : "CORS origins: localhost/127.0.0.1 and *.chat-ai.academiccloud.de",
    );
    console.log(
      token
        ? "MCP authentication: Bearer token required"
        : "MCP authentication: disabled (set OUTLOOK_CALENDAR_TOKEN to require a Bearer token)",
    );
    console.log(
      askConfirmation
        ? "Confirmation: calendar changes ask; every new application connection asks."
        : "Confirmation: calendar changes are auto-approved; set --ask-confirmation or CHAT_AI_TOOLS_CONFIRMATION=true to ask. Every new application connection still asks.",
    );
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function mainStdio(configLocation) {
  const config = await loadConfigOrExit(configLocation);
  const client = createEwsClient(config);
  const askConfirmation = askConfirmationEnabled(
    process.argv.includes("--ask-confirmation"),
  );
  const mcp = createOutlookCalendarServer({
    client,
    config,
    askConfirmation,
    confirmApplication,
  });

  process.stdin.setEncoding("utf8");
  let buffer = "";
  let queue = Promise.resolve();
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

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
        console.error(`outlook-calendar-mcp: ${error?.message || error}`);
      });
    }
  });
  process.stdin.on("end", () => queue.finally(() => process.exit(0)));
  process.stdout.on("error", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => process.exit(0));
  }

  const summary = summarizeConfig(config);
  console.error(
    `outlook-calendar-mcp ready (stdio). Config: ${summary.configPath}. ${
      askConfirmation
        ? "Changes require native confirmation."
        : "Changes are auto-approved; set --ask-confirmation or CHAT_AI_TOOLS_CONFIRMATION=true to ask."
    } Every new application connection asks.`,
  );
}

async function main() {
  const configLocation = parseCliConfig(process.argv.slice(2));
  const useHttp =
    process.argv.includes("--http") ||
    process.env.OUTLOOK_CALENDAR_TRANSPORT === "http";
  if (useHttp) await mainHttp(configLocation);
  else await mainStdio(configLocation);
}

function fail(error) {
  console.error(
    `outlook-calendar-mcp: ${error instanceof Error ? error.message : error}`,
  );
  process.exit(1);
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

if (process.env.MCP_SEA === "1") main().catch(fail);
else if (isMainModule()) main().catch(fail);
