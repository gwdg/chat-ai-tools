// Minimal Exchange Web Services (EWS) SOAP client. Only the operations this MCP
// server needs are implemented. Every value is escaped, responses are treated as
// untrusted, and credentials never appear in errors or results.

import { XMLParser } from "fast-xml-parser";

const NS_SOAP = "http://schemas.xmlsoap.org/soap/envelope/";
const NS_TYPES = "http://schemas.microsoft.com/exchange/services/2006/types";
const NS_MESSAGES = "http://schemas.microsoft.com/exchange/services/2006/messages";
const EWS_VERSION = "Exchange2013_SP1";

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_ITEM_ID_LENGTH = 2048;
const MAX_CHANGE_KEY_LENGTH = 2048;
const MAX_SUBJECT_LENGTH = 500;
const MAX_LOCATION_LENGTH = 1000;
const MAX_BODY_LENGTH = 50_000;
const MAX_ATTENDEE_NAME_LENGTH = 200;
const MAX_ATTENDEE_EMAIL_LENGTH = 320;
const MAX_REMINDER_MINUTES = 40_320;

const CALENDAR_ITEM_PROPERTIES = [
  "item:Subject",
  "calendar:Start",
  "calendar:End",
  "calendar:Location",
  "calendar:IsAllDayEvent",
  "calendar:IsCancelled",
  "calendar:Organizer",
  "calendar:RequiredAttendees",
  "calendar:OptionalAttendees",
  "calendar:MyResponseType",
];

const EVENT_DETAIL_PROPERTIES = [
  ...CALENDAR_ITEM_PROPERTIES,
  "item:Body",
];

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
  htmlEntities: false,
  processEntities: true,
});

const RESPONSES = new Set(["accept", "tentative", "decline"]);

const RESPONSE_ITEM_TAGS = {
  accept: "AcceptItem",
  tentative: "TentativelyAcceptItem",
  decline: "DeclineItem",
};

export function escapeXml(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function asArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "object" && typeof value["#text"] === "string") {
    return value["#text"];
  }
  return "";
}

function cleanField(value, maxLength = 2000) {
  const text = textOf(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function cleanLine(value, maxLength = 500) {
  return cleanField(value, maxLength).replace(/\s+/g, " ").trim();
}

function cleanServerText(value, maxLength = 300) {
  const text =
    value && typeof value === "object" ? textOf(value) : String(value ?? "");
  return text
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function parseBoolean(value) {
  return cleanLine(value, 20).toLowerCase() === "true";
}

function parseEwsDate(value) {
  const text = cleanLine(value, 64);
  if (!text) return "";
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return "";
  return toUtc(date);
}

export function toUtc(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function assertNotTooLong(value, field, maxLength) {
  if (value.length > maxLength) {
    throw new Error(`${field} must be at most ${maxLength} characters.`);
  }
}

function requireText(value, field, maxLength) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} is required.`);
  }
  const text = value.trim();
  assertNotTooLong(text, field, maxLength);
  return text;
}

function optionalText(value, field, maxLength) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") {
    throw new Error(`${field} must be a string.`);
  }
  const text = value.trim();
  assertNotTooLong(text, field, maxLength);
  return text;
}

function requireItemId(value, field = "event_id") {
  const id = requireText(value, field, MAX_ITEM_ID_LENGTH);
  if (/[\u0000-\u001F\u007F]/.test(id)) {
    throw new Error(`${field} contains invalid characters.`);
  }
  return id;
}

function optionalChangeKey(value) {
  if (value === undefined || value === null || value === "") return "";
  return requireText(value, "change_key", MAX_CHANGE_KEY_LENGTH);
}

function normalizeAttendees(values, ownEmail, field) {
  if (values === undefined || values === null) return [];
  if (!Array.isArray(values)) {
    throw new Error(`${field} must be an array.`);
  }
  const seen = new Set([ownEmail]);
  const result = [];
  for (const entry of values) {
    let email = "";
    let name = "";
    if (typeof entry === "string") {
      email = entry.trim();
    } else if (entry && typeof entry === "object") {
      email = typeof entry.email === "string" ? entry.email.trim() : "";
      name = typeof entry.name === "string" ? entry.name.trim() : "";
    }
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new Error(
        `Invalid ${field} email address: ${cleanLine(email, 120) || "(empty)"}.`,
      );
    }
    assertNotTooLong(email, `${field} email`, MAX_ATTENDEE_EMAIL_LENGTH);
    assertNotTooLong(name, `${field} name`, MAX_ATTENDEE_NAME_LENGTH);
    const normalized = email.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push({ email, name });
  }
  return result;
}

function normalizeReminder(value) {
  if (value === undefined || value === null || value === "") return null;
  const minutes = Number(value);
  if (
    !Number.isInteger(minutes) ||
    minutes < 0 ||
    minutes > MAX_REMINDER_MINUTES
  ) {
    throw new Error(
      `reminder_minutes must be an integer between 0 and ${MAX_REMINDER_MINUTES}.`,
    );
  }
  return minutes;
}

function zoneOffsetMs(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = formatter.formatToParts(date);
  const valueOf = (type) =>
    Number(parts.find((part) => part.type === type)?.value);
  let hour = valueOf("hour");
  if (hour === 24) hour = 0;
  const asUtc = Date.UTC(
    valueOf("year"),
    valueOf("month") - 1,
    valueOf("day"),
    hour,
    valueOf("minute"),
    valueOf("second"),
  );
  return asUtc - date.getTime();
}

function zonedDateToUtc(text, timeZone) {
  const [year, month, day] = text.split("-").map(Number);
  const midnight = Date.UTC(year, month - 1, day);
  let guess = midnight;
  for (let index = 0; index < 2; index += 1) {
    guess = midnight - zoneOffsetMs(new Date(guess), timeZone);
  }
  return new Date(guess);
}

function parseDateInput(value, field, timeZone) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} is required.`);
  }
  const text = value.trim();
  if (text.length > 64) throw new Error(`${field} is not a valid date.`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [year, month, day] = text.split("-").map(Number);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      throw new Error(`${field} must be a valid date.`);
    }
    return {
      dateOnly: true,
      js: zonedDateToUtc(text, timeZone),
    };
  }
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`${field} must be a valid ISO-8601 date or timestamp.`);
  }
  return { dateOnly: false, js: date };
}

