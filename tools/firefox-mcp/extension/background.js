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
const BASE_TITLE =
  browser.runtime.getManifest().action?.default_title ||
  "Chat AI Browser Control";
const MANAGED_TITLE = "Chat AI Browser Control — managed by Chat AI";
const MANAGED_BADGE_TEXT = "AI";
const MANAGED_BADGE_COLOR = "#b4388d";
const RELAY_BADGE_COLOR = "#2e7d32";
const PAUSED_TITLE = "Chat AI Browser Control — paused";
const PAUSED_BADGE_TEXT = "OFF";
const PAUSED_BADGE_COLOR = "#b42318";
const EMPTY_SITE_RULES = { allowed: [], alwaysAsk: [], blocked: [] };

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
function hostMatchesSiteRule(hostname, rule) {
  const value = String(rule || "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .split(/[/?#]/)[0]
    .replace(/^\*\./, "");
  if (!value) return false;
  const host = String(hostname || "").toLowerCase();
  return host === value || host.endsWith(`.${value}`);
}

let localSiteRulesCache = null;

function normalizeHostRule(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .split(/[/?#]/)[0]
    .replace(/^\*\./, "");
}

function normalizeSiteRuleList(value) {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.map((item) => normalizeHostRule(item)).filter(Boolean),
    ),
  ];
}

function normalizeLocalSiteRules(value) {
  return {
    allowed: normalizeSiteRuleList(value?.allowed),
    alwaysAsk: normalizeSiteRuleList(value?.alwaysAsk),
    blocked: normalizeSiteRuleList(value?.blocked),
  };
}

async function getLocalSiteRules() {
  if (!localSiteRulesCache) {
    try {
      const stored = await browser.storage.local.get("siteRules");
      localSiteRulesCache = normalizeLocalSiteRules(stored.siteRules);
    } catch {
      localSiteRulesCache = { allowed: [], alwaysAsk: [], blocked: [] };
    }
  }
  return localSiteRulesCache;
}

async function saveLocalSiteRules(rules) {
  localSiteRulesCache = normalizeLocalSiteRules(rules);
  await browser.storage.local.set({ siteRules: localSiteRulesCache });
}

function localSiteRuleKind(hostname, localRules) {
  if (!hostname) return "default";
  if (localRules.blocked.some((rule) => hostMatchesSiteRule(hostname, rule))) {
    return "block";
  }
  if (localRules.alwaysAsk.some((rule) => hostMatchesSiteRule(hostname, rule))) {
    return "always_ask";
  }
  if (localRules.allowed.some((rule) => hostMatchesSiteRule(hostname, rule))) {
    return "allow";
  }
  return "default";
}

function siteRuleDecision(origin, permissions, localRules = EMPTY_SITE_RULES) {
  try {
    const host = new URL(origin).hostname;
    const local = localSiteRuleKind(host, localRules ?? EMPTY_SITE_RULES);
    if (local === "block") return "block";
    if (local === "always_ask") return "ask";
    if (local === "allow") return "allow";
    const blocked = Array.isArray(permissions?.blockedSites)
      ? permissions.blockedSites
      : [];
    if (blocked.some((rule) => hostMatchesSiteRule(host, rule))) {
      return "block";
    }
    const alwaysAsk = Array.isArray(permissions?.alwaysAskSites)
      ? permissions.alwaysAskSites
      : [];
    if (alwaysAsk.some((rule) => hostMatchesSiteRule(host, rule))) {
      return "ask";
    }
    return null;
  } catch {
    return null;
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
let controlPaused = false;
const controlStateReady = browser.storage.local
  .get("controlPaused")
  .then((stored) => {
    controlPaused = stored.controlPaused === true;
  })
  .catch(() => undefined);

async function isControlPaused() {
  await controlStateReady;
  return controlPaused;
}

async function setControlPaused(paused) {
  controlPaused = paused === true;
  await browser.storage.local.set({ controlPaused });
  void updateBadge();
  void broadcastStatus();
}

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

function baseBadge() {
  if (controlPaused) {
    return { text: PAUSED_BADGE_TEXT, color: PAUSED_BADGE_COLOR };
  }
  if (state.connection === "connected") {
    return { text: "ON", color: RELAY_BADGE_COLOR };
  }
  return { text: "", color: "" };
}

async function applyTabBadge(tabId, managed) {
  if (!Number.isInteger(tabId)) return;
  const base = baseBadge();
  const text = controlPaused
    ? PAUSED_BADGE_TEXT
    : managed
      ? MANAGED_BADGE_TEXT
      : base.text;
  const color = controlPaused
    ? PAUSED_BADGE_COLOR
    : managed
      ? MANAGED_BADGE_COLOR
      : base.color;
  try {
    await browser.action.setBadgeText({ tabId, text });
    if (text) {
      await browser.action.setBadgeBackgroundColor({ tabId, color });
    }
    if (typeof browser.action.setTitle === "function") {
      await browser.action.setTitle({
        tabId,
        title: controlPaused
          ? PAUSED_TITLE
          : managed
            ? MANAGED_TITLE
            : BASE_TITLE,
      });
    }
  } catch {
    // Badge is best-effort.
  }
}

async function refreshAllTabBadges() {
  try {
    const tabs = await browser.tabs.query({});
    const managed = await managedTabIds();
    await Promise.all(
      tabs.map((tab) => applyTabBadge(tab.id, managed.has(tab.id))),
    );
  } catch {
    // Badge is best-effort.
  }
}

async function updateBadge() {
  const base = baseBadge();
  try {
    await browser.action.setBadgeText({ text: base.text });
    if (base.text) {
      await browser.action.setBadgeBackgroundColor({ color: base.color });
    }
  } catch {
    // Badge is best-effort.
  }
  await refreshAllTabBadges();
}

function statusPayload() {
  return {
    connection: state.connection,
    error: state.error,
    relayUrl: state.relayUrl,
    relayVersion: state.relayVersion,
    version: VERSION,
    paused: controlPaused,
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

let managedTabWrite = Promise.resolve();

function withManagedTabWrite(task) {
  const run = managedTabWrite.then(task, task);
  managedTabWrite = run.catch(() => undefined);
  return run;
}

async function markManagedTab(tabId) {
  if (!Number.isInteger(tabId)) return;
  await withManagedTabWrite(async () => {
    const tabs = await managedTabIds();
    tabs.add(tabId);
    await browser.storage.session.set({ managedTabs: [...tabs] });
    await applyTabBadge(tabId, true);
  });
}

async function unmarkManagedTab(tabId) {
  await withManagedTabWrite(async () => {
    const tabs = await managedTabIds();
    if (!tabs.delete(tabId)) return;
    await browser.storage.session.set({ managedTabs: [...tabs] });
    await applyTabBadge(tabId, false);
  });
}

async function isManagedTab(tabId) {
  return (await managedTabIds()).has(tabId);
}

const BACKGROUND_WINDOW_KEY = "backgroundWindowId";

async function storedBackgroundWindowId() {
  const stored = await browser.storage.session.get(BACKGROUND_WINDOW_KEY);
  return Number.isInteger(stored?.[BACKGROUND_WINDOW_KEY])
    ? stored[BACKGROUND_WINDOW_KEY]
    : null;
}

async function isBackgroundWindowId(windowId) {
  if (!Number.isInteger(windowId)) return false;
  return (await storedBackgroundWindowId()) === windowId;
}

async function clearStoredBackgroundWindow(windowId) {
  if ((await storedBackgroundWindowId()) === windowId) {
    await browser.storage.session.remove(BACKGROUND_WINDOW_KEY);
  }
}

async function getBackgroundWindow() {
  const id = await storedBackgroundWindowId();
  if (id === null) return null;
  try {
    return await browser.windows.get(id);
  } catch {
    await browser.storage.session.remove(BACKGROUND_WINDOW_KEY);
    return null;
  }
}

async function createBackgroundWindow({ url = "" } = {}) {
  const createOptions = { focused: false, type: "normal" };
  if (url) createOptions.url = url;
  const window = await browser.windows.create(createOptions);
  if (!Number.isInteger(window?.id)) {
    throw new Error("Could not create the browser extension window.");
  }
  await browser.storage.session.set({ [BACKGROUND_WINDOW_KEY]: window.id });
  await markBackgroundTabs(window.id);
  return window;
}

async function markBackgroundTabs(windowId) {
  const tabs = await browser.tabs.query({ windowId });
  for (const item of tabs) {
    if (Number.isInteger(item.id)) await markManagedTab(item.id);
  }
  return tabs;
}

async function backgroundWindowDefault() {
  try {
    const stored = await browser.storage.local.get("backgroundWindowDefault");
    return stored.backgroundWindowDefault !== false;
  } catch {
    return true;
  }
}

async function closeManagedTabs() {
  const managed = [...(await managedTabIds())];
  let closed = 0;
  for (const tabId of managed) {
    try {
      await browser.tabs.remove(tabId);
      closed += 1;
    } catch {
      // Already gone.
    }
    await unmarkManagedTab(tabId);
  }
  return closed;
}

async function revokeTabGrants(tabId) {
  if (!Number.isInteger(tabId)) return;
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
    const localRules = await getLocalSiteRules();
    const siteRule = siteRuleDecision(
      origin,
      requireConsent ? directPermissions : null,
      localRules,
    );
    if (siteRule === "block") {
      throw new Error(
        `The site ${new URL(origin).hostname} is blocked in the browser extension settings.`,
      );
    }
    const managedTab = await isManagedTab(tabId);
    const backgroundTab =
      categoryOverride === "background" ||
      (managedTab && (await isBackgroundWindowId(tab.windowId)));
    if (requireConsent) {
      // Direct calls follow the permissions Chat AI transmits. Only an
      // explicit strict mode in the extension overrides them with a per-tab
      // window, like the relay always did. The extension's own background
      // window is exempt from confirmation for its managed tabs.
      const strict = await strictDirectConsent();
      const managed =
        categoryOverride === "self-created" || backgroundTab
          ? true
          : managedTab;
      const policy = backgroundTab
        ? directPermissions?.selfCreated === "never"
          ? "never"
          : "allow"
        : directPolicyFor(directPermissions, managed);
      if (policy === "never") {
        throw new Error(
          `The browser extension is not allowed to perform this action on ${
            managed ? "self-created pages" : "existing pages"
          }.`,
        );
      }
      const effectivePolicy =
        siteRule === "allow" && policy !== "never" ? "allow" : policy;
      if (
        (!strict || backgroundTab || siteRule === "allow") &&
        effectivePolicy === "allow" &&
        siteRule !== "ask"
      ) {
        return { tab, origin, key, choice: "auto" };
      }
    } else {
      if (siteRule === "allow" || mode.autoApprove || backgroundTab) {
        return { tab, origin, key, choice: "auto" };
      }
      if (
        siteRule !== "ask" &&
        canAutoApproveTab({
          suppressConsent: mode.suppressConsent,
          managed: managedTab,
        })
      ) {
        return { tab, origin, key, choice: "managed" };
      }
    }
    if (siteRule !== "ask" && (await hasSessionGrant(key))) {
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
  void clearStoredBackgroundWindow(windowId);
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
  if (!Number.isInteger(tab?.id)) return;
  let managed = false;
  if (
    (mode.suppressConsent || directAccessUsed) &&
    Number.isInteger(tab.openerTabId) &&
    (await isManagedTab(tab.openerTabId))
  ) {
    await markManagedTab(tab.id);
    managed = true;
  }
  await applyTabBadge(tab.id, managed);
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
  if (message?.type === "audit-log") {
    void browser.storage.session
      .get("auditLog")
      .then((stored) =>
        sendResponse({
          ok: true,
          log: Array.isArray(stored.auditLog) ? stored.auditLog : [],
        }),
      )
      .catch(() => sendResponse({ ok: true, log: [] }));
    return true;
  }
  if (message?.type === "clear-audit") {
    void browser.storage.session
      .remove("auditLog")
      .then(() => sendResponse({ ok: true }))
      .catch((error) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    return true;
  }
  if (message?.type === "set-paused") {
    void setControlPaused(message.paused === true)
      .then(() => sendResponse({ ok: true, status: statusPayload() }))
      .catch((error) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    return true;
  }
  if (message?.type === "background-window") {
    void (async () => {
      try {
        const action = String(message.action || "");
        if (action === "focus") {
          let window = await getBackgroundWindow();
          if (!window) window = await createBackgroundWindow();
          await browser.windows.update(window.id, { focused: true });
          sendResponse({ ok: true, windowId: window.id });
          return;
        }
        if (action === "close") {
          const window = await getBackgroundWindow();
          if (window?.id) {
            await browser.windows.remove(window.id).catch(() => undefined);
            await clearStoredBackgroundWindow(window.id);
          }
          sendResponse({ ok: true });
          return;
        }
        if (action === "close-managed") {
          const closed = await closeManagedTabs();
          sendResponse({ ok: true, closed });
          return;
        }
        throw new Error("Unsupported background window action.");
      } catch (error) {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return true;
  }
  if (message?.type === "set-site-rule") {
    void (async () => {
      try {
        const host = normalizeHostRule(message.host);
        if (!host) throw new Error("No site hostname for the current tab.");
        const rule = String(message.rule || "");
        if (!["allow", "ask", "block", "always_ask"].includes(rule)) {
          throw new Error("Unsupported site rule.");
        }
        const current = await getLocalSiteRules();
        const keep = (list) => list.filter((item) => item !== host);
        const next = {
          allowed: keep(current.allowed),
          alwaysAsk: keep(current.alwaysAsk),
          blocked: keep(current.blocked),
        };
        if (rule === "allow") next.allowed.push(host);
        else if (rule === "block") next.blocked.push(host);
        else if (rule === "always_ask") next.alwaysAsk.push(host);
        await saveLocalSiteRules(next);
        if (rule !== "allow" && Number.isInteger(message.tabId)) {
          await revokeTabGrants(message.tabId);
        }
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return true;
  }
  if (message?.type === "revoke-tab-grant") {
    void revokeTabGrants(Number(message.tabId))
      .then(() => sendResponse({ ok: true }))
      .catch((error) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    return true;
  }
  if (message?.type === "tab-status") {
    void (async () => {
      try {
        const [tab] = await browser.tabs.query({
          active: true,
          lastFocusedWindow: true,
        });
        if (!Number.isInteger(tab?.id)) {
          sendResponse({ ok: false, error: "No active tab found." });
          return;
        }
        const managed = await isManagedTab(tab.id);
        const backgroundWindow = await getBackgroundWindow();
        const backgroundId = backgroundWindow?.id ?? null;
        const background = tab.windowId === backgroundId;
        let backgroundManagedCount = 0;
        if (backgroundId !== null) {
          const tabs = await browser.tabs.query({ windowId: backgroundId });
          const managedIds = await managedTabIds();
          backgroundManagedCount = tabs.filter((item) =>
            managedIds.has(item.id),
          ).length;
        }
        const url = tab.url || tab.pendingUrl || "";
        let origin = "";
        let host = "";
        try {
          const parsed = new URL(url);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            origin = parsed.origin;
            host = parsed.hostname;
          }
        } catch {
          // Restricted or incomplete URL.
        }
        const localRules = await getLocalSiteRules();
        const siteRule = localSiteRuleKind(host, localRules);
        const grants = await sessionGrants();
        const key = tabGrantKey(tab.id, url);
        const sessionGranted =
          siteRule !== "ask" && Boolean(key && grants[key]);
        sendResponse({
          ok: true,
          status: {
            tabId: tab.id,
            managed,
            background,
            backgroundWindowOpen: backgroundId !== null,
            backgroundManagedCount,
            host,
            origin,
            siteRule,
            sessionGranted,
          },
        });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return true;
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

async function windowsFocus(windowId) {
  if (!Number.isInteger(windowId)) return;
  try {
    if (browser.windows?.update) {
      await browser.windows.update(windowId, { focused: true });
    }
  } catch {
    // Focusing is best effort.
  }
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

async function ensureGlobalAction(params, purpose) {
  const [active] = await browser.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });
  const tabId = Number.isInteger(params.tabId) ? params.tabId : active?.id;
  if (!Number.isInteger(tabId)) throw new Error("No active tab found.");
  const permissions = params[DIRECT_PERMISSIONS_FLAG] || null;
  const existing = permissions?.existing ?? "ask";
  const forced = permissions
    ? { ...permissions, selfCreated: existing }
    : null;
  const access = await requestAccess(
    tabId,
    purpose,
    undefined,
    params[DIRECT_CONSENT_FLAG] === true,
    forced,
  );
  let tab = access.tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch {
    // Keep the snapshot from requestAccess.
  }
  return { tabId, tab };
}

async function openBackgroundTab(url, params, timeoutMs) {
  let window = await getBackgroundWindow();
  let tab;
  if (window) {
    tab = await browser.tabs.create({ windowId: window.id, url, active: true });
  } else {
    window = await createBackgroundWindow({ url });
    const tabs = await browser.tabs.query({ windowId: window.id });
    tab = tabs.find((item) => item.active) ?? tabs[0];
  }
  if (!Number.isInteger(tab?.id)) {
    const tabs = await browser.tabs.query({ windowId: window.id });
    tab = tabs.find((item) => item.active) ?? tabs[0];
  }
  if (!Number.isInteger(tab?.id)) {
    throw new Error("Could not open a tab in the browser extension window.");
  }
  await markManagedTab(tab.id);
  try {
    await requestAccess(
      tab.id,
      "access the newly opened tab",
      url,
      params[DIRECT_CONSENT_FLAG] === true,
      params[DIRECT_PERMISSIONS_FLAG] || null,
      "background",
    );
  } catch (error) {
    await unmarkManagedTab(tab.id);
    await browser.tabs.remove(tab.id).catch(() => undefined);
    throw error;
  }
  return await waitForTab(tab.id, timeoutMs);
}

async function runInMain(details) {
  try {
    return await browser.scripting.executeScript({ ...details, world: "MAIN" });
  } catch {
    return await browser.scripting.executeScript(details);
  }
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
    const backgroundId = await storedBackgroundWindowId();
    const localRules = await getLocalSiteRules();
    const directCall = params[DIRECT_CONSENT_FLAG] === true;
    const strict = directCall ? await strictDirectConsent() : false;
    const permissions = params[DIRECT_PERMISSIONS_FLAG] || {};
    return tabs.map((tab) => {
      const url = tab.url || tab.pendingUrl || "";
      const key = tabGrantKey(tab.id, url);
      const controllable = isControllableUrl(url);
      const managedTab = managed.has(tab.id);
      const backgroundTab = managedTab && tab.windowId === backgroundId;
      const policy = directCall
        ? backgroundTab
          ? permissions.selfCreated === "never"
            ? "never"
            : "allow"
          : directPolicyFor(permissions, managedTab)
        : null;
      const rule = directCall
        ? siteRuleDecision(originOf(url), permissions, localRules)
        : null;
      const effectivePolicy =
        rule === "allow" && policy !== "never" ? "allow" : policy;
      const directAllowed =
        directCall &&
        (backgroundTab || !strict || rule === "allow") &&
        controllable &&
        effectivePolicy === "allow" &&
        rule !== "ask" &&
        rule !== "block";
      const sessionGranted =
        rule !== "ask" && Boolean(key && grants[key]);
      const granted =
        sessionGranted || (directCall ? directAllowed : managedTab);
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
    } else if (
      params.background === true ||
      (params.background !== false && (await backgroundWindowDefault()))
    ) {
      tab = await openBackgroundTab(url, params, timeoutMs);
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
    const allowedModifiers = ["Alt", "Control", "Meta", "Shift"];
    const modifiers = Array.isArray(params.modifiers)
      ? params.modifiers.filter((item) => allowedModifiers.includes(item))
      : [];
    if (mode.observe) await sleep(observeDelay());
    await browser.scripting.executeScript({
      target: { tabId },
      args: [params.key, times, modifiers],
      func: (key, count, mods) => {
        const target = document.activeElement || document.body;
        const modInit = {
          altKey: mods.includes("Alt"),
          ctrlKey: mods.includes("Control"),
          metaKey: mods.includes("Meta"),
          shiftKey: mods.includes("Shift"),
        };
        for (let index = 0; index < count; index += 1) {
          const init = {
            key,
            code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
            bubbles: true,
            cancelable: true,
            ...modInit,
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
    const urlContains =
      typeof params.urlContains === "string" && params.urlContains
        ? params.urlContains
        : null;
    const textGone =
      typeof params.textGone === "string" && params.textGone
        ? params.textGone
        : null;
    if (!selector && !text && !urlContains && !textGone) {
      throw new Error("Provide selector, text, textGone or urlContains to wait for.");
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
      if (urlContains) {
        const tab = await browser.tabs.get(tabId);
        if (String(tab.url || "").includes(urlContains)) {
          return { tabId, matched: true, url: tab.url || "", title: tab.title || "" };
        }
      } else {
        const [result] = await browser.scripting.executeScript({
          target: { tabId },
          args: [selector, text, state, textGone],
          func: (sel, needle, wantedState, gone) => {
            if (sel) {
              const element = document.querySelector(sel);
              if (wantedState === "attached") return Boolean(element);
              if (wantedState === "hidden") {
                if (!element) return true;
                const rect = element.getBoundingClientRect();
                const style = getComputedStyle(element);
                return (
                  rect.width === 0 ||
                  rect.height === 0 ||
                  style.visibility === "hidden" ||
                  style.display === "none"
                );
              }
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
            const bodyText = String(document.body?.innerText || "").toLowerCase();
            if (gone) return !bodyText.includes(String(gone).toLowerCase());
            if (needle) {
              return bodyText.includes(String(needle).toLowerCase());
            }
            return true;
          },
        });
        if (result.result === true) {
          const tab = await browser.tabs.get(tabId);
          return { tabId, matched: true, url: tab.url || "", title: tab.title || "" };
        }
      }
      if (textGone && !selector && urlContains) {
        const [gone] = await browser.scripting.executeScript({
          target: { tabId },
          args: [textGone],
          func: (needle) =>
            !String(document.body?.innerText || "")
              .toLowerCase()
              .includes(String(needle).toLowerCase()),
        });
        if (gone.result === true) {
          const tab = await browser.tabs.get(tabId);
          return { tabId, matched: true, url: tab.url || "", title: tab.title || "" };
        }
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
    await windowsFocus(tab.windowId);
    await sleep(150);
    const format = params.format === "jpeg" ? "jpeg" : "png";
    const prefix = `data:image/${format};base64,`;
    const encode = (dataUrl) => {
      if (!dataUrl.startsWith(prefix)) {
        throw new Error("The browser returned an unexpected screenshot format.");
      }
      return dataUrl.slice(prefix.length);
    };
    const capture = async () =>
      browser.tabs.captureVisibleTab(tab.windowId, { format });

    if (params.selector) {
      const [located] = await browser.scripting.executeScript({
        target: { tabId },
        args: [params.selector],
        func: (selector) => {
          const element = document.querySelector(selector);
          if (!element) return null;
          element.scrollIntoView({ block: "center", inline: "center" });
          const rect = element.getBoundingClientRect();
          return {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
          };
        },
      });
      if (!located.result) {
        throw new Error(`No element matches selector: ${params.selector}`);
      }
      await sleep(120);
      const dataUrl = await capture();
      const [cropped] = await browser.scripting.executeScript({
        target: { tabId },
        args: [dataUrl, located.result, params.format === "jpeg" ? "image/jpeg" : "image/png"],
        func: async (source, rect, mime) => {
          const image = new Image();
          await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = () => reject(new Error("Could not load screenshot."));
            image.src = source;
          });
          const scale = image.naturalWidth / Math.max(1, window.innerWidth);
          const sx = Math.max(0, Math.round(rect.left * scale));
          const sy = Math.max(0, Math.round(rect.top * scale));
          const sw = Math.min(image.naturalWidth - sx, Math.max(1, Math.round(rect.width * scale)));
          const sh = Math.min(image.naturalHeight - sy, Math.max(1, Math.round(rect.height * scale)));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, sw);
          canvas.height = Math.max(1, sh);
          const context = canvas.getContext("2d");
          context.drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh);
          return canvas.toDataURL(mime);
        },
      });
      if (!cropped.result) throw new Error("Could not crop the screenshot.");
      return {
        tabId,
        url: tab.url || "",
        title: tab.title || "",
        mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
        data: encode(cropped.result),
      };
    }

    if (params.fullPage) {
      const [metrics] = await browser.scripting.executeScript({
        target: { tabId },
        func: () => ({
          scrollHeight: Math.max(
            document.documentElement.scrollHeight,
            document.body?.scrollHeight || 0,
          ),
          viewportHeight: window.innerHeight,
        }),
      });
      const totalHeight = Number(metrics.result?.scrollHeight) || 0;
      const viewportHeight = Number(metrics.result?.viewportHeight) || 0;
      if (totalHeight > viewportHeight && viewportHeight > 0) {
        const maxFrames = 12;
        const steps = Math.min(
          maxFrames,
          Math.max(1, Math.ceil(totalHeight / viewportHeight)),
        );
        const shots = [];
        for (let index = 0; index < steps; index += 1) {
          const [{ result: position }] = await browser.scripting.executeScript({
            target: { tabId },
            args: [index * viewportHeight],
            func: (top) => {
              window.scrollTo({ top });
              return { scrollY: window.scrollY };
            },
          });
          await sleep(550);
          const dataUrl = await capture();
          shots.push({ scrollY: Number(position?.scrollY) || 0, dataUrl });
        }
        await browser.scripting.executeScript({
          target: { tabId },
          args: [0],
          func: (top) => window.scrollTo({ top }),
        });
        const [stitched] = await browser.scripting.executeScript({
          target: { tabId },
          args: [
            shots,
            format === "jpeg" ? "image/jpeg" : "image/png",
            viewportHeight,
            totalHeight,
          ],
          func: async (shotsIn, mime, vh, total) => {
            const images = [];
            for (const shot of shotsIn) {
              const image = new Image();
              await new Promise((resolve, reject) => {
                image.onload = resolve;
                image.onerror = () => reject(new Error("Could not load screenshot."));
                image.src = shot.dataUrl;
              });
              images.push({ image, scrollY: shot.scrollY });
            }
            if (!images.length) return null;
            const scale = images[0].image.naturalWidth / Math.max(1, window.innerWidth);
            const canvas = document.createElement("canvas");
            canvas.width = images[0].image.naturalWidth;
            canvas.height = Math.round(
              Math.min(total, Math.ceil(shotsIn.length * vh)) * scale,
            );
            const context = canvas.getContext("2d");
            for (const { image, scrollY } of images) {
              context.drawImage(image, 0, Math.round(scrollY * scale));
            }
            return canvas.toDataURL(mime);
          },
        });
        if (!stitched.result) throw new Error("Could not stitch the full-page screenshot.");
        return {
          tabId,
          url: tab.url || "",
          title: tab.title || "",
          mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
          data: encode(stitched.result),
        };
      }
    }

    const dataUrl = await capture();
    return {
      tabId,
      url: tab.url || "",
      title: tab.title || "",
      mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
      data: encode(dataUrl),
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

  async "page.extract"(params) {
    const { tabId } = await ensureAccess(params, "extract content from this tab");
    const mode = ["markdown", "selection", "links", "images", "tables"].includes(
      params.mode,
    )
      ? params.mode
      : "markdown";
    const maxChars = Math.min(Math.max(Number(params.maxChars) || 20_000, 1), 200_000);
    const selector = params.selector || null;
    const target = params.allFrames === true ? { tabId, allFrames: true } : { tabId };
    const results = await browser.scripting.executeScript({
      target,
      args: [mode, selector, maxChars],
      func: (extractMode, rootSelector, limit) => {
        const root =
          (rootSelector && document.querySelector(rootSelector)) ||
          document.querySelector("main, article, [role='main']") ||
          document.body;
        const meta = { url: location.href, title: document.title };
        if (!root) return { ...meta, text: "" };
        if (extractMode === "selection") {
          const selection = String(window.getSelection()?.toString() || "").trim();
          return { ...meta, text: selection.slice(0, limit) };
        }
        if (extractMode === "links") {
          const links = [...root.querySelectorAll("a[href]")]
            .slice(0, 500)
            .map((a) => ({
              text: (a.innerText || a.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 200),
              href: a.href,
            }));
          return { ...meta, links };
        }
        if (extractMode === "images") {
          const images = [...root.querySelectorAll("img")].slice(0, 300).map((img) => ({
            alt: img.alt || "",
            src: img.currentSrc || img.src,
            width: img.naturalWidth || img.width,
            height: img.naturalHeight || img.height,
          }));
          return { ...meta, images };
        }
        if (extractMode === "tables") {
          const tables = [...root.querySelectorAll("table")].slice(0, 50).map((table) => ({
            caption: table.caption?.innerText?.trim() || "",
            rows: [...table.querySelectorAll("tr")].slice(0, 300).map((row) =>
              [...row.querySelectorAll("th,td")].map((cell) =>
                (cell.innerText || "").replace(/\s+/g, " ").trim().slice(0, 500),
              ),
            ),
          }));
          return { ...meta, tables };
        }
        const clone = root.cloneNode(true);
        for (const node of clone.querySelectorAll(
          "script,style,noscript,svg,canvas,iframe,nav,header,footer,aside,button,input,select,textarea,[aria-hidden='true']",
        )) {
          node.remove();
        }
        const href = (anchor) => {
          try {
            return new URL(anchor.getAttribute("href"), location.href).href;
          } catch {
            return anchor.getAttribute("href") || "";
          }
        };
        const inline = (node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            return String(node.nodeValue || "").replace(/\s+/g, " ");
          }
          if (node.nodeType !== Node.ELEMENT_NODE) return "";
          const tag = node.tagName.toLowerCase();
          const children = [...node.childNodes].map(inline).join("");
          if (tag === "a") {
            const text = children.trim() || node.innerText.trim();
            const url = href(node);
            return text && url ? `[${text}](${url})` : text;
          }
          if (tag === "strong" || tag === "b") return `**${children.trim()}**`;
          if (tag === "em" || tag === "i") return `*${children.trim()}*`;
          if (tag === "code") return `\`${children.trim()}\``;
          if (tag === "img") return `![${node.alt || ""}](${node.src || ""})`;
          if (tag === "br") return "  \n";
          return children;
        };
        const block = (node, depth = 0) => {
          if (node.nodeType === Node.TEXT_NODE) {
            const text = String(node.nodeValue || "").replace(/\s+/g, " ");
            return text.trim() ? text : "";
          }
          if (node.nodeType !== Node.ELEMENT_NODE) return "";
          const tag = node.tagName.toLowerCase();
          if (/^h[1-6]$/.test(tag)) {
            return `\n\n${"#".repeat(Number(tag[1]))} ${[...node.childNodes].map((c) => block(c, depth + 1)).join("").replace(/\s+/g, " ").trim()}\n\n`;
          }
          if (tag === "p") {
            return `\n\n${[...node.childNodes].map((c) => inline(c)).join("").replace(/\s+/g, " ").trim()}\n\n`;
          }
          if (tag === "pre") {
            return `\n\n\`\`\`\n${node.textContent || ""}\n\`\`\`\n\n`;
          }
          if (tag === "blockquote") {
            const content = [...node.childNodes].map((c) => block(c, depth + 1)).join("").trim();
            return `\n\n${content.split("\n").map((line) => `> ${line}`).join("\n")}\n\n`;
          }
          if (tag === "ul" || tag === "ol") {
            const items = [...node.children]
              .filter((child) => child.tagName.toLowerCase() === "li")
              .map((li, index) => {
                const content = [...li.childNodes].map((c) => block(c, depth + 2)).join("").replace(/\s+/g, " ").trim();
                return `${"  ".repeat(depth)}${tag === "ol" ? `${index + 1}.` : "-"} ${content}`;
              });
            return `\n${items.join("\n")}\n`;
          }
          if (tag === "table") {
            const rows = [...node.querySelectorAll("tr")].slice(0, 100).map((row) =>
              [...row.querySelectorAll("th,td")].map((cell) =>
                inline(cell).replace(/\s+/g, " ").trim(),
              ),
            );
            return `\n\n${rows.map((row) => `| ${row.join(" | ")} |`).join("\n")}\n\n`;
          }
          if (tag === "li") {
            return `- ${[...node.childNodes].map((c) => inline(c)).join("").replace(/\s+/g, " ").trim()}\n`;
          }
          return [...node.childNodes].map((c) => block(c, depth)).join("");
        };
        let markdown = block(clone)
          .replace(/[ \t]+\n/g, "\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        if (markdown.length > limit) markdown = markdown.slice(0, limit);
        return { ...meta, text: markdown };
      },
    });
    const frames = (Array.isArray(results) ? results : [results])
      .map((entry) => entry?.result)
      .filter(Boolean);
    return { tabId, frames };
  },

  async "page.hover"(params) {
    const { tabId } = await ensureAccess(params, "hover on this tab");
    const target = {
      id: params.id || null,
      selector: params.selector || null,
      text: params.text || null,
      name: params.name || null,
    };
    const attr = "data-chromium-mcp-hover";
    const marker = `h${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [located] = await browser.scripting.executeScript({
      target: { tabId },
      args: [target, SNAPSHOT_ATTR, "interactive", attr, marker],
      func: locateElement,
    });
    if (!located.result) throw new Error("No matching element.");
    const [hovered] = await browser.scripting.executeScript({
      target: { tabId },
      args: [attr, marker],
      func: (name, value) => {
        const element = document.querySelector(`[${name}="${value}"]`);
        if (!element) return { ok: false };
        element.removeAttribute(name);
        const rect = element.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const base = { bubbles: true, cancelable: true, clientX: x, clientY: y };
        for (const type of ["pointerover", "mouseover", "pointerenter", "mouseenter", "pointermove", "mousemove"]) {
          const EventClass = type.startsWith("pointer") && typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
          element.dispatchEvent(new EventClass(type, { ...base, bubbles: type !== "pointerenter" && type !== "mouseenter" }));
        }
        return {
          ok: true,
          label: (element.getAttribute("aria-label") || element.innerText || element.tagName || "").replace(/\s+/g, " ").trim().slice(0, 120),
        };
      },
    });
    if (!hovered.result?.ok) throw new Error("Hover failed.");
    await sleep(120);
    const tab = await browser.tabs.get(tabId);
    return { tabId, label: hovered.result.label, url: tab.url || "", title: tab.title || "" };
  },

  async "page.drag"(params) {
    const { tabId } = await ensureAccess(params, "drag on this tab");
    const locate = async (target, attr, marker) => {
      const [located] = await browser.scripting.executeScript({
        target: { tabId },
        args: [target || {}, SNAPSHOT_ATTR, "interactive", attr, marker],
        func: locateElement,
      });
      if (!located.result) throw new Error("Drag source or target was not found.");
      return located.result;
    };
    const fromMarker = `df${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const toMarker = `dt${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const fromAttr = "data-chromium-mcp-drag-from";
    const toAttr = "data-chromium-mcp-drag-to";
    await locate(params.from, fromAttr, fromMarker);
    await locate(params.to, toAttr, toMarker);
    const [dragged] = await browser.scripting.executeScript({
      target: { tabId },
      args: [fromAttr, fromMarker, toAttr, toMarker],
      func: (fromName, fromValue, toName, toValue) => {
        const source = document.querySelector(`[${fromName}="${fromValue}"]`);
        const target = document.querySelector(`[${toName}="${toValue}"]`);
        if (!source || !target) return { ok: false, error: "Elements disappeared." };
        const fromRect = source.getBoundingClientRect();
        const toRect = target.getBoundingClientRect();
        const fromX = fromRect.left + fromRect.width / 2;
        const fromY = fromRect.top + fromRect.height / 2;
        const toX = toRect.left + toRect.width / 2;
        const toY = toRect.top + toRect.height / 2;
        const dataTransfer = new DataTransfer();
        const dispatch = (element, type, x, y, extra = {}) => {
          const EventClass = type.startsWith("drag") ? DragEvent : MouseEvent;
          const event = EventClass === DragEvent && typeof DragEvent !== "undefined"
            ? new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer, ...extra })
            : new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, ...extra });
          return element.dispatchEvent(event);
        };
        dispatch(source, "pointerdown", fromX, fromY);
        dispatch(source, "mousedown", fromX, fromY);
        dispatch(source, "dragstart", fromX, fromY);
        dispatch(source, "drag", fromX, fromY);
        dispatch(target, "dragenter", toX, toY);
        dispatch(target, "dragover", toX, toY);
        dispatch(target, "drop", toX, toY);
        dispatch(source, "dragend", toX, toY);
        dispatch(source, "pointerup", toX, toY);
        dispatch(source, "mouseup", toX, toY);
        source.removeAttribute(fromName);
        target.removeAttribute(toName);
        const labelOf = (element) =>
          (element.getAttribute("aria-label") || element.innerText || element.tagName || "").replace(/\s+/g, " ").trim().slice(0, 120);
        return { ok: true, from: labelOf(source), to: labelOf(target) };
      },
    });
    if (!dragged.result?.ok) throw new Error(dragged.result?.error || "Drag failed.");
    await sleep(150);
    const tab = await browser.tabs.get(tabId);
    return { tabId, from: dragged.result.from, to: dragged.result.to, url: tab.url || "" };
  },

  async "page.uploadFile"(params) {
    if (typeof params.filename !== "string" || !params.filename) {
      throw new Error("The filename argument is required.");
    }
    if (typeof params.dataBase64 !== "string") {
      throw new Error("The dataBase64 argument is required.");
    }
    if (params.dataBase64.length > 12_000_000) {
      throw new Error("The file is too large for base64 upload (limit about 8 MiB).");
    }
    const { tabId } = await ensureAccess(params, "upload a file to this tab");
    const target = {
      id: params.id || null,
      selector: params.selector || null,
      text: params.text || null,
      name: params.name || null,
    };
    const attr = "data-chromium-mcp-upload";
    const marker = `u${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [located] = await browser.scripting.executeScript({
      target: { tabId },
      args: [target, SNAPSHOT_ATTR, "interactive", attr, marker],
      func: locateElement,
    });
    if (!located.result) throw new Error("File input was not found.");
    const [result] = await browser.scripting.executeScript({
      target: { tabId },
      args: [attr, marker, params.filename, params.mimeType || "application/octet-stream", params.dataBase64],
      func: (name, value, filename, mime, base64) => {
        const element = document.querySelector(`[${name}="${value}"]`);
        if (!element) return { ok: false, error: "File input disappeared." };
        if (element.tagName.toLowerCase() !== "input" || String(element.type || "").toLowerCase() !== "file") {
          return { ok: false, error: "The selected element is not a file input." };
        }
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
        const file = new File([bytes], filename, { type: mime });
        const transfer = new DataTransfer();
        transfer.items.add(file);
        element.files = transfer.files;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, size: bytes.length };
      },
    });
    if (!result.result?.ok) throw new Error(result.result?.error || "Upload failed.");
    return { tabId, filename: params.filename, size: result.result.size };
  },

  async "page.clipboard"(params) {
    const { tabId } = await ensureAccess(params, "use the clipboard on this tab");
    const action = params.action === "write" ? "write" : "read";
    const [result] = await browser.scripting.executeScript({
      target: { tabId },
      args: [action, typeof params.text === "string" ? params.text : ""],
      func: async (clipboardAction, text) => {
        if (clipboardAction === "write") {
          try {
            if (navigator.clipboard?.writeText) {
              await navigator.clipboard.writeText(text);
              return { ok: true };
            }
          } catch {
            // Fall back to execCommand below.
          }
          const area = document.createElement("textarea");
          area.value = text;
          area.style.position = "fixed";
          area.style.opacity = "0";
          document.body.appendChild(area);
          area.focus();
          area.select();
          const copied = document.execCommand("copy");
          area.remove();
          return copied ? { ok: true } : { ok: false, error: "Clipboard write was blocked by the browser." };
        }
        try {
          const value = await navigator.clipboard.readText();
          return { ok: true, text: value };
        } catch {
          return { ok: false, error: "Clipboard read was blocked by the browser. Focus the page and allow clipboard access." };
        }
      },
    });
    if (!result.result?.ok) throw new Error(result.result?.error || "Clipboard action failed.");
    return { tabId, action, text: result.result.text || "" };
  },

  async "page.console"(params) {
    const { tabId } = await ensureAccess(params, "read console messages from this tab");
    const limit = Math.min(Math.max(Number(params.limit) || 100, 1), 500);
    const [result] = await runInMain({
      target: { tabId },
      args: [limit, params.clear === true],
      func: (maxItems, shouldClear) => {
        const store = (window.__chataiConsole ||= { logs: [], installed: false });
        if (!store.installed) {
          store.installed = true;
          const format = (value) => {
            if (typeof value === "string") return value;
            if (value instanceof Error) return value.stack || value.message;
            try {
              return JSON.stringify(value);
            } catch {
              return String(value);
            }
          };
          for (const level of ["log", "info", "warn", "error", "debug"]) {
            const original = console[level]?.bind(console);
            if (!original) continue;
            console[level] = (...items) => {
              try {
                store.logs.push({
                  type: level,
                  message: items.map(format).join(" ").slice(0, 2000),
                  time: Date.now(),
                });
                if (store.logs.length > 300) store.logs.shift();
              } catch {
                // Never break the page because of logging.
              }
              return original(...items);
            };
          }
          window.addEventListener("error", (event) => {
            store.logs.push({
              type: "pageerror",
              message: String(event.message || "Script error").slice(0, 2000),
              source: event.filename || "",
              line: event.lineno || 0,
              time: Date.now(),
            });
            if (store.logs.length > 300) store.logs.shift();
          });
          window.addEventListener("unhandledrejection", (event) => {
            store.logs.push({
              type: "unhandledrejection",
              message: String(event.reason?.stack || event.reason?.message || event.reason || "").slice(0, 2000),
              time: Date.now(),
            });
            if (store.logs.length > 300) store.logs.shift();
          });
        }
        const logs = shouldClear ? store.logs.splice(0) : [...store.logs].slice(-maxItems);
        return { url: location.href, title: document.title, logs };
      },
    });
    return { tabId, ...result.result };
  },

  async "page.network"(params) {
    const { tabId } = await ensureAccess(params, "read network activity from this tab");
    const limit = Math.min(Math.max(Number(params.limit) || 100, 1), 500);
    const [result] = await runInMain({
      target: { tabId },
      args: [limit, params.clear === true],
      func: (maxItems, shouldClear) => {
        const store = (window.__chataiNetwork ||= { requests: [], installed: false });
        if (!store.installed) {
          store.installed = true;
          const record = (entry) => {
            store.requests.push({ ...entry, time: Date.now() });
            if (store.requests.length > 300) store.requests.shift();
          };
          if (typeof window.fetch === "function") {
            const originalFetch = window.fetch.bind(window);
            window.fetch = async (...args) => {
              const input = args[0];
              const url = typeof input === "string" ? input : input?.url || String(input);
              const method = (args[1]?.method || "GET").toUpperCase();
              const started = performance.now();
              try {
                const response = await originalFetch(...args);
                record({
                  kind: "fetch",
                  method,
                  url,
                  status: response.status,
                  duration: Math.round(performance.now() - started),
                });
                return response;
              } catch (error) {
                record({
                  kind: "fetch",
                  method,
                  url,
                  error: error instanceof Error ? error.message : String(error),
                  duration: Math.round(performance.now() - started),
                });
                throw error;
              }
            };
          }
          if (typeof XMLHttpRequest !== "undefined") {
            const originalOpen = XMLHttpRequest.prototype.open;
            const originalSend = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.open = function (method, url, ...rest) {
              this.__chataiMethod = method;
              this.__chataiUrl = url;
              return originalOpen.call(this, method, url, ...rest);
            };
            XMLHttpRequest.prototype.send = function (...args) {
              const started = performance.now();
              this.addEventListener("loadend", () => {
                record({
                  kind: "xhr",
                  method: String(this.__chataiMethod || "GET").toUpperCase(),
                  url: String(this.__chataiUrl || ""),
                  status: this.status,
                  duration: Math.round(performance.now() - started),
                });
              });
              return originalSend.apply(this, args);
            };
          }
        }
        const requests = shouldClear ? store.requests.splice(0) : [...store.requests].slice(-maxItems);
        const resources = performance
          .getEntriesByType("resource")
          .slice(-maxItems)
          .map((entry) => ({
            url: entry.name,
            initiatorType: entry.initiatorType,
            duration: Math.round(entry.duration),
            transferSize: entry.transferSize,
            startTime: Math.round(entry.startTime),
          }));
        return { url: location.href, title: document.title, requests, resources };
      },
    });
    return { tabId, ...result.result, limit };
  },

  async "page.accessibility"(params) {
    const { tabId } = await ensureAccess(params, "read the accessibility outline of this tab");
    const limit = Math.min(Math.max(Number(params.maxElements) || 200, 1), 1000);
    const [result] = await browser.scripting.executeScript({
      target: { tabId },
      args: [limit],
      func: (maxItems) => {
        const outline = [];
        const visible = (element) => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        };
        const nameOf = (element) =>
          (element.getAttribute("aria-label") ||
            element.getAttribute("alt") ||
            element.getAttribute("placeholder") ||
            element.getAttribute("title") ||
            element.innerText ||
            element.value ||
            "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 160);
        const selector = "h1,h2,h3,h4,h5,h6,header,nav,main,footer,aside,section[aria-label],a[href],button,input,textarea,select,img[alt],[role]";
        let index = 0;
        for (const element of document.querySelectorAll(selector)) {
          if (outline.length >= maxItems) break;
          if (!visible(element)) continue;
          const tag = element.tagName.toLowerCase();
          let role = element.getAttribute("role") || "";
          if (!role) {
            if (/^h[1-6]$/.test(tag)) role = "heading";
            else if (tag === "a") role = "link";
            else if (tag === "button") role = "button";
            else if (tag === "img") role = "img";
            else if (tag === "input" || tag === "textarea" || tag === "select") role = "field";
            else if (["header", "nav", "main", "footer", "aside"].includes(tag)) role = tag;
            else role = tag;
          }
          const entry = {
            index: ++index,
            role,
            tag,
            name: nameOf(element),
            ...(tag === "a" ? { href: element.href } : {}),
            ...(/^h[1-6]$/.test(tag) ? { level: Number(tag[1]) } : {}),
            ...(tag === "input" ? { type: element.type || "" } : {}),
            ...(element.disabled ? { disabled: true } : {}),
          };
          outline.push(entry);
        }
        return { url: location.href, title: document.title, outline };
      },
    });
    return { tabId, ...result.result };
  },

  async "tabs.manage"(params) {
    const action = [
      "pin",
      "unpin",
      "mute",
      "unmute",
      "duplicate",
      "moveToNewWindow",
    ].includes(params.action)
      ? params.action
      : "";
    if (!action) throw new Error("Unsupported tab action.");
    const { tabId, tab } = await ensureAccess(params, `${action} this tab`);
    if (action === "pin" || action === "unpin") {
      await browser.tabs.update(tabId, { pinned: action === "pin" });
      return { tabId, pinned: action === "pin" };
    }
    if (action === "mute" || action === "unmute") {
      await browser.tabs.update(tabId, { muted: action === "mute" });
      return { tabId, muted: action === "mute" };
    }
    if (action === "duplicate") {
      if (typeof browser.tabs.duplicate !== "function") {
        throw new Error("This browser does not support duplicating tabs.");
      }
      const created = await browser.tabs.duplicate(tabId);
      await markManagedTab(created.id);
      return { tabId: created.id, url: created.url || "", title: created.title || "" };
    }
    if (typeof browser.windows?.create !== "function") {
      throw new Error("This browser cannot move tabs to a new window.");
    }
    const created = await browser.windows.create({ tabId, focused: true });
    return { windowId: created.id, tabId };
  },

  async "windows.manage"(params) {
    const action = ["list", "focus", "create", "close"].includes(params.action)
      ? params.action
      : "";
    if (!action) throw new Error("Unsupported window action.");
    if (action === "create" && params.background === true) {
      const url = params.url ? normalizeNavigationUrl(params.url) : "";
      let window = await getBackgroundWindow();
      const reused = Boolean(window);
      if (!window) {
        window = await createBackgroundWindow({ url });
      } else if (url) {
        const tab = await browser.tabs.create({
          windowId: window.id,
          url,
          active: true,
        });
        if (Number.isInteger(tab?.id)) await markManagedTab(tab.id);
      }
      const tabs = await browser.tabs.query({ windowId: window.id });
      return {
        windowId: window.id,
        background: true,
        reused,
        tabs: tabs.map((item) => ({
          id: item.id,
          active: item.active,
          url: item.url || "",
          title: item.title || "",
        })),
      };
    }
    const { tab } = await ensureGlobalAction(params, "manage browser windows");
    if (action === "list") {
      const backgroundId = await storedBackgroundWindowId();
      const windows = await browser.windows.getAll({ populate: true });
      return {
        windows: windows.map((win) => ({
          id: win.id,
          focused: win.focused,
          background: win.id === backgroundId,
          incognito: win.incognito === true,
          state: win.state,
          tabs: (win.tabs || []).map((item) => ({
            id: item.id,
            active: item.active,
            title: item.title || "",
            url: item.url || "",
          })),
        })),
      };
    }
    if (!Number.isInteger(params.windowId)) throw new Error("windowId is required.");
    if (action === "focus") {
      await browser.windows.update(params.windowId, { focused: true });
      return { windowId: params.windowId, focused: true };
    }
    if (action === "close") {
      await browser.windows.remove(params.windowId);
      return { closed: params.windowId };
    }
    const url = params.url ? normalizeNavigationUrl(params.url) : undefined;
    const createOptions = { focused: true };
    if (url) createOptions.url = url;
    const created = await browser.windows.create(createOptions);
    const tabs = created?.id
      ? await browser.tabs.query({ windowId: created.id })
      : [];
    for (const item of tabs) await markManagedTab(item.id);
    return {
      windowId: created.id,
      tabs: tabs.map((item) => ({ id: item.id, url: item.url || "", title: item.title || "" })),
    };
  },

  async "bookmarks.manage"(params) {
    const action = ["list", "search", "add"].includes(params.action)
      ? params.action
      : "";
    if (!action) throw new Error("Unsupported bookmark action.");
    if (!browser.bookmarks) throw new Error("This browser does not expose bookmarks.");
    const { tab } = await ensureGlobalAction(params, `access browser bookmarks (${action})`);
    const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 200);
    if (action === "add") {
      const url = params.url ? normalizeNavigationUrl(params.url) : tab?.url;
      if (!url) throw new Error("Provide a URL or keep an http(s) tab active.");
      const created = await browser.bookmarks.create({
        title: String(params.title || tab?.title || url),
        url,
      });
      return { id: created.id, title: created.title, url: created.url };
    }
    const tree = await browser.bookmarks.getTree();
    const flat = [];
    const walk = (nodes) => {
      for (const node of nodes || []) {
        if (node.url) {
          flat.push({
            id: node.id,
            title: node.title || "",
            url: node.url,
            parentId: node.parentId,
            dateAdded: node.dateAdded,
          });
        }
        if (node.children) walk(node.children);
      }
    };
    walk(tree);
    const query = String(params.query || "").trim().toLowerCase();
    const matches = query
      ? flat.filter(
          (item) =>
            item.title.toLowerCase().includes(query) ||
            item.url.toLowerCase().includes(query),
        )
      : flat;
    return { bookmarks: matches.slice(0, limit), total: matches.length };
  },

  async "history.search"(params) {
    if (!browser.history) throw new Error("This browser does not expose history.");
    await ensureGlobalAction(params, "search browser history");
    const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 200);
    const items = await browser.history.search({
      text: String(params.query || ""),
      maxResults: limit,
      startTime: 0,
    });
    return {
      history: items.map((item) => ({
        url: item.url,
        title: item.title || "",
        lastVisitTime: item.lastVisitTime,
        visitCount: item.visitCount,
      })),
    };
  },

  async "downloads.list"(params) {
    if (!browser.downloads) throw new Error("This browser does not expose downloads.");
    await ensureGlobalAction(params, "list browser downloads");
    const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 100);
    const items = await browser.downloads.search({
      orderBy: ["-startTime"],
      limit,
    });
    return {
      downloads: items.map((item) => ({
        id: item.id,
        filename: item.filename,
        url: item.url,
        mime: item.mime,
        state: item.state,
        exists: item.exists,
        totalBytes: item.totalBytes,
        bytesReceived: item.bytesReceived,
        startTime: item.startTime,
        endTime: item.endTime,
      })),
    };
  },

  async "sessions.manage"(params) {
    if (!browser.sessions) {
      throw new Error("This browser does not expose recently closed tabs/windows.");
    }
    await ensureGlobalAction(params, "access recently closed tabs");
    const action = params.action === "restore" ? "restore" : "list";
    const sessionIdOf = (entry) =>
      entry?.sessionId || entry?.tab?.sessionId || entry?.window?.sessionId || "";
    const flatten = (entries, limit = 20) =>
      (entries || []).slice(0, limit).map((entry) => ({
        sessionId: sessionIdOf(entry),
        lastModified: entry.lastModified,
        kind: entry.window ? "window" : "tab",
        title: entry.tab?.title || entry.window?.title || "",
        url: entry.tab?.url || "",
        tabCount: entry.window?.tabs?.length ?? (entry.tab ? 1 : 0),
      }));
    if (action === "list") {
      const entries = await browser.sessions.getRecentlyClosed({ maxResults: 20 });
      return { sessions: flatten(entries) };
    }
    let sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    if (!sessionId) {
      const entries = await browser.sessions.getRecentlyClosed({ maxResults: 1 });
      sessionId = sessionIdOf(entries?.[0]);
    }
    if (!sessionId) throw new Error("There is no recently closed tab to restore.");
    const restored = await browser.sessions.restore(sessionId);
    return { restored: Boolean(restored) };
  },
};

async function executeCommand(method, params = {}) {
  const handler = handlers[method];
  if (!handler) throw new Error(`Unknown browser method: ${method}`);
  return await handler(params);
}

function auditDetail(params) {
  if (!params || typeof params !== "object") return "";
  const parts = [];
  if (typeof params.action === "string" && params.action) {
    parts.push(params.action);
  }
  if (typeof params.url === "string" && params.url) {
    try {
      parts.push(new URL(params.url).origin);
    } catch {
      parts.push(String(params.url).slice(0, 120));
    }
  }
  if (Number.isInteger(params.tabId)) parts.push(`tab ${params.tabId}`);
  if (Number.isInteger(params.windowId)) {
    parts.push(`window ${params.windowId}`);
  }
  if (params.background === true) parts.push("background");
  return parts.join(" · ").slice(0, 160);
}

async function handleCommand(message) {
  const { id, method, params = {} } = message;
  const audit = method !== "app.confirm";
  try {
    if (await isControlPaused()) {
      throw new Error("Chat AI browser control is paused in the extension.");
    }
    const result = await executeCommand(method, params);
    if (audit) {
      void recordAudit({
        time: Date.now(),
        source: "relay",
        tool: String(method || "tool"),
        ok: true,
        detail: auditDetail(params),
      });
    }
    send({ type: "result", id, ok: true, result });
  } catch (error) {
    const messageText =
      error instanceof Error ? error.message : String(error);
    if (audit) {
      void recordAudit({
        time: Date.now(),
        source: "relay",
        tool: String(method || "tool"),
        ok: false,
        detail: auditDetail(params),
        error: messageText.slice(0, 300),
      });
    }
    send({
      type: "error",
      id,
      ok: false,
      message: messageText,
    });
  }
}

// Direct mode: allowed web pages (externally_connectable) talk to the same
// handlers over browser.runtime messaging, without a local relay process.
const directMcp = createMcpHandler(
  {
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
  },
  // Direct mode is only reachable while the extension is installed and allows
  // this page; an unreachable extension never yields a tool list.
  { includeStatusTool: false },
);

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

const recentDirectCalls = [];
const DIRECT_CALLS_PER_MINUTE = 120;

async function recordAudit(entry) {
  try {
    const stored = await browser.storage.session.get("auditLog");
    const log = Array.isArray(stored.auditLog) ? stored.auditLog : [];
    log.push(entry);
    await browser.storage.session.set({ auditLog: log.slice(-100) });
  } catch {
    // Audit logging must never break a tool call.
  }
}

async function handleDirectMessage(message) {
  if (message?.type === "ping" || message?.type === "keepalive") {
    return { ok: true, direct: true, status: statusPayload() };
  }
  if (message?.type === "run-end") {
    try {
      const stored = await browser.storage.local.get("autoCloseManagedTabs");
      if (stored.autoCloseManagedTabs !== true) return { ok: true, closed: 0 };
      const closed = await closeManagedTabs();
      return { ok: true, closed };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  if (message?.type === "mcp") {
    const method = String(message.method || "");
    const params =
      message.params && typeof message.params === "object"
        ? message.params
        : {};
    const permissions =
      message.permissions && typeof message.permissions === "object"
        ? message.permissions
        : {};
    if (await isControlPaused()) {
      const text = "Chat AI browser control is paused in the extension.";
      if (method === "tools/call") {
        void recordAudit({
          time: Date.now(),
          source: "direct",
          tool: String(params?.name || "tool"),
          ok: false,
          detail: auditDetail(params?.arguments),
          error: text,
        });
      }
      return { ok: false, error: { code: -32000, message: text } };
    }
    directAccessUsed = true;
    const now = Date.now();
    while (recentDirectCalls.length && now - recentDirectCalls[0] > 60_000) {
      recentDirectCalls.shift();
    }
    if (recentDirectCalls.length >= DIRECT_CALLS_PER_MINUTE) {
      return {
        ok: false,
        error: {
          code: -32029,
          message: "Too many browser actions in the last minute; slow down and try again.",
        },
      };
    }
    recentDirectCalls.push(now);
    try {
      const result = await directMcp.handle(method, params, { permissions });
      if (method === "tools/call") {
        void recordAudit({
          time: Date.now(),
          source: "direct",
          tool: String(params?.name || "tool"),
          ok: !result?.isError,
          detail: auditDetail(params?.arguments),
          error: result?.isError
            ? String(result?.content?.[0]?.text || "").slice(0, 300)
            : undefined,
        });
      }
      return { ok: true, result };
    } catch (error) {
      const messageText =
        error instanceof Error ? error.message : String(error);
      if (method === "tools/call") {
        void recordAudit({
          time: Date.now(),
          source: "direct",
          tool: String(params?.name || "tool"),
          ok: false,
          detail: auditDetail(params?.arguments),
          error: messageText.slice(0, 300),
        });
      }
      return {
        ok: false,
        error: {
          code: Number.isFinite(error?.code) ? error.code : -32603,
          message: messageText,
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

browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.controlPaused) {
    controlPaused = changes.controlPaused.newValue === true;
    void updateBadge();
    void broadcastStatus();
  }
  if (changes.siteRules) localSiteRulesCache = null;
});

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
