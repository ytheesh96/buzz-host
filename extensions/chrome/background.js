// Service worker: owns the WebSocket to buzz-host's token listener, sends each
// message as an orchestrator delegation, and polls the task until it ends.
// The side panel renders from chrome.storage.local, which this worker updates.
//
// Wire protocol (same as the Buzz app's Self-hosted Agents plugin):
//   -> { id, method, params }     <- { id, result } | { id, error }
// The first call on a socket is `auth { token }`; the token never goes in the URL.

import { buildContext, checkHostUrl, checkToken, isTerminal, summarizeTask, taskLabel } from "./lib/brief.js";

const RPC_TIMEOUT_MS = 30_000;
const POLL_MS = 2_000;
const TASK_TIMEOUT_MS = 30 * 60_000;
const MAX_THREAD = 60;

let socket = null;
let connecting = null;
let nextId = 1;
const pending = new Map();
const polling = new Set();

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getConfig() {
  const { config } = await chrome.storage.local.get("config");
  return config ?? {};
}

async function setConnection(state) {
  await chrome.storage.session.set({ connection: { ...state, at: Date.now() } });
}

function rawCall(sock, method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method}: no answer from the host after ${RPC_TIMEOUT_MS / 1000}s`));
    }, RPC_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    try {
      sock.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

function failPending(error) {
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.reject(error);
    pending.delete(id);
  }
}

function connect() {
  if (socket?.readyState === WebSocket.OPEN && !connecting) return Promise.resolve(socket);
  if (connecting) return connecting;
  connecting = (async () => {
    const config = await getConfig();
    if (!config.url || !config.token) throw new Error("Set the host URL and token in Settings first.");
    const url = checkHostUrl(config.url);
    const token = checkToken(config.token);
    const sock = new WebSocket(url);
    await new Promise((resolve, reject) => {
      sock.onopen = resolve;
      sock.onerror = () =>
        reject(
          new Error(
            `Could not open ${url}. Check that this machine is on the tailnet and that the host lists ` +
              `chrome-extension://${chrome.runtime.id} in allowOrigins (README, "Host setup").`,
          ),
        );
    });
    sock.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      const p = pending.get(message?.id);
      if (!p) return; // server pushes are not used by this client
      pending.delete(message.id);
      clearTimeout(p.timer);
      if (message.error) p.reject(new Error(String(message.error)));
      else p.resolve(message.result);
    };
    sock.onclose = () => {
      if (socket === sock) socket = null;
      failPending(new Error("Connection to the host closed"));
      setConnection({ connected: false }).catch(() => {});
    };
    sock.onerror = null;
    let auth;
    try {
      auth = await rawCall(sock, "auth", { token });
    } catch (error) {
      sock.close();
      throw error;
    }
    if (auth?.role !== "admin") {
      sock.close();
      throw new Error("This token is not an admin token; the extension needs one (README, \"Token\").");
    }
    socket = sock;
    await setConnection({ connected: true, tokenId: auth.tokenId ?? "", label: auth.label ?? "" });
    return sock;
  })();
  connecting.then(
    () => {
      connecting = null;
    },
    (error) => {
      connecting = null;
      setConnection({ connected: false, error: error.message }).catch(() => {});
    },
  );
  return connecting;
}

async function call(method, params) {
  const sock = await connect();
  return rawCall(sock, method, params);
}

// ---------- threads (one per agent, in chrome.storage.local) ----------

const threadKey = (pubkey) => `thread:${pubkey}`;

async function readThread(pubkey) {
  const key = threadKey(pubkey);
  return (await chrome.storage.local.get(key))[key] ?? [];
}

// Read-modify-write per thread, one at a time, so polls never drop an append.
const threadLocks = new Map();
function editThread(pubkey, edit) {
  const prev = threadLocks.get(pubkey) ?? Promise.resolve();
  const next = prev.then(async () => {
    const thread = edit(await readThread(pubkey)) ?? [];
    await chrome.storage.local.set({ [threadKey(pubkey)]: thread.slice(-MAX_THREAD) });
  });
  threadLocks.set(pubkey, next.catch(() => {}));
  return next;
}

