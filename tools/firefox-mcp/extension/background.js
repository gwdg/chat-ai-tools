import {
  SNAPSHOT_ATTR,
  canAutoApproveTab,
  isControllableUrl,
  normalizeNavigationUrl,
  originMatchesMatchPattern,
  originOf,
  tabGrantKey,
} from "./permissions.js";
import { createMcpHandler } from "./mcpServer.js";

const DEFAULT_RELAY_URL = "ws://127.0.0.1:8766/extension";
const CONFIRM_TIMEOUT_MS = 90_000;
const VERSION = browser.runtime.getManifest().version;

const state = {
  connection: "disconnected",
  error: null,
  relayUrl: null,
  relayVersion: null,
  modes: {
    suppressConsent: false,
    autoApprove: false,
    observe: false,
    observeDelayMs: 900,
  },
};

const mode = {
  suppressConsent: false,
  autoApprove: false,
  observe: false,
  observeDelayMs: 900,
};

// Direct (externally_connectable) calls always ask per tab, regardless of the
// optional relay's consent settings. The marker is set by the direct transport
// wrapper below and never taken from page input.
const DIRECT_CONSENT_FLAG = "__chromiumMcpDirectConsent";
const DIRECT_PERMISSIONS_FLAG = "__chromiumMcpDirectPermissions";

async function strictDirectConsent() {
  try {
    const stored = await browser.storage.local.get("strictConsent");
    return stored.strictConsent === true;
  } catch {
    return false;
  }
}
function directPolicyFor(permissions, managed) {
  const value = managed
    ? permissions?.selfCreated
    : permissions?.existing;
  if (value === "never" || value === "allow" || value === "ask") {
    return value;
  }
  return managed ? "allow" : "ask";
}

let socket = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
let enabled = false;
let authRejected = false;
let directAccessUsed = false;
let commandChain = Promise.resolve();

const pendingConfirmations = new Map();
const confirmationQueue = [];
let activeConfirmation = null;
let confirmationWindowId = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setState(patch) {
  Object.assign(state, patch);
  void updateBadge();
  void broadcastStatus();
}

async function updateBadge() {
  const text = state.connection === "connected" ? "ON" : "";
  try {
    await browser.action.setBadgeText({ text });
    if (text) await browser.action.setBadgeBackgroundColor({ color: "#2e7d32" });
  } catch {
    // Badge is best-effort.
  }
}

function statusPayload() {
  return {
    connection: state.connection,
    error: state.error,
    relayUrl: state.relayUrl,
    relayVersion: state.relayVersion,
    version: VERSION,
    modes: { ...mode },
    direct: true,
  };
}

function observeDelay() {
  const base = Math.max(100, Number(mode.observeDelayMs) || 900);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

function applyModes(modes) {
  mode.suppressConsent = modes?.suppressConsent === true;
  mode.autoApprove = modes?.autoApprove === true;
  mode.observe = modes?.observe === true;
  const delay = Number(modes?.observeDelayMs);
  mode.observeDelayMs =
    Number.isFinite(delay) && delay >= 100
      ? Math.min(Math.trunc(delay), 10_000)
      : 900;
  state.modes = { ...mode };
}

async function broadcastStatus() {
  try {
    await browser.runtime.sendMessage({ type: "status", status: statusPayload() });
  } catch {
    // No extension page is listening.
  }
}

async function getSettings() {
  const stored = await browser.storage.local.get([
    "relayUrl",
    "extensionToken",
    "enabled",
  ]);
  return {
    relayUrl:
      typeof stored.relayUrl === "string" && stored.relayUrl.trim()
        ? stored.relayUrl.trim()
        : DEFAULT_RELAY_URL,
    token: typeof stored.extensionToken === "string" ? stored.extensionToken : "",
    // The relay is optional: direct access through externally_connectable
    // works without it. Only connect after the user saved the options or
    // pressed Connect in the popup.
    enabled: stored.enabled === true,
  };
}

function scheduleReconnect() {
  if (!enabled || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 5_000);
}

async function connect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;

  const settings = await getSettings();
  enabled = settings.enabled;
  authRejected = false;
  if (!enabled) {
    setState({ connection: "disabled", error: null, relayUrl: settings.relayUrl });
    return;
  }

  if (
    socket &&
    (socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  setState({
    connection: "connecting",
    error: null,
    relayUrl: settings.relayUrl,
  });

  let current;
  try {
    current = new WebSocket(settings.relayUrl);
  } catch (error) {
    setState({
      connection: "error",
      error: error instanceof Error ? error.message : String(error),
    });
    scheduleReconnect();
    return;
  }

  socket = current;

  current.addEventListener("open", () => {
    reconnectDelay = 1000;
    current.send(
      JSON.stringify({
        type: "hello",
        token: settings.token,
        version: VERSION,
        name: "chromium-mcp-extension",
      }),
    );
  });

  current.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }

    if (message.type === "hello-ok") {
      authRejected = false;
      applyModes(message.modes);
      setState({
        connection: "connected",
        error: null,
        relayUrl: settings.relayUrl,
        relayVersion: message.version ?? null,
        modes: { ...mode },
      });
      return;
    }
    if (message.type === "hello-error") {
      authRejected = true;
      setState({
        connection: "error",
        error: message.message || "The relay rejected this extension.",
      });
      try {
        current.close(4401, "hello rejected");
      } catch {
        // Ignore.
      }
      return;
    }
    if (message.type === "ping") {
      send({
        type: "pong",
        time: typeof message.time === "number" ? message.time : Date.now(),
      });
      return;
    }
    if (message.type === "pong") {
      return;
    }
    if (message.type === "command") {
      commandChain = commandChain
        .then(() => handleCommand(message))
        .catch(() => undefined);
    }
  });

  current.addEventListener("close", (event) => {
    if (socket === current) socket = null;
    console.warn(
      `[chromium-mcp] relay disconnected (code ${event.code}${
        event.reason ? `, ${event.reason}` : ""
      })`,
    );
    cancelPendingConfirmations(
      "The MCP relay disconnected before the request was answered.",
    );
    setState({
      connection: enabled
        ? state.error
          ? "error"
          : "disconnected"
        : "disabled",
    });
    if (!authRejected) scheduleReconnect();
  });

  current.addEventListener("error", () => {
    // The close event carries the useful state transition.
  });
}

async function disconnect() {
  enabled = false;
  await browser.storage.local.set({ enabled: false });
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const current = socket;
  socket = null;
  if (current) {
    try {
      current.close(1000, "disconnected by user");
    } catch {
      // Ignore.
    }
  }
  setState({ connection: "disabled", error: null });
}

function send(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.send(JSON.stringify(message));
  } catch {
    // The close handler will update state.
  }
}

async function sessionGrants() {
  const stored = await browser.storage.session.get("grants");
  return stored.grants && typeof stored.grants === "object"
    ? stored.grants
    : {};
}

async function hasSessionGrant(key) {
  if (!key) return false;
  const grants = await sessionGrants();
  return Boolean(grants[key]);
}

async function saveSessionGrant(key) {
  if (!key) return;
  const grants = await sessionGrants();
  grants[key] = Date.now();
  await browser.storage.session.set({ grants });
}

async function revokeAllGrants() {
  await browser.storage.session.set({ grants: {} });
}

async function managedTabIds() {
  const stored = await browser.storage.session.get("managedTabs");
  return new Set(
    Array.isArray(stored.managedTabs) ? stored.managedTabs : [],
  );
}

