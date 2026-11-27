import assert from "node:assert/strict";
import test from "node:test";

import { resolveWidgetLayout } from "../src/chat-ai-widget-layout.js";

test("defaults to inline layout", () => {
  assert.deepEqual(resolveWidgetLayout(), { dock: false, popup: false });
  assert.deepEqual(resolveWidgetLayout({}), { dock: false, popup: false });
});

test("popup stays a floating panel", () => {
  assert.deepEqual(resolveWidgetLayout({ popup: true }), {
    dock: false,
    popup: true,
  });
});

test("dock keeps the panel in the page layout", () => {
  assert.deepEqual(resolveWidgetLayout({ dock: true }), {
    dock: true,
    popup: false,
  });
});

test("dock wins when popup and dock are both set", () => {
  assert.deepEqual(resolveWidgetLayout({ dock: true, popup: true }), {
    dock: true,
    popup: false,
  });
});

test("non-boolean values do not silently enable a layout", () => {
  assert.deepEqual(resolveWidgetLayout({ dock: "false", popup: 0 }), {
    dock: false,
    popup: false,
  });
});
