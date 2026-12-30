const statusElement = document.getElementById("status");
const detailElement = document.getElementById("detail");
const toggleButton = document.getElementById("toggle");
const settingsButton = document.getElementById("settings");
const revokeButton = document.getElementById("revoke");
const auditList = document.getElementById("audit");
const directElement = document.getElementById("direct");
const tabStatusElement = document.getElementById("tabStatus");
const siteHostElement = document.getElementById("siteHost");
const siteRuleButtons = [
  ...document.querySelectorAll("[data-site-rule]"),
];
const pauseButton = document.getElementById("pause");
const revokeTabButton = document.getElementById("revokeTab");
const focusBackgroundButton = document.getElementById("focusBackground");
const closeBackgroundButton = document.getElementById("closeBackground");
const closeManagedButton = document.getElementById("closeManaged");
const copyAuditButton = document.getElementById("copyAudit");
const clearAuditButton = document.getElementById("clearAudit");

const manifestInfo = browser.runtime.getManifest();
const directPatterns =
  manifestInfo.externally_connectable?.matches ??
  manifestInfo.content_scripts?.[0]?.matches ??
  [];
const directOrigins = (
  directPatterns
)
  .map((pattern) => {
    try {
      // Chrome canonicalizes the match-pattern wildcard host as %2A.
      return new URL(pattern.replace(/\/\*$/, "/")).host.replace(/%2A/gi, "*");
    } catch {
      return pattern;
    }
  })
  .filter((host, index, all) => all.indexOf(host) === index);
if (directElement) {
  directElement.textContent = directOrigins.length
    ? `Direct mode ready for: ${directOrigins.join(", ")} (no relay needed)`
    : "Direct mode is not configured for any website.";
}

let currentStatus = null;
let currentTabStatus = null;
let auditEntries = [];

function render(status) {
  currentStatus = status;
  statusElement.className = "status";
  if (!status) {
    statusElement.textContent = "Unknown status";
    detailElement.textContent = "";
    if (pauseButton) pauseButton.textContent = "Pause control";
    return;
  }

  if (status.connection === "connected") {
    statusElement.textContent = "Connected";
    statusElement.classList.add("connected");
    const modes = [];
    if (status.modes?.observe) modes.push("observer mode");
    if (status.modes?.suppressConsent) modes.push("new-tab consent off");
    detailElement.textContent = `${status.relayUrl || ""}${
      status.relayVersion ? ` · relay ${status.relayVersion}` : ""
    }${modes.length ? ` · ${modes.join(", ")}` : ""}`;
    toggleButton.textContent = "Disconnect";
  } else if (status.connection === "disabled") {
    statusElement.textContent = "Disconnected";
    detailElement.textContent = "The extension will not connect until enabled.";
    toggleButton.textContent = "Connect";
  } else if (status.connection === "connecting") {
    statusElement.textContent = "Connecting…";
    detailElement.textContent = status.relayUrl || "";
    toggleButton.textContent = "Disconnect";
  } else if (status.connection === "error") {
    statusElement.textContent = "Connection error";
    statusElement.classList.add("error");
    detailElement.textContent = status.error || status.relayUrl || "";
    toggleButton.textContent = "Reconnect";
  } else {
    statusElement.textContent = "Disconnected";
    detailElement.textContent = status.relayUrl || "";
    toggleButton.textContent = "Connect";
  }
  if (status.paused) {
    statusElement.classList.add("paused");
    detailElement.textContent = detailElement.textContent
      ? `${detailElement.textContent} · control paused`
      : "Control paused";
  }
  if (pauseButton) {
    pauseButton.textContent = status.paused ? "Resume control" : "Pause control";
  }
}

function renderAudit() {
  if (!auditList) return;
  auditList.replaceChildren();
  const log = auditEntries.slice(-30).reverse();
  if (!log.length) {
    const item = document.createElement("li");
    item.className = "audit-empty";
    item.textContent = "No actions yet.";
    auditList.appendChild(item);
    return;
  }
  for (const entry of log) {
    const item = document.createElement("li");
    item.className = `audit-entry ${entry.ok ? "ok" : "failed"}`;
    const time = new Date(entry.time).toLocaleTimeString();
    const main = document.createElement("div");
    main.className = "audit-main";
    main.textContent = `${time} · ${
      entry.source ? `${entry.source} · ` : ""
    }${entry.tool} · ${entry.ok ? "ok" : "failed"}`;
    item.appendChild(main);
    if (entry.detail) {
      const detail = document.createElement("div");
      detail.className = "audit-detail";
      detail.textContent = entry.detail;
      item.appendChild(detail);
    }
    if (entry.error) {
      const error = document.createElement("div");
      error.className = "audit-error";
      error.textContent = entry.error;
      item.appendChild(error);
    }
    auditList.appendChild(item);
  }
}

async function refreshAudit() {
  if (!auditList) return;
  try {
    const response = await browser.runtime.sendMessage({ type: "audit-log" });
    auditEntries = Array.isArray(response?.log) ? response.log : [];
    renderAudit();
  } catch {
    // The audit list is best effort.
  }
}

