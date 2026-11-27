// Safe, dependency-free Markdown for the assistant bubbles.
//
// The parser produces a small tree of plain objects; the renderer turns that
// tree into DOM nodes with textContent only. Raw HTML is never interpreted and
// links are limited to http(s). This keeps model output untrusted while still
// making common chat formatting readable.

const MAX_CHARS = 100_000;
const MAX_BLOCKS = 2_000;

/**
 * Accept only absolute http(s) links. Everything else (including javascript:,
 * data:, and relative URLs) is rejected so a model cannot create a link with an
 * unexpected scheme.
 */
export function safeLinkHref(value) {
  const href = String(value ?? "").trim();
  if (!href) return "";
  try {
    const url = new URL(href);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return url.toString();
    }
  } catch {
    // Not an absolute URL.
  }
  return "";
}

function isBlockStart(line) {
  return (
    /^ {0,3}(`{3,}|~{3,})/.test(line) ||
    /^ {0,3}#{1,3}\s+/.test(line) ||
    /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line) ||
    /^ {0,3}>\s?/.test(line) ||
    /^ {0,3}([-+*])\s+/.test(line) ||
    /^ {0,3}\d{1,3}[.)]\s+/.test(line)
  );
}

function parseInline(text, { breaks = false } = {}) {
  const nodes = [];
  let buffer = "";
  let index = 0;

  const flush = () => {
    if (!buffer) return;
    nodes.push({ type: "text", value: buffer });
    buffer = "";
  };

  while (index < text.length) {
    const char = text[index];

    if (char === "\\" && index + 1 < text.length) {
      buffer += text[index + 1];
      index += 2;
      continue;
    }

    if (char === "\n") {
      if (breaks) {
        flush();
        nodes.push({ type: "br" });
      } else {
        buffer += " ";
      }
      index += 1;
      continue;
    }

    if (char === "`") {
      const end = text.indexOf("`", index + 1);
      if (end > index + 1) {
        flush();
        nodes.push({
          type: "code",
          value: text.slice(index + 1, end).replace(/\n/g, " "),
        });
        index = end + 1;
        continue;
      }
    }

    if (char === "[") {
      const link = matchLink(text, index);
      if (link) {
        flush();
        nodes.push(link.node);
        index = link.end;
        continue;
      }
    }

    if (char === "*" || char === "_") {
      const strong = matchDelimited(text, index, char, 2);
      if (strong) {
        flush();
        nodes.push({
          type: "strong",
          children: parseInline(strong.content, { breaks }),
        });
        index = strong.end;
        continue;
      }

      const emphasis = matchDelimited(text, index, char, 1);
      if (emphasis) {
        flush();
        nodes.push({
          type: "em",
          children: parseInline(emphasis.content, { breaks }),
        });
        index = emphasis.end;
        continue;
      }
    }

    buffer += char;
    index += 1;
  }

  flush();
  return nodes;
}

function matchDelimited(text, start, marker, count) {
  const open = marker.repeat(count);
  if (!text.startsWith(open, start)) return null;

  // Do not let a single marker consume half of a double marker.
  if (count === 1 && text.startsWith(open + marker, start)) return null;

  // Treat underscores inside identifiers/snake_case as plain text.
  if (marker === "_") {
    const before = text[start - 1];
    if (before && /[A-Za-z0-9]/.test(before)) return null;
  }

  let search = start + count;
  while (search < text.length) {
    const close = text.indexOf(open, search);
    if (close === -1) return null;

    if (marker === "_") {
      const after = text[close + count];
      if (after && /[A-Za-z0-9]/.test(after)) {
        search = close + count;
        continue;
      }
    }

    if (count === 1 && text[close + 1] === marker) {
      search = close + 2;
      continue;
    }

    const content = text.slice(start + count, close);
    if (!content.trim()) return null;
    return { content, end: close + count };
  }

  return null;
}

function matchLink(text, start) {
  const closeBracket = text.indexOf("]", start + 1);
  if (closeBracket === -1) return null;
  if (text[closeBracket + 1] !== "(") return null;

  const closeParen = text.indexOf(")", closeBracket + 2);
  if (closeParen === -1) return null;

  const label = text.slice(start + 1, closeBracket);
  const href = safeLinkHref(text.slice(closeBracket + 2, closeParen));
  if (!href) return null;

  return {
    node: {
      type: "link",
      href,
      children: parseInline(label || href),
    },
    end: closeParen + 1,
  };
}

/**
 * Parse Markdown into a small, serializable tree.
 *
 * Block types: paragraph, heading, list, code, quote, hr.
 * Inline types: text, code, strong, em, link, br.
 */
