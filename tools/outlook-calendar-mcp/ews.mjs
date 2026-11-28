// Minimal Exchange Web Services (EWS) SOAP client. Only the operations this MCP
// server needs are implemented. Every value is escaped, responses are treated as
// untrusted, and credentials never appear in errors or results.

import http from "node:http";
import https from "node:https";

import { XMLParser } from "fast-xml-parser";
import httpntlm from "httpntlm";

const { ntlm } = httpntlm;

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
const MAX_FREE_BUSY_ATTENDEES = 50;
const MAX_FREE_BUSY_WINDOW_MS = 42 * 24 * 60 * 60 * 1000;
const MAX_RETURNED_BUSY_BLOCKS = 200;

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

// EWS sends offset-less date-times. The client asks for UTC through the
// TimeZoneContext header, so they are UTC. Parse them explicitly instead of
// relying on the timezone of the server process.
export function parseEwsDate(value) {
  const text = cleanLine(value, 64);
  if (!text) return "";
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      text,
    );
  let date;
  if (match) {
    const [, year, month, day, hour, minute, seconds, fraction, zone] = match;
    let ms = Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(seconds || 0),
      Number((fraction || "0").padEnd(3, "0").slice(0, 3)),
    );
    if (zone && zone !== "Z") {
      const sign = zone.startsWith("-") ? -1 : 1;
      const digits = zone.slice(1).replace(":", "");
      ms -=
        sign *
        (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) *
        60_000;
    }
    date = new Date(ms);
  } else {
    date = new Date(text);
  }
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

