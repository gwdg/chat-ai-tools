import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ActionApprovals } from "../approvals.mjs";
import {
  loadConfigForStartup,
  summarizeConfig,
  validateConfig,
} from "../config.mjs";
import { createEwsClient, escapeXml } from "../ews.mjs";
import {
  assertLoopbackHost,
  createHttpServer,
  createOutlookCalendarServer,
} from "../server.mjs";

const EWS_PATH = "/EWS/Exchange.asmx";
const BASIC_AUTH = `Basic ${Buffer.from("me:supersecret").toString("base64")}`;

function escape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function soap(body) {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages">
  <soap:Body>${body}</soap:Body>
</soap:Envelope>`;
}

function findFolderResponse() {
  return soap(`<m:FindFolderResponse>
  <m:ResponseMessages>
    <m:FindFolderResponseMessage ResponseClass="Success">
      <m:ResponseCode>NoError</m:ResponseCode>
      <m:RootFolder TotalItemsInView="2">
        <m:Folders>
          <t:CalendarFolder>
            <t:FolderId Id="CAL1" ChangeKey="FCK1"/>
            <t:DisplayName>Team ${escape("&")} Personal</t:DisplayName>
          </t:CalendarFolder>
          <t:Folder>
            <t:FolderId Id="INBOX"/>
            <t:DisplayName>Inbox</t:DisplayName>
          </t:Folder>
        </m:Folders>
      </m:RootFolder>
    </m:FindFolderResponseMessage>
  </m:ResponseMessages>
</m:FindFolderResponse>`);
}

function calendarItem({
  id = "ITEM1",
  changeKey = "CK1",
  subject = "Kickoff",
  start = "2026-12-01T10:00:00Z",
  end = "2026-12-01T11:00:00Z",
  body = "",
  location = "Room 4",
  allDay = false,
  cancelled = false,
} = {}) {
  return `<t:CalendarItem>
    <t:ItemId Id="${escape(id)}" ChangeKey="${escape(changeKey)}"/>
    <t:Subject>${escape(subject)}</t:Subject>
    ${body ? `<t:Body BodyType="Text">${escape(body)}</t:Body>` : ""}
    <t:Start>${escape(start)}</t:Start>
    <t:End>${escape(end)}</t:End>
    <t:Location>${escape(location)}</t:Location>
    <t:IsAllDayEvent>${allDay ? "true" : "false"}</t:IsAllDayEvent>
    <t:IsCancelled>${cancelled ? "true" : "false"}</t:IsCancelled>
    <t:Organizer><t:Mailbox><t:Name>Me</t:Name><t:EmailAddress>me@example.com</t:EmailAddress></t:Mailbox></t:Organizer>
    <t:RequiredAttendees><t:Attendee><t:Mailbox><t:Name>Alice</t:Name><t:EmailAddress>alice@example.com</t:EmailAddress></t:Mailbox><t:ResponseType>Accept</t:ResponseType></t:Attendee></t:RequiredAttendees>
    <t:OptionalAttendees><t:Attendee><t:Mailbox><t:EmailAddress>bob@example.com</t:EmailAddress></t:Mailbox><t:ResponseType>Tentative</t:ResponseType></t:Attendee></t:OptionalAttendees>
    <t:MyResponseType>Organizer</t:MyResponseType>
  </t:CalendarItem>`;
}

function findItemResponse(item = calendarItem()) {
  return soap(`<m:FindItemResponse>
  <m:ResponseMessages>
    <m:FindItemResponseMessage ResponseClass="Success">
      <m:ResponseCode>NoError</m:ResponseCode>
      <m:RootFolder TotalItemsInView="1"><m:Items>${item}</m:Items></m:RootFolder>
    </m:FindItemResponseMessage>
  </m:ResponseMessages>
</m:FindItemResponse>`);
}

function getItemResponse(item = calendarItem({ body: "Agenda line 1\nAgenda line 2" })) {
  return soap(`<m:GetItemResponse>
  <m:ResponseMessages>
    <m:GetItemResponseMessage ResponseClass="Success">
      <m:ResponseCode>NoError</m:ResponseCode>
      <m:Items>${item}</m:Items>
    </m:GetItemResponseMessage>
  </m:ResponseMessages>
</m:GetItemResponse>`);
}

function createItemResponse(id = "NEW1", changeKey = "CK2") {
  return soap(`<m:CreateItemResponse>
  <m:ResponseMessages>
    <m:CreateItemResponseMessage ResponseClass="Success">
      <m:ResponseCode>NoError</m:ResponseCode>
      <m:Items><t:CalendarItem><t:ItemId Id="${escape(id)}" ChangeKey="${escape(changeKey)}"/></t:CalendarItem></m:Items>
    </m:CreateItemResponseMessage>
  </m:ResponseMessages>
</m:CreateItemResponse>`);
}

function freeBusyResponse(attendees) {
  const responses = attendees
    .map(
      ({ events = [], merged = "" }) => `
    <t:FreeBusyResponse>
      <t:ResponseMessage ResponseClass="Success"><t:ResponseCode>NoError</t:ResponseCode></t:ResponseMessage>
      <t:FreeBusyView>
        <t:FreeBusyViewType>DetailedMerged</t:FreeBusyViewType>
        <t:MergedFreeBusy>${escape(merged)}</t:MergedFreeBusy>
        <t:CalendarEventArray>${events
          .map(
            (event) => `<t:CalendarEvent>
          <t:StartTime>${escape(event.start)}</t:StartTime>
          <t:EndTime>${escape(event.end)}</t:EndTime>
          <t:BusyType>${escape(event.busy_type || "Busy")}</t:BusyType>
        </t:CalendarEvent>`,
          )
          .join("")}</t:CalendarEventArray>
      </t:FreeBusyView>
    </t:FreeBusyResponse>`,
    )
    .join("");
  return soap(`<t:GetUserAvailabilityResponse>
  <t:FreeBusyResponseArray>${responses}</t:FreeBusyResponseArray>
</t:GetUserAvailabilityResponse>`);
}

function faultResponse({
  code = "ErrorItemNotFound",
  message = "The item was not found.",
} = {}) {
  return soap(`<soap:Fault>
    <faultcode>soap:Server</faultcode>
    <faultstring>Internal error</faultstring>
    <detail>
      <e:ResponseCode xmlns:e="http://schemas.microsoft.com/exchange/services/2006/types">${escape(code)}</e:ResponseCode>
      <e:Message xmlns:e="http://schemas.microsoft.com/exchange/services/2006/types">${escape(message)}</e:Message>
    </detail>
  </soap:Fault>`);
}

async function startMockEws({ authorization = BASIC_AUTH, handler } = {}) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    if (request.headers.authorization !== authorization) {
      response.writeHead(401, { "Content-Type": "text/plain" });
      response.end("Unauthorized");
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    requests.push({ body, headers: request.headers });
    if (typeof handler === "function") {
      const override = await handler({ body, request, requests });
      if (override) {
        response.writeHead(override.status || 200, {
          "Content-Type": "text/xml; charset=utf-8",
        });
        response.end(override.body);
        return;
      }
    }
    let payload;
    let status = 200;
    if (body.includes("FindFolder")) payload = findFolderResponse();
    else if (body.includes("FindItem")) payload = findItemResponse();
    else if (body.includes("GetItem")) payload = getItemResponse();
    else if (body.includes("GetUserAvailability")) {
      payload = freeBusyResponse([
        {
          events: [
            { start: "2026-12-01T09:30:00Z", end: "2026-12-01T10:00:00Z" },
          ],
        },
        {
          events: [
            { start: "2026-12-01T10:00:00Z", end: "2026-12-01T10:30:00Z" },
          ],
        },
      ]);
    } else if (body.includes("CreateItem")) payload = createItemResponse();
    else {
      payload = faultResponse({ code: "ErrorInvalidRequest" });
      status = 500;
    }
    response.writeHead(status, { "Content-Type": "text/xml; charset=utf-8" });
    response.end(payload);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    requests,
    ewsUrl: `http://127.0.0.1:${port}${EWS_PATH}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function configFor(ewsUrl, overrides = {}) {
  return validateConfig({
    ewsUrl,
    username: "me",
    password: "supersecret",
    email: "me@example.com",
    timezone: "UTC",
    ...overrides,
  });
}

