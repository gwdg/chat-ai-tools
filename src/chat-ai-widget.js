// <chat-ai-widget> — a small, dependency-free chat widget for Chat AI / SAIA.
//
// Usage:
//   <chat-ai-widget></chat-ai-widget>
//   <script type="module" src="/src/chat-ai-widget.js"></script>
//   <script type="module">
//     const widget = document.querySelector("chat-ai-widget");
//     await customElements.whenDefined("chat-ai-widget");
//     widget.configure({
//       endpoint: "http://127.0.0.1:8081",
//       model: "qwen3-30b-a3b-instruct-2507",
//       systemPrompt: "You are a helpful assistant.",
//     });
//   </script>

import { ChatAIClient } from "./chat-ai-client.js";
import {
  clampDockHeight,
  DOCK_MIN_HEIGHT,
  resolveWidgetLayout,
} from "./chat-ai-widget-layout.js";
import { renderMarkdown } from "./chat-ai-widget-markdown.js";

const DEFAULTS = {
  endpoint: "http://127.0.0.1:8081",
  model: "",
  systemPrompt: "",
  aiDisclosure:
    "You are chatting with an AI assistant. Responses are generated automatically and may be inaccurate.",
  aiIconAlt: "AI-generated content",
  privacyLinkLabel: "Data privacy",
  privacyDetails:
    "This chatbot sends the messages you enter to the configured AI endpoint for processing. The conversation is kept only in this page's memory and is not stored by this widget.\n\nDo not enter personal, confidential, or sensitive information. The operator of this page and the AI provider may process the messages according to their own policies.",
  temperature: 0.5,
  topP: 0.8,
  maxTokens: 1024,
  token: "",
  serviceName: "",
  title: "SAIA Assistant",
  welcome: "Hello! How can I help you today?",
  placeholder: "Type your message…",
  height: "32rem",
  popup: false,
  // Keep the panel in the page layout at the bottom instead of floating it.
  // Takes precedence over popup when both are true.
  dock: false,
  // Dock-only chrome. Both can be disabled per widget.
  dockCollapsible: true,
  dockResizable: true,
};

const ATTRIBUTE_KEYS = {
  endpoint: "endpoint",
  model: "model",
  "system-prompt": "systemPrompt",
  "ai-disclosure": "aiDisclosure",
  "ai-icon-alt": "aiIconAlt",
  "privacy-link-label": "privacyLinkLabel",
  "privacy-details": "privacyDetails",
  token: "token",
  "service-name": "serviceName",
  title: "title",
  welcome: "welcome",
  placeholder: "placeholder",
  height: "height",
};

