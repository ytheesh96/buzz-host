// Side panel: settings, agent picker, thread view and composer. All host
// traffic goes through the service worker (background.js); the thread is
// rendered from chrome.storage.local, which the worker keeps up to date.

import { clipText, checkHostUrl, checkToken, isTerminal, MAX_PAGE_CHARS } from "./lib/brief.js";

const $ = (id) => document.getElementById(id);
const els = {
  agent: $("agent"),
  status: $("status"),
  settings: $("settings"),
  settingsToggle: $("settingsToggle"),
  url: $("url"),
  token: $("token"),
  defaultAgent: $("defaultAgent"),
  save: $("save"),
  settingsMsg: $("settingsMsg"),
  origin: $("origin"),
  thread: $("thread"),
  attachment: $("attachment"),
  attachmentLabel: $("attachmentLabel"),
  detach: $("detach"),
  input: $("input"),
  attach: $("attach"),
  clear: $("clear"),
  send: $("send"),
  error: $("error"),
};

let agents = [];
let attached = null; // page snapshot for the next message
let config = {};

async function worker(type, params = {}) {
  const res = await chrome.runtime.sendMessage({ type, ...params });
  if (!res?.ok) throw new Error(res?.error || "The extension's service worker did not answer");
  return res.result;
}

function showError(message) {
  els.error.textContent = message || "";
  els.error.hidden = !message;
}

function setStatus(state) {
  els.status.className = `dot${state?.connected ? " on" : state?.error ? " err" : ""}`;
  els.status.title = state?.connected
    ? `Connected${state.label ? ` (${state.label})` : ""}`
    : state?.error || "Not connected";
}

function currentAgent() {
  return agents.find((a) => a.pubkey === els.agent.value) ?? null;
}

// ---------- settings ----------

async function loadConfig() {
  config = (await chrome.storage.local.get("config")).config ?? {};
  els.url.value = config.url ?? "";
  els.token.value = config.token ?? "";
  els.origin.textContent = `chrome-extension://${chrome.runtime.id}`;
}

async function saveSettings() {
  els.settingsMsg.textContent = "";
  try {
    const next = {
      ...config,
      url: checkHostUrl(els.url.value),
      token: checkToken(els.token.value),
      defaultAgent: els.defaultAgent.value || "",
    };
    await chrome.storage.local.set({ config: next });
    config = next;
    els.settingsMsg.textContent = "Saved. Connecting…";
    await refreshAgents();
    els.settingsMsg.textContent = "Connected.";
    els.settings.hidden = true;
  } catch (error) {
    els.settingsMsg.textContent = error.message;
  }
}

// ---------- agents ----------

function fillAgentSelect(select, list, selected, { blank } = {}) {
  select.replaceChildren();
  if (blank) select.append(new Option(blank, ""));
  for (const a of list) {
    const label = a.orchestrate ? a.name : `${a.name} (turn on Orchestrator)`;
    const opt = new Option(label, a.pubkey);
    opt.disabled = !a.orchestrate;
    select.append(opt);
  }
  if (selected && list.some((a) => a.pubkey === selected)) select.value = selected;
}

async function refreshAgents() {
  ({ agents } = await worker("connect"));
  agents.sort((a, b) => Number(b.orchestrate) - Number(a.orchestrate) || a.name.localeCompare(b.name));
  const preferred = config.defaultAgent || config.lastAgent || agents.find((a) => a.orchestrate)?.pubkey;
  fillAgentSelect(els.agent, agents, preferred);
  if (!els.agent.value || currentAgent()?.orchestrate === false) {
    const first = agents.find((a) => a.orchestrate);
    if (first) els.agent.value = first.pubkey;
  }
  fillAgentSelect(els.defaultAgent, agents, config.defaultAgent, { blank: "(last used)" });
  if (!agents.some((a) => a.orchestrate)) {
    showError("No agent on this host has Orchestrator turned on. Turn it on in the agent's Settings in Buzz, then reopen this panel.");
  } else {
    showError("");
  }
  await renderThread();
}

// ---------- page context ----------

/** Runs in the page: the selection if there is one, else the main readable text. */
function extractFromPage(maxChars) {
  const selection = String(window.getSelection?.() ?? "").trim();
  if (selection) return { kind: "selection", text: selection.slice(0, maxChars) };
  const root = document.querySelector("article, main, [role='main']") || document.body;
  return { kind: "page", text: String(root?.innerText ?? "").slice(0, maxChars) };
}

async function captureTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) throw new Error("No active tab");
  const run = () =>
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractFromPage,
      args: [MAX_PAGE_CHARS * 2],
    });
  let results;
  try {
    results = await run();
  } catch (first) {
    // activeTab only covers the tab the toolbar button was clicked on. For
    // other tabs, ask once for read access to pages (optional permission).
    const granted = await chrome.permissions.request({ origins: ["<all_urls>"] }).catch(() => false);
    if (!granted) throw new Error(`Can't read this tab (${first.message}).`);
    results = await run();
  }
  const [{ result } = {}] = results ?? [];
  // Read url/title after the script ran: that's when access to the tab exists.
  const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
  const clipped = clipText(result?.text ?? "", MAX_PAGE_CHARS);
  return {
    url: fresh.url ?? "",
    title: fresh.title ?? "",
    kind: result?.kind === "selection" ? "selection" : "page",
    ...clipped,
  };
}

function renderAttachment() {
  els.attachment.hidden = !attached;
  if (!attached) return;
  const what = attached.kind === "selection" ? "Selection" : "Page";
  const size = attached.truncated ? `${MAX_PAGE_CHARS.toLocaleString()} of ${attached.length.toLocaleString()} chars` : `${attached.length.toLocaleString()} chars`;
  els.attachmentLabel.textContent = `📄 ${what}: ${attached.title || attached.url} (${size})`;
  els.attachmentLabel.title = attached.url;
}