async function markManagedTab(tabId) {
  if (!Number.isInteger(tabId)) return;
  const tabs = await managedTabIds();
  tabs.add(tabId);
  await browser.storage.session.set({ managedTabs: [...tabs] });
}

async function unmarkManagedTab(tabId) {
  const tabs = await managedTabIds();
  if (!tabs.delete(tabId)) return;
  await browser.storage.session.set({ managedTabs: [...tabs] });
}

async function isManagedTab(tabId) {
  return (await managedTabIds()).has(tabId);
}

function detailsFor(id) {
  const entry = pendingConfirmations.get(id);
  if (!entry) return null;
  return {
    kind: entry.kind || "tab",
    purpose: entry.purpose,
    title: entry.title,
    url: entry.url,
    origin: entry.origin,
  };
}

async function showNextConfirmation() {
  if (activeConfirmation || !confirmationQueue.length) return;

  const id = confirmationQueue.shift();
  const entry = pendingConfirmations.get(id);
  if (!entry) {
    void showNextConfirmation();
    return;
  }

  activeConfirmation = id;
  try {
    const window = await browser.windows.create({
      url: browser.runtime.getURL(`confirm.html?id=${encodeURIComponent(id)}`),
      type: "popup",
      width: 480,
      height: 430,
      focused: true,
    });
    confirmationWindowId = window.id;
    entry.timer = setTimeout(() => {
      void resolveConfirmation(
        id,
        "deny",
        "The confirmation request timed out.",
      );
    }, CONFIRM_TIMEOUT_MS);
  } catch (error) {
    await resolveConfirmation(
      id,
      "deny",
      `Could not open the confirmation window: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function resolveConfirmation(id, choice, reason) {
  const entry = pendingConfirmations.get(id);
  if (!entry) return;

  pendingConfirmations.delete(id);
  if (entry.timer) clearTimeout(entry.timer);

  if (activeConfirmation === id) {
    activeConfirmation = null;
    const windowId = confirmationWindowId;
    confirmationWindowId = null;
    if (windowId) {
      try {
        await browser.windows.remove(windowId);
      } catch {
        // Already closed.
      }
    }
  }

  if (choice === "deny") {
    entry.reject(
      new Error(
        entry.kind === "application"
          ? "The user denied the new application connection."
          : reason || "The user denied access to this tab.",
      ),
    );
  } else {
    if (choice === "session" && entry.key) await saveSessionGrant(entry.key);
    entry.resolve({ choice, origin: entry.origin, key: entry.key });
  }

  void showNextConfirmation();
}

function requestAccess(tabId, purpose, urlOverride, requireConsent = false, directPermissions = null, categoryOverride = null) {
  return (async () => {
    let tab;
    try {
      tab = await browser.tabs.get(tabId);
    } catch {
      throw new Error("The tab no longer exists.");
    }

    const url = urlOverride || tab.url || tab.pendingUrl || "";
    const origin = originOf(url);
    if (!origin) {
      throw new Error(
        "This tab cannot be controlled because its URL is not http(s).",
      );
    }

    const key = tabGrantKey(tabId, url);
    if (requireConsent) {
      // Direct calls follow the permissions Chat AI transmits. Only an
      // explicit strict mode in the extension overrides them with a per-tab
      // window, like the relay always did.
      const strict = await strictDirectConsent();
      const managed =
        categoryOverride === "self-created"
          ? true
          : await isManagedTab(tabId);
      const policy = directPolicyFor(directPermissions, managed);
      if (policy === "never") {
        throw new Error(
          `The browser extension is not allowed to perform this action on ${
            managed ? "self-created pages" : "existing pages"
          }.`,
        );
      }
      if (!strict && policy === "allow") {
        return { tab, origin, key, choice: "auto" };
      }
    } else {
      if (mode.autoApprove) {
        return { tab, origin, key, choice: "auto" };
      }
      if (
        canAutoApproveTab({
          suppressConsent: mode.suppressConsent,
          managed: await isManagedTab(tabId),
        })
      ) {
        return { tab, origin, key, choice: "managed" };
      }
    }
    if (await hasSessionGrant(key)) {
      return { tab, origin, key, choice: "session" };
    }

    const decision = await new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      pendingConfirmations.set(id, {
        id,
        tabId,
        purpose,
        title: tab.title || "",
        url,
        origin,
        key,
        resolve,
        reject,
        timer: null,
      });
      confirmationQueue.push(id);
      void showNextConfirmation();
    });
    // The confirmation promise resolves with the decision only; callers such as
    // tabs.activate need the fresh tab (windowId/title/url) after approval.
    let confirmedTab = tab;
    try {
      confirmedTab = await browser.tabs.get(tabId);
    } catch {
      // Keep the snapshot taken before the confirmation.
    }
    return { tab: confirmedTab, ...decision };
  })();
}

function cancelPendingConfirmations(reason) {
  for (const id of [...pendingConfirmations.keys()]) {
    void resolveConfirmation(id, "deny", reason);
  }
}

browser.windows.onRemoved.addListener((windowId) => {
  if (windowId !== confirmationWindowId) return;
  const id = activeConfirmation;
  confirmationWindowId = null;
  if (id) {
    void resolveConfirmation(
      id,
      "deny",
      "The confirmation window was closed.",
    );
  }
});

browser.tabs.onRemoved.addListener(async (tabId) => {
  await unmarkManagedTab(tabId);
  const grants = await sessionGrants();
  const prefix = `${tabId}|`;
  let changed = false;
  for (const key of Object.keys(grants)) {
    if (key.startsWith(prefix)) {
      delete grants[key];
      changed = true;
    }
  }
  if (changed) await browser.storage.session.set({ grants });

  for (const [id, entry] of pendingConfirmations) {
    if (entry.tabId === tabId) {
      void resolveConfirmation(id, "deny", "The tab was closed.");
    }
  }
});

browser.tabs.onCreated.addListener(async (tab) => {
  if (!(mode.suppressConsent || directAccessUsed) || !Number.isInteger(tab.id)) {
    return;
  }
  if (Number.isInteger(tab.openerTabId) && (await isManagedTab(tab.openerTabId))) {
    await markManagedTab(tab.id);
  }
});

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== browser.runtime.id) return false;

  // Firefox has no externally_connectable: the content script on an allowed
  // Chat AI origin forwards page messages through this internal bridge.
  if (message?.type === "direct-bridge") {
    const origin = externalSenderOrigin(sender);
    if (!origin || !manifestAllowsContentScriptOrigin(origin)) {
      sendResponse({
        ok: false,
        error: "This page is not allowed to control the browser extension.",
      });
      return false;
    }
    void handleDirectMessage(message.message).then(sendResponse);
    return true;
  }

  if (message?.type === "status") {
    sendResponse({ ok: true, status: statusPayload() });
    return false;
  }
  if (message?.type === "connect") {
    enabled = true;
    void browser.storage.local.set({ enabled: true }).then(() => connect());
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "disconnect") {
    void disconnect().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type === "reconnect") {
    enabled = true;
    void (async () => {
      await browser.storage.local.set({ enabled: true });
      const current = socket;
      socket = null;
      if (current) {
        try {
          current.close(1000, "reconnecting");
        } catch {
          // Ignore.
        }
      }
      await connect();
    })();
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "revoke-grants") {
    void revokeAllGrants().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type === "confirmation-details") {
    const details = detailsFor(message.id);
    sendResponse(
      details
        ? { ok: true, details }
        : { ok: false, error: "This confirmation is no longer pending." },
    );
    return false;
  }
  if (message?.type === "confirmation-choice") {
    if (!["once", "session", "deny"].includes(message.choice)) {
      sendResponse({ ok: false, error: "Invalid choice." });
      return false;
    }
    void resolveConfirmation(message.id, message.choice).then(() =>
      sendResponse({ ok: true }),
    );
    return true;
  }
  return false;
});

function locateElement(target, attr, kind = "interactive", markAttr, markValue) {
  const interactive =
    "a,button,input,textarea,select,summary,[role='button'],[role='link'],[role='tab'],[role='menuitem'],[contenteditable='true'],[contenteditable='']";
  const fields =
    "input,textarea,select,[contenteditable='true'],[contenteditable='']";

  let element = null;
  if (target.id) {
    element = document.querySelector(
      `[${attr}="${CSS.escape(String(target.id))}"]`,
    );
  } else if (target.selector) {
    element = document.querySelector(target.selector);
  } else if (target.name) {
    element = document.querySelector(
      `[name="${CSS.escape(String(target.name))}"]`,
    );
  } else if (target.text) {
    const wanted = String(target.text).trim().toLowerCase();
    const candidates = [
      ...document.querySelectorAll(kind === "field" ? fields : interactive),
    ];
    let partial = null;
    for (const candidate of candidates) {
      const explicitLabel =
        candidate.getAttribute("aria-label") ||
        candidate.getAttribute("placeholder") ||
        candidate.getAttribute("title");
      let associated = "";
      if (!explicitLabel && candidate.id) {
        const label = document.querySelector(
          `label[for="${CSS.escape(candidate.id)}"]`,
        );
        associated = label ? label.innerText : "";
      }
      if (!associated) {
        const wrapper = candidate.closest ? candidate.closest("label") : null;
        associated = wrapper ? wrapper.innerText : "";
      }
      const labelText = (
        explicitLabel ||
        associated ||
        candidate.innerText ||
        candidate.value ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      if (!labelText) continue;
      if (labelText === wanted) {
        element = candidate;
        break;
      }
      if (!partial && labelText.includes(wanted)) partial = candidate;
    }
    if (!element) element = partial;
  }

  if (!element) return null;
  if (markAttr && markValue) element.setAttribute(markAttr, markValue);
  element.scrollIntoView({ block: "center", inline: "center" });
  const rect = element.getBoundingClientRect();
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    tag: element.tagName.toLowerCase(),
    type: element.type || "",
    checked:
      element instanceof HTMLInputElement &&
      (element.type === "checkbox" || element.type === "radio")
        ? element.checked
        : undefined,
  };
}

async function moveCursor(tabId, x, y) {
  await browser.scripting.executeScript({
    target: { tabId },
    args: [
      x,
      y,
      Math.max(180, Math.min(600, Math.round(mode.observeDelayMs * 0.6))),
    ],
    func: (x, y, moveMs) => {
      let cursor = document.getElementById("__chromium_mcp_cursor");
      if (!cursor) {
        cursor = document.createElement("div");
        cursor.id = "__chromium_mcp_cursor";
        Object.assign(cursor.style, {
          position: "fixed",
          width: "20px",
          height: "26px",
          background: "#111",
          border: "2px solid #fff",
          borderRadius: "2px",
          clipPath:
            "polygon(0 0, 100% 58%, 56% 62%, 78% 100%, 58% 100%, 40% 66%, 0 100%)",
          filter: "drop-shadow(0 0 3px rgba(0,0,0,.75))",
          pointerEvents: "none",
          zIndex: "2147483647",
          transform: "translate(-2px, -2px)",
          opacity: "0",
        });
        (document.documentElement || document.body).appendChild(cursor);
      }
      cursor.style.transition = `left ${moveMs}ms ease, top ${moveMs}ms ease, opacity 180ms ease`;
      cursor.style.left = `${x}px`;
      cursor.style.top = `${y}px`;
      cursor.style.opacity = "1";
      clearTimeout(window.__chromiumMcpCursorTimer);
      window.__chromiumMcpCursorTimer = setTimeout(() => {
        cursor.style.opacity = "0";
      }, 8000);
    },
  });
}

async function showActionHighlight(tabId, rect, label = "action") {
  await browser.scripting.executeScript({
    target: { tabId },
    args: [rect, label],
    func: (target, actionLabel) => {
      const existing = document.getElementById("__chromium_mcp_highlight");
      if (existing) existing.remove();
      const oldBadge = document.getElementById("__chromium_mcp_highlight_badge");
      if (oldBadge) oldBadge.remove();
      const box = document.createElement("div");
      box.id = "__chromium_mcp_highlight";
      Object.assign(box.style, {
        position: "fixed",
        left: `${target.left - 3}px`,
        top: `${target.top - 3}px`,
        width: `${Math.max(target.width + 6, 10)}px`,
        height: `${Math.max(target.height + 6, 10)}px`,
        border: "3px solid #2563eb",
        borderRadius: "7px",
        background: "rgba(37,99,235,.14)",
        boxShadow:
          "0 0 0 2px rgba(255,255,255,.85), 0 0 20px rgba(37,99,235,.75)",
        pointerEvents: "none",
        zIndex: "2147483646",
        opacity: "1",
        transition: "opacity 300ms ease",
      });
      (document.documentElement || document.body).appendChild(box);

      const badge = document.createElement("div");
      badge.id = "__chromium_mcp_highlight_badge";
      badge.textContent = String(actionLabel || "action");
      Object.assign(badge.style, {
        position: "fixed",
        left: `${Math.max(4, target.left)}px`,
        top: `${Math.max(4, target.top - 26)}px`,
        background: "#2563eb",
        color: "#fff",
        font: "600 11px system-ui, -apple-system, 'Segoe UI', sans-serif",
        letterSpacing: ".02em",
        padding: "3px 8px",
        borderRadius: "999px",
        boxShadow: "0 2px 10px rgba(0,0,0,.35)",
        pointerEvents: "none",
        zIndex: "2147483647",
        opacity: "1",
        transition: "opacity 300ms ease",
      });
      (document.documentElement || document.body).appendChild(badge);

      const ripple = document.createElement("div");
      Object.assign(ripple.style, {
        position: "fixed",
        left: `${target.x - 10}px`,
        top: `${target.y - 10}px`,
        width: "20px",
        height: "20px",
        borderRadius: "50%",
        border: "3px solid #2563eb",
        pointerEvents: "none",
        zIndex: "2147483647",
        transform: "scale(.4)",
        opacity: ".9",
        transition: "transform 500ms ease, opacity 500ms ease",
      });
      (document.documentElement || document.body).appendChild(ripple);
      requestAnimationFrame(() => {
        ripple.style.transform = "scale(2.4)";
        ripple.style.opacity = "0";
      });
      setTimeout(() => ripple.remove(), 650);

      clearTimeout(window.__chromiumMcpHighlightTimer);
      window.__chromiumMcpHighlightTimer = setTimeout(() => {
        box.style.opacity = "0";
        badge.style.opacity = "0";
        setTimeout(() => {
          box.remove();
          badge.remove();
        }, 350);
      }, 4500);
    },
  });
}

async function showOpenedOverlay(tabId, url) {
  await browser.scripting.executeScript({
    target: { tabId },
    args: [url],
    func: (targetUrl) => {
      const oldFrame = document.getElementById("__chromium_mcp_opened_frame");
      if (oldFrame) oldFrame.remove();
      const oldBadge = document.getElementById("__chromium_mcp_opened_badge");
      if (oldBadge) oldBadge.remove();

      const frame = document.createElement("div");
      frame.id = "__chromium_mcp_opened_frame";
      Object.assign(frame.style, {
        position: "fixed",
        inset: "0",
        border: "4px solid #2563eb",
        boxShadow: "inset 0 0 24px rgba(37,99,235,.55)",
        pointerEvents: "none",
        zIndex: "2147483645",
        opacity: "1",
        transition: "opacity 500ms ease",
      });
      (document.documentElement || document.body).appendChild(frame);

      let host = targetUrl;
      try {
        host = new URL(targetUrl).host || targetUrl;
      } catch {
        // Keep the raw URL.
      }
      const badge = document.createElement("div");
      badge.id = "__chromium_mcp_opened_badge";
      badge.textContent = `Opened ${host}`;
      Object.assign(badge.style, {
        position: "fixed",
        top: "14px",
        right: "14px",
        background: "#2563eb",
        color: "#fff",
        font: "600 13px system-ui, -apple-system, 'Segoe UI', sans-serif",
        padding: "7px 12px",
        borderRadius: "999px",
        boxShadow: "0 4px 16px rgba(0,0,0,.35)",
        pointerEvents: "none",
        zIndex: "2147483646",
        opacity: "1",
        transition: "opacity 500ms ease",
      });
      (document.documentElement || document.body).appendChild(badge);

      setTimeout(() => {
        frame.style.opacity = "0";
        badge.style.opacity = "0";
      }, 3200);
      setTimeout(() => {
        frame.remove();
        badge.remove();
      }, 3900);
    },
  });
}

async function highlightMatchingLink(tabId, targetUrl) {
  if (!mode.observe) return false;
  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [targetUrl],
    func: (url) => {
      let target;
      try {
        target = new URL(url, location.href);
      } catch {
        return null;
      }
      const link = [...document.querySelectorAll("a[href]")].find((anchor) => {
        try {
          const candidate = new URL(anchor.href, location.href);
          return (
            candidate.origin === target.origin &&
            candidate.pathname === target.pathname &&
            candidate.search === target.search
          );
        } catch {
          return false;
        }
      });
      if (!link) return null;
      link.scrollIntoView({ block: "center", inline: "center" });
      const rect = link.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      };
    },
  });
  if (!result.result) return false;
  await moveCursor(tabId, result.result.x, result.result.y);
  await showActionHighlight(tabId, result.result, "open");
  await sleep(observeDelay());
  return true;
}

async function locateObserve(tabId, target, kind = "interactive") {
  const markAttr = "data-chromium-mcp-observe";
  const markValue = `m${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [target, SNAPSHOT_ATTR, kind, markAttr, markValue],
    func: locateElement,
  });
  if (!result.result) return null;
  await moveCursor(tabId, result.result.x, result.result.y);
  await sleep(observeDelay());
  return { ...result.result, attr: markAttr, marker: markValue };
}

async function clearMarker(tabId, attr, marker) {
  await browser.scripting.executeScript({
    target: { tabId },
    args: [attr, marker],
    func: (name, value) => {
      const element = document.querySelector(`[${name}="${value}"]`);
      if (element) element.removeAttribute(name);
    },
  });
}

async function locateField(tabId, target) {
  const attr = "data-chromium-mcp-field";
  const marker = `f${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [target, SNAPSHOT_ATTR, "field", attr, marker],
    func: locateElement,
  });
  if (!result.result) return null;
  return { ...result.result, attr, marker };
}

async function moveToMarker(tabId, attr, marker) {
  if (!mode.observe) return;
  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [attr, marker],
    func: (name, value) => {
      const element = document.querySelector(`[${name}="${value}"]`);
      if (!element) return null;
      element.scrollIntoView({ block: "center", inline: "center" });
      const rect = element.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      };
    },
  });
  if (!result.result) return;
  await moveCursor(tabId, result.result.x, result.result.y);
  await showActionHighlight(tabId, result.result, "fill");
  await sleep(observeDelay());
}

async function focusField(tabId, attr, marker, clear) {
  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [attr, marker, clear],
    func: (name, value, shouldClear) => {
      const element = document.querySelector(`[${name}="${value}"]`);
      if (!element) return { ok: false };
      element.focus();
      const tag = element.tagName.toLowerCase();
      const type = String(element.type || "").toLowerCase();
      const isContentEditable = element.isContentEditable === true;
      const isSelect = tag === "select";
      const isCheckable =
        tag === "input" && (type === "checkbox" || type === "radio");
      if (shouldClear && !isSelect && !isCheckable) {
        if (isContentEditable) {
          element.textContent = "";
          element.dispatchEvent(
            new InputEvent("input", { bubbles: true, data: "", inputType: "deleteContentBackward" }),
          );
        } else {
          const prototype =
            element instanceof HTMLTextAreaElement
              ? HTMLTextAreaElement.prototype
              : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
          if (setter) setter.call(element, "");
          else element.value = "";
          element.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      return { ok: true, tag, type, isContentEditable, isSelect, isCheckable };
    },
  });
  if (!result.result?.ok) throw new Error("The form field no longer exists.");
  return result.result;
}

async function setFieldBulk(tabId, attr, marker, value, checked) {
  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [attr, marker, value, checked],
    func: (name, markerValue, nextValue, nextChecked) => {
      const element = document.querySelector(`[${name}="${markerValue}"]`);
      if (!element) return false;
      const tag = element.tagName.toLowerCase();
      const type = String(element.type || "").toLowerCase();
      if (tag === "select") {
        const option = [...element.options].find(
          (candidate) =>
            candidate.value === nextValue ||
            candidate.textContent.trim() === nextValue,
        );
        if (!option) return false;
        element.value = option.value;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }
      if (tag === "input" && (type === "checkbox" || type === "radio")) {
        const desired =
          typeof nextChecked === "boolean"
            ? nextChecked
            : ["true", "1", "on", "yes"].includes(String(nextValue).toLowerCase());
        element.checked = desired;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }
      if (element.isContentEditable) {
        element.textContent = nextValue;
        element.dispatchEvent(
          new InputEvent("input", { bubbles: true, data: nextValue, inputType: "insertText" }),
        );
        return true;
      }
      const prototype =
        element instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (setter) setter.call(element, nextValue);
      else element.value = nextValue;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
  });
  return Boolean(result.result);
}

async function appendFieldChar(tabId, attr, marker, character) {
  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [attr, marker, character],
    func: (name, markerValue, char) => {
      const element = document.querySelector(`[${name}="${markerValue}"]`);
      if (!element) return false;
      if (element.isContentEditable) {
        element.textContent = `${element.textContent || ""}${char}`;
        element.dispatchEvent(
          new InputEvent("input", { bubbles: true, data: char, inputType: "insertText" }),
        );
        return true;
      }
      const prototype =
        element instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      const next = `${element.value || ""}${char}`;
      if (setter) setter.call(element, next);
      else element.value = next;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
  });
  return Boolean(result.result);
}

async function submitField(tabId, attr, marker) {
  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [attr, marker],
    func: (name, markerValue) => {
      const element = document.querySelector(`[${name}="${markerValue}"]`);
      if (!element) return false;
      const keys = ["keydown", "keypress", "keyup"];
      for (const type of keys) {
        element.dispatchEvent(
          new KeyboardEvent(type, {
            key: "Enter",
            code: "Enter",
            bubbles: true,
            cancelable: true,
          }),
        );
      }
      const form =
        element.closest && element.closest("form")
          ? element.closest("form")
          : null;
      if (form && typeof form.requestSubmit === "function") {
        form.requestSubmit();
        return true;
      }
      return false;
    },
  });
  return Boolean(result.result);
}

async function clickMarker(tabId, attr, marker) {
  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [attr, marker],
    func: (name, markerValue) => {
      const element = document.querySelector(`[${name}="${markerValue}"]`);
      if (!element) return { ok: false, error: "No matching element." };
      element.removeAttribute(name);
      element.click();
      return {
        ok: true,
        tag: element.tagName.toLowerCase(),
        label: (
          element.getAttribute("aria-label") ||
          element.innerText ||
          element.value ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 160),
      };
    },
  });
  return result.result;
}

async function fillField(tabId, target, field, { keepMarker = false } = {}) {
  const located = await locateField(tabId, target);
  if (!located) throw new Error("A form field was not found.");
  await moveToMarker(tabId, located.attr, located.marker);
  const info = await focusField(
    tabId,
    located.attr,
    located.marker,
    field.clear !== false,
  );
  const value = typeof field.value === "string" ? field.value : "";
  if (info.type === "file") {
    await clearMarker(tabId, located.attr, located.marker);
    throw new Error("File inputs are not supported by browser_fill_form.");
  }
  if (info.isSelect || info.isCheckable) {
    const applied = await setFieldBulk(
      tabId,
      located.attr,
      located.marker,
      value,
      field.checked,
    );
    if (!applied) throw new Error(`Could not set the field to "${value}".`);
    if (mode.observe) await sleep(observeDelay());
  } else if (mode.observe) {
    const perChar = Math.max(40, Math.min(160, Math.round(observeDelay() / 8)));
    for (const character of [...value]) {
      const appended = await appendFieldChar(
        tabId,
        located.attr,
        located.marker,
        character,
      );
      if (!appended) throw new Error("The form field disappeared while typing.");
      await sleep(perChar);
    }
  } else {
    const applied = await setFieldBulk(
      tabId,
      located.attr,
      located.marker,
      value,
      field.checked,
    );
    if (!applied) throw new Error(`Could not set the field to "${value}".`);
  }
  if (!keepMarker) await clearMarker(tabId, located.attr, located.marker);
  return { ...info, attr: located.attr, marker: located.marker };
}

async function submitForm(tabId, target, selector, text) {
  if (selector || text) {
    if (mode.observe) {
      const located = await locateObserve(
        tabId,
        { selector: selector || null, text: text || null },
        "interactive",
      );
      if (!located) throw new Error("Submit button not found.");
      await browser.scripting.executeScript({
        target: { tabId },
        args: [located.marker],
        func: (marker) => {
          const element = document.querySelector(
            `[data-chromium-mcp-observe="${marker}"]`,
          );
          if (!element) return false;
          element.removeAttribute("data-chromium-mcp-observe");
          element.click();
          return true;
        },
      });
      await sleep(observeDelay());
      return true;
    }
    const [result] = await browser.scripting.executeScript({
      target: { tabId },
      args: [selector || null, text || null],
      func: (sel, label) => {
        const element = sel
          ? document.querySelector(sel)
          : [...document.querySelectorAll("button,input[type='submit'],a")].find(
              (candidate) =>
                ((candidate.innerText || candidate.value || "")
                  .replace(/\s+/g, " ")
                  .trim()
                  .toLowerCase()
                  .includes(String(label).toLowerCase())),
            );
        if (!element) return false;
        element.click();
        return true;
      },
    });
    return Boolean(result.result);
  }

  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [target],
    func: (locator) => {
      let element = null;
      if (locator.id) {
        element = document.querySelector(
          `[data-chromium-mcp-id="${CSS.escape(String(locator.id))}"]`,
        );
      } else if (locator.selector) {
        element = document.querySelector(locator.selector);
      } else if (locator.name) {
        element = document.querySelector(
          `[name="${CSS.escape(String(locator.name))}"]`,
        );
      }
      if (!element) return false;
      const form = element.closest ? element.closest("form") : null;
      if (form && typeof form.requestSubmit === "function") {
        form.requestSubmit();
        return true;
      }
      return false;
    },
  });
  return Boolean(result.result);
}

function labelOf(element) {
  return (
    element.getAttribute("aria-label") ||
    element.getAttribute("placeholder") ||
    element.getAttribute("title") ||
    element.innerText ||
    element.value ||
    ""
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

async function readTab(tabId, maxChars, includeLinks) {
  const [result] = await browser.scripting.executeScript({
    target: { tabId },
    args: [maxChars, includeLinks === true],
    func: (limit, withLinks) => {
      const body = document.body;
      const raw = (body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
      const links = withLinks
        ? [...document.querySelectorAll("a[href]")]
            .slice(0, 200)
            .map((anchor) => ({
              text: (anchor.innerText || "").trim().slice(0, 200),
              href: anchor.href,
            }))
        : undefined;
      return {
        ok: true,
        title: document.title,
        url: location.href,
        text: raw.slice(0, limit),
        totalChars: raw.length,
        truncated: raw.length > limit,
        ...(links ? { links } : {}),
      };
    },
  });
  return result.result;
}

async function waitForTab(tabId, timeoutMs) {
  const started = Date.now();
  return await new Promise((resolve, reject) => {
    const check = async () => {
      try {
        const tab = await browser.tabs.get(tabId);
        if (tab.status === "complete" || Date.now() - started >= timeoutMs) {
          resolve(tab);
          return;
        }
        setTimeout(check, 200);
      } catch (error) {
        reject(error);
      }
    };
    void check();
  });
}

async function ensureAccess(params, purpose, urlOverride) {
  const tabId = Number.isInteger(params.tabId)
    ? params.tabId
    : (await browser.tabs.query({ active: true, lastFocusedWindow: true }))
        .at(0)?.id;
  if (!Number.isInteger(tabId)) throw new Error("No active tab found.");
  const access = await requestAccess(
    tabId,
    purpose,
    urlOverride,
    params[DIRECT_CONSENT_FLAG] === true,
    params[DIRECT_PERMISSIONS_FLAG] || null,
  );
  // A confirmation window can stay open while the page navigates. Without an
  // explicit destination URL the approved origin must still be the current one.
  if (!urlOverride) {
    const current = await browser.tabs.get(tabId);
    const currentUrl = current.url || current.pendingUrl || "";
    if (originOf(currentUrl) !== access.origin) {
      throw new Error(
        "The tab navigated to another site after it was approved. Ask again.",
      );
    }
    access.tab = current;
  }
  return { tabId, ...access };
}

const handlers = {
  async "app.confirm"(params) {
    return await new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      pendingConfirmations.set(id, {
        id,
        kind: "application",
        tabId: null,
        purpose: params.purpose || "connect this application to the browser",
        title: params.title || "MCP client",
        url: params.url || "",
        origin: params.origin || "",
        key: null,
        resolve,
        reject,
        timer: null,
      });
      confirmationQueue.push(id);
      void showNextConfirmation();
    });
  },

  async "tabs.list"(params = {}) {
    const tabs = await browser.tabs.query({});
    const grants = await sessionGrants();
    const managed = await managedTabIds();
    const directCall = params[DIRECT_CONSENT_FLAG] === true;
    const strict = directCall ? await strictDirectConsent() : false;
    const permissions = params[DIRECT_PERMISSIONS_FLAG] || {};
    return tabs.map((tab) => {
      const url = tab.url || tab.pendingUrl || "";
      const key = tabGrantKey(tab.id, url);
      const controllable = isControllableUrl(url);
      const managedTab = managed.has(tab.id);
      const policy = directCall
        ? directPolicyFor(permissions, managedTab)
        : null;
      const directAllowed =
        directCall && !strict && controllable && policy === "allow";
      const granted =
        Boolean(key && grants[key]) ||
        (directCall ? directAllowed : managedTab);
      return {
        id: tab.id,
        windowId: tab.windowId,
        active: tab.active,
        granted,
        managed: managedTab,
        restricted: !controllable,
        ...(granted ? { title: tab.title || "", url } : {}),
      };
    });
  },

  async "tabs.activate"(params) {
    const { tabId, tab } = await ensureAccess(
      params,
      "switch to this tab",
    );
    await browser.tabs.update(tabId, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
    return { tabId, title: tab.title || "", url: tab.url || "" };
  },

  async "tab.close"(params) {
    const { tabId } = await ensureAccess(params, "close this tab");
    await browser.tabs.remove(tabId);
    return { closed: tabId };
  },

  async "tabs.close"(params) {
    const requested = Array.isArray(params.tabIds)
      ? params.tabIds.filter((id) => Number.isInteger(id))
      : [];
    let tabIds = [...new Set(requested)];
    if (params.openedByAssistant === true) {
      const managed = [...(await managedTabIds())];
      tabIds = [...new Set([...tabIds, ...managed])];
    }
    if (!tabIds.length) throw new Error("No tabs to close.");
    const closed = [];
    const failed = [];
    for (const tabId of tabIds) {
      try {
        await ensureAccess(
          { ...params, tabId },
          "close this tab",
        );
        await browser.tabs.remove(tabId);
        closed.push(tabId);
      } catch (error) {
        failed.push({
          tabId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!closed.length && failed.length) {
      throw new Error(failed.map((item) => `Tab ${item.tabId}: ${item.error}`).join("; "));
    }
    return { closed, failed };
  },

  async "page.open"(params) {
    const url = normalizeNavigationUrl(params.url);
    const timeoutMs = Math.min(
      Math.max(Number(params.timeoutMs) || 30_000, 1_000),
      120_000,
    );

    let tab;
    if (Number.isInteger(params.tabId)) {
      const tabId = params.tabId;
      await ensureAccess(params, "open a page in this tab", url);
      if (mode.observe) await highlightMatchingLink(tabId, url);
      await browser.tabs.update(tabId, { url });
      tab = await waitForTab(tabId, timeoutMs);
    } else if (params.newTab === false) {
      const { tabId } = await ensureAccess(
        {
          [DIRECT_CONSENT_FLAG]: params[DIRECT_CONSENT_FLAG] === true,
          [DIRECT_PERMISSIONS_FLAG]: params[DIRECT_PERMISSIONS_FLAG] || null,
        },
        "open a page in this tab",
        url,
      );
      if (mode.observe) await highlightMatchingLink(tabId, url);
      await browser.tabs.update(tabId, { url });
      tab = await waitForTab(tabId, timeoutMs);
    } else {
      tab = await browser.tabs.create({ url, active: true });
      await markManagedTab(tab.id);
      try {
        await requestAccess(
          tab.id,
          "access the newly opened tab",
          url,
          params[DIRECT_CONSENT_FLAG] === true,
          params[DIRECT_PERMISSIONS_FLAG] || null,
          "self-created",
        );
      } catch (error) {
        await unmarkManagedTab(tab.id);
        await browser.tabs.remove(tab.id).catch(() => undefined);
        throw error;
      }
      tab = await waitForTab(tab.id, timeoutMs);
    }

    if (mode.observe) {
      await showOpenedOverlay(tab.id, url);
      await sleep(observeDelay());
    }

    const summary = await readTab(
      tab.id,
      Math.min(Math.max(Number(params.maxChars) || 20_000, 1), 200_000),
      false,
    );
    return {
      tabId: tab.id,
      url: summary?.url || tab.url || url,
      title: summary?.title || tab.title || "",
      text: summary?.text || "",
      truncated: Boolean(summary?.truncated),
    };
  },

  async "page.read"(params) {
    const { tabId } = await ensureAccess(params, "read this tab");
    const maxChars = Math.min(
      Math.max(Number(params.maxChars) || 20_000, 1),
      200_000,
    );
    const [result] = await browser.scripting.executeScript({
      target: { tabId },
      args: [
        params.selector || null,
        params.format === "html" ? "html" : "text",
        maxChars,
        params.includeLinks === true,
      ],
      func: (selector, format, limit, withLinks) => {
        const root = selector
          ? document.querySelector(selector)
          : document.body;
        if (!root) {
          return { ok: false, error: `No element matches selector: ${selector}` };
        }
        const raw =
          format === "html"
            ? root.outerHTML
            : root.innerText || root.textContent || "";
        const links = withLinks
          ? [...document.querySelectorAll("a[href]")]
              .slice(0, 200)
              .map((anchor) => ({
                text: (anchor.innerText || "").trim().slice(0, 200),
                href: anchor.href,
              }))
          : undefined;
        return {
          ok: true,
          title: document.title,
          url: location.href,
          text: raw.slice(0, limit),
          totalChars: raw.length,
          truncated: raw.length > limit,
          ...(links ? { links } : {}),
        };
      },
    });
    if (!result.result?.ok) throw new Error(result.result?.error || "Read failed.");
    return { tabId, ...result.result };
  },

  async "page.snapshot"(params) {
    const { tabId } = await ensureAccess(params, "inspect this tab");
    const limit = Math.min(
      Math.max(Number(params.maxElements) || 200, 1),
      1000,
    );
    const [result] = await browser.scripting.executeScript({
      target: { tabId },
      args: [SNAPSHOT_ATTR, limit],
      func: (attr, maxElements) => {
        const visible = (element) => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== "hidden" &&
            style.display !== "none" &&
            style.opacity !== "0"
          );
        };
        const clean = (value) =>
          String(value || "").replace(/\s+/g, " ").trim().slice(0, 160);

        for (const old of document.querySelectorAll(`[${attr}]`)) {
          old.removeAttribute(attr);
        }

        const elements = [];
        let index = 0;
        for (const element of document.querySelectorAll(
          "a[href],button,input,textarea,select,summary,[role='button'],[role='link'],[role='checkbox'],[role='radio'],[role='tab'],[role='menuitem'],[role='switch'],[contenteditable=''],[contenteditable='true']",
        )) {
          if (elements.length >= maxElements) break;
          if (!visible(element)) continue;
          const tag = element.tagName.toLowerCase();
          const id = String(++index);
          element.setAttribute(attr, id);
          elements.push({
            id,
            tag,
            type: clean(element.getAttribute("type")) || undefined,
            role: clean(element.getAttribute("role")) || undefined,
            name:
              clean(
                element.getAttribute("aria-label") ||
                  element.getAttribute("placeholder") ||
                  element.getAttribute("alt") ||
                  element.getAttribute("title") ||
                  element.innerText ||
                  element.value,
              ) || undefined,
            value:
              tag === "input" || tag === "textarea" || tag === "select"
                ? clean(element.value) || undefined
                : undefined,
            href: tag === "a" ? element.href : undefined,
            checked:
              element instanceof HTMLInputElement &&
              (element.type === "checkbox" || element.type === "radio")
                ? element.checked
                : undefined,
            disabled: element.disabled === true || undefined,
          });
        }

        return {
          ok: true,
          title: document.title,
          url: location.href,
          textPreview: String(document.body?.innerText || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 400),
          elements,
        };
      },
    });
    if (!result.result?.ok) throw new Error(result.result?.error || "Snapshot failed.");
    return { tabId, ...result.result };
  },

  async "page.click"(params) {
    const { tabId } = await ensureAccess(params, "click on this tab");
    const target = {
      id: params.id || null,
      selector: params.selector || null,
      text: params.text || null,
      name: params.name || null,
    };
    const attr = mode.observe
      ? "data-chromium-mcp-observe"
      : "data-chromium-mcp-click";
    const marker = `c${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [located] = await browser.scripting.executeScript({
      target: { tabId },
      args: [target, SNAPSHOT_ATTR, "interactive", attr, marker],
      func: locateElement,
    });
    if (!located.result) throw new Error("No matching element.");
    if (mode.observe) {
      await moveCursor(tabId, located.result.x, located.result.y);
      await showActionHighlight(tabId, located.result, "click");
      await sleep(observeDelay());
    }
    const clicked = await clickMarker(tabId, attr, marker);
    if (!clicked?.ok) throw new Error(clicked?.error || "Click failed.");
    await sleep(mode.observe ? observeDelay() : 250);
    const tab = await browser.tabs.get(tabId);
    return {
      tabId,
      label: clicked.label || "",
      url: tab.url || "",
      title: tab.title || "",
    };
  },

  async "page.type"(params) {
    if (typeof params.value !== "string") {
      throw new Error("The value argument is required.");
    }
    const { tabId } = await ensureAccess(params, "type into this tab");
    const target = {
      id: params.id || null,
      selector: params.selector || null,
      text: params.text || null,
      name: params.name || null,
    };
    const keepMarker = params.submit === true;
    const info = await fillField(
      tabId,
      target,
      {
        value: params.value,
        clear: params.clear !== false,
        checked: params.checked,
      },
      { keepMarker },
    );
    if (params.submit === true) {
      if (mode.observe) await sleep(observeDelay());
      await submitField(tabId, info.attr, info.marker);
      await clearMarker(tabId, info.attr, info.marker);
      await sleep(mode.observe ? observeDelay() : 200);
    } else {
      await sleep(mode.observe ? observeDelay() : 200);
    }
    const tab = await browser.tabs.get(tabId);
    return { tabId, url: tab.url || "", title: tab.title || "" };
  },

  async "page.fill"(params) {
    const { tabId } = await ensureAccess(params, "fill a form on this tab");
    const fields = Array.isArray(params.fields) ? params.fields : [];
    if (!fields.length) throw new Error("At least one form field is required.");
    const markers = [];
    try {
      for (const field of fields) {
        const target = {
          id: field.id || null,
          selector: field.selector || null,
          name: field.name || null,
          text: field.text || null,
        };
        const info = await fillField(
          tabId,
          target,
          {
            value: typeof field.value === "string" ? field.value : "",
            clear: field.clear !== false,
            checked: field.checked,
          },
          { keepMarker: true },
        );
        markers.push({ attr: info.attr, marker: info.marker });
        if (mode.observe) await sleep(observeDelay());
      }

      let submitted = false;
      if (params.submit === true) {
        if (params.submit_selector || params.submit_text) {
          submitted = await submitForm(
            tabId,
            null,
            params.submit_selector || null,
            params.submit_text || null,
          );
        } else if (markers.length) {
          const last = markers[markers.length - 1];
          submitted = await submitField(tabId, last.attr, last.marker);
        }
        if (!submitted) {
          throw new Error("Could not find a form or submit button.");
        }
        if (mode.observe) await sleep(observeDelay());
      }

      return {
        tabId,
        filled: fields.length,
        submitted,
        fields: fields.map(
          (field, index) =>
            field.name ||
            field.text ||
            field.selector ||
            field.id ||
            `field ${index + 1}`,
        ),
      };
    } finally {
      for (const marker of markers) {
        await clearMarker(tabId, marker.attr, marker.marker);
      }
    }
  },

  async "page.press"(params) {
    if (typeof params.key !== "string" || !params.key) {
      throw new Error("The key argument is required.");
    }
    const { tabId } = await ensureAccess(params, "send a key to this tab");
    const times = Math.min(Math.max(Number(params.times) || 1, 1), 20);
    if (mode.observe) await sleep(observeDelay());
    await browser.scripting.executeScript({
      target: { tabId },
      args: [params.key, times],
      func: (key, count) => {
        const target = document.activeElement || document.body;
        for (let index = 0; index < count; index += 1) {
          const init = {
            key,
            code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
            bubbles: true,
            cancelable: true,
          };
          target.dispatchEvent(new KeyboardEvent("keydown", init));
          target.dispatchEvent(new KeyboardEvent("keypress", init));
          target.dispatchEvent(new KeyboardEvent("keyup", init));
        }
        if (key === "Enter") {
          const form =
            target.closest && target.closest("form")
              ? target.closest("form")
              : null;
          if (form && typeof form.requestSubmit === "function") {
            form.requestSubmit();
          }
        }
        return { ok: true };
      },
    });
    await sleep(mode.observe ? observeDelay() : 150);
    const tab = await browser.tabs.get(tabId);
    return { tabId, url: tab.url || "", title: tab.title || "" };
  },

  async "page.scroll"(params) {
    const { tabId } = await ensureAccess(params, "scroll this tab");
    const direction = ["up", "down", "top", "bottom"].includes(
      params.direction,
    )
      ? params.direction
      : "down";
    const amount = Math.min(Math.max(Number(params.amount) || 600, 1), 20_000);
    if (mode.observe) {
      const selector = params.selector || null;
      if (selector) {
        const [found] = await browser.scripting.executeScript({
          target: { tabId },
          args: [selector],
          func: (sel) => {
            const element = document.querySelector(sel);
            if (!element) return false;
            element.scrollIntoView({ block: "start", inline: "nearest" });
            return true;
          },
        });
        if (!found.result) {
          throw new Error(`No element matches selector: ${selector}`);
        }
        await sleep(observeDelay());
      } else {
        const [start] = await browser.scripting.executeScript({
          target: { tabId },
          func: () => ({
            scrollY: window.scrollY,
            scrollHeight: document.documentElement.scrollHeight,
            viewportHeight: window.innerHeight,
          }),
        });
        let targetY = start.result.scrollY;
        if (direction === "top") targetY = 0;
        else if (direction === "bottom") {
          targetY = Math.max(0, start.result.scrollHeight - start.result.viewportHeight);
        } else {
          targetY = start.result.scrollY + (direction === "up" ? -amount : amount);
        }
        let current = start.result.scrollY;
        let guard = 0;
        while (Math.abs(targetY - current) > 1 && guard < 200) {
          guard += 1;
          const step = Math.sign(targetY - current) * Math.min(120, Math.abs(targetY - current));
          current += step;
          const [moved] = await browser.scripting.executeScript({
            target: { tabId },
            args: [current],
            func: (top) => {
              window.scrollTo({ top });
              return {
                scrollY: window.scrollY,
                scrollHeight: document.documentElement.scrollHeight,
                viewportHeight: window.innerHeight,
              };
            },
          });
          current = moved.result.scrollY;
          await sleep(90);
        }
      }
      const [position] = await browser.scripting.executeScript({
        target: { tabId },
        func: () => ({
          scrollY: window.scrollY,
          scrollHeight: document.documentElement.scrollHeight,
          viewportHeight: window.innerHeight,
        }),
      });
      return { tabId, ...position.result };
    }

    const [result] = await browser.scripting.executeScript({
      target: { tabId },
      args: [direction, amount, params.selector || null],
      func: (dir, pixels, selector) => {
        if (selector) {
          const element = document.querySelector(selector);
          if (!element) {
            return { ok: false, error: `No element matches selector: ${selector}` };
          }
          element.scrollIntoView({ block: "start", inline: "nearest" });
        } else if (dir === "top") {
          window.scrollTo({ top: 0 });
        } else if (dir === "bottom") {
          window.scrollTo({ top: document.body.scrollHeight });
        } else {
          window.scrollBy({ top: dir === "up" ? -pixels : pixels });
        }
        return {
          ok: true,
          scrollY: window.scrollY,
          scrollHeight: document.documentElement.scrollHeight,
          viewportHeight: window.innerHeight,
        };
      },
    });
    if (!result.result?.ok) {
      throw new Error(result.result?.error || "Scroll failed.");
    }
    return { tabId, ...result.result };
  },

  async "page.waitFor"(params) {
    const { tabId } = await ensureAccess(params, "wait for content in this tab");
    const selector = params.selector || null;
    const text = params.text || null;
    if (!selector && !text) {
      throw new Error("Provide selector or text to wait for.");
    }
    const state = ["attached", "visible", "hidden"].includes(params.state)
      ? params.state
      : "visible";
    const timeoutMs = Math.min(
      Math.max(Number(params.timeoutMs) || 30_000, 1_000),
      120_000,
    );
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const [result] = await browser.scripting.executeScript({
        target: { tabId },
        args: [selector, text, state],
        func: (sel, needle, wantedState) => {
          if (sel) {
            const element = document.querySelector(sel);
            if (wantedState === "attached") return Boolean(element);
            if (wantedState === "hidden") return !element;
            if (!element) return false;
            const rect = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              style.visibility !== "hidden" &&
              style.display !== "none"
            );
          }
          return String(document.body?.innerText || "")
            .toLowerCase()
            .includes(String(needle).toLowerCase());
        },
      });
      if (result.result === true) {
        const tab = await browser.tabs.get(tabId);
        return { tabId, matched: true, url: tab.url || "", title: tab.title || "" };
      }
      await sleep(250);
    }
    throw new Error("Timed out waiting for the page condition.");
  },

  async "page.evaluate"(params) {
    if (typeof params.expression !== "string" || !params.expression.trim()) {
      throw new Error("The expression argument is required.");
    }
    const { tabId } = await ensureAccess(params, "run JavaScript in this tab");
    const [result] = await browser.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [params.expression],
      func: async (code) => {
        try {
          const value = await (0, eval)(code);
          return { ok: true, value };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    });
    if (!result.result?.ok) {
      throw new Error(result.result?.error || "Evaluation failed.");
    }
    return { tabId, value: result.result.value };
  },

  async "page.screenshot"(params) {
    const { tabId, tab } = await ensureAccess(
      params,
      "take a screenshot of this tab",
    );
    await browser.tabs.update(tabId, { active: true });
    await browser.windows.update(tab.windowId, { focused: true }).catch(
      () => undefined,
    );
    await sleep(150);
    const format = params.format === "jpeg" ? "jpeg" : "png";
    const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, {
      format,
    });
    const prefix = `data:image/${format};base64,`;
    if (!dataUrl.startsWith(prefix)) {
      throw new Error("Chrome returned an unexpected screenshot format.");
    }
    return {
      tabId,
      url: tab.url || "",
      title: tab.title || "",
      mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
      data: dataUrl.slice(prefix.length),
    };
  },

  async "page.history"(params) {
    const { tabId } = await ensureAccess(params, "navigate this tab's history");
    const action = ["back", "forward", "reload"].includes(params.action)
      ? params.action
      : "back";
    if (action === "back") await browser.tabs.goBack(tabId);
    else if (action === "forward") await browser.tabs.goForward(tabId);
    else await browser.tabs.reload(tabId);
    await sleep(300);
    const tab = await browser.tabs.get(tabId);
    return { tabId, url: tab.url || "", title: tab.title || "" };
  },
};