function clockMinutes(value, field, { allowEndOfDay = false } = {}) {
  const text = typeof value === "string" ? value.trim() : "";
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (match) return Number(match[1]) * 60 + Number(match[2]);
  if (allowEndOfDay && text === "24:00") return 24 * 60;
  throw new Error(`${field} must be a time like 09:00 or 17:00.`);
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
    <t:TimeZoneContext>
      <t:TimeZoneDefinition Id="UTC"/>
    </t:TimeZoneContext>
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
      ${reminder}
      <t:Start>${escapeXml(toUtc(start))}</t:Start>
      <t:End>${escapeXml(toUtc(end))}</t:End>
      <t:IsAllDayEvent>${isAllDay ? "true" : "false"}</t:IsAllDayEvent>
      ${
        location ? `<t:Location>${escapeXml(location)}</t:Location>` : ""
      }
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

const UTC_TIMEZONE_XML = `<t:TimeZone>
    <t:Bias>0</t:Bias>
    <t:StandardTime>
      <t:Bias>0</t:Bias>
      <t:Time>02:00:00</t:Time>
      <t:DayOrder>0</t:DayOrder>
      <t:Month>0</t:Month>
      <t:DayOfWeek>Sunday</t:DayOfWeek>
    </t:StandardTime>
    <t:DaylightTime>
      <t:Bias>-60</t:Bias>
      <t:Time>02:00:00</t:Time>
      <t:DayOrder>0</t:DayOrder>
      <t:Month>0</t:Month>
      <t:DayOfWeek>Sunday</t:DayOfWeek>
    </t:DaylightTime>
  </t:TimeZone>`;

function freeBusyBody({ attendees, start, end, intervalMinutes }) {
  const mailboxes = attendees
    .map(
      (email) => `<t:MailboxData>
      <t:Email><t:Address>${escapeXml(email)}</t:Address></t:Email>
      <t:AttendeeType>Required</t:AttendeeType>
      <t:ExcludeConflicts>false</t:ExcludeConflicts>
    </t:MailboxData>`,
    )
    .join("");
  return `<m:GetUserAvailabilityRequest>
  ${UTC_TIMEZONE_XML}
  <m:MailboxDataArray>${mailboxes}</m:MailboxDataArray>
  <t:FreeBusyViewOptions>
    <t:TimeWindow>
      <t:StartTime>${escapeXml(toUtc(start))}</t:StartTime>
      <t:EndTime>${escapeXml(toUtc(end))}</t:EndTime>
    </t:TimeWindow>
    <t:MergedFreeBusyIntervalInMinutes>${intervalMinutes}</t:MergedFreeBusyIntervalInMinutes>
    <t:RequestedView>DetailedMerged</t:RequestedView>
  </t:FreeBusyViewOptions>
</m:GetUserAvailabilityRequest>`;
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

function freeBusyResponsesOf(body) {
  const array = body?.GetUserAvailabilityResponse?.FreeBusyResponseArray;
  return asArray(array?.FreeBusyResponse);
}

function busyBlocksOfView(view) {
  return asArray(view?.CalendarEventArray?.CalendarEvent)
    .filter((entry) => entry && typeof entry === "object")
    .map((entry) => ({
      start: parseEwsDate(entry.StartTime),
      end: parseEwsDate(entry.EndTime),
      busy_type: cleanLine(entry.BusyType, 40).toLowerCase() || "busy",
    }))
    .filter(
      (block) =>
        block.start &&
        block.end &&
        block.end > block.start &&
        block.busy_type !== "free",
    );
}

function busyBlocksFromMerged(value, start, intervalMinutes) {
  const merged = textOf(value).replace(/\s+/g, "").slice(0, 100_000);
  if (!merged || !/^[0-9]+$/.test(merged)) return [];
  const step = intervalMinutes * 60_000;
  const startMs = new Date(start).getTime();
  const blocks = [];
  for (let index = 0; index < merged.length; index += 1) {
    if (merged[index] === "0") continue;
    blocks.push({
      start: new Date(startMs + index * step).toISOString(),
      end: new Date(startMs + (index + 1) * step).toISOString(),
      busy_type: "busy",
    });
  }
  return blocks;
}

function localPartsOf(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(date);
  const value = (type) =>
    parts.find((part) => part.type === type)?.value || "";
  let hour = Number(value("hour"));
  if (hour === 24) hour = 0;
  const minute = Number(value("minute"));
  return {
    date: `${value("year")}-${value("month")}-${value("day")}`,
    weekday: value("weekday"),
    hour,
    minute,
    minutes: hour * 60 + minute,
  };
}

function formatLocalDateTime(date, timeZone) {
  const parts = localPartsOf(date, timeZone);
  return `${parts.date} ${String(parts.hour).padStart(2, "0")}:${String(
    parts.minute,
  ).padStart(2, "0")}`;
}

function mergeBusyBlocks(blocks) {
  const points = blocks
    .map((block) => ({
      start: new Date(block.start).getTime(),
      end: new Date(block.end).getTime(),
    }))
    .filter(
      (block) =>
        Number.isFinite(block.start) &&
        Number.isFinite(block.end) &&
        block.end > block.start,
    )
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const block of points) {
    const last = merged[merged.length - 1];
    if (last && block.start <= last.end) {
      last.end = Math.max(last.end, block.end);
    } else {
      merged.push({ ...block });
    }
  }
  return merged;
}

function withinWorkingHours(
  startMs,
  endMs,
  timeZone,
  startMinute,
  endMinute,
  weekdaysOnly,
) {
  const start = localPartsOf(new Date(startMs), timeZone);
  if (weekdaysOnly && (start.weekday === "Sat" || start.weekday === "Sun")) {
    return false;
  }
  if (start.minutes < startMinute || start.minutes >= endMinute) return false;
  const end = localPartsOf(new Date(endMs), timeZone);
  if (start.date === end.date) return end.minutes <= endMinute;
  if (endMinute !== 24 * 60 || end.minutes !== 0) return false;
  const startDay = Date.parse(`${start.date}T00:00:00Z`);
  const endDay = Date.parse(`${end.date}T00:00:00Z`);
  return endDay - startDay === 24 * 60 * 60 * 1000;
}

function overlapsBusy(startMs, endMs, intervals) {
  for (const interval of intervals) {
    if (interval.start >= endMs) return false;
    if (interval.end > startMs) return true;
  }
  return false;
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

function sendRawRequest(urlString, { method, headers, body, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch {
      reject(new Error("The configured EWS URL is invalid."));
      return;
    }
    const transport =
      parsed.protocol === "https:"
        ? https
        : parsed.protocol === "http:"
          ? http
          : null;
    if (!transport) {
      reject(new Error("The configured EWS URL must use http or https."));
      return;
    }

    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };

    const request = transport.request(
      parsed,
      { method, headers, signal, rejectUnauthorized: true },
      (response) => {
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400) {
          response.resume();
          finish(
            reject,
            new Error(
              "The Exchange server tried to redirect the request. Redirects are refused.",
            ),
          );
          return;
        }
        const chunks = [];
        let size = 0;
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            finish(
              reject,
              new Error("The Exchange server response was too large."),
            );
            request.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () =>
          finish(resolve, {
            status,
            headers: response.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        response.on("error", () =>
          finish(
            reject,
            new Error("Could not read the Exchange server response."),
          ),
        );
      },
    );

    request.on("error", (error) => {
      if (error?.name === "AbortError" || error?.code === "ABORT_ERR") {
        finish(
          reject,
          new Error(
            `The Exchange server did not answer within ${timeoutMs} ms.`,
          ),
        );
      } else {
        finish(reject, new Error("Could not reach the Exchange server."));
      }
    });
    if (body) request.write(body);
    request.end();
  });
}

function parseEwsResponse(text, status) {
  if (status === 401 || status === 403) {
    throw new Error(
      `EWS authentication failed (HTTP ${status}). Check the configured credentials.`,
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
  if (status < 200 || status >= 300) {
    throw new Error(`EWS request failed with HTTP ${status}.`);
  }
  if (!body || typeof body !== "object") {
    throw new Error("The Exchange server returned an unexpected response.");
  }
  return body;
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
      : authType === "basic"
        ? `Basic ${Buffer.from(`${config.username}:${config.password}`).toString(
            "base64",
          )}`
        : "";
  let calendarCache = null;

  async function requestFetch(soapBody) {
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
    return parseEwsResponse(text, response.status);
  }

  async function requestNtlm(soapBody) {
    let username = config.username;
    let domain = config.ntlmDomain || "";
    if (!domain && username.includes("\\")) {
      const separator = username.indexOf("\\");
      domain = username.slice(0, separator);
      username = username.slice(separator + 1);
    }
    if (domain && username.includes("@")) {
      username = username.slice(0, username.indexOf("@"));
    }
    const ntlmOptions = {
      username,
      password: config.password,
      domain,
      workstation: config.ntlmWorkstation || "",
    };
    const commonHeaders = {
      "Content-Type": 'text/xml; charset="utf-8"',
      Accept: 'text/xml; charset="utf-8"',
    };

    const type1 = ntlm.createType1Message(ntlmOptions);
    const challengeResponse = await sendRawRequest(config.ewsUrl, {
      method: "POST",
      headers: {
        ...commonHeaders,
        Authorization: type1,
        "Content-Length": "0",
      },
      body: "",
      timeoutMs: config.timeoutMs,
      signal: AbortSignal.timeout(config.timeoutMs),
    });

    const challenge = challengeResponse.headers["www-authenticate"];
    const challengeText = Array.isArray(challenge)
      ? challenge.join(", ")
      : challenge || "";
    if (!/ntlm/i.test(challengeText)) {
      if (
        challengeResponse.status === 401 ||
        challengeResponse.status === 403
      ) {
        throw new Error("The Exchange server rejected the NTLM handshake.");
      }
      throw new Error(
        "The Exchange server did not offer NTLM authentication.",
      );
    }

    let parseError = null;
    const type2 = ntlm.parseType2Message(
      challengeText,
      (error) => {
        parseError = error;
      },
      ntlmOptions,
    );
    if (!type2) {
      throw new Error(
        parseError instanceof Error
          ? `The Exchange server returned an invalid NTLM challenge: ${parseError.message}`
          : "The Exchange server returned an invalid NTLM challenge.",
      );
    }

    const type3 = ntlm.createType3Message(type2, ntlmOptions);
    const xml = envelope(soapBody);
    const response = await sendRawRequest(config.ewsUrl, {
      method: "POST",
      headers: {
        ...commonHeaders,
        Authorization: type3,
        "Content-Length": String(Buffer.byteLength(xml, "utf8")),
      },
      body: xml,
      timeoutMs: config.timeoutMs,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    return parseEwsResponse(response.text, response.status);
  }

  async function request(soapBody) {
    if (authType === "ntlm") return requestNtlm(soapBody);
    return requestFetch(soapBody);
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

  async function findFreeBusy(input = {}) {
    const attendees = Array.isArray(input.attendees)
      ? input.attendees.map((email) =>
          requireText(email, "attendee", MAX_ATTENDEE_EMAIL_LENGTH),
        )
      : [];
    if (!attendees.length) throw new Error("attendees is required.");
    if (attendees.length > MAX_FREE_BUSY_ATTENDEES) {
      throw new Error(
        `attendees must contain at most ${MAX_FREE_BUSY_ATTENDEES} addresses.`,
      );
    }
    for (const email of attendees) {
      if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
        throw new Error(`Invalid attendee email: ${cleanLine(email, 120)}.`);
      }
    }

    const from = input.start ? new Date(input.start) : new Date();
    const to = input.end
      ? new Date(input.end)
      : new Date(from.getTime() + 7 * 24 * 60 * 60 * 1000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new Error("start and end must be valid ISO-8601 dates.");
    }
    if (to <= from) throw new Error("end must be after start.");
    if (to.getTime() - from.getTime() > MAX_FREE_BUSY_WINDOW_MS) {
      throw new Error("The free/busy window must be at most 42 days.");
    }

    const durationMinutes = Number(input.durationMinutes ?? 30);
    if (
      !Number.isInteger(durationMinutes) ||
      durationMinutes < 5 ||
      durationMinutes > 1440
    ) {
      throw new Error(
        "duration_minutes must be an integer between 5 and 1440.",
      );
    }
    const intervalMinutes = Number(input.intervalMinutes ?? 30);
    if (
      !Number.isInteger(intervalMinutes) ||
      intervalMinutes < 5 ||
      intervalMinutes > 120
    ) {
      throw new Error(
        "interval_minutes must be an integer between 5 and 120.",
      );
    }
    const maxResults = Number(input.maxResults ?? 10);
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 50) {
      throw new Error("max_results must be an integer between 1 and 50.");
    }
    const workdayStartMinute = clockMinutes(
      input.workdayStart ?? "09:00",
      "workday_start",
    );
    const workdayEndMinute = clockMinutes(
      input.workdayEnd ?? "17:00",
      "workday_end",
      { allowEndOfDay: true },
    );
    if (workdayStartMinute >= workdayEndMinute) {
      throw new Error("workday_start must be before workday_end.");
    }
    const weekdaysOnly = input.weekdaysOnly !== false;

    const body = await request(
      freeBusyBody({ attendees, start: from, end: to, intervalMinutes }),
    );
    const responses = freeBusyResponsesOf(body);
    if (responses.length !== attendees.length) {
      throw new Error("Exchange returned incomplete free/busy data.");
    }

    const details = [];
    const allBusy = [];
    for (let index = 0; index < attendees.length; index += 1) {
      const email = attendees[index];
      const response = responses[index];
      const message = asArray(response?.ResponseMessage)[0];
      const responseClass = cleanLine(
        message?.["@_ResponseClass"],
        40,
      ).toLowerCase();
      if (responseClass === "error") {
        const code = cleanServerText(message?.ResponseCode, 120) || "Error";
        const detailText = cleanServerText(message?.MessageText, 300);
        throw new Error(
          `Free/busy lookup for ${email} failed (${code})${
            detailText ? `: ${detailText}` : "."
          }`,
        );
      }
      const view = asArray(response?.FreeBusyView)[0];
      if (!view || typeof view !== "object") {
        throw new Error(
          `Exchange did not return free/busy data for ${email}. The mailbox may not exist or you may not have permission to view it.`,
        );
      }
      const viewType = cleanLine(view.FreeBusyViewType, 40).toLowerCase();
      if (viewType === "nodata") {
        throw new Error(
          `Exchange has no free/busy data for ${email}. The mailbox may not exist or you may not have permission to view it.`,
        );
      }
      let busy = busyBlocksOfView(view);
      if (!busy.length) {
        busy = busyBlocksFromMerged(view.MergedFreeBusy, from, intervalMinutes);
      }
      allBusy.push(...busy);
      details.push({
        email,
        view_type: viewType,
        busy: busy.slice(0, MAX_RETURNED_BUSY_BLOCKS).map((block) => ({
          start: toUtc(new Date(block.start)),
          end: toUtc(new Date(block.end)),
          busy_type: block.busy_type,
        })),
        busy_truncated: busy.length > MAX_RETURNED_BUSY_BLOCKS,
      });
    }

    const mergedBusy = mergeBusyBlocks(allBusy);
    const stepMs = intervalMinutes * 60_000;
    const durationMs = durationMinutes * 60_000;
    const fromMs = from.getTime();
    const toMs = to.getTime();
    const dayStartMs = zonedDateToUtc(
      localPartsOf(from, config.timezone).date,
      config.timezone,
    ).getTime();
    let candidate =
      dayStartMs + Math.ceil((fromMs - dayStartMs) / stepMs) * stepMs;
    const slots = [];
    let truncated = false;
    const maxIterations = Math.min(
      Math.ceil((toMs - fromMs) / stepMs) + 2,
      50_000,
    );
    for (
      let index = 0;
      index < maxIterations;
      index += 1, candidate += stepMs
    ) {
      const endMs = candidate + durationMs;
      if (endMs > toMs) break;
      if (
        !withinWorkingHours(
          candidate,
          endMs,
          config.timezone,
          workdayStartMinute,
          workdayEndMinute,
          weekdaysOnly,
        )
      ) {
        continue;
      }
      if (overlapsBusy(candidate, endMs, mergedBusy)) continue;
      if (slots.length >= maxResults) {
        truncated = true;
        break;
      }
      const startDate = new Date(candidate);
      const endDate = new Date(endMs);
      slots.push({
        start: toUtc(startDate),
        end: toUtc(endDate),
        start_local: formatLocalDateTime(startDate, config.timezone),
        end_local: formatLocalDateTime(endDate, config.timezone),
      });
    }

    const clockText = (minutes) =>
      minutes === 24 * 60
        ? "24:00"
        : `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(
            minutes % 60,
          ).padStart(2, "0")}`;

    return {
      from: toUtc(from),
      to: toUtc(to),
      timezone: config.timezone,
      duration_minutes: durationMinutes,
      interval_minutes: intervalMinutes,
      workday_start: clockText(workdayStartMinute),
      workday_end: clockText(workdayEndMinute),
      weekdays_only: weekdaysOnly,
      attendees: details,
      slots,
      truncated,
    };
  }

  return {
    listCalendars,
    listEvents,
    getEvent,
    createEvent,
    respondToEvent,
    findFreeBusy,
  };
}