// ---------- thread ----------

function fmtElapsed(ms) {
  const s = Math.round((ms || 0) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

const STATUS_TEXT = {
  queued: "Queued…",
  starting: "Starting…",
  running: "Working…",
  completed: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  timed_out: "Timed out",
  interrupted: "Interrupted (host restarted)",
  unknown: "Status unknown",
};

function renderMessage(m, pubkey) {
  const div = document.createElement("div");
  div.className = `msg ${m.role}${m.status ? ` ${m.status}` : ""}`;
  if (m.page) {
    const page = document.createElement("div");
    page.className = "page";
    page.textContent = `📄 ${m.page.kind === "selection" ? "Selection from" : "Page"}: ${m.page.title || m.page.url}`;
    page.title = m.page.url || "";
    div.append(page);
  }
  const body = document.createElement("div");
  body.className = "body";
  if (m.role === "user") body.textContent = m.text;
  else if (m.text) body.textContent = m.text;
  else if (m.error) body.textContent = m.error;
  else body.textContent = m.step ? `${STATUS_TEXT[m.status] ?? m.status} ${m.step}` : STATUS_TEXT[m.status] ?? m.status ?? "";
  div.append(body);

  if (m.role === "agent") {
    const meta = document.createElement("div");
    meta.className = "meta";
    const parts = [STATUS_TEXT[m.status] ?? m.status, m.worker, m.elapsedMs ? fmtElapsed(m.elapsedMs) : ""].filter(Boolean);
    meta.append(parts.join(" · "));
    if (m.text && m.error) {
      const err = document.createElement("span");
      err.className = "error";
      err.textContent = m.error;
      meta.append(err);
    }
    if (m.link?.startsWith("buzz://")) {
      const a = document.createElement("a");
      a.href = m.link;
      a.textContent = "Open in Buzz";
      a.title = "The worker's Solo chat: watch it live, steer or stop it";
      meta.append(a);
    }
    if (m.taskId && !isTerminal(m.status) && m.status !== "unknown") {
      const stop = document.createElement("button");
      stop.className = "link";
      stop.textContent = "Cancel";
      stop.onclick = () => worker("cancel", { pubkey, taskId: m.taskId }).catch((e) => showError(e.message));
      meta.append(stop);
    }
    if (m.status === "unknown" && m.taskId) {
      const retry = document.createElement("button");
      retry.className = "link";
      retry.textContent = "Check again";
      retry.onclick = () => worker("resume").catch((e) => showError(e.message));
      meta.append(retry);
    }
    div.append(meta);
  }
  return div;
}

async function renderThread() {
  const pubkey = els.agent.value;
  if (!pubkey) {
    els.thread.replaceChildren(Object.assign(document.createElement("p"), { className: "empty", textContent: "Open ⚙ Settings to connect to your host." }));
    return;
  }
  const key = `thread:${pubkey}`;
  const thread = (await chrome.storage.local.get(key))[key] ?? [];
  const atBottom = els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight < 40;
  if (!thread.length) {
    const name = currentAgent()?.name ?? "this agent";
    els.thread.replaceChildren(Object.assign(document.createElement("p"), { className: "empty", textContent: `Ask ${name} anything. 📎 attaches this tab.` }));
    return;
  }
  els.thread.replaceChildren(...thread.map((m) => renderMessage(m, pubkey)));
  if (atBottom) els.thread.scrollTop = els.thread.scrollHeight;
}

// ---------- composer ----------

async function sendMessage() {
  const pubkey = els.agent.value;
  const text = els.input.value.trim();
  if (!text) return;
  if (!pubkey || currentAgent()?.orchestrate === false) return showError("Pick an agent with Orchestrator on.");
  showError("");
  els.send.disabled = true;
  try {
    await worker("send", { pubkey, text, page: attached });
    els.input.value = "";
    attached = null;
    renderAttachment();
    els.thread.scrollTop = els.thread.scrollHeight;
  } catch (error) {
    showError(error.message);
  } finally {
    els.send.disabled = false;
  }
}

// ---------- wiring ----------

els.settingsToggle.onclick = () => {
  els.settings.hidden = !els.settings.hidden;
};
els.save.onclick = saveSettings;
els.agent.onchange = async () => {
  config = { ...config, lastAgent: els.agent.value };
  await chrome.storage.local.set({ config });
  await renderThread();
};
els.attach.onclick = async () => {
  showError("");
  els.attach.disabled = true;
  try {
    attached = await captureTab();
    if (!attached.text && !attached.url) throw new Error("Nothing readable on this tab");
    renderAttachment();
  } catch (error) {
    showError(error.message);
  } finally {
    els.attach.disabled = false;
  }
};
els.detach.onclick = () => {
  attached = null;
  renderAttachment();
};
els.clear.onclick = async () => {
  if (els.agent.value && confirm("Clear this agent's side-panel history? (Worker chats in Buzz stay.)")) {
    await worker("clear", { pubkey: els.agent.value });
  }
};
els.send.onclick = sendMessage;
els.input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendMessage();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[`thread:${els.agent.value}`]) renderThread();
  if (area === "session" && changes.connection) setStatus(changes.connection.newValue);
});

(async () => {
  await loadConfig();
  setStatus((await chrome.storage.session.get("connection")).connection);
  if (!config.url || !config.token) {
    els.settings.hidden = false;
    await renderThread();
    return;
  }
  try {
    await refreshAgents();
    await worker("resume");
  } catch (error) {
    showError(error.message);
    els.settings.hidden = false;
  }
})();