async function executeCommand(method, params = {}) {
  const handler = handlers[method];
  if (!handler) throw new Error(`Unknown browser method: ${method}`);
  return await handler(params);
}

async function handleCommand(message) {
  const { id, method, params = {} } = message;
  try {
    const result = await executeCommand(method, params);
    send({ type: "result", id, ok: true, result });
  } catch (error) {
    send({
      type: "error",
      id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// Direct mode: allowed web pages (externally_connectable) talk to the same
// handlers over browser.runtime messaging, without a local relay process.
const directMcp = createMcpHandler({
  async call(method, params = {}, context = {}) {
    return await executeCommand(method, {
      ...params,
      [DIRECT_CONSENT_FLAG]: true,
      [DIRECT_PERMISSIONS_FLAG]: context?.permissions || {},
    });
  },
  status() {
    return {
      connected: true,
      version: VERSION,
      connectedAt: null,
      origin: "direct",
      modes: { ...mode },
      direct: true,
    };
  },
});

function manifestAllowsOrigin(origin) {
  const matches =
    browser.runtime.getManifest().externally_connectable?.matches ?? [];
  return matches.some((pattern) => originMatchesMatchPattern(pattern, origin));
}

function manifestAllowsContentScriptOrigin(origin) {
  const scripts = browser.runtime.getManifest().content_scripts ?? [];
  return scripts.some((group) =>
    (group.matches ?? []).some((pattern) =>
      originMatchesMatchPattern(pattern, origin),
    ),
  );
}

function externalSenderOrigin(sender) {
  if (typeof sender?.origin === "string" && sender.origin) return sender.origin;
  if (typeof sender?.url !== "string" || !sender.url) return null;
  try {
    return new URL(sender.url).origin;
  } catch {
    return null;
  }
}

async function handleDirectMessage(message) {
  if (message?.type === "ping" || message?.type === "keepalive") {
    return { ok: true, direct: true, status: statusPayload() };
  }
  if (message?.type === "mcp") {
    directAccessUsed = true;
    const method = String(message.method || "");
    const params =
      message.params && typeof message.params === "object"
        ? message.params
        : {};
    const permissions =
      message.permissions && typeof message.permissions === "object"
        ? message.permissions
        : {};
    try {
      const result = await directMcp.handle(method, params, { permissions });
      return { ok: true, result };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: Number.isFinite(error?.code) ? error.code : -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
  return { ok: false, error: "Unsupported external message." };
}

if (browser.runtime.onMessageExternal) {
  browser.runtime.onMessageExternal.addListener(
    (message, sender, sendResponse) => {
      const origin = externalSenderOrigin(sender);
      // The manifest already restricts who can reach this listener; checking the
      // sender origin again keeps a future manifest edit from opening the browser
      // to every site.
      if (!origin || !manifestAllowsOrigin(origin)) {
        sendResponse({
          ok: false,
          error: "This page is not allowed to control the browser extension.",
        });
        return false;
      }
      // Keep the message channel open while the tool (and a confirmation
      // window) is running.
      void handleDirectMessage(message).then(sendResponse);
      return true;
    },
  );
}

const RECONNECT_ALARM = "chromium-mcp-reconnect";

function ensureReconnectAlarm() {
  void browser.alarms
    .get(RECONNECT_ALARM)
    .then((alarm) => {
      if (!alarm) {
        return browser.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
      }
      return undefined;
    })
    .catch(() => undefined);
}

browser.runtime.onInstalled.addListener(() => {
  ensureReconnectAlarm();
  void connect();
});
browser.runtime.onStartup.addListener(() => {
  ensureReconnectAlarm();
  void connect();
});
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== RECONNECT_ALARM) return;
  ensureReconnectAlarm();
  if (!enabled) return;
  if (
    !socket ||
    socket.readyState === WebSocket.CLOSED ||
    socket.readyState === WebSocket.CLOSING
  ) {
    void connect();
  }
});

ensureReconnectAlarm();
void connect();