function formatAuditLog() {
  return auditEntries
    .slice()
    .reverse()
    .map((entry) => {
      const time = new Date(entry.time).toISOString();
      const source = entry.source ? ` [${entry.source}]` : "";
      const detail = entry.detail ? ` (${entry.detail})` : "";
      const error = entry.error ? `: ${entry.error}` : "";
      return `${time}${source} ${entry.tool} ${entry.ok ? "ok" : "failed"}${detail}${error}`;
    })
    .join("\n");
}

function updateSiteControls(status) {
  const siteRule =
    status?.siteRule === "allow"
      ? "allow"
      : status?.siteRule === "block"
        ? "block"
        : status?.siteRule === "always_ask"
          ? "always_ask"
          : "ask";
  if (siteHostElement) {
    siteHostElement.textContent = status?.host ? `· ${status.host}` : "";
  }
  for (const button of siteRuleButtons) {
    const active = button.dataset.siteRule === siteRule;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", active ? "true" : "false");
    button.disabled = !status?.host;
  }
  if (revokeTabButton) {
    revokeTabButton.disabled = !Number.isInteger(status?.tabId);
  }
}

function renderTabStatus(status) {
  if (!tabStatusElement) return;
  currentTabStatus = status;
  if (!status) {
    tabStatusElement.textContent = "Tab status unavailable.";
    tabStatusElement.className = "tab-status";
    updateSiteControls(null);
    return;
  }
  const parts = [];
  if (status.managed) {
    parts.push(
      status.background
        ? "This tab is managed by Chat AI (background window)."
        : "This tab is managed by Chat AI.",
    );
  } else {
    parts.push("This tab is not managed by Chat AI.");
    if (status.sessionGranted) parts.push("This tab has a session grant.");
  }
  if (!status.background && status.backgroundManagedCount > 0) {
    parts.push(
      `${status.backgroundManagedCount} managed ${
        status.backgroundManagedCount === 1 ? "tab" : "tabs"
      } in the background window.`,
    );
  } else if (status.background && status.backgroundManagedCount > 1) {
    parts.push(
      `${status.backgroundManagedCount} managed tabs in this window.`,
    );
  }
  tabStatusElement.textContent = parts.join(" ");
  tabStatusElement.className = status.managed
    ? "tab-status managed"
    : "tab-status";
  updateSiteControls(status);
}

async function refreshTabStatus() {
  if (!tabStatusElement) return;
  try {
    const response = await browser.runtime.sendMessage({ type: "tab-status" });
    if (!response?.ok) {
      throw new Error(response?.error || "Tab status unavailable.");
    }
    renderTabStatus(response.status);
  } catch {
    currentTabStatus = null;
    tabStatusElement.textContent = "Tab status unavailable.";
    tabStatusElement.className = "tab-status";
    updateSiteControls(null);
  }
}

async function refresh() {
  const response = await browser.runtime.sendMessage({ type: "status" });
  render(response?.status);
  await Promise.all([refreshAudit(), refreshTabStatus()]);
}

toggleButton.addEventListener("click", async () => {
  const connected =
    currentStatus?.connection === "connected" ||
    currentStatus?.connection === "connecting";
  await browser.runtime.sendMessage({
    type: connected ? "disconnect" : "connect",
  });
  setTimeout(refresh, 200);
});

settingsButton.addEventListener("click", () => {
  browser.runtime.openOptionsPage();
});

revokeButton.addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "revoke-grants" });
  revokeButton.textContent = "Session grants revoked";
  void refreshTabStatus();
  setTimeout(() => {
    revokeButton.textContent = "Revoke session grants";
  }, 1500);
});

pauseButton?.addEventListener("click", async () => {
  await browser.runtime.sendMessage({
    type: "set-paused",
    paused: !currentStatus?.paused,
  });
  await refresh();
});

for (const button of siteRuleButtons) {
  button.addEventListener("click", async () => {
    const host = currentTabStatus?.host;
    if (!host) return;
    await browser.runtime.sendMessage({
      type: "set-site-rule",
      host,
      rule: button.dataset.siteRule,
      tabId: currentTabStatus.tabId,
    });
    await refreshTabStatus();
  });
}

revokeTabButton?.addEventListener("click", async () => {
  const tabId = currentTabStatus?.tabId;
  if (!Number.isInteger(tabId)) return;
  await browser.runtime.sendMessage({ type: "revoke-tab-grant", tabId });
  await refreshTabStatus();
});

focusBackgroundButton?.addEventListener("click", async () => {
  await browser.runtime.sendMessage({
    type: "background-window",
    action: "focus",
  });
  await refreshTabStatus();
});

closeBackgroundButton?.addEventListener("click", async () => {
  await browser.runtime.sendMessage({
    type: "background-window",
    action: "close",
  });
  await refreshTabStatus();
});

closeManagedButton?.addEventListener("click", async () => {
  await browser.runtime.sendMessage({
    type: "background-window",
    action: "close-managed",
  });
  await Promise.all([refreshTabStatus(), refreshAudit()]);
});

copyAuditButton?.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(
      formatAuditLog() || "No actions yet.",
    );
    copyAuditButton.textContent = "Copied";
  } catch {
    copyAuditButton.textContent = "Copy failed";
  }
  setTimeout(() => {
    copyAuditButton.textContent = "Copy";
  }, 1500);
});

clearAuditButton?.addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "clear-audit" });
  await refreshAudit();
});

browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "status") render(message.status);
});

void refresh();