function patchEntry(pubkey, taskId, patch) {
  return editThread(pubkey, (thread) => thread.map((m) => (m.taskId === taskId ? { ...m, ...patch } : m)));
}

// ---------- tasks ----------

async function pollTask(pubkey, taskId) {
  if (polling.has(taskId)) return;
  polling.add(taskId);
  try {
    let failures = 0;
    for (;;) {
      let task;
      try {
        // Summaries while running (small); the full record once, at the end.
        task = (await call("orchestrator.tasks", { pubkey, taskId })).task;
        if (task && isTerminal(task.status)) {
          task = (await call("orchestrator.tasks", { pubkey, taskId, full: true })).task ?? task;
        }
        failures = 0;
      } catch (error) {
        failures += 1;
        if (failures >= 6) {
          await patchEntry(pubkey, taskId, {
            status: "unknown",
            error: `Lost contact with the host (${error.message}). Reopen the panel to check again.`,
          });
          return;
        }
        await sleep(POLL_MS * failures);
        continue;
      }
      await patchEntry(pubkey, taskId, summarizeTask(task));
      if (!task || isTerminal(task.status)) return;
      await sleep(POLL_MS);
    }
  } finally {
    polling.delete(taskId);
  }
}

/** Pick polling back up after the worker was stopped (Chrome unloads idle service workers). */
async function resumePolling() {
  const all = await chrome.storage.local.get(null);
  for (const [key, thread] of Object.entries(all)) {
    if (!key.startsWith("thread:") || !Array.isArray(thread)) continue;
    const pubkey = key.slice("thread:".length);
    for (const m of thread) {
      if (m.role === "agent" && m.taskId && !isTerminal(m.status)) pollTask(pubkey, m.taskId);
    }
  }
}

async function send({ pubkey, text, page }) {
  const prompt = String(text ?? "").trim();
  if (!/^[0-9a-f]{64}$/.test(String(pubkey ?? ""))) throw new Error("Pick an agent first");
  if (!prompt) throw new Error("Type a message");
  const history = await readThread(pubkey);
  const context = buildContext({ page, history });
  const at = Date.now();
  const pageRef = page ? { url: page.url, title: page.title, kind: page.kind, chars: page.text?.length ?? 0 } : null;
  let task;
  try {
    task = await call("orchestrator.delegate", {
      pubkey,
      prompt,
      context,
      label: taskLabel(prompt, page),
      timeoutMs: TASK_TIMEOUT_MS,
    });
  } catch (error) {
    await editThread(pubkey, (thread) => [
      ...thread,
      { role: "user", text: prompt, page: pageRef, at },
      { role: "agent", status: "failed", error: error.message, at: Date.now() },
    ]);
    throw error;
  }
  await editThread(pubkey, (thread) => [
    ...thread,
    { role: "user", text: prompt, page: pageRef, at },
    { role: "agent", taskId: task.taskId, ...summarizeTask(task), at: Date.now() },
  ]);
  pollTask(pubkey, task.taskId);
  return { taskId: task.taskId };
}

const handlers = {
  async connect() {
    await connect();
    const { agents = [] } = await call("list", {});
    return {
      agents: agents
        .filter((a) => a.activated)
        .map((a) => ({ pubkey: a.pubkey, name: a.name, runtime: a.runtime, orchestrate: a.orchestrate === true })),
    };
  },
  async disconnect() {
    socket?.close();
    socket = null;
    return {};
  },
  send,
  async cancel({ pubkey, taskId }) {
    await call("orchestrator.cancel", { pubkey, taskId });
    pollTask(pubkey, taskId);
    return {};
  },
  async resume() {
    await resumePolling();
    return {};
  },
  async clear({ pubkey }) {
    await chrome.storage.local.remove(threadKey(pubkey));
    return {};
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only this extension's own pages talk to the worker.
  if (sender.id !== chrome.runtime.id) return false;
  const handler = handlers[message?.type];
  if (!handler) return false;
  handler(message)
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) => sendResponse({ ok: false, error: String(error?.message ?? error) }));
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  // New URL/token: drop the old connection so the next call uses them.
  if (area === "local" && changes.config) {
    socket?.close();
    socket = null;
  }
});

resumePolling().catch(() => {});