test("escapes XML text and attributes", () => {
  assert.equal(
    escapeXml(`<b>Tom & "Jerry" 'x'</b>`),
    "&lt;b&gt;Tom &amp; &quot;Jerry&quot; &apos;x&apos;&lt;/b&gt;",
  );
  assert.equal(escapeXml("a\u0000b\u001fc"), "abc");
});

test("validates configuration and never echoes credentials", () => {
  const config = validateConfig({
    ewsUrl: "https://mail.example.com/EWS/Exchange.asmx",
    username: "me",
    password: "supersecret",
    email: "Me@Example.com",
  });
  assert.equal(config.authType, "basic");
  assert.equal(config.email, "me@example.com");
  assert.equal(config.defaultCalendar, "calendar");
  assert.equal(config.timezone, "Europe/Berlin");
  assert.equal(config.timeoutMs, 30_000);
  assert.equal(config.readOnly, false);
  assert.equal(config.sendInvitations, true);

  assert.doesNotThrow(() =>
    validateConfig({
      ewsUrl: "http://127.0.0.1:8080/EWS/Exchange.asmx",
      accessToken: "token-abc",
      email: "me@example.com",
    }),
  );
  assert.throws(
    () =>
      validateConfig({
        ewsUrl: "http://mail.example.com/EWS/Exchange.asmx",
        username: "me",
        password: "supersecret",
        email: "me@example.com",
      }),
    /https/,
  );
  assert.throws(
    () =>
      validateConfig({
        ewsUrl: "https://mail.example.com/EWS/Exchange.asmx",
        username: "me",
        email: "me@example.com",
      }),
    /password is required/,
  );
  assert.throws(
    () =>
      validateConfig({
        ewsUrl: "https://mail.example.com/EWS/Exchange.asmx",
        accessToken: "token",
        email: "not-an-email",
        password: "supersecret",
      }),
    (error) => {
      assert.match(error.message, /email/);
      assert.doesNotMatch(error.message, /supersecret/);
      return true;
    },
  );
  assert.throws(
    () =>
      validateConfig({
        ewsUrl: "https://mail.example.com/EWS/Exchange.asmx",
        accessToken: "token",
        email: "me@example.com",
        timezone: "Not/AZone",
      }),
    /timezone/,
  );
  assert.throws(
    () =>
      validateConfig({
        ewsUrl: "https://mail.example.com/EWS/Exchange.asmx",
        accessToken: "token",
        email: "me@example.com",
        timeoutMs: 50,
      }),
    /timeoutMs/,
  );

  const bearer = validateConfig({
    ewsUrl: "https://outlook.office365.com/EWS/Exchange.asmx",
    accessToken: "token-abc",
    email: "me@example.com",
    readOnly: true,
    sendInvitations: false,
    defaultCalendar: "Team",
    timeoutMs: 5000,
  });
  assert.equal(bearer.authType, "bearer");
  assert.equal(bearer.username, "");
  assert.equal(bearer.password, "");
  assert.equal(bearer.readOnly, true);
  assert.equal(bearer.sendInvitations, false);
  assert.equal(bearer.defaultCalendar, "Team");
  assert.equal(bearer.timeoutMs, 5000);

  const summary = JSON.stringify(summarizeConfig(config));
  assert.doesNotMatch(summary, /supersecret|Basic |Bearer /);
  assert.match(summary, /me@example\.com/);
});

