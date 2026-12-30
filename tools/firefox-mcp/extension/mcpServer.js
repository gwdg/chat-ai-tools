// Tool catalogue and MCP request handling shared by the local relay and the
// extension's direct (externally_connectable) mode. No Chrome APIs are used
// here; the caller supplies `call(method, params)` and `status()`.

import { normalizeNavigationUrl } from "./permissions.js";

export const SERVER_INFO = { name: "chromium-mcp", version: "0.97" };
export const PROTOCOL_VERSION = "2025-06-18";

const TAB_ARG = {
  type: "integer",
  description:
    "Tab id from browser_tabs. Defaults to the active tab. The user must approve access.",
};

const ELEMENT_ARGS = {
  id: {
    type: "string",
    description: "Element id from the most recent browser_snapshot.",
  },
  selector: {
    type: "string",
    description: "CSS selector for the target element.",
  },
  name: {
    type: "string",
    description: "Form field name attribute.",
  },
  text: {
    type: "string",
    description: "Visible text of the target element or its label.",
  },
};

export const TOOLS = [
  {
    name: "browser_status",
    description:
      "Report whether the Chromium extension is connected to the local relay.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "browser_tabs",
    description:
      "List browser tabs. Titles and URLs are shown only for tabs the user has already approved for this session; other tabs show only their id.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "browser_open",
    description:
      "Open an http(s) URL in a new tab, or navigate an existing tab. New tabs open in the extension's single unfocused background window by default (extension setting, on unless disabled); pass background:false to open in the active window. The user must approve access to existing tabs in a confirmation window.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http:// or https:// URL." },
        tabId: TAB_ARG,
        newTab: {
          type: "boolean",
          description:
            "Create a new tab. Default true when tabId is omitted; false reuses the active tab.",
        },
        background: {
          type: "boolean",
          description:
            "Open a new tab in the extension's single background window (default follows the extension setting, on unless disabled). Set false to open in the active window instead.",
        },
        timeoutMs: {
          type: "integer",
          minimum: 1000,
          maximum: 120000,
          description: "Navigation timeout. Default 30000.",
        },
        maxChars: {
          type: "integer",
          minimum: 1,
          maximum: 200000,
          description: "Maximum characters of page text to return. Default 20000.",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_read",
    description:
      "Read visible text or HTML from a tab, optionally from one CSS selector, with optional links. Requires user approval for the tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        selector: {
          type: "string",
          description: "CSS selector. Omit to read the whole page body.",
        },
        format: {
          type: "string",
          enum: ["text", "html"],
          description: "Return visible text or HTML. Default text.",
        },
        includeLinks: {
          type: "boolean",
          description: "Append up to 200 links with absolute URLs.",
        },
        maxChars: {
          type: "integer",
          minimum: 1,
          maximum: 200000,
          description: "Maximum characters to return. Default 20000.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_snapshot",
    description:
      "List interactive elements on an approved tab (links, buttons, inputs, selects) with ids for browser_click and browser_type.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        maxElements: {
          type: "integer",
          minimum: 1,
          maximum: 1000,
          description: "Maximum number of elements. Default 200.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_click",
    description:
      "Click an element on an approved tab by snapshot id, CSS selector, or visible text.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        ...ELEMENT_ARGS,
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_type",
    description:
      "Focus an input, textarea, select, or contenteditable element on an approved tab and enter text, optionally submitting with Enter.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        ...ELEMENT_ARGS,
        value: {
          type: "string",
          description: 'Text to enter. Use "" with clear to empty the field.',
        },
        clear: {
          type: "boolean",
          description: "Replace the existing value first. Default true.",
        },
        submit: {
          type: "boolean",
          description: "Press Enter after typing.",
        },
        checked: {
          type: "boolean",
          description: "Checked state for a checkbox or radio field.",
        },
      },
      required: ["value"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_fill_form",
    description:
      "Fill multiple fields on an approved tab in one action and optionally submit. Supports text inputs, textareas, selects, checkboxes/radios, and contenteditable fields. File inputs are not supported. The user approves the tab once for the whole form.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        fields: {
          type: "array",
          minItems: 1,
          description: "Fields to fill, in order.",
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description: "Element id from browser_snapshot.",
              },
              selector: { type: "string", description: "CSS selector." },
              name: { type: "string", description: "Form field name." },
              text: {
                type: "string",
                description: "Visible label, placeholder, or text.",
              },
              value: {
                type: "string",
                description: "Value to enter. For checkboxes, use checked instead.",
              },
              checked: {
                type: "boolean",
                description: "Checked state for a checkbox or radio.",
              },
              clear: {
                type: "boolean",
                description: "Clear the field first. Default true.",
              },
            },
            additionalProperties: false,
          },
        },
        submit: {
          type: "boolean",
          description: "Submit the form after filling all fields.",
        },
        submit_selector: {
          type: "string",
          description: "CSS selector of a submit button to click.",
        },
        submit_text: {
          type: "string",
          description: "Visible text of a submit button to click.",
        },
      },
      required: ["fields"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_press",
    description:
      "Send a keyboard key to the focused element on an approved tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        key: {
          type: "string",
          description: "Key name, for example Enter, Tab, Escape, or ArrowDown.",
        },
        times: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Repeat count. Default 1.",
        },
        modifiers: {
          type: "array",
          items: { type: "string", enum: ["Alt", "Control", "Meta", "Shift"] },
          description: "Modifier keys held during the key press.",
        },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_scroll",
    description:
      "Scroll an approved tab up or down, jump to the top or bottom, or bring an element into view.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        direction: {
          type: "string",
          enum: ["up", "down", "top", "bottom"],
          description: "Scroll direction. Default down.",
        },
        amount: {
          type: "integer",
          minimum: 1,
          maximum: 20000,
          description: "Pixels for up/down. Default 600.",
        },
        selector: {
          type: "string",
          description: "Bring this element into view instead.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_wait_for",
    description:
      "Wait until a selector reaches a state or until the approved tab contains text.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        selector: { type: "string", description: "CSS selector to wait for." },
        text: {
          type: "string",
          description: "Case-insensitive text to wait for.",
        },
        state: {
          type: "string",
          enum: ["attached", "visible", "hidden"],
          description: "Selector state. Default visible.",
        },
        timeoutMs: {
          type: "integer",
          minimum: 1000,
          maximum: 120000,
          description: "Timeout. Default 30000.",
        },
        urlContains: {
          type: "string",
          description: "Wait until the tab URL contains this substring.",
        },
        textGone: {
          type: "string",
          description: "Wait until this text is no longer in the page.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_evaluate",
    description:
      "Evaluate a JavaScript expression in the approved tab's page and return its JSON value. Page CSP may block eval on some sites.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        expression: {
          type: "string",
          description:
            'Expression such as document.title or (async () => (await fetch("/api")).status)().',
        },
      },
      required: ["expression"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_screenshot",
    description:
      "Capture the visible part of an approved tab as PNG or JPEG. The tab is activated first.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        format: {
          type: "string",
          enum: ["png", "jpeg"],
          description: "Image format. Default png.",
        },
        fullPage: {
          type: "boolean",
          description: "Capture the full page by stitching viewports.",
        },
        selector: {
          type: "string",
          description: "Capture only the element matching this CSS selector.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_activate_tab",
    description: "Switch to a tab after user approval.",
    inputSchema: {
      type: "object",
      properties: { tabId: TAB_ARG },
      additionalProperties: false,
    },
  },
  {
    name: "browser_close_tab",
    description: "Close a tab after user approval.",
    inputSchema: {
      type: "object",
      properties: { tabId: TAB_ARG },
      additionalProperties: false,
    },
  },
  {
    name: "browser_close_tabs",
    description:
      "Close several tabs, each after user approval. Pass tabIds from browser_tabs, or openedByAssistant: true to close every tab the assistant opened in this session.",
    inputSchema: {
      type: "object",
      properties: {
        tabIds: {
          type: "array",
          items: { type: "integer" },
          minItems: 1,
          description: "Tab ids to close, from browser_tabs.",
        },
        openedByAssistant: {
          type: "boolean",
          description:
            "Include every tab the assistant opened in this browser session.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_history",
    description: "Go back, go forward, or reload an approved tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        action: {
          type: "string",
          enum: ["back", "forward", "reload"],
          description: "History action. Default back.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_extract",
    description:
      "Extract readable content from an approved tab: cleaned Markdown, the current selection, links, images or tables.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        mode: {
          type: "string",
          enum: ["markdown", "selection", "links", "images", "tables"],
          description: "Extraction mode. Default markdown.",
        },
        selector: { type: "string", description: "Optional CSS root selector." },
        maxChars: { type: "integer", minimum: 1, maximum: 200000 },
        allFrames: { type: "boolean", description: "Include sub-frames." },
      },
    },
  },
  {
    name: "browser_hover",
    description: "Move the pointer over an element on an approved tab to trigger hover menus or tooltips.",
    inputSchema: {
      type: "object",
      properties: { tabId: TAB_ARG, ...ELEMENT_ARGS },
      additionalProperties: false,
    },
  },
  {
    name: "browser_drag",
    description: "Simulate dragging one element onto another element with pointer and HTML5 drag events.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        from: {
          type: "object",
          properties: { id: { type: "string" }, selector: { type: "string" }, name: { type: "string" }, text: { type: "string" } },
        },
        to: {
          type: "object",
          properties: { id: { type: "string" }, selector: { type: "string" }, name: { type: "string" }, text: { type: "string" } },
        },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_upload_file",
    description:
      "Attach a file to a file input on an approved tab using base64 content. May be rejected by some sites.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        ...ELEMENT_ARGS,
        filename: { type: "string" },
        mimeType: { type: "string" },
        dataBase64: { type: "string", description: "File bytes, base64 encoded." },
      },
      required: ["filename", "dataBase64"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_clipboard",
    description: "Read or write the system clipboard from an approved tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        action: { type: "string", enum: ["read", "write"] },
        text: { type: "string", description: "Text to write." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_console",
    description:
      "Read console messages and uncaught page errors captured on an approved tab. Console capture starts when this tool is first used on the tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        limit: { type: "integer", minimum: 1, maximum: 500 },
        clear: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_network",
    description: "List captured fetch/XHR requests and resource timing entries for an approved tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        limit: { type: "integer", minimum: 1, maximum: 500 },
        clear: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_accessibility",
    description: "Return a simplified accessibility outline (landmarks, headings, controls) of an approved tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        maxElements: { type: "integer", minimum: 1, maximum: 1000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_manage_tabs",
    description:
      "Pin, unpin, mute, unmute, duplicate or move an approved tab to a new window.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: TAB_ARG,
        action: {
          type: "string",
          enum: ["pin", "unpin", "mute", "unmute", "duplicate", "moveToNewWindow"],
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_windows",
    description:
      "List, focus, create or close browser windows. Every extension-created tab in the background window is managed and not prompted; creating with background:true reuses that single window or creates a new one if it was closed.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "focus", "create", "close"] },
        windowId: { type: "integer" },
        url: { type: "string" },
        background: {
          type: "boolean",
          description:
            "With action create: create or reuse the single extension background window instead of a normal focused window.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_bookmarks",
    description: "List/search bookmarks or add a bookmark for the current page.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "search", "add"] },
        query: { type: "string" },
        url: { type: "string" },
        title: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "browser_search_history",
    description: "Search the browser history for matching pages.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_downloads",
    description: "List recent browser downloads with filename, URL, state and size.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 100 } },
      additionalProperties: false,
    },
  },
  {
    name: "browser_recently_closed",
    description: "List or restore recently closed tabs/windows (Chrome/Chromium only).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "restore"] },
        sessionId: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name));

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function errorResult(text) {
  return { content: [{ type: "text", text }], isError: true };
}

function clampInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export async function callTool(relay, name, args, context = {}) {
  const call = (method, params) => relay.call(method, params, context);
  if (!TOOL_NAMES.has(name)) return errorResult(`Unknown tool: ${name}`);

  try {
    if (name === "browser_status") {
      const status = relay.status();
      if (!status.connected) {
        return textResult(
          "Extension not connected. Open the Chromium extension options and connect it to the relay.",
        );
      }
      const modes = [];
      if (status.modes?.autoApprove) {
        modes.push("tab consent disabled");
      } else if (status.modes?.suppressConsent) {
        modes.push("consent suppressed for assistant-opened tabs");
      }
      if (status.modes?.observe) {
        modes.push(
          `observer mode (${status.modes.observeDelayMs} ms delay)`,
        );
      }
      return textResult(
        `Extension connected (version ${status.version}).${
          modes.length ? ` Modes: ${modes.join(", ")}.` : ""
        }`,
      );
    }

    if (name === "browser_tabs") {
      const tabs = await call("tabs.list");
      const lines = tabs.map(
        (tab) =>
          `${tab.active ? "*" : " "} ${tab.id}: ${
            tab.granted
              ? `${tab.title || "(untitled)"} - ${tab.url || ""}`
              : tab.restricted
                ? "(restricted tab; cannot be controlled)"
                : "(not approved; ask to access this tab to see its details)"
          }`,
      );
      return textResult(lines.length ? lines.join("\n") : "No tabs open.");
    }

    if (name === "browser_open") {
      const url = normalizeNavigationUrl(args.url);
      const result = await call("page.open", {
        url,
        tabId: args.tabId,
        newTab: args.newTab,
        background: args.background,
        timeoutMs: args.timeoutMs,
        maxChars: clampInteger(args.maxChars, 20_000, 1, 200_000),
      });
      return textResult(
        `Opened ${result.url}\nTitle: ${result.title}\nTab: ${result.tabId}\n\n${result.text}${result.truncated ? "\n\n[content truncated]" : ""}`,
      );
    }

    if (name === "browser_read") {
      const result = await call("page.read", {
        tabId: args.tabId,
        selector: args.selector,
        format: args.format,
        includeLinks: args.includeLinks,
        maxChars: clampInteger(args.maxChars, 20_000, 1, 200_000),
      });
      const links = result.links?.length
        ? `\n\nLinks:\n${result.links
            .map((link) => `- ${link.text || "(no text)"} -> ${link.href}`)
            .join("\n")}`
        : "";
      return textResult(
        `URL: ${result.url}\nTitle: ${result.title}\n\n${result.text}${result.truncated ? "\n\n[content truncated]" : ""}${links}`,
      );
    }

    if (name === "browser_snapshot") {
      const result = await call("page.snapshot", {
        tabId: args.tabId,
        maxElements: clampInteger(args.maxElements, 200, 1, 1000),
      });
      return textResult(
        `URL: ${result.url}\nTitle: ${result.title}\nPreview: ${result.textPreview}\n\n${JSON.stringify(result.elements, null, 2)}`,
      );
    }

    if (name === "browser_click") {
      const result = await call("page.click", {
        tabId: args.tabId,
        id: args.id,
        selector: args.selector,
        name: args.name,
        text: args.text,
      });
      return textResult(
        `Clicked ${result.label || "element"}.\nURL: ${result.url}\nTitle: ${result.title}\nTab: ${result.tabId}`,
      );
    }

    if (name === "browser_type") {
      const result = await call("page.type", {
        tabId: args.tabId,
        id: args.id,
        selector: args.selector,
        name: args.name,
        text: args.text,
        value: args.value,
        clear: args.clear,
        submit: args.submit,
        checked: args.checked,
      });
      return textResult(
        `Typed into the tab.${args.submit ? " Submitted with Enter." : ""}\nURL: ${result.url}\nTitle: ${result.title}\nTab: ${result.tabId}`,
      );
    }

    if (name === "browser_fill_form") {
      const result = await call("page.fill", {
        tabId: args.tabId,
        fields: args.fields,
        submit: args.submit,
        submit_selector: args.submit_selector,
        submit_text: args.submit_text,
      });
      return textResult(
        `Filled ${result.filled} form field(s).${result.submitted ? " Submitted the form." : ""}\nTab: ${result.tabId}`,
      );
    }

    if (name === "browser_press") {
      const result = await call("page.press", {
        tabId: args.tabId,
        key: args.key,
        times: clampInteger(args.times, 1, 1, 20),
        modifiers: Array.isArray(args.modifiers) ? args.modifiers : [],
      });
      return textResult(
        `Pressed ${args.key}.\nURL: ${result.url}\nTitle: ${result.title}`,
      );
    }

    if (name === "browser_scroll") {
      const result = await call("page.scroll", {
        tabId: args.tabId,
        direction: args.direction,
        amount: args.amount,
        selector: args.selector,
      });
      return textResult(
        `scrollY: ${result.scrollY} / ${Math.max(0, result.scrollHeight - result.viewportHeight)}`,
      );
    }

    if (name === "browser_wait_for") {
      const result = await call("page.waitFor", {
        tabId: args.tabId,
        selector: args.selector,
        text: args.text,
        state: args.state,
        urlContains: args.urlContains,
        textGone: args.textGone,
        timeoutMs: args.timeoutMs,
      });
      return textResult(
        `Wait condition met.\nURL: ${result.url}\nTitle: ${result.title}`,
      );
    }

    if (name === "browser_evaluate") {
      const result = await call("page.evaluate", {
        tabId: args.tabId,
        expression: args.expression,
      });
      return textResult(
        `Result:\n${JSON.stringify(
          result.value,
          (key, value) =>
            typeof value === "bigint" ? value.toString() : value,
          2,
        )}`,
      );
    }

    if (name === "browser_screenshot") {
      const result = await call("page.screenshot", {
        tabId: args.tabId,
        format: args.format,
        fullPage: args.fullPage === true,
        selector: args.selector,
      });
      return {
        content: [
          {
            type: "text",
            text: `Screenshot of ${result.url} (${result.title || "untitled"}, tab ${result.tabId})`,
          },
          {
            type: "image",
            data: result.data,
            mimeType: result.mimeType,
          },
        ],
      };
    }

    if (name === "browser_activate_tab") {
      const result = await call("tabs.activate", { tabId: args.tabId });
      return textResult(
        `Active tab: ${result.tabId}\nURL: ${result.url}\nTitle: ${result.title}`,
      );
    }

    if (name === "browser_close_tab") {
      const result = await call("tab.close", { tabId: args.tabId });
      return textResult(`Closed tab ${result.closed}.`);
    }

    if (name === "browser_close_tabs") {
      const result = await call("tabs.close", {
        tabIds: Array.isArray(args.tabIds) ? args.tabIds : [],
        openedByAssistant: args.openedByAssistant === true,
      });
      const closed = Array.isArray(result.closed) ? result.closed : [];
      const failed = Array.isArray(result.failed) ? result.failed : [];
      const lines = [
        closed.length
          ? `Closed ${closed.length} tab(s): ${closed.join(", ")}.`
          : "No tabs were closed.",
      ];
      for (const item of failed) {
        lines.push(`Tab ${item.tabId} was not closed: ${item.error || "failed"}`);
      }
      return textResult(lines.join("\n"));
    }

    if (name === "browser_history") {
      const result = await call("page.history", {
        tabId: args.tabId,
        action: args.action,
      });
      return textResult(
        `${args.action || "back"} complete.\nURL: ${result.url}\nTitle: ${result.title}\nTab: ${result.tabId}`,
      );
    }

    if (name === "browser_extract") {
      const result = await call("page.extract", {
        tabId: args.tabId,
        mode: args.mode,
        selector: args.selector,
        maxChars: clampInteger(args.maxChars, 20_000, 1, 200_000),
        allFrames: args.allFrames === true,
      });
      const frames = Array.isArray(result.frames) ? result.frames : [];
      if (args.mode === "tables" || args.mode === "links" || args.mode === "images") {
        return textResult(JSON.stringify(frames, null, 2));
      }
      return textResult(
        frames
          .map((frame) => {
            const header = `${frame.url || ""}\nTitle: ${frame.title || ""}`;
            return `${header}\n\n${frame.text || ""}`;
          })
          .join("\n\n---\n\n"),
      );
    }

    if (name === "browser_hover") {
      const result = await call("page.hover", {
        tabId: args.tabId,
        id: args.id,
        selector: args.selector,
        name: args.name,
        text: args.text,
      });
      return textResult(
        `Hovered ${result.label || "element"}.\nURL: ${result.url}\nTitle: ${result.title}`,
      );
    }

    if (name === "browser_drag") {
      const result = await call("page.drag", {
        tabId: args.tabId,
        from: args.from || {},
        to: args.to || {},
      });
      return textResult(
        `Dragged ${result.from || "element"} to ${result.to || "target"}.\nURL: ${result.url}`,
      );
    }

    if (name === "browser_upload_file") {
      const result = await call("page.uploadFile", {
        tabId: args.tabId,
        id: args.id,
        selector: args.selector,
        name: args.name,
        text: args.text,
        filename: args.filename,
        mimeType: args.mimeType,
        dataBase64: args.dataBase64,
      });
      return textResult(`Attached ${result.filename} (${result.size} bytes).`);
    }

    if (name === "browser_clipboard") {
      const result = await call("page.clipboard", {
        tabId: args.tabId,
        action: args.action,
        text: args.text,
      });
      if (args.action === "read") {
        return textResult(result.text || "");
      }
      return textResult("Clipboard updated.");
    }

    if (name === "browser_console") {
      const result = await call("page.console", {
        tabId: args.tabId,
        limit: clampInteger(args.limit, 100, 1, 500),
        clear: args.clear === true,
      });
      const logs = Array.isArray(result.logs) ? result.logs : [];
      if (!logs.length) {
        return textResult(
          `No console messages captured for ${result.url}. Capture starts when the tool is first used on this tab.`,
        );
      }
      return textResult(
        logs
          .map((entry) => `[${entry.type}] ${entry.message}${entry.source ? ` (${entry.source})` : ""}`)
          .join("\n"),
      );
    }

    if (name === "browser_network") {
      const result = await call("page.network", {
        tabId: args.tabId,
        limit: clampInteger(args.limit, 100, 1, 500),
        clear: args.clear === true,
      });
      return textResult(JSON.stringify(result, null, 2));
    }

    if (name === "browser_accessibility") {
      const result = await call("page.accessibility", {
        tabId: args.tabId,
        maxElements: clampInteger(args.maxElements, 200, 1, 1000),
      });
      return textResult(JSON.stringify(result.outline ?? [], null, 2));
    }

    if (name === "browser_manage_tabs") {
      const result = await call("tabs.manage", {
        tabId: args.tabId,
        action: args.action,
      });
      return textResult(JSON.stringify(result, null, 2));
    }

    if (name === "browser_windows") {
      const result = await call("windows.manage", {
        action: args.action,
        windowId: args.windowId,
        url: args.url,
        background: args.background,
      });
      return textResult(JSON.stringify(result, null, 2));
    }

    if (name === "browser_bookmarks") {
      const result = await call("bookmarks.manage", {
        action: args.action,
        query: args.query,
        url: args.url,
        title: args.title,
        limit: clampInteger(args.limit, 20, 1, 200),
      });
      return textResult(JSON.stringify(result, null, 2));
    }

    if (name === "browser_search_history") {
      const result = await call("history.search", {
        query: args.query,
        limit: clampInteger(args.limit, 20, 1, 200),
      });
      return textResult(JSON.stringify(result, null, 2));
    }

    if (name === "browser_downloads") {
      const result = await call("downloads.list", {
        limit: clampInteger(args.limit, 20, 1, 100),
      });
      return textResult(JSON.stringify(result, null, 2));
    }

    if (name === "browser_recently_closed") {
      const result = await call("sessions.manage", {
        action: args.action,
        sessionId: args.sessionId,
      });
      return textResult(JSON.stringify(result, null, 2));
    }

    return errorResult(`Unknown tool: ${name}`);
  } catch (error) {
    return errorResult(error?.message || String(error));
  }
}

export function createMcpHandler(
  relay,
  { confirmApplication, includeStatusTool = true } = {},
) {
  if (!relay || typeof relay.call !== "function") {
    throw new Error("createMcpHandler needs a relay");
  }

  return {
    async handle(method, params = {}, context = {}) {
      switch (method) {
        case "initialize": {
          if (confirmApplication) {
            const client = params?.clientInfo || {};
            const details = [
              client.name ? `Application: ${client.name}` : "",
              client.version ? `Version: ${client.version}` : "",
              "Transport: chromium extension",
            ]
              .filter(Boolean)
              .join("\n");
            const choice = await confirmApplication({
              action: "connect to the Chromium browser server",
              details,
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
              "Controls the user's Chromium browser through the companion extension. Every tab needs the user's approval before it is read or changed. Use browser_tabs to discover tab ids.",
          };
        }
        case "ping":
          return {};
        case "tools/list":
          return {
            tools: includeStatusTool
              ? TOOLS
              : TOOLS.filter((tool) => tool.name !== "browser_status"),
          };
        case "tools/call":
          return await callTool(
            relay,
            params?.name,
            params?.arguments && typeof params.arguments === "object"
              ? params.arguments
              : {},
            context,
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