function envelope(bodyXml) {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="${NS_SOAP}" xmlns:t="${NS_TYPES}" xmlns:m="${NS_MESSAGES}">
  <soap:Header>
    <t:RequestServerVersion Version="${EWS_VERSION}"/>
  </soap:Header>
  <soap:Body>${bodyXml}</soap:Body>
</soap:Envelope>`;
}

function folderIdXml(folder) {
  if (folder.kind === "distinguished") {
    return `<t:DistinguishedFolderId Id="${escapeXml(folder.id)}"/>`;
  }
  return `<t:FolderId Id="${escapeXml(folder.id)}"/>`;
}

function itemIdXml({ id, changeKey = "" }) {
  const change = changeKey ? ` ChangeKey="${escapeXml(changeKey)}"` : "";
  return `<t:ItemId Id="${escapeXml(id)}"${change}/>`;
}

function attendeeXml(tag, attendees) {
  if (!attendees.length) return "";
  const entries = attendees
    .map((attendee) => {
      const name = attendee.name
        ? `<t:Name>${escapeXml(attendee.name)}</t:Name>`
        : "";
      return `<t:Attendee><t:Mailbox>${name}<t:EmailAddress>${escapeXml(
        attendee.email,
      )}</t:EmailAddress><t:RoutingType>SMTP</t:RoutingType></t:Mailbox></t:Attendee>`;
    })
    .join("");
  return `<t:${tag}>${entries}</t:${tag}>`;
}

function additionalProperties(fields) {
  return `<t:AdditionalProperties>${fields
    .map((field) => `<t:FieldURI FieldURI="${escapeXml(field)}"/>`)
    .join("")}</t:AdditionalProperties>`;
}

function findFolderBody() {
  return `<m:FindFolder Traversal="Shallow">
  <m:FolderShape><t:BaseShape>AllProperties</t:BaseShape></m:FolderShape>
  <m:IndexedPageFolderView MaxEntriesReturned="200" Offset="0" BasePoint="Beginning"/>
  <m:ParentFolderIds><t:DistinguishedFolderId Id="msgfolderroot"/></m:ParentFolderIds>
</m:FindFolder>`;
}

function findItemBody(folder, start, end, limit) {
  return `<m:FindItem Traversal="Shallow">
  <m:ItemShape>
    <t:BaseShape>IdOnly</t:BaseShape>
    ${additionalProperties(CALENDAR_ITEM_PROPERTIES)}
  </m:ItemShape>
  <m:CalendarView MaxEntriesReturned="${limit}" StartDate="${escapeXml(
    toUtc(start),
  )}" EndDate="${escapeXml(toUtc(end))}"/>
  <m:ParentFolderIds>${folderIdXml(folder)}</m:ParentFolderIds>