test("lists calendars and events, reads details, creates and responds", async () => {
  const mock = await startMockEws();
  const config = configFor(mock.ewsUrl);
  const client = createEwsClient(config);
  try {
    const calendars = await client.listCalendars();
    assert.equal(calendars.length, 1);
    assert.equal(calendars[0].id, "CAL1");
    assert.equal(calendars[0].name, "Team & Personal");
    assert.equal(calendars[0].writable, true);
    assert.match(mock.requests[0].body, /FindFolder/);
    assert.match(
      mock.requests[0].body,
      /<t:DistinguishedFolderId Id="msgfolderroot"\/>/,
    );
    assert.doesNotMatch(mock.requests[0].body, /Inbox/);

    const listed = await client.listEvents({
      start: "2026-11-01T00:00:00Z",
      end: "2026-12-31T23:59:59Z",
      limit: 25,
    });
    assert.equal(listed.events.length, 1);
    assert.equal(listed.events[0].subject, "Kickoff");
    assert.equal(listed.events[0].event_id, "ITEM1");
    assert.equal(listed.events[0].change_key, "CK1");
    assert.equal(listed.events[0].organizer.email, "me@example.com");
    assert.equal(listed.events[0].attendees.length, 2);
    assert.equal(listed.events[0].attendees[1].type, "optional");
    assert.equal(listed.events[0].is_all_day, false);
    assert.equal(listed.events[0].is_cancelled, false);
    const listBody = mock.requests[1].body;
    assert.match(
      listBody,
      /<m:CalendarView MaxEntriesReturned="25" StartDate="2026-11-01T00:00:00Z" EndDate="2026-12-31T23:59:59Z"\/>/,
    );
    assert.match(listBody, /<t:DistinguishedFolderId Id="calendar"\/>/);
    assert.match(listBody, /FieldURI="calendar:Start"/);

    const fetched = await client.getEvent({ id: "ITEM1" });
    assert.equal(fetched.subject, "Kickoff");
    assert.equal(fetched.body, "Agenda line 1\nAgenda line 2");
    assert.equal(fetched.required_attendees.length, 1);
    assert.equal(fetched.optional_attendees.length, 1);
    assert.equal(fetched.my_response_type, "organizer");
    const getBody = mock.requests[2].body;
    assert.match(getBody, /<t:ItemId Id="ITEM1"\/>/);
    assert.match(getBody, /FieldURI="item:Body"/);
    assert.match(getBody, /<t:BodyType>Text<\/t:BodyType>/);

    const created = await client.createEvent({
      subject: "Planning",
      start: "2026-12-02T10:00:00Z",
      end: "2026-12-02T11:00:00Z",
      location: "Room 4",
      body: "Agenda",
      attendees: [{ email: "alice@example.com", name: "Alice" }],
      optionalAttendees: ["bob@example.com"],
      reminderMinutes: 15,
    });
    assert.equal(created.event_id, "NEW1");
    assert.equal(created.change_key, "CK2");
    assert.equal(created.all_day, false);
    assert.equal(created.invitations_sent, true);
    const createBody = mock.requests[3].body;
    assert.match(createBody, /SendMeetingInvitations="SendToAllAndSaveCopy"/);
    assert.match(createBody, /<t:Start>2026-12-02T10:00:00Z<\/t:Start>/);
    assert.match(createBody, /<t:ReminderMinutesBeforeStart>15<\/t:ReminderMinutesBeforeStart>/);
    assert.match(createBody, /<t:EmailAddress>alice@example\.com<\/t:EmailAddress>/);
    assert.match(createBody, /<t:EmailAddress>bob@example\.com<\/t:EmailAddress>/);
    assert.match(createBody, /<t:DistinguishedFolderId Id="calendar"\/>/);

    const responded = await client.respondToEvent({
      id: "ITEM1",
      changeKey: "CK1",
      response: "accept",
    });
    assert.equal(responded.response, "accept");
    const respondBody = mock.requests[4].body;
    assert.match(respondBody, /MessageDisposition="SendAndSaveCopy"/);
    assert.match(
      respondBody,
      /<t:AcceptItem><t:ReferenceItemId Id="ITEM1" ChangeKey="CK1"\/><\/t:AcceptItem>/,
    );
  } finally {
    await mock.close();
  }
});

