import assert from "node:assert/strict";
import test from "node:test";

import type { Attachment } from "mailparser";

import { buildAttachmentViews } from "../src/message.js";

function attachment(
  filename: string,
  content: string,
  overrides: Partial<Attachment> = {},
): Attachment {
  return {
    type: "attachment",
    content: Buffer.from(content),
    contentType: "text/plain",
    filename,
    headers: new Map(),
    headerLines: [],
    checksum: "",
    size: Buffer.byteLength(content),
    related: false,
    ...overrides,
  };
}

test("attachment metadata is returned without content by default", () => {
  const views = buildAttachmentViews([attachment("notes.txt", "hello")]);
  assert.deepEqual(views, [
    { filename: "notes.txt", contentType: "text/plain", size: 5 },
  ]);
});

test("attachment content is base64 encoded when requested", () => {
  const views = buildAttachmentViews([attachment("notes.txt", "hello")], {
    includeContent: true,
  });
  assert.equal(views[0].contentEncoding, "base64");
  assert.equal(
    Buffer.from(views[0].contentBase64 ?? "", "base64").toString("utf8"),
    "hello",
  );
  assert.equal(views[0].omitted, undefined);
});

test("oversized attachments are omitted with a reason", () => {
  const views = buildAttachmentViews(
    [
      attachment("small.txt", "hello"),
      attachment("large.bin", "012345678901"),
      attachment("later.txt", "world!"),
    ],
    {
      includeContent: true,
      maxAttachmentBytes: 10,
      maxTotalAttachmentBytes: 10,
    },
  );
  assert.equal(views[0].contentBase64, Buffer.from("hello").toString("base64"));
  assert.equal(views[1].omitted, "too-large");
  assert.equal(views[1].contentBase64, undefined);
  assert.equal(views[2].omitted, "over-total-limit");
  assert.equal(views[2].contentBase64, undefined);
});