</m:FindItem>`;
}

function getItemBody(id, changeKey) {
  return `<m:GetItem>
  <m:ItemShape>
    <t:BaseShape>IdOnly</t:BaseShape>
    <t:BodyType>Text</t:BodyType>
    ${additionalProperties(EVENT_DETAIL_PROPERTIES)}
  </m:ItemShape>
  <m:ItemIds>${itemIdXml({ id, changeKey })}</m:ItemIds>
</m:GetItem>`;
}

function createItemBody({
  folder,
  subject,
  start,
  end,
  location,
  body,
  attendees,
  optionalAttendees,
  isAllDay,
  reminderMinutes,
  sendInvitations,
}) {
  const reminder =
    reminderMinutes === null
      ? ""
      : `<t:ReminderIsSet>true</t:ReminderIsSet><t:ReminderMinutesBeforeStart>${reminderMinutes}</t:ReminderMinutesBeforeStart>`;
  const hasAttendees = attendees.length > 0 || optionalAttendees.length > 0;
  const sendMeetingInvitations =
    hasAttendees && sendInvitations
      ? "SendToAllAndSaveCopy"
      : "SendToNone";
  const messageDisposition =
    hasAttendees && sendInvitations ? "" : ' MessageDisposition="SaveOnly"';

  const calendarItem = `<t:CalendarItem>
      <t:Subject>${escapeXml(subject)}</t:Subject>
      ${
        body
          ? `<t:Body BodyType="Text">${escapeXml(body)}</t:Body>`
          : ""
      }
      <t:Start>${escapeXml(toUtc(start))}</t:Start>
      <t:End>${escapeXml(toUtc(end))}</t:End>
      ${
        location ? `<t:Location>${escapeXml(location)}</t:Location>` : ""
      }
      <t:IsAllDayEvent>${isAllDay ? "true" : "false"}</t:IsAllDayEvent>
      ${reminder}
      ${attendeeXml("RequiredAttendees", attendees)}
      ${attendeeXml("OptionalAttendees", optionalAttendees)}
    </t:CalendarItem>`;

  return `<m:CreateItem SendMeetingInvitations="${sendMeetingInvitations}"${messageDisposition}>
  <m:SavedItemFolderId>${folderIdXml(folder)}</m:SavedItemFolderId>
  <m:Items>${calendarItem}</m:Items>
</m:CreateItem>`;
}

function referenceItemIdXml({ id, changeKey = "" }) {
  const change = changeKey ? ` ChangeKey="${escapeXml(changeKey)}"` : "";
  return `<t:ReferenceItemId Id="${escapeXml(id)}"${change}/>`;
}

function respondToEventBody({ id, changeKey, response }) {
  const tag = RESPONSE_ITEM_TAGS[response];
  if (!tag) throw new Error("response must be accept, tentative, or decline.");
  return `<m:CreateItem MessageDisposition="SendAndSaveCopy">
  <m:Items>
    <t:${tag}>${referenceItemIdXml({ id, changeKey })}</t:${tag}>
  </m:Items>