test("finds common free/busy slots for several people", async () => {
  const mock = await startMockEws();
  const client = createEwsClient(configFor(mock.ewsUrl));
  try {
    const result = await client.findFreeBusy({
      attendees: ["alice@example.com", "bob@example.com"],
      start: "2026-12-01T09:00:00Z",
      end: "2026-12-01T12:00:00Z",
      durationMinutes: 30,
      intervalMinutes: 30,
      workdayStart: "09:00",
      workdayEnd: "12:00",
      weekdaysOnly: true,
      maxResults: 10,
    });

    assert.equal(result.attendees.length, 2);
    assert.equal(result.attendees[0].email, "alice@example.com");
    assert.deepEqual(result.attendees[0].busy, [
      {
        start: "2026-12-01T09:30:00Z",
        end: "2026-12-01T10:00:00Z",
        busy_type: "busy",
      },
    ]);
    assert.deepEqual(
      result.slots.map((slot) => slot.start),
      [
        "2026-12-01T09:00:00Z",
        "2026-12-01T10:30:00Z",
        "2026-12-01T11:00:00Z",
        "2026-12-01T11:30:00Z",
      ],
    );
    assert.equal(result.slots[0].start_local, "2026-12-01 09:00");

    const body = mock.requests.at(-1).body;
    assert.match(body, /<t:TimeZoneContext>/);
    assert.match(body, /<t:TimeZoneDefinition Id="UTC"\/>/);
    assert.match(body, /<m:GetUserAvailabilityRequest>/);
    assert.match(body, /<\/m:GetUserAvailabilityRequest>/);
    assert.match(body, /<m:MailboxDataArray>/);
    assert.match(body, /<t:Address>alice@example\.com<\/t:Address>/);
    assert.match(body, /<t:Address>bob@example\.com<\/t:Address>/);
    assert.match(body, /<t:RequestedView>DetailedMerged<\/t:RequestedView>/);
  } finally {
    await mock.close();
  }
});

test("uses merged free/busy when detailed events are unavailable", async () => {
  const mock = await startMockEws({
    handler: async ({ body }) => {
      if (body.includes("GetUserAvailability")) {
        return { body: freeBusyResponse([{ merged: "0100" }]) };
      }
    },
  });
  const client = createEwsClient(configFor(mock.ewsUrl));
  try {
    const result = await client.findFreeBusy({
      attendees: ["alice@example.com"],
      start: "2026-12-01T09:00:00Z",
      end: "2026-12-01T11:00:00Z",
      durationMinutes: 30,
      intervalMinutes: 30,
      workdayStart: "09:00",
      workdayEnd: "11:00",
      weekdaysOnly: true,
      maxResults: 10,
    });
    assert.equal(result.attendees[0].busy.length, 1);
    assert.deepEqual(
      result.slots.map((slot) => slot.start),
      ["2026-12-01T09:00:00Z", "2026-12-01T10:00:00Z", "2026-12-01T10:30:00Z"],
    );
  } finally {
    await mock.close();
  }
});

