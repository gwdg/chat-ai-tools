const form = document.getElementById("form");
const relayUrlInput = document.getElementById("relayUrl");
const tokenInput = document.getElementById("extensionToken");
const statusElement = document.getElementById("status");
const disconnectButton = document.getElementById("disconnect");
const strictConsentInput = document.getElementById("strictConsent");
const backgroundWindowDefaultInput = document.getElementById(
  "backgroundWindowDefault",
);
const autoCloseManagedTabsInput = document.getElementById(
  "autoCloseManagedTabs",
);

function modeSuffix(status) {
  const parts = [];
  if (status.modes?.observe) parts.push("observer mode");
  if (status.modes?.suppressConsent) parts.push("new-tab consent off");
  return parts.length ? ` (${parts.join(", ")})` : "";
}

function renderStatus(status) {
  if (!status) {
    statusElement.textContent = "Unknown";
    return;
  }
  if (status.connection === "connected") {
    statusElement.textContent = `Connected to ${status.relayUrl || "the relay"}${modeSuffix(status)}`;
  } else if (status.connection === "connecting") {
    statusElement.textContent = `Connecting to ${status.relayUrl || "the relay"}…`;
  } else if (status.connection === "disabled") {
    statusElement.textContent = "Relay disconnected (optional). Direct Chat AI access still works on allowed pages.";
  } else if (status.connection === "error") {
    statusElement.textContent = `Error: ${status.error || "connection failed"}`;
  } else {
    statusElement.textContent = "Relay disconnected (optional)";
  }
  if (status.paused) statusElement.textContent += " · control paused";
}

async function refreshStatus() {
  const response = await browser.runtime.sendMessage({ type: "status" });
  renderStatus(response?.status);
}

async function load() {
  const stored = await browser.storage.local.get([
    "relayUrl",
    "extensionToken",
    "strictConsent",
    "backgroundWindowDefault",
    "autoCloseManagedTabs",
  ]);
  relayUrlInput.value = stored.relayUrl || "ws://127.0.0.1:8766/extension";
  tokenInput.value = stored.extensionToken || "";
  if (strictConsentInput) strictConsentInput.checked = stored.strictConsent === true;
  if (backgroundWindowDefaultInput) {
    backgroundWindowDefaultInput.checked =
      stored.backgroundWindowDefault !== false;
  }
  if (autoCloseManagedTabsInput) {
    autoCloseManagedTabsInput.checked =
      stored.autoCloseManagedTabs === true;
  }
  await refreshStatus();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const relayUrl = relayUrlInput.value.trim();
  if (!/^wss?:\/\//i.test(relayUrl)) {
    statusElement.textContent = "Use a ws:// or wss:// URL.";
    return;
  }
  await browser.storage.local.set({
    relayUrl,
    extensionToken: tokenInput.value.trim(),
    strictConsent: strictConsentInput?.checked === true,
    backgroundWindowDefault: backgroundWindowDefaultInput?.checked !== false,
    autoCloseManagedTabs: autoCloseManagedTabsInput?.checked === true,
    enabled: true,
  });
  await browser.runtime.sendMessage({ type: "reconnect" });
  statusElement.textContent = "Saved. Connecting…";
  setTimeout(refreshStatus, 500);
});

strictConsentInput?.addEventListener("change", async () => {
  await browser.storage.local.set({
    strictConsent: strictConsentInput.checked === true,
  });
});

backgroundWindowDefaultInput?.addEventListener("change", async () => {
  await browser.storage.local.set({
    backgroundWindowDefault: backgroundWindowDefaultInput.checked,
  });
});

autoCloseManagedTabsInput?.addEventListener("change", async () => {
  await browser.storage.local.set({
    autoCloseManagedTabs: autoCloseManagedTabsInput.checked,
  });
});

disconnectButton.addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "disconnect" });
  setTimeout(refreshStatus, 200);
});

browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "status") renderStatus(message.status);
});

void load();
