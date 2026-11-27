import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

interface SchemaFunction {
  name: string;
  parameters?: Array<{ name: string; optional?: boolean }>;
}

interface SchemaNamespace {
  namespace: string;
  functions: SchemaFunction[];
}

function readSchema(): SchemaNamespace[] {
  const path = new URL(
    "../thunderbird-extension/experiments/flags/schema.json",
    import.meta.url,
  );
  return JSON.parse(readFileSync(path, "utf8")) as SchemaNamespace[];
}

test("mcpFlags.markMessage declares the priority argument background.js sends", () => {
  const schema = readSchema();
  const namespace = schema.find((entry) => entry.namespace === "mcpFlags");
  assert.ok(namespace, "mcpFlags namespace is missing");
  const markMessage = namespace.functions.find(
    (entry) => entry.name === "markMessage",
  );
  assert.ok(markMessage, "mcpFlags.markMessage is missing");
  assert.deepEqual(
    (markMessage.parameters ?? []).map((parameter) => parameter.name),
    ["messageId", "read", "answered", "accountKey", "priority"],
  );
});

test("mcpFlags.markMessage keeps optional flag arguments optional", () => {
  const schema = readSchema();
  const namespace = schema.find((entry) => entry.namespace === "mcpFlags");
  const markMessage = namespace?.functions.find(
    (entry) => entry.name === "markMessage",
  );
  const optional = new Map(
    (markMessage?.parameters ?? []).map((parameter) => [
      parameter.name,
      Boolean(parameter.optional),
    ]),
  );
  assert.equal(optional.get("messageId"), false);
  assert.equal(optional.get("read"), true);
  assert.equal(optional.get("answered"), true);
  assert.equal(optional.get("accountKey"), true);
  assert.equal(optional.get("priority"), true);
});
