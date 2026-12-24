const statusElement = document.getElementById("status");
const detailElement = document.getElementById("detail");
const toggleButton = document.getElementById("toggle");
const settingsButton = document.getElementById("settings");
const revokeButton = document.getElementById("revoke");
const directElement = document.getElementById("direct");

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
      return new URL(pattern.replace(/\/\*$/, "/")).host;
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

function render(status) {
  currentStatus = status;
  statusElement.className = "status";
  if (!status) {
    statusElement.textContent = "Unknown status";
    detailElement.textContent = "";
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
}

async function refresh() {
  const response = await browser.runtime.sendMessage({ type: "status" });
  render(response?.status);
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
  setTimeout(() => {
    revokeButton.textContent = "Revoke session grants";
  }, 1500);
});

browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "status") render(message.status);
});

void refresh();