export function parseMarkdown(source) {
  let text = String(source ?? "").replace(/\r\n?/g, "\n");
  if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS);

  const lines = text.split("\n");
  const blocks = [];
  let index = 0;

  while (index < lines.length && blocks.length < MAX_BLOCKS) {
    const line = lines[index];

    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const markerLength = fence[1].length;
      const language = (fence[2].trim().split(/\s+/)[0] || "").replace(
        /[^A-Za-z0-9+#._-]/g,
        "",
      );
      const code = [];
      index += 1;
      let closed = false;

      while (index < lines.length) {
        const current = lines[index];
        const closing = new RegExp(
          `^ {0,3}${marker}{${markerLength},}\\s*$`,
        );
        if (closing.test(current)) {
          closed = true;
          index += 1;
          break;
        }
        code.push(current);
        index += 1;
      }

      blocks.push({
        type: "code",
        language: language.slice(0, 24),
        text: code.join("\n"),
        closed,
      });
      continue;
    }

    const heading = /^ {0,3}(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading[1].length,
        children: parseInline(heading[2].trim()),
      });
      index += 1;
      continue;
    }

    if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      index += 1;
      continue;
    }

    if (/^ {0,3}>\s?/.test(line)) {
      const quoteLines = [];
      while (index < lines.length && /^ {0,3}>\s?/.test(lines[index])) {
        quoteLines.push(lines[index].replace(/^ {0,3}>\s?/, ""));
        index += 1;
      }
      blocks.push({
        type: "quote",
        children: parseMarkdown(quoteLines.join("\n")),
      });
      continue;
    }

    const unordered = /^ {0,3}([-+*])\s+(.*)$/.exec(line);
    const ordered = /^ {0,3}\d{1,3}[.)]\s+(.*)$/.exec(line);
    if (unordered || ordered) {
      const isOrdered = Boolean(ordered);
      const items = [];

      while (index < lines.length) {
        const nextUnordered = /^ {0,3}([-+*])\s+(.*)$/.exec(lines[index]);
        const nextOrdered = /^ {0,3}\d{1,3}[.)]\s+(.*)$/.exec(lines[index]);
        const match = isOrdered ? nextOrdered : nextUnordered;
        if (!match) break;
        items.push(parseInline((isOrdered ? match[1] : match[2]).trim()));
        index += 1;
      }

      blocks.push({ type: "list", ordered: isOrdered, items });
      continue;
    }

    const paragraph = [line];
    index += 1;
    while (
      index < lines.length &&
      lines[index].trim() &&
      !isBlockStart(lines[index])
    ) {
      paragraph.push(lines[index]);
      index += 1;
    }

    blocks.push({
      type: "paragraph",
      children: parseInline(paragraph.map((value) => value.trim()).join("\n"), {
        breaks: true,
      }),
    });
  }

  return blocks;
}

function renderInline(doc, node) {
  switch (node.type) {
    case "text":
      return doc.createTextNode(node.value);
    case "br":
      return doc.createElement("br");
    case "code": {
      const code = doc.createElement("code");
      code.textContent = node.value;
      return code;
    }
    case "strong": {
      const strong = doc.createElement("strong");
      strong.append(...node.children.map((child) => renderInline(doc, child)));
      return strong;
    }
    case "em": {
      const em = doc.createElement("em");
      em.append(...node.children.map((child) => renderInline(doc, child)));
      return em;
    }
    case "link": {
      const link = doc.createElement("a");
      link.setAttribute("href", node.href);
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
      link.append(...node.children.map((child) => renderInline(doc, child)));
      return link;
    }
    default:
      return doc.createTextNode("");
  }
}

function renderBlock(doc, block) {
  switch (block.type) {
    case "paragraph": {
      const paragraph = doc.createElement("p");
      paragraph.append(...block.children.map((child) => renderInline(doc, child)));
      return paragraph;
    }
    case "heading": {
      const heading = doc.createElement("p");
      heading.className = `md-heading md-heading-${block.level}`;
      heading.append(...block.children.map((child) => renderInline(doc, child)));
      return heading;
    }
    case "code": {
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      if (block.language) code.className = `language-${block.language}`;
      code.textContent = block.text;
      pre.append(code);
      return pre;
    }
    case "list": {
      const list = doc.createElement(block.ordered ? "ol" : "ul");
      for (const item of block.items) {
        const listItem = doc.createElement("li");
        listItem.append(...item.map((child) => renderInline(doc, child)));
        list.append(listItem);
      }
      return list;
    }
    case "quote": {
      const quote = doc.createElement("blockquote");
      for (const child of block.children) {
        quote.append(renderBlock(doc, child));
      }
      return quote;
    }
    case "hr":
      return doc.createElement("hr");
    default:
      return doc.createTextNode("");
  }
}

/**
 * Render Markdown into a container using DOM nodes and textContent only.
 * Returns the number of rendered blocks.
 */
export function renderMarkdown(container, source) {
  const doc = container.ownerDocument || globalThis.document;
  if (!doc) return 0;

  const blocks = parseMarkdown(source);
  container.replaceChildren(
    ...blocks.map((block) => renderBlock(doc, block)),
  );
  return blocks.length;
}
