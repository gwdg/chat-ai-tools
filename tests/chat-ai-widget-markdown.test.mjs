import assert from "node:assert/strict";
import test from "node:test";

import {
  parseMarkdown,
  renderMarkdown,
  safeLinkHref,
} from "../src/chat-ai-widget-markdown.js";

function fakeDocument() {
  const doc = {
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        className: "",
        attributes: {},
        children: [],
        textContent: "",
        setAttribute(name, value) {
          this.attributes[name] = String(value);
        },
        append(...nodes) {
          this.children.push(...nodes);
        },
        replaceChildren(...nodes) {
          this.children = nodes;
        },
      };
    },
    createTextNode(value) {
      return { text: String(value) };
    },
  };
  return doc;
}

function collect(node, tag) {
  const found = [];
  const visit = (current) => {
    if (!current || typeof current !== "object") return;
    if (current.tagName === tag.toUpperCase()) found.push(current);
    for (const child of current.children || []) visit(child);
  };
  visit(node);
  return found;
}

function inlineText(nodes) {
  return nodes
    .map((node) => {
      if (node.type === "text") return node.value;
      if (node.type === "br") return "\n";
      if (node.type === "code") return node.value;
      if (node.type === "link") return inlineText(node.children);
      return inlineText(node.children || []);
    })
    .join("");
}

test("safeLinkHref accepts only absolute http(s) URLs", () => {
  assert.equal(safeLinkHref("https://example.com/a"), "https://example.com/a");
  assert.equal(safeLinkHref("http://example.com"), "http://example.com/");
  assert.equal(safeLinkHref("javascript:alert(1)"), "");
  assert.equal(safeLinkHref("data:text/html,hi"), "");
  assert.equal(safeLinkHref("/relative"), "");
  assert.equal(safeLinkHref(""), "");
});

test("paragraphs keep line breaks and inline formatting", () => {
  const blocks = parseMarkdown("Hello **world**\nsecond line");
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, "paragraph");
  assert.equal(inlineText(blocks[0].children), "Hello world\nsecond line");

  const strong = blocks[0].children.find((node) => node.type === "strong");
  assert.deepEqual(strong.children, [{ type: "text", value: "world" }]);
});

test("headings and lists become blocks", () => {
  const blocks = parseMarkdown(
    "## Plan\n\n- one\n- **two**\n\n1. first\n2. second",
  );
  assert.deepEqual(
    blocks.map((block) => block.type),
    ["heading", "list", "list"],
  );
  assert.equal(blocks[0].level, 2);
  assert.equal(blocks[1].ordered, false);
  assert.equal(blocks[1].items.length, 2);
  assert.equal(blocks[2].ordered, true);
  assert.equal(inlineText(blocks[2].items[1]), "second");
});

test("fenced code keeps text and language, and tolerates streaming", () => {
  const closed = parseMarkdown("```js\nconst a = 1;\n```");
  assert.deepEqual(closed, [
    { type: "code", language: "js", text: "const a = 1;", closed: true },
  ]);

  const streaming = parseMarkdown("```js\nconst a = 1;");
  assert.equal(streaming[0].closed, false);
  assert.equal(streaming[0].text, "const a = 1;");
});

test("codes, emphasis, escapes, and links parse without HTML", () => {
  const blocks = parseMarkdown(
    "Use `code` and *italic* and \\*plain\\* and [site](https://example.com).",
  );
  const paragraph = blocks[0];
  const code = paragraph.children.find((node) => node.type === "code");
  const em = paragraph.children.find((node) => node.type === "em");
  const link = paragraph.children.find((node) => node.type === "link");
  assert.equal(code.value, "code");
  assert.equal(inlineText(em.children), "italic");
  assert.equal(link.href, "https://example.com/");
  assert.match(inlineText(paragraph.children), /\*plain\*/);
});

test("unsafe links and raw HTML stay plain text", () => {
  const blocks = parseMarkdown(
    "[bad](javascript:alert(1)) <script>alert(1)</script>",
  );
  const links = [];
  const visit = (nodes) => {
    for (const node of nodes) {
      if (node.type === "link") links.push(node);
      if (node.children) visit(node.children);
    }
  };
  visit(blocks[0].children);
  assert.equal(links.length, 0);
  assert.match(inlineText(blocks[0].children), /javascript:alert\(1\)/);
  assert.match(inlineText(blocks[0].children), /<script>alert\(1\)<\/script>/);
});

test("renderer builds elements with safe link attributes", () => {
  const doc = fakeDocument();
  const container = {
    ownerDocument: doc,
    replaceChildren(...nodes) {
      this.children = nodes;
    },
  };

  const count = renderMarkdown(
    container,
    "## Title\n\n- **a**\n- [link](https://example.com)\n\n```ts\nconst x = 1;\n```",
  );
  assert.equal(count, 3);

  const headings = collect(container, "p");
  assert.equal(headings[0].className, "md-heading md-heading-2");

  const lists = collect(container, "ul");
  assert.equal(lists.length, 1);
  assert.equal(lists[0].children.length, 2);

  const links = collect(container, "a");
  assert.equal(links.length, 1);
  assert.equal(links[0].attributes.href, "https://example.com/");
  assert.equal(links[0].attributes.target, "_blank");
  assert.equal(links[0].attributes.rel, "noopener noreferrer");

  const code = collect(container, "code");
  assert.equal(code.length, 1);
  assert.equal(code[0].className, "language-ts");
  assert.equal(code[0].textContent, "const x = 1;");
});

test("renderer never creates script elements from model output", () => {
  const doc = fakeDocument();
  const container = {
    ownerDocument: doc,
    replaceChildren(...nodes) {
      this.children = nodes;
    },
  };

  renderMarkdown(container, "<script>alert(1)</script>");
  assert.equal(collect(container, "script").length, 0);
  assert.match(JSON.stringify(container.children), /<script>alert\(1\)<\/script>/);
});