const STYLES = `
  :host {
    --chat-accent: #b4388d;
    --chat-accent-contrast: #ffffff;
    --chat-bg: #ffffff;
    --chat-surface: #f7f5f9;
    --chat-border: #e3dce8;
    --chat-text: #241c2b;
    --chat-muted: #6b6072;
    --chat-user: #f1e6ef;
    --chat-assistant: #f5f3f7;
    display: block;
    color: var(--chat-text);
    font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }

  @media (prefers-color-scheme: dark) {
    :host {
      --chat-accent: #d75aa8;
      --chat-bg: #1b1620;
      --chat-surface: #251e2b;
      --chat-border: #3a3042;
      --chat-text: #f2edf5;
      --chat-muted: #b5a9bd;
      --chat-user: #3a2635;
      --chat-assistant: #2a2230;
    }
  }

  .widget {
    display: flex;
    flex-direction: column;
    height: var(--chat-height, 32rem);
    overflow: hidden;
    border: 1px solid var(--chat-border);
    border-radius: 16px;
    background: var(--chat-bg);
    box-shadow: 0 10px 30px rgb(36 28 43 / 10%);
  }

  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    border-bottom: 1px solid var(--chat-border);
    background: var(--chat-surface);
  }

  .header-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }

  .title {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 650;
  }

  .header .reset {
    border: 1px solid var(--chat-border);
    border-radius: 999px;
    background: transparent;
    color: var(--chat-muted);
    cursor: pointer;
    font: inherit;
    font-size: 0.78rem;
    padding: 0.25rem 0.65rem;
  }

  .header .reset:hover {
    color: var(--chat-text);
    border-color: var(--chat-accent);
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .dock-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.75rem;
    height: 1.75rem;
    padding: 0;
    border: 1px solid var(--chat-border);
    border-radius: 999px;
    background: transparent;
    color: var(--chat-muted);
    cursor: pointer;
  }

  .dock-toggle:hover {
    color: var(--chat-text);
    border-color: var(--chat-accent);
  }

  .dock-toggle:focus-visible {
    outline: 2px solid var(--chat-accent);
    outline-offset: 1px;
  }

  .dock-toggle svg {
    width: 1rem;
    height: 1rem;
  }

  .dock-toggle[hidden] {
    display: none;
  }

  .dock-toggle-expand,
  .shell.dock.collapsed .dock-toggle-collapse {
    display: none;
  }

  .shell.dock.collapsed .dock-toggle-expand {
    display: block;
  }

  .messages {
    flex: 1;
    margin: 0;
    padding: 1rem;
    overflow-y: auto;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .notice {
    margin: 0;
    padding: 0.6rem 1rem;
    border-bottom: 1px solid var(--chat-border);
    background: color-mix(in oklab, var(--chat-surface) 82%, transparent);
    color: var(--chat-muted);
    font-size: 0.76rem;
    line-height: 1.4;
  }

  .notice p {
    margin: 0;
  }

  .privacy-link {
    flex: none;
    padding: 0;
    border: 0;
    background: none;
    color: var(--chat-accent);
    cursor: pointer;
    font: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .privacy-link:hover {
    color: var(--chat-text);
  }

  .ai-icon {
    display: block;
    flex: none;
    width: auto;
    height: 1.75rem;
  }

  .ai-icon-dark {
    display: none;
  }

  @media (prefers-color-scheme: dark) {
    .ai-icon-light {
      display: none;
    }

    .ai-icon-dark {
      display: block;
    }
  }

  .privacy-dialog {
    max-width: min(34rem, calc(100vw - 2rem));
    padding: 1.25rem;
    border: 1px solid var(--chat-border);
    border-radius: 16px;
    background: var(--chat-bg);
    color: var(--chat-text);
    box-shadow: 0 20px 60px rgb(0 0 0 / 25%);
  }

  .privacy-dialog::backdrop {
    background: rgb(0 0 0 / 45%);
  }

  .privacy-dialog-title {
    margin: 0 0 0.75rem;
    font-size: 1.05rem;
  }

  .privacy-dialog-body {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    font-size: 0.9rem;
    line-height: 1.5;
  }

  .privacy-dialog-body p {
    margin: 0;
  }

  .privacy-dialog-actions {
    display: flex;
    justify-content: flex-end;
    margin-top: 1rem;
  }

  .privacy-close {
    border: 0;
    border-radius: 10px;
    background: var(--chat-accent);
    color: var(--chat-accent-contrast);
    cursor: pointer;
    font: inherit;
    font-weight: 600;
    padding: 0.5rem 0.9rem;
  }

  .welcome {
    padding: 0.65rem 0.8rem;
    border-radius: 12px;
    background: var(--chat-assistant);
    color: var(--chat-muted);
    font-size: 0.9rem;
  }

  .message {
    display: flex;
    max-width: 100%;
  }

  .message.user {
    justify-content: flex-end;
  }

  .bubble {
    max-width: min(85%, 42rem);
    padding: 0.6rem 0.8rem;
    border-radius: 14px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .message.user .bubble {
    background: var(--chat-user);
    border-bottom-right-radius: 4px;
  }

  .message.assistant .bubble {
    background: var(--chat-assistant);
    border-bottom-left-radius: 4px;
  }

  .bubble.markdown {
    white-space: normal;
  }

  .bubble.markdown p {
    margin: 0 0 0.5rem;
  }

  .bubble.markdown p:last-child,
  .bubble.markdown ul:last-child,
  .bubble.markdown ol:last-child,
  .bubble.markdown pre:last-child,
  .bubble.markdown blockquote:last-child {
    margin-bottom: 0;
  }

  .bubble.markdown .md-heading {
    margin: 0.6rem 0 0.3rem;
    font-weight: 700;
  }

  .bubble.markdown .md-heading:first-child {
    margin-top: 0;
  }

  .bubble.markdown .md-heading-1 {
    font-size: 1.05rem;
  }

  .bubble.markdown .md-heading-2 {
    font-size: 1rem;
  }

  .bubble.markdown .md-heading-3 {
    font-size: 0.95rem;
  }

  .bubble.markdown ul,
  .bubble.markdown ol {
    margin: 0 0 0.5rem;
    padding-left: 1.25rem;
  }

  .bubble.markdown li {
    margin: 0.15rem 0;
  }

  .bubble.markdown code {
    padding: 0.1rem 0.3rem;
    border-radius: 5px;
    background: var(--chat-surface);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.88em;
  }

  .bubble.markdown pre {
    margin: 0.45rem 0;
    padding: 0.6rem 0.7rem;
    border: 1px solid var(--chat-border);
    border-radius: 8px;
    background: var(--chat-surface);
    overflow-x: auto;
  }

  .bubble.markdown pre code {
    padding: 0;
    background: none;
    font-size: 0.85em;
  }

  .bubble.markdown blockquote {
    margin: 0.45rem 0;
    padding-left: 0.65rem;
    border-left: 3px solid var(--chat-border);
    color: var(--chat-muted);
  }

  .bubble.markdown hr {
    margin: 0.6rem 0;
    border: 0;
    border-top: 1px solid var(--chat-border);
  }

  .bubble.markdown a {
    color: var(--chat-accent);
    text-decoration: underline;
  }

  .composer {
    display: flex;
    align-items: flex-end;
    gap: 0.5rem;
    padding: 0.75rem;
    border-top: 1px solid var(--chat-border);
    background: var(--chat-surface);
  }

  textarea {
    flex: 1;
    min-height: 2.5rem;
    max-height: 7.5rem;
    resize: none;
    border: 1px solid var(--chat-border);
    border-radius: 12px;
    background: var(--chat-bg);
    color: var(--chat-text);
    font: inherit;
    padding: 0.55rem 0.7rem;
  }

  textarea:focus {
    outline: 2px solid color-mix(in oklab, var(--chat-accent) 55%, transparent);
    outline-offset: 1px;
  }

  .send,
  .stop {
    border: 0;
    border-radius: 12px;
    cursor: pointer;
    font: inherit;
    font-weight: 600;
    padding: 0.55rem 0.9rem;
  }

  .send {
    background: var(--chat-accent);
    color: var(--chat-accent-contrast);
  }

  .send:disabled {
    cursor: wait;
    opacity: 0.6;
  }

  .stop {
    background: var(--chat-border);
    color: var(--chat-text);
  }

  .status {
    min-height: 1.25rem;
    margin: 0;
    padding: 0 1rem 0.5rem;
    color: var(--chat-muted);
    font-size: 0.78rem;
  }

  .shell {
    display: block;
  }

  .launcher {
    display: none;
    align-items: center;
    justify-content: center;
    width: 3.5rem;
    height: 3.5rem;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: var(--chat-accent);
    color: var(--chat-accent-contrast);
    box-shadow: 0 10px 30px rgb(0 0 0 / 25%);
    cursor: pointer;
    z-index: 10001;
  }

  .shell.popup .launcher {
    position: fixed;
    right: 1rem;
    bottom: 1rem;
    display: inline-flex;
  }

  .launcher:focus-visible {
    outline: 3px solid var(--chat-bg);
    outline-offset: 2px;
    box-shadow: 0 0 0 5px var(--chat-accent);
  }

  .launcher svg {
    width: 1.75rem;
    height: 1.75rem;
  }

  .launcher-close {
    display: none;
  }

  .launcher[data-open="true"] .launcher-open {
    display: none;
  }

  .launcher[data-open="true"] .launcher-close {
    display: block;
  }

  .shell.popup .widget {
    position: fixed;
    right: 1rem;
    bottom: 5rem;
    width: min(24rem, calc(100vw - 2rem));
    height: min(var(--chat-height, 32rem), calc(100vh - 7rem));
    z-index: 10000;
    box-shadow: 0 20px 60px rgb(0 0 0 / 25%);
  }

  .shell.popup .widget[hidden] {
    display: none;
  }

  .shell.dock {
    width: 100%;
  }

  .shell.dock .widget {
    position: relative;
    width: 100%;
    /* Stay inside the viewport while remaining part of the page layout. The
       page example reserves this space with a flex column, so the dock never
       covers the content. The resize handle can grow it up to 90% of the
       viewport; the example's main area simply gets less room. */
    max-height: 85vh;
    border-right: 0;
    border-bottom: 0;
    border-left: 0;
    border-radius: 0;
    box-shadow: none;
  }

  .shell.dock.collapsed .widget {
    height: auto;
    max-height: none;
  }

  .shell.dock.collapsed .welcome,
  .shell.dock.collapsed .messages,
  .shell.dock.collapsed .composer,
  .shell.dock.collapsed .status {
    display: none;
  }

  .shell.dock .launcher {
    display: none;
  }

  .dock-resize {
    display: none;
  }

  .shell.dock .dock-resize:not([hidden]) {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    z-index: 2;
    display: block;
    height: 12px;
    cursor: ns-resize;
    touch-action: none;
  }

  .shell.dock .dock-resize::after {
    content: "";
    position: absolute;
    top: 4px;
    left: 50%;
    width: 3rem;
    height: 4px;
    border-radius: 999px;
    background: var(--chat-border);
    transform: translateX(-50%);
  }

  .shell.dock .dock-resize:hover::after,
  .shell.dock .dock-resize:focus-visible::after {
    background: var(--chat-accent);
  }

  .shell.dock .dock-resize:focus-visible {
    outline: none;
  }

  .shell.dock.collapsed .dock-resize {
    display: none;
  }

  @media (max-width: 40rem) {
    .shell.dock .widget {
      max-height: 100dvh;
    }

    .shell.dock .header {
      padding: 0.6rem 0.75rem;
    }

    .shell.dock .composer {
      padding-bottom: calc(0.75rem + env(safe-area-inset-bottom, 0px));
    }
  }

`;

