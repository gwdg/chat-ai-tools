import assert from "node:assert/strict";
import test from "node:test";

import {
  clampDockHeight,
  DOCK_MIN_HEIGHT,
  resolveWidgetLayout,
} from "../src/chat-ai-widget-layout.js";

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

test("dock height stays inside a usable range", () => {
  assert.equal(clampDockHeight(300, 900), 300);
  assert.equal(clampDockHeight(10, 900), DOCK_MIN_HEIGHT);
  assert.equal(clampDockHeight(10_000, 900), 810);
  assert.equal(clampDockHeight(Number.NaN, 900), DOCK_MIN_HEIGHT);
  assert.equal(clampDockHeight(500, 100), DOCK_MIN_HEIGHT);
});