test("uses NTLM handshake when authType is ntlm", async () => {
  const type2 = Buffer.alloc(48);
  type2.write("NTLMSSP\0", 0, "ascii");
  type2.writeUInt32LE(2, 8);
  type2.writeUInt16LE(0, 12);
  type2.writeUInt16LE(0, 14);
  type2.writeUInt32LE(48, 16);
  type2.writeUInt32LE(0x00080201, 20);
  type2.fill(0x11, 24, 32);

  const seen = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.push({
      authorization: request.headers.authorization || "",
      body: Buffer.concat(chunks).toString("utf8"),
    });
    if (seen.length === 1) {
      response.writeHead(401, {
        "WWW-Authenticate": `NTLM ${type2.toString("base64")}`,
      });
      response.end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
    response.end(findFolderResponse());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const config = validateConfig({
      ewsUrl: `http://127.0.0.1:${port}${EWS_PATH}`,
      authType: "ntlm",
      username: "example@gwdg.de",
      password: "supersecret",
      email: "example@gwdg.de",
      timezone: "UTC",
    });
    assert.equal(config.authType, "ntlm");
    const client = createEwsClient(config);
    const calendars = await client.listCalendars();
    assert.equal(calendars.length, 1);

    assert.equal(seen.length, 2);
    assert.match(seen[0].authorization, /^NTLM /);
    assert.equal(seen[0].body, "");
    assert.match(seen[1].authorization, /^NTLM /);
    assert.notEqual(seen[1].authorization, seen[0].authorization);
    assert.match(seen[1].body, /FindFolder/);
    assert.match(seen[1].body, /<t:DistinguishedFolderId Id="msgfolderroot"\/>/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("validates the auth type and rejects conflicting credentials", () => {
  assert.throws(
    () =>
      validateConfig({
        ewsUrl: "https://mail.example.com/EWS/Exchange.asmx",
        authType: "negotiate",
        username: "me",
        password: "supersecret",
        email: "me@example.com",
      }),
    /authType must be basic, ntlm, or bearer/,
  );
  assert.throws(
    () =>
      validateConfig({
        ewsUrl: "https://mail.example.com/EWS/Exchange.asmx",
        authType: "ntlm",
        accessToken: "token",
        email: "me@example.com",
      }),
    /cannot be combined/,
  );
  assert.throws(
    () =>
      validateConfig({
        ewsUrl: "https://mail.example.com/EWS/Exchange.asmx",
        authType: "bearer",
        email: "me@example.com",
      }),
    /accessToken is required/,
  );
  const ntlm = validateConfig({
    ewsUrl: "https://mail.example.com/EWS/Exchange.asmx",
    authType: "ntlm",
    username: "me",
    password: "supersecret",
    email: "me@example.com",
    ntlmDomain: "GWDG",
    ntlmWorkstation: "WS1",
  });
  assert.equal(ntlm.authType, "ntlm");
  assert.equal(ntlm.ntlmDomain, "GWDG");
  assert.equal(ntlm.ntlmWorkstation, "WS1");
  assert.doesNotMatch(
    JSON.stringify(summarizeConfig(ntlm)),
    /supersecret|GWDG|WS1/,
  );
});

test("parses offset-less EWS dates as UTC regardless of process timezone", () => {
  const moduleUrl = new URL("../ews.mjs", import.meta.url).href;
  const script = `import { parseEwsDate } from ${JSON.stringify(moduleUrl)};
    const cases = [
      ["2026-12-01T10:30:00", "2026-12-01T10:30:00Z"],
      ["2026-12-01T10:30:00+01:00", "2026-12-01T09:30:00Z"],
      ["2026-12-01T10:30:00Z", "2026-12-01T10:30:00Z"]
    ];
    process.stdout.write(
      JSON.stringify(cases.map(([input]) => parseEwsDate(input)))
    );`;
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { env: { ...process.env, TZ: "Europe/Berlin" }, encoding: "utf8" },
  );
  assert.deepEqual(JSON.parse(output), [
    "2026-12-01T10:30:00Z",
    "2026-12-01T09:30:00Z",
    "2026-12-01T10:30:00Z",
  ]);
});

test("escapes untrusted values in create requests", async () => {
  const mock = await startMockEws();
  const client = createEwsClient(configFor(mock.ewsUrl));
  try {
    await client.createEvent({
      subject: `<b>Tom & "Jerry" 'x'</b>`,
      start: "2026-12-02T10:00:00Z",
      end: "2026-12-02T11:00:00Z",
      location: "<Room> & 4",
      body: "a & b < c",
      attendees: ["alice@example.com"],
    });
    const body = mock.requests[0].body;
    assert.match(
      body,
      /&lt;b&gt;Tom &amp; &quot;Jerry&quot; &apos;x&apos;&lt;\/b&gt;/,
    );
    assert.doesNotMatch(body, /<b>Tom/);
    assert.match(body, /&lt;Room&gt; &amp; 4/);
    assert.match(body, /a &amp; b &lt; c/);

    // Exchange expects CalendarItem children in schema order; out-of-order
    // elements are silently dropped.
    const order = [
      "<t:Subject>",
      "<t:Body ",
      "<t:Start>",
      "<t:End>",
      "<t:IsAllDayEvent>",
      "<t:Location>",
      "<t:RequiredAttendees>",
    ].map((tag) => body.indexOf(tag));
    for (const index of order) assert.ok(index >= 0);
    for (let i = 1; i < order.length; i += 1) {
      assert.ok(order[i - 1] < order[i]);
    }
  } finally {
    await mock.close();
  }
});

test("creates all-day events at local midnight in UTC", async () => {
  const mock = await startMockEws();
  const client = createEwsClient(configFor(mock.ewsUrl, { timezone: "UTC" }));
  try {
    const created = await client.createEvent({
      subject: "Holiday",
      start: "2026-12-24",
      end: "2026-12-25",
    });
    assert.equal(created.all_day, true);
    const body = mock.requests[0].body;
    assert.match(body, /<t:Start>2026-12-24T00:00:00Z<\/t:Start>/);
    assert.match(body, /<t:End>2026-12-25T00:00:00Z<\/t:End>/);
    assert.match(body, /<t:IsAllDayEvent>true<\/t:IsAllDayEvent>/);
    assert.match(body, /SendMeetingInvitations="SendToNone"/);

    await assert.rejects(
      () =>
        client.createEvent({
          subject: "Bad",
          start: "2026-12-24T10:00:00Z",
          end: "2026-12-25T10:00:00Z",
          isAllDay: true,
        }),
      /date-only/,
    );
  } finally {
    await mock.close();
  }
});

test("saves without invitations when configured", async () => {
  const mock = await startMockEws();
  const client = createEwsClient(
    configFor(mock.ewsUrl, { sendInvitations: false }),
  );
  try {
    const created = await client.createEvent({
      subject: "No invite",
      start: "2026-12-02T10:00:00Z",
      end: "2026-12-02T11:00:00Z",
      attendees: ["alice@example.com"],
    });
    assert.equal(created.invitations_sent, false);
    const body = mock.requests[0].body;
    assert.match(body, /SendMeetingInvitations="SendToNone"/);
    assert.match(body, /MessageDisposition="SaveOnly"/);
    assert.doesNotMatch(body, /SendToAllAndSaveCopy/);
  } finally {
    await mock.close();
  }
});

test("uses access tokens and resolves calendars by name", async () => {
  const mock = await startMockEws({
    authorization: "Bearer token-abc",
  });
  const client = createEwsClient(
    validateConfig({
      ewsUrl: mock.ewsUrl,
      accessToken: "token-abc",
      email: "me@example.com",
      defaultCalendar: "Team & Personal",
      timezone: "UTC",
    }),
  );
  try {
    const created = await client.createEvent({
      subject: "Team meeting",
      start: "2026-12-02T10:00:00Z",
      end: "2026-12-02T11:00:00Z",
    });
    assert.equal(created.event_id, "NEW1");
    assert.match(mock.requests[0].body, /FindFolder/);
    assert.match(mock.requests[1].body, /<t:FolderId Id="CAL1"\/>/);
  } finally {
    await mock.close();
  }
});

test("maps EWS faults without leaking XML or credentials", async () => {
  const mock = await startMockEws({
    handler: async () => ({
      status: 500,
      body: faultResponse({
        code: "ErrorItemNotFound",
        message: "The item was not found.",
      }),
    }),
  });
  const client = createEwsClient(configFor(mock.ewsUrl));
  try {
    await assert.rejects(
      () => client.getEvent({ id: "MISSING" }),
      (error) => {
        assert.match(error.message, /ErrorItemNotFound/);
        assert.match(error.message, /item was not found/);
        assert.doesNotMatch(error.message, /<|soap:|supersecret/);
        return true;
      },
    );
  } finally {
    await mock.close();
  }
});

test("maps in-band response errors and strips XML from message text", async () => {
  const mock = await startMockEws({
    handler: async () => ({
      status: 200,
      body: soap(`<m:FindItemResponse>
        <m:ResponseMessages>
          <m:FindItemResponseMessage ResponseClass="Error">
            <m:ResponseCode>ErrorAccessDenied</m:ResponseCode>
            <m:MessageText>Access denied &lt;b&gt;for this mailbox&lt;/b&gt;</m:MessageText>
          </m:FindItemResponseMessage>
        </m:ResponseMessages>
      </m:FindItemResponse>`),
    }),
  });
  try {
    await assert.rejects(
      () =>
        createEwsClient(configFor(mock.ewsUrl)).listEvents({
          start: "2026-12-01T00:00:00Z",
          end: "2026-12-02T00:00:00Z",
        }),
      (error) => {
        assert.match(error.message, /ErrorAccessDenied/);
        assert.match(error.message, /Access denied for this mailbox/);
        assert.doesNotMatch(error.message, /<b>|<soap|supersecret/);
        return true;
      },
    );
  } finally {
    await mock.close();
  }
});

test("rejects malformed XML and authentication failures", async () => {
  const invalid = await startMockEws({
    handler: async () => ({ status: 200, body: "<not-xml" }),
  });
  try {
    await assert.rejects(
      () => createEwsClient(configFor(invalid.ewsUrl)).listCalendars(),
      /invalid XML/,
    );
  } finally {
    await invalid.close();
  }

  const unauthorized = await startMockEws({
    authorization: "Basic other",
  });
  try {
    await assert.rejects(
      () => createEwsClient(configFor(unauthorized.ewsUrl)).listCalendars(),
      (error) => {
        assert.match(error.message, /authentication failed/);
        assert.doesNotMatch(error.message, /supersecret|<html/i);
        return true;
      },
    );
  } finally {
    await unauthorized.close();
  }
});

function fakeClient() {
  const calls = [];
  return {
    calls,
    async listCalendars() {
      calls.push(["listCalendars"]);
      return [{ id: "CAL1", name: "Calendar", writable: true }];
    },
    async listEvents(args) {
      calls.push(["listEvents", args]);
      return {
        events: [
          {
            event_id: "ITEM1",
            subject: "Kickoff",
            organizer: { email: "me@example.com" },
            attendees: [],
          },
        ],
        total: 1,
        truncated: false,
      };
    },
    async getEvent(args) {
      calls.push(["getEvent", args]);
      return { event_id: args.id, change_key: "CK1", subject: "Invite" };
    },
    async createEvent(args) {
      calls.push(["createEvent", args]);
      return { event_id: "NEW1", subject: args.subject };
    },
    async respondToEvent(args) {
      calls.push(["respondToEvent", args]);
      return { event_id: args.id, response: args.response };
    },
    async findFreeBusy(args) {
      calls.push(["findFreeBusy", args]);
      return {
        attendees: args.attendees.map((email) => ({ email, busy: [] })),
        slots: [],
      };
    },
  };
}

function fakeApprovals(choice = "session") {
  return {
    calls: [],
    async require(key, action, details) {
      this.calls.push({ key, action, details });
      return choice;
    },
  };
}

test("exposes the six tools and forwards validated arguments", async () => {
  const client = fakeClient();
  const approvals = fakeApprovals();
  const server = createOutlookCalendarServer({
    client,
    approvals,
    config: {
      readOnly: false,
      sendInvitations: true,
      defaultCalendar: "calendar",
      email: "me@example.com",
      timezone: "UTC",
    },
  });

  const list = await server.handle("tools/list", {});
  assert.deepEqual(
    list.tools.map((tool) => tool.name),
    [
      "list_calendars",
      "list_events",
      "get_event",
      "find_free_busy",
      "create_event",
      "respond_to_event",
    ],
  );

  const freeBusy = await server.handle("tools/call", {
    name: "find_free_busy",
    arguments: {
      attendees: ["alice@example.com", "ME@example.com"],
      from: "2026-12-01T09:00:00Z",
      to: "2026-12-01T10:00:00Z",
      duration_minutes: 30,
      workday_start: "09:00",
      workday_end: "10:00",
    },
  });
  assert.equal(freeBusy.isError, undefined);
  const freeBusyArgs = client.calls
    .filter((entry) => entry[0] === "findFreeBusy")
    .at(-1)[1];
  assert.deepEqual(freeBusyArgs.attendees, [
    "me@example.com",
    "alice@example.com",
  ]);
  assert.equal(freeBusyArgs.durationMinutes, 30);
  assert.equal(freeBusyArgs.workdayStart, "09:00");
  assert.equal(freeBusyArgs.weekdaysOnly, true);

  const events = await server.handle("tools/call", {
    name: "list_events",
    arguments: {
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-02T00:00:00Z",
      limit: 10,
      query: "kick",
    },
  });
  assert.equal(events.isError, undefined);
  assert.equal(JSON.parse(events.content[0].text).events.length, 1);

  const filtered = await server.handle("tools/call", {
    name: "list_events",
    arguments: {
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-02T00:00:00Z",
      query: "missing",
    },
  });
  assert.equal(JSON.parse(filtered.content[0].text).events.length, 0);

  const created = await server.handle("tools/call", {
    name: "create_event",
    arguments: {
      subject: "Planning",
      start: "2026-12-01T10:00:00Z",
      end: "2026-12-01T11:00:00Z",
      attendees: ["alice@example.com"],
    },
  });
  assert.equal(created.isError, undefined);
  assert.equal(approvals.calls.length, 1);
  assert.match(approvals.calls[0].key, /^create_event:[a-f0-9]{64}$/);
  assert.match(approvals.calls[0].details, /alice@example.com/);
  assert.equal(client.calls.at(-1)[0], "createEvent");
  assert.equal(client.calls.at(-1)[1].sendInvitations, true);

  const responded = await server.handle("tools/call", {
    name: "respond_to_event",
    arguments: { event_id: "ITEM1", response: "accept" },
  });
  assert.equal(responded.isError, undefined);
  assert.equal(approvals.calls.length, 2);
  assert.match(approvals.calls[1].key, /^respond_to_event:[a-f0-9]{64}$/);
  assert.deepEqual(
    client.calls.filter((entry) => entry[0] === "respondToEvent").at(-1)[1],
    { id: "ITEM1", changeKey: "CK1", response: "accept" },
  );
});

test("rejects unknown arguments and invalid dates", async () => {
  const approvals = fakeApprovals();
  const server = createOutlookCalendarServer({
    client: fakeClient(),
    approvals,
    config: {},
  });
  const unknown = await server.handle("tools/call", {
    name: "get_event",
    arguments: { event_id: "ITEM1", extra: true },
  });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown argument/);

  const badDate = await server.handle("tools/call", {
    name: "list_events",
    arguments: { from: "not-a-date" },
  });
  assert.equal(badDate.isError, true);
  assert.match(badDate.content[0].text, /valid ISO-8601/);

  const badLimit = await server.handle("tools/call", {
    name: "list_events",
    arguments: { limit: 0 },
  });
  assert.equal(badLimit.isError, true);
  assert.match(badLimit.content[0].text, /limit/);

  const badCreate = await server.handle("tools/call", {
    name: "create_event",
    arguments: {
      subject: "Bad date",
      start: "2026-13-40",
      end: "2026-13-41",
    },
  });
  assert.equal(badCreate.isError, true);
  assert.match(badCreate.content[0].text, /valid date/);
  assert.equal(approvals.calls.length, 0);
});

test("refuses writes in read-only mode without asking or calling Exchange", async () => {
  const mock = await startMockEws();
  let prompts = 0;
  const approvals = new ActionApprovals({
    askConfirmation: true,
    dialog: async () => {
      prompts += 1;
      return "session";
    },
  });
  const config = configFor(mock.ewsUrl, { readOnly: true });
  const server = createOutlookCalendarServer({
    client: createEwsClient(config),
    approvals,
    config,
  });
  try {
    for (const [name, args] of [
      [
        "create_event",
        {
          subject: "Blocked",
          start: "2026-12-01T10:00:00Z",
          end: "2026-12-01T11:00:00Z",
        },
      ],
      [
        "respond_to_event",
        { event_id: "ITEM1", response: "accept" },
      ],
    ]) {
      const result = await server.handle("tools/call", { name, arguments: args });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /read-only/i);
    }
    assert.equal(prompts, 0);
    assert.equal(mock.requests.length, 0);
  } finally {
    await mock.close();
  }
});

test("denial stops before any Exchange request", async () => {
  const mock = await startMockEws();
  const config = configFor(mock.ewsUrl);
  const approvals = new ActionApprovals({
    askConfirmation: true,
    dialog: async () => "deny",
  });
  const server = createOutlookCalendarServer({
    client: createEwsClient(config),
    approvals,
    config,
  });
  try {
    const created = await server.handle("tools/call", {
      name: "create_event",
      arguments: {
        subject: "Denied",
        start: "2026-12-01T10:00:00Z",
        end: "2026-12-01T11:00:00Z",
      },
    });
    assert.equal(created.isError, true);
    assert.match(created.content[0].text, /denied/i);
    assert.equal(mock.requests.length, 0);

    const responded = await server.handle("tools/call", {
      name: "respond_to_event",
      arguments: { event_id: "ITEM1", response: "accept" },
    });
    assert.equal(responded.isError, true);
    assert.equal(mock.requests.length, 0);
  } finally {
    await mock.close();
  }
});

test("allow once is not remembered, allow for session is", async () => {
  const prompts = [];
  let choice = "once";
  const approvals = new ActionApprovals({
    askConfirmation: true,
    dialog: async ({ action }) => {
      prompts.push(action);
      return choice;
    },
  });

  await approvals.require("create_event:key", "create", "details");
  await approvals.require("create_event:key", "create", "details");
  assert.equal(prompts.length, 2);

  choice = "session";
  await approvals.require("create_event:key", "create", "details");
  await approvals.require("create_event:key", "create", "details");
  assert.equal(prompts.length, 3);
  assert.deepEqual(approvals.list(), ["create_event:key"]);

  await assert.rejects(
    () =>
      new ActionApprovals({ askConfirmation: true, dialog: async () => "deny" }).require(
        "key",
        "create",
        "details",
      ),
    /denied/i,
  );
});

test("never returns credentials or raw XML in tool results", async () => {
  const config = configFor("https://mail.example.com/EWS/Exchange.asmx");
  const client = fakeClient();
  client.getEvent = async () => {
    throw new Error("upstream said supersecret <soap:Fault>");
  };
  const server = createOutlookCalendarServer({
    client,
    approvals: fakeApprovals(),
    config,
  });
  const result = await server.handle("tools/call", {
    name: "get_event",
    arguments: { event_id: "ITEM1" },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /\[redacted\]/);
  assert.doesNotMatch(result.content[0].text, /supersecret/);
  assert.equal(config.password, "supersecret");
});

test("serves MCP over HTTP with optional bearer auth and refuses public binds", async () => {
  const mcp = createOutlookCalendarServer({
    client: fakeClient(),
    approvals: fakeApprovals(),
    config: {},
  });
  const server = createHttpServer({ mcp, token: "mcp-token", corsOrigins: [] });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);

    const preflight = await fetch(`${base}/mcp`, { method: "OPTIONS" });
    assert.equal(preflight.status, 204);

    const unauthorized = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });
    assert.equal(unauthorized.status, 401);

    const authorized = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer mcp-token",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {},
      }),
    });
    assert.equal(authorized.status, 200);
    const body = await authorized.json();
    assert.equal(body.result.serverInfo.name, "outlook-calendar-mcp");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  assert.equal(assertLoopbackHost("127.0.0.1"), "127.0.0.1");
  assert.equal(assertLoopbackHost("::1"), "::1");
  assert.equal(assertLoopbackHost("[::1]"), "::1");
  assert.throws(() => assertLoopbackHost("0.0.0.0"), /loopback/);
  assert.throws(() => assertLoopbackHost("192.168.1.5"), /loopback/);
});

test("asks for the Exchange password at startup when the config has none", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "outlook-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "outlook-calendar.json");
  await writeFile(
    configPath,
    JSON.stringify({
      ewsUrl: "https://email.gwdg.de/EWS/Exchange.asmx",
      username: "example@gwdg.de",
      email: "example@gwdg.de",
    }),
  );

  let prompted = null;
  const config = await loadConfigForStartup(configPath, {
    promptPassword: async (context) => {
      prompted = context;
      return "from-prompt";
    },
  });
  assert.equal(config.username, "example@gwdg.de");
  assert.equal(config.password, "from-prompt");
  assert.equal(prompted.username, "example@gwdg.de");
  assert.equal(prompted.ewsUrl, "https://email.gwdg.de/EWS/Exchange.asmx");
  assert.doesNotMatch(JSON.stringify(summarizeConfig(config)), /from-prompt/);

  const fromEnvironment = await loadConfigForStartup(configPath, {
    password: "from-environment",
    promptPassword: async () => {
      throw new Error("must not prompt when a password is supplied");
    },
  });
  assert.equal(fromEnvironment.password, "from-environment");

  await assert.rejects(
    () =>
      loadConfigForStartup(configPath, {
        promptPassword: async () => "",
      }),
    /password is required/,
  );
});