const TEMPLATE = `
  <div class="shell">
    <section class="widget" id="chat-widget-panel">
      <div
        class="dock-resize"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize chat panel"
        tabindex="0"
        hidden
      ></div>
      <header class="header">
        <div class="header-title">
          <h2 class="title">SAIA Assistant</h2>
          <img class="ai-icon ai-icon-light" alt="" />
          <img class="ai-icon ai-icon-dark" alt="" />
          <button
            type="button"
            class="privacy-link"
            aria-haspopup="dialog"
            aria-controls="privacy-dialog"
          ></button>
        </div>
        <div class="header-actions">
          <button
            type="button"
            class="dock-toggle"
            aria-controls="chat-widget-panel"
            aria-expanded="true"
            hidden
          >
            <svg class="dock-toggle-collapse" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path
                d="M6 9l6 6 6-6"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <svg class="dock-toggle-expand" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path
                d="M6 15l6-6 6 6"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
          <button type="button" class="reset" title="Start a new conversation">New chat</button>
        </div>
      </header>
      <aside class="notice" role="note">
        <p class="notice-ai"></p>
      </aside>
      <div class="welcome"></div>
      <ol class="messages" aria-live="polite"></ol>
      <form class="composer">
        <textarea rows="1" aria-label="Message"></textarea>
        <button type="submit" class="send">Send</button>
        <button type="button" class="stop" hidden>Stop</button>
      </form>
      <p class="status" role="status"></p>
      <dialog
        class="privacy-dialog"
        id="privacy-dialog"
        aria-labelledby="privacy-dialog-title"
      >
        <h3 class="privacy-dialog-title" id="privacy-dialog-title"></h3>
        <div class="privacy-dialog-body"></div>
        <div class="privacy-dialog-actions">
          <button type="button" class="privacy-close">Close</button>
        </div>
      </dialog>
    </section>
    <button
      type="button"
      class="launcher"
      aria-label="Open chat"
      aria-expanded="false"
      aria-controls="chat-widget-panel"
      title="Open chat"
    >
      <svg class="launcher-open" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path
          d="M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"
          fill="currentColor"
        />
      </svg>
      <svg class="launcher-close" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path
          d="M6 9l6 6 6-6"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </button>
  </div>
`;