</m:CreateItem>`;
}

function responseMessagesOf(body, action) {
  const response = body?.[`${action}Response`];
  const messages = response?.ResponseMessages;
  return asArray(messages?.[`${action}ResponseMessage`]);
}

function responseError(message) {
  const code = cleanServerText(message?.ResponseCode, 120) || "Error";
  const detail = cleanServerText(message?.MessageText, 300);
  return new Error(
    detail
      ? `Exchange rejected the request (${code}): ${detail}`
      : `Exchange rejected the request (${code}).`,
  );
}

function faultError(fault) {
  const detail = fault?.detail;
  const code =
    cleanServerText(detail?.ResponseCode, 120) ||
    cleanServerText(fault?.faultcode, 120) ||
    "Error";
  const message =
    cleanServerText(detail?.Message, 300) ||
    cleanServerText(fault?.faultstring, 300);
  return new Error(
    message
      ? `Exchange reported an error (${code}): ${message}`
      : `Exchange reported an error (${code}).`,
  );
}

function checkMessages(body, action) {
  const messages = responseMessagesOf(body, action);
  if (!messages.length) {
    throw new Error("The Exchange server returned an unexpected response.");
  }
  const result = [];
  for (const message of messages) {
    const responseClass = cleanLine(message?.["@_ResponseClass"], 40);
    if (responseClass.toLowerCase() === "error") throw responseError(message);
    result.push(message);
  }
  return result;
}

function itemsOf(message) {
  const container =
    message?.Items && typeof message.Items === "object"
      ? message.Items
      : message?.RootFolder?.Items;
  if (!container || typeof container !== "object") return [];
  const names = [
    "CalendarItem",
    "MeetingRequest",
    "MeetingResponse",
    "Message",
    "AcceptItem",
    "TentativelyAcceptItem",
    "DeclineItem",
    "Item",
  ];
  const result = [];
  for (const name of names) {
    for (const entry of asArray(container[name])) {
      if (entry && typeof entry === "object") result.push(entry);
    }
  }
  return result;
}

function foldersOf(message) {
  const folders = message?.RootFolder?.Folders;
  if (!folders || typeof folders !== "object") return [];
  const result = [];
  for (const entry of asArray(folders.CalendarFolder)) {
    if (entry && typeof entry === "object") result.push(entry);
  }
  return result;
}

function mailboxOf(value) {
  if (!value || typeof value !== "object") return null;
  const mailbox = value.Mailbox && typeof value.Mailbox === "object"
    ? value.Mailbox
    : value;
  const email = cleanLine(mailbox.EmailAddress, MAX_ATTENDEE_EMAIL_LENGTH);
  const name = cleanLine(mailbox.Name, MAX_ATTENDEE_NAME_LENGTH);
  if (!email && !name) return null;
  return { name, email };
}

function attendeeOf(value, type) {
  if (!value || typeof value !== "object") return null;
  const mailbox = mailboxOf(value);
  if (!mailbox) return null;
  return {
    ...mailbox,
    type,
    status: cleanLine(value.ResponseType, 40).toLowerCase(),
  };
}

function attendeesOf(item) {
  const required = asArray(item?.RequiredAttendees?.Attendee)
    .map((entry) => attendeeOf(entry, "required"))
    .filter(Boolean);
  const optional = asArray(item?.OptionalAttendees?.Attendee)
    .map((entry) => attendeeOf(entry, "optional"))
    .filter(Boolean);
  return [...required, ...optional];
}

function eventSummary(item, folderName = "") {
  const itemId = item?.ItemId && typeof item.ItemId === "object" ? item.ItemId : {};
  return {
    event_id: cleanLine(itemId["@_Id"], MAX_ITEM_ID_LENGTH),
    change_key: cleanLine(itemId["@_ChangeKey"], MAX_CHANGE_KEY_LENGTH),
    subject: cleanField(item?.Subject, MAX_SUBJECT_LENGTH),
    start: parseEwsDate(item?.Start),
    end: parseEwsDate(item?.End),
    location: cleanField(item?.Location, MAX_LOCATION_LENGTH),
    is_all_day: parseBoolean(item?.IsAllDayEvent),
    organizer: mailboxOf(item?.Organizer),
    attendees: attendeesOf(item),
    is_cancelled: parseBoolean(item?.IsCancelled),
    ...(folderName ? { calendar_name: folderName } : {}),
  };
}

function eventDetails(item) {
  const summary = eventSummary(item);
  return {
    ...summary,
    body: cleanField(item?.Body, MAX_BODY_LENGTH),
    required_attendees: summary.attendees.filter(
      (attendee) => attendee.type === "required",
    ),
    optional_attendees: summary.attendees.filter(
      (attendee) => attendee.type === "optional",
    ),
    my_response_type: cleanLine(item?.MyResponseType, 40).toLowerCase(),
  };
}

async function readLimited(response, limit) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > limit) {
      throw new Error("The Exchange server response was too large.");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        throw new Error("The Exchange server response was too large.");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createEwsClient(config, { fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("A fetch implementation is required.");
  }
  if (!config || typeof config !== "object" || !config.ewsUrl) {
    throw new Error("createEwsClient needs a validated config.");
  }

  const authType =
    config.authType || (config.accessToken ? "bearer" : "basic");
  const authorization =
    authType === "bearer"
      ? `Bearer ${config.accessToken}`
      : `Basic ${Buffer.from(`${config.username}:${config.password}`).toString(
          "base64",
        )}`;
  let calendarCache = null;

  async function request(soapBody) {
    let response;
    try {
      response = await fetchImpl(config.ewsUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(config.timeoutMs),
        headers: {
          Authorization: authorization,
          "Content-Type": 'text/xml; charset="utf-8"',
          Accept: 'text/xml; charset="utf-8"',
        },
        body: envelope(soapBody),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new Error(
          `The Exchange server did not answer within ${config.timeoutMs} ms.`,
        );
      }
      throw new Error("Could not reach the Exchange server.");
    }

    let text;
    try {
      text = await readLimited(response, MAX_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof Error && /too large/.test(error.message)) throw error;
      throw new Error("Could not read the Exchange server response.");
    }

    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `EWS authentication failed (HTTP ${response.status}). Check the configured credentials or access token.`,
      );
    }

    if (/<!DOCTYPE|<!ENTITY/i.test(text)) {
      throw new Error("The Exchange server returned invalid XML.");
    }

    let document;
    try {
      document = xmlParser.parse(text);
    } catch {
      throw new Error("The Exchange server returned invalid XML.");
    }
    const body = document?.Envelope?.Body;
    if (body && typeof body === "object" && body.Fault) {
      throw faultError(body.Fault);
    }
    if (!response.ok) {
      throw new Error(`EWS request failed with HTTP ${response.status}.`);
    }
    if (!body || typeof body !== "object") {
      throw new Error("The Exchange server returned an unexpected response.");
    }
    return body;
  }

  async function listCalendars() {
    if (calendarCache && Date.now() - calendarCache.at < 60_000) {
      return calendarCache.value;
    }
    const body = await request(findFolderBody());
    const messages = checkMessages(body, "FindFolder");
    const calendars = [];
    for (const message of messages) {
      for (const folder of foldersOf(message)) {
        const folderId =
          folder.FolderId && typeof folder.FolderId === "object"
            ? folder.FolderId
            : {};
        const id = cleanLine(folderId["@_Id"], MAX_ITEM_ID_LENGTH);
        if (!id) continue;
        calendars.push({
          id,
          name: cleanLine(folder.DisplayName, 200) || "(unnamed calendar)",
          writable: !config.readOnly,
        });
      }
    }
    calendars.sort((a, b) => a.name.localeCompare(b.name));
    calendarCache = { at: Date.now(), value: calendars };
    return calendars;
  }

  async function resolveFolder(reference) {
    const value = typeof reference === "string" ? reference.trim() : "";
    if (!value || value.toLowerCase() === "calendar") {
      return { kind: "distinguished", id: "calendar" };
    }
    const calendars = await listCalendars();
    const match =
      calendars.find((entry) => entry.id === value) ||
      calendars.find(
        (entry) => entry.name.toLowerCase() === value.toLowerCase(),
      );
    if (match) return { kind: "folder", id: match.id };
    if (value.length <= MAX_ITEM_ID_LENGTH && !/\s/.test(value)) {
      return { kind: "folder", id: value };
    }
    throw new Error(`Calendar not found: ${cleanLine(value, 120)}.`);
  }

  async function listEvents({ start, end, limit = 100, calendarId } = {}) {
    const from = start ? new Date(start) : new Date();
    const to = end
      ? new Date(end)
      : new Date(from.getTime() + 30 * 24 * 60 * 60 * 1000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new Error("start and end must be valid ISO-8601 dates.");
    }
    if (to <= from) throw new Error("end must be after start.");
    const max = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const folder = await resolveFolder(calendarId || config.defaultCalendar);

    const body = await request(findItemBody(folder, from, to, max));
    const messages = checkMessages(body, "FindItem");
    const events = [];
    for (const message of messages) {
      for (const item of itemsOf(message)) {
        const summary = eventSummary(item);
        if (!summary.event_id) continue;
        events.push(summary);
      }
    }
    events.sort((a, b) => String(a.start).localeCompare(String(b.start)));
    return {
      events: events.slice(0, max),
      total: events.length,
      truncated: events.length > max,
      from: from.toISOString(),
      to: to.toISOString(),
    };
  }

  async function getEvent({ id, changeKey = "" } = {}) {
    const itemId = requireItemId(id);
    const key = optionalChangeKey(changeKey);
    const body = await request(getItemBody(itemId, key));
    const messages = checkMessages(body, "GetItem");
    const item = messages.flatMap(itemsOf)[0];
    if (!item) throw new Error("The event was not found.");
    return eventDetails(item);
  }

  async function createEvent(input = {}) {
    if (config.readOnly) {
      throw new Error("The calendar configuration is read-only.");
    }
    const subject = requireText(input.subject, "subject", MAX_SUBJECT_LENGTH);
    const start = parseDateInput(input.start, "start", config.timezone);
    const end = parseDateInput(input.end, "end", config.timezone);
    if (start.dateOnly !== end.dateOnly) {
      throw new Error("start and end must both be dates or both be date-times.");
    }
    if (end.js <= start.js) {
      throw new Error("end must be after start.");
    }
    const allDay = input.isAllDay === true || start.dateOnly;
    if (input.isAllDay === false && start.dateOnly) {
      throw new Error("is_all_day cannot be false for date-only start and end.");
    }
    if (input.isAllDay === true && !start.dateOnly) {
      throw new Error("is_all_day requires date-only start and end.");
    }
    const location = optionalText(
      input.location,
      "location",
      MAX_LOCATION_LENGTH,
    );
    const body = optionalText(input.body, "body", MAX_BODY_LENGTH);
    const attendees = normalizeAttendees(
      input.attendees,
      config.email,
      "attendees",
    );
    const optionalAttendees = normalizeAttendees(
      input.optionalAttendees,
      config.email,
      "optional_attendees",
    );
    const reminderMinutes = normalizeReminder(input.reminderMinutes);
    const sendInvitations =
      config.sendInvitations !== false && input.sendInvitations !== false;
    const folder = await resolveFolder(
      input.calendarId || config.defaultCalendar,
    );

    const xml = createItemBody({
      folder,
      subject,
      start: start.js,
      end: end.js,
      location,
      body,
      attendees,
      optionalAttendees,
      isAllDay: allDay,
      reminderMinutes,
      sendInvitations,
    });
    const response = await request(xml);
    const messages = checkMessages(response, "CreateItem");
    const items = messages.flatMap(itemsOf);
    const itemId = items
      .map((item) => item?.ItemId)
      .find((value) => value && typeof value === "object" && value["@_Id"]);
    if (!itemId) {
      throw new Error("Exchange did not return an id for the created event.");
    }
    return {
      event_id: cleanLine(itemId["@_Id"], MAX_ITEM_ID_LENGTH),
      change_key: cleanLine(itemId["@_ChangeKey"], MAX_CHANGE_KEY_LENGTH),
      subject,
      start: toUtc(start.js),
      end: toUtc(end.js),
      all_day: allDay,
      location,
      organizer: { name: "", email: config.email },
      attendees: [...attendees, ...optionalAttendees].map((attendee) => ({
        ...attendee,
        status: "none",
      })),
      invitations_sent:
        Boolean(attendees.length || optionalAttendees.length) &&
        sendInvitations,
    };
  }

  async function respondToEvent({ id, changeKey = "", response } = {}) {
    if (config.readOnly) {
      throw new Error("The calendar configuration is read-only.");
    }
    const itemId = requireItemId(id);
    const key = optionalChangeKey(changeKey);
    if (!RESPONSES.has(response)) {
      throw new Error("response must be accept, tentative, or decline.");
    }
    const body = await request(
      respondToEventBody({ id: itemId, changeKey: key, response }),
    );
    checkMessages(body, "CreateItem");
    return {
      event_id: itemId,
      response,
    };
  }

  return {
    listCalendars,
    listEvents,
    getEvent,
    createEvent,
    respondToEvent,
  };
}