export class ChatAIWidget extends HTMLElement {
  static get observedAttributes() {
    return [
      ...Object.keys(ATTRIBUTE_KEYS),
      "popup",
      "dock",
      "dock-collapsible",
      "dock-resizable",
    ];
  }

  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = { ...DEFAULTS };
    this._messages = [];
    this._controller = null;
    this._streaming = false;
    this._popupOpen = false;
    this._generation = 0;
    //: Dock-only UI state. Height persists per element id in sessionStorage;
    //: without an id, the dock keeps its configured height for this page load.
    this._dockHeightPx = null;
    this._dockCollapsed = false;
    this._dockStateLoaded = false;
    this._dockResizeState = null;
    this._build();
  }

  connectedCallback() {
    this._applyAttributes();
    this._reset();
  }

  disconnectedCallback() {
    this._abort();
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (oldValue === newValue || !this.isConnected) return;
    if (name === "popup" && newValue === null) this._config.popup = false;
    if (name === "dock" && newValue === null) this._config.dock = false;
    if (name === "dock-collapsible" && newValue === null) {
      this._config.dockCollapsible = DEFAULTS.dockCollapsible;
    }
    if (name === "dock-resizable" && newValue === null) {
      this._config.dockResizable = DEFAULTS.dockResizable;
    }
    this._applyAttributes();
    this._reset();
  }

  /**
   * Merge configuration and start a fresh conversation.
   * Call after customElements.whenDefined("chat-ai-widget").
   */
  configure(config = {}) {
    this._config = { ...this._config, ...config };
    this._reset();
    return this;
  }

  /** Clear the conversation without changing the configuration. */
  reset() {
    this._reset();
  }

  /** Send a message programmatically. */
  send(text) {
    const value = String(text || "").trim();
    if (!value) return;
    this._el.input.value = value;
    return this._send();
  }

  _applyAttributes() {
    for (const [attribute, key] of Object.entries(ATTRIBUTE_KEYS)) {
      const value = this.getAttribute(attribute);
      if (value !== null) this._config[key] = value;
    }

    if (this.hasAttribute("popup")) {
      this._config.popup = this.getAttribute("popup") !== "false";
    }

    if (this.hasAttribute("dock")) {
      this._config.dock = this.getAttribute("dock") !== "false";
    }

    if (this.hasAttribute("dock-collapsible")) {
      this._config.dockCollapsible =
        this.getAttribute("dock-collapsible") !== "false";
    }

    if (this.hasAttribute("dock-resizable")) {
      this._config.dockResizable =
        this.getAttribute("dock-resizable") !== "false";
    }
  }

  _build() {
    const style = document.createElement("style");
    style.textContent = STYLES;

    const container = document.createElement("div");
    container.innerHTML = TEMPLATE;
    const shell = container.firstElementChild;
    const wrapper = shell.querySelector(".widget");
    const launcher = shell.querySelector(".launcher");

    this.shadowRoot.append(style, shell);

    this._el = {
      shell,
      widget: wrapper,
      launcher,
      title: wrapper.querySelector(".title"),
      noticeAi: wrapper.querySelector(".notice-ai"),
      privacyLink: wrapper.querySelector(".privacy-link"),
      privacyDialog: wrapper.querySelector(".privacy-dialog"),
      privacyDialogTitle: wrapper.querySelector(".privacy-dialog-title"),
      privacyDialogBody: wrapper.querySelector(".privacy-dialog-body"),
      privacyClose: wrapper.querySelector(".privacy-close"),
      aiIconLight: wrapper.querySelector(".ai-icon-light"),
      aiIconDark: wrapper.querySelector(".ai-icon-dark"),
      welcome: wrapper.querySelector(".welcome"),
      messages: wrapper.querySelector(".messages"),
      form: wrapper.querySelector(".composer"),
      input: wrapper.querySelector("textarea"),
      send: wrapper.querySelector(".send"),
      stop: wrapper.querySelector(".stop"),
      reset: wrapper.querySelector(".reset"),
      status: wrapper.querySelector(".status"),
      dockToggle: wrapper.querySelector(".dock-toggle"),
      dockResize: wrapper.querySelector(".dock-resize"),
    };

    this._dockMoveHandler = (event) => this._moveDockResize(event);
    this._dockEndHandler = () => this._endDockResize();

    const iconUrl = (file) =>
      new URL(`../assets/eu-ai-icons/${file}`, import.meta.url).href;
    this._el.aiIconLight.src = iconUrl("label-ai-generated-black.svg");
    this._el.aiIconDark.src = iconUrl("label-ai-generated-white.svg");

    this._el.privacyLink.addEventListener("click", () =>
      this._openPrivacyDialog(),
    );
    this._el.privacyClose.addEventListener("click", () =>
      this._closePrivacyDialog(),
    );
    this._el.privacyDialog.addEventListener("click", (event) => {
      if (event.target === this._el.privacyDialog) this._closePrivacyDialog();
    });
    this._el.launcher.addEventListener("click", () => this._togglePopup());

    this._el.form.addEventListener("submit", (event) => {
      event.preventDefault();
      this._send();
    });

    this._el.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        this._send();
      }
    });

    this._el.input.addEventListener("input", () => this._autosize());
    this._el.stop.addEventListener("click", () => this._abort());
    this._el.reset.addEventListener("click", () => this._reset());
    this._el.dockToggle.addEventListener("click", () =>
      this._toggleDockCollapsed(),
    );
    this._el.dockResize.addEventListener("pointerdown", (event) =>
      this._startDockResize(event),
    );
    this._el.dockResize.addEventListener("keydown", (event) =>
      this._onDockResizeKey(event),
    );
  }

  _reset() {
    this._generation += 1;
    this._closePrivacyDialog();
    this._abort();
    this._messages = [];
    this._setStreaming(false);

    this._el.title.textContent = this._config.title;
    const aiIconAlt = this._config.aiIconAlt || DEFAULTS.aiIconAlt;
    this._el.aiIconLight.alt = aiIconAlt;
    this._el.aiIconDark.alt = aiIconAlt;

    this._el.noticeAi.textContent =
      this._config.aiDisclosure || DEFAULTS.aiDisclosure;
    const privacyLabel =
      this._config.privacyLinkLabel || DEFAULTS.privacyLinkLabel;
    this._el.privacyLink.textContent = privacyLabel;
    this._el.privacyDialogTitle.textContent = privacyLabel;
    this._renderPrivacyDetails();
    this._el.welcome.textContent = this._config.welcome;
    this._el.welcome.hidden = !this._config.welcome;
    this._el.input.placeholder = this._config.placeholder;
    this._el.input.value = "";
    this._el.messages.replaceChildren();
    this._el.status.textContent = "";
    this._el.widget.style.setProperty(
      "--chat-height",
      this._dockHeightPx ? `${this._dockHeightPx}px` : this._config.height,
    );
    this._autosize();
    this._applyLayoutMode();
  }

  _applyLayoutMode() {
    const { dock, popup } = resolveWidgetLayout(this._config);
    this._el.shell.classList.toggle("dock", dock);
    this._el.shell.classList.toggle("popup", popup);
    if (!popup) this._popupOpen = false;

    this._el.launcher.hidden = !popup;
    this._el.widget.hidden = popup && !this._popupOpen;
    if (dock) {
      this._restoreDockState();
      this._applyDockChrome();
    } else {
      this._el.shell.classList.remove("collapsed");
      this._el.dockToggle.hidden = true;
      this._el.dockResize.hidden = true;
    }
    if (popup) this._updateLauncher();
  }

  _dockStorageKey(kind) {
    return this.id ? `chat-ai-widget:${this.id}:${kind}` : "";
  }

  _readDockStorage(kind) {
    const key = this._dockStorageKey(kind);
    if (!key) return null;
    try {
      return globalThis.sessionStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  _writeDockStorage(kind, value) {
    const key = this._dockStorageKey(kind);
    if (!key) return;
    try {
      if (value === null || value === "") {
        globalThis.sessionStorage?.removeItem(key);
      } else {
        globalThis.sessionStorage?.setItem(key, value);
      }
    } catch {
      // Private mode or a blocked storage partition: keep the in-memory state.
    }
  }

  _restoreDockState() {
    if (this._dockStateLoaded) return;
    this._dockStateLoaded = true;
    if (!this.id) return;

    const storedHeight = Number(this._readDockStorage("dock-height"));
    if (Number.isFinite(storedHeight) && storedHeight > 0) {
      this._dockHeightPx = clampDockHeight(
        storedHeight,
        typeof window === "undefined" ? 900 : window.innerHeight,
      );
    }
    this._dockCollapsed = this._readDockStorage("dock-collapsed") === "1";
  }

  _applyDockChrome() {
    const { dock } = resolveWidgetLayout(this._config);
    const collapsible = dock && this._config.dockCollapsible === true;
    const resizable = dock && this._config.dockResizable === true;
    const collapsed = dock && this._dockCollapsed;

    this._el.shell.classList.toggle("collapsed", collapsed);
    this._el.dockToggle.hidden = !collapsible;
    if (collapsible) {
      const label = this._dockCollapsed
        ? "Expand chat panel"
        : "Collapse chat panel";
      this._el.dockToggle.setAttribute(
        "aria-expanded",
        String(!this._dockCollapsed),
      );
      this._el.dockToggle.setAttribute("aria-label", label);
      this._el.dockToggle.title = label;
    }

    this._el.dockResize.hidden = !(resizable && !collapsed);
    if (this._dockHeightPx) {
      this._el.widget.style.setProperty(
        "--chat-height",
        `${this._dockHeightPx}px`,
      );
    }

    if (resizable && !collapsed) {
      const viewport =
        typeof window === "undefined" ? 900 : window.innerHeight;
      const current =
        this._dockHeightPx ||
        Math.round(this._el.widget.getBoundingClientRect().height) ||
        DOCK_MIN_HEIGHT;
      this._el.dockResize.setAttribute("aria-valuenow", String(current));
      this._el.dockResize.setAttribute("aria-valuemin", String(DOCK_MIN_HEIGHT));
      this._el.dockResize.setAttribute(
        "aria-valuemax",
        String(clampDockHeight(Number.MAX_SAFE_INTEGER, viewport)),
      );
    }
  }

  _setDockHeight(value, { persist = true } = {}) {
    const viewport = typeof window === "undefined" ? 900 : window.innerHeight;
    const height = clampDockHeight(value, viewport);
    this._dockHeightPx = height;
    this._el.widget.style.setProperty("--chat-height", `${height}px`);
    this._el.dockResize.setAttribute("aria-valuenow", String(height));
    if (persist) this._writeDockStorage("dock-height", String(height));
  }

  _toggleDockCollapsed() {
    const { dock } = resolveWidgetLayout(this._config);
    if (!dock || this._config.dockCollapsible !== true) return;

    this._dockCollapsed = !this._dockCollapsed;
    this._writeDockStorage(
      "dock-collapsed",
      this._dockCollapsed ? "1" : "0",
    );
    this._applyDockChrome();
    if (!this._dockCollapsed) this._el.input.focus();
  }

  _startDockResize(event) {
    const { dock } = resolveWidgetLayout(this._config);
    if (
      !dock ||
      this._config.dockResizable !== true ||
      this._dockCollapsed ||
      (event.button !== undefined && event.button !== 0)
    ) {
      return;
    }

    const rect = this._el.widget.getBoundingClientRect();
    this._dockResizeState = {
      startY: event.clientY,
      startHeight: rect.height,
    };
    this._el.dockResize.setPointerCapture?.(event.pointerId);
    globalThis.document?.addEventListener(
      "pointermove",
      this._dockMoveHandler,
    );
    globalThis.document?.addEventListener("pointerup", this._dockEndHandler);
    globalThis.document?.addEventListener(
      "pointercancel",
      this._dockEndHandler,
    );
    event.preventDefault();
  }

  _moveDockResize(event) {
    if (!this._dockResizeState) return;
    const delta = this._dockResizeState.startY - event.clientY;
    this._setDockHeight(this._dockResizeState.startHeight + delta);
  }

  _endDockResize() {
    if (!this._dockResizeState) return;
    this._dockResizeState = null;
    globalThis.document?.removeEventListener(
      "pointermove",
      this._dockMoveHandler,
    );
    globalThis.document?.removeEventListener("pointerup", this._dockEndHandler);
    globalThis.document?.removeEventListener(
      "pointercancel",
      this._dockEndHandler,
    );
    if (this._dockHeightPx) {
      this._writeDockStorage("dock-height", String(this._dockHeightPx));
    }
  }

  _onDockResizeKey(event) {
    const { dock } = resolveWidgetLayout(this._config);
    if (!dock || this._config.dockResizable !== true || this._dockCollapsed) {
      return;
    }

    const viewport = typeof window === "undefined" ? 900 : window.innerHeight;
    const step = event.shiftKey ? 64 : 24;
    const current =
      this._dockHeightPx ||
      Math.round(this._el.widget.getBoundingClientRect().height) ||
      DOCK_MIN_HEIGHT;

    if (event.key === "ArrowUp") {
      this._setDockHeight(current + step);
    } else if (event.key === "ArrowDown") {
      this._setDockHeight(current - step);
    } else if (event.key === "Home") {
      this._dockHeightPx = null;
      this._el.widget.style.setProperty("--chat-height", this._config.height);
      this._writeDockStorage("dock-height", "");
      this._applyDockChrome();
    } else if (event.key === "End") {
      this._setDockHeight(viewport);
    } else {
      return;
    }

    event.preventDefault();
  }

  _updateLauncher() {
    const { popup } = resolveWidgetLayout(this._config);
    if (!popup) return;

    const open = this._popupOpen;
    this._el.launcher.dataset.open = open ? "true" : "false";
    this._el.launcher.setAttribute("aria-expanded", String(open));

    const label = `${open ? "Minimize" : "Open"} ${this._config.title}`;
    this._el.launcher.setAttribute("aria-label", label);
    this._el.launcher.title = label;
  }

  _togglePopup() {
    const { popup } = resolveWidgetLayout(this._config);
    if (!popup) return;

    this._popupOpen = !this._popupOpen;
    if (!this._popupOpen) this._closePrivacyDialog();
    this._applyLayoutMode();

    if (this._popupOpen) this._el.input.focus();
  }

  _appendMessage(role, text) {
    const item = document.createElement("li");
    item.className = `message ${role}`;

    const bubble = document.createElement("div");
    const isAssistant = role === "assistant";
    bubble.className = isAssistant ? "bubble markdown" : "bubble";
    if (isAssistant) {
      renderMarkdown(bubble, text);
    } else {
      bubble.textContent = text;
    }

    item.append(bubble);
    this._el.messages.append(item);
    this._scroll();

    return { item, bubble };
  }

  _renderPrivacyDetails() {
    const details = String(
      this._config.privacyDetails || DEFAULTS.privacyDetails,
    );
    const paragraphs = details
      .split(/\n{2,}/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean);

    this._el.privacyDialogBody.replaceChildren(
      ...paragraphs.map((text) => {
        const paragraph = document.createElement("p");
        paragraph.textContent = text;
        return paragraph;
      }),
    );
  }

  _openPrivacyDialog() {
    const dialog = this._el.privacyDialog;
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
  }

  _closePrivacyDialog() {
    const dialog = this._el.privacyDialog;
    if (!dialog) return;
    if (typeof dialog.close === "function") {
      if (dialog.open) dialog.close();
    } else {
      dialog.removeAttribute("open");
    }
  }

  async _send() {
    const text = this._el.input.value.trim();
    if (!text || this._streaming) return;

    this._el.input.value = "";
    this._autosize();
    this._el.welcome.hidden = true;

    this._messages.push({ role: "user", content: text });
    this._appendMessage("user", text);

    const assistant = this._appendMessage("assistant", "");
    const controller = new AbortController();
    const generation = this._generation;
    this._controller = controller;
    this._setStreaming(true);
    this._el.status.textContent = "Thinking…";

    let received = "";
    let lastRenderAt = 0;
    const renderAssistant = (force = false) => {
      const now = Date.now();
      // Re-parsing the whole message on every token is wasteful. Render at most
      // every ~60 ms while streaming, then force a final render.
      if (!force && now - lastRenderAt < 60) return;
      lastRenderAt = now;
      renderMarkdown(assistant.bubble, received);
      this._scroll();
    };

    try {
      const client = new ChatAIClient({
        endpoint: this._config.endpoint,
        token: this._config.token,
        serviceName: this._config.serviceName,
      });

      const history = [
        ...(this._config.systemPrompt
          ? [{ role: "system", content: this._config.systemPrompt }]
          : []),
        ...this._messages,
      ];

      for await (const token of client.streamChat(history, {
        model: this._config.model,
        temperature: Number(this._config.temperature),
        topP: Number(this._config.topP),
        maxTokens: Number(this._config.maxTokens),
        signal: controller.signal,
      })) {
        received += token;
        renderAssistant();
      }

      if (generation !== this._generation) return;
      renderAssistant(true);
      if (!received) {
        assistant.bubble.textContent = "(No response.)";
        assistant.bubble.classList.remove("markdown");
      }
      this._messages.push({ role: "assistant", content: received });
      this._el.status.textContent = "";
    } catch (error) {
      if (generation !== this._generation) return;
      if (received) {
        renderAssistant(true);
        this._messages.push({ role: "assistant", content: received });
      } else {
        assistant.item.remove();
      }

      if (error?.name === "AbortError") {
        this._el.status.textContent = "Stopped.";
      } else {
        this._el.status.textContent = error?.message || String(error);
      }
    } finally {
      this._controller = null;
      this._setStreaming(false);
      const { popup } = resolveWidgetLayout(this._config);
      if (!popup || this._popupOpen) this._el.input.focus();
    }
  }

  _abort() {
    if (this._controller) {
      this._controller.abort();
      this._controller = null;
    }
    this._setStreaming(false);
  }

  _setStreaming(streaming) {
    this._streaming = streaming;
    this._el.send.disabled = streaming;
    this._el.input.disabled = streaming;
    this._el.stop.hidden = !streaming;
  }

  _autosize() {
    const input = this._el.input;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
  }

  _scroll() {
    this._el.messages.scrollTop = this._el.messages.scrollHeight;
  }
}

if (!customElements.get("chat-ai-widget")) {
  customElements.define("chat-ai-widget", ChatAIWidget);
}

export default ChatAIWidget;
