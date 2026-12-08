// Delegation lines: quiet system lines in a chat's timeline, like "X joined
// the chat", for each worker an agent in that chat delegated to:
//
//   Giraffe started Po on “Fix flaky tests” · running 4m
//   Po finished “Fix flaky tests” · 15m 00s
//
// The start line follows the message that asked for the work (the task's
// originEventId); the finish line sits at the moment the task ended. Names
// and avatars are buttons that open that agent's profile (the orchestrating
// agent's or the worker's); the task label opens the worker's Solo chat.
//
// The worker's Solo chat gets the mirror lines, so the owner can go back:
//
//   Giraffe delegated “Fix flaky tests” from Release prep · running 4m
//   Po finished “Fix flaky tests” · 15m 00s
//
// There the task label and the chat name jump to the message that asked for
// the work in the orchestrating chat. Nothing is published: the lines are
// the app's `conversation.registerTimelineItems` contribution, fed by
// `orchestrator.tasks` reads while the chat is on screen.

import { ORCH_LIVE_STATUSES, formatElapsed, orchestratorCalls, taskElapsed, workerChannelOf } from "./orchestrator.js";

/** Re-read a chat's tasks this often while one is live, and while none is. */
export const LINES_POLL_LIVE_MS = 4000;
export const LINES_POLL_IDLE_MS = 15000;
const AGENTS_MAX_AGE_MS = 30000;
/** How long a chat on screen keeps asking whether a delegated task opened it. */
export const WORKER_LOOKUP_MS = 60000;

/** "12s", "4m", "1h 02m": the running time on a start line. */
export function formatRunning(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Orchestrating agents in this chat: its members with Orchestrator on. */
export function chatOrchestrators(session, channelId, agents) {
  if (!agents?.size || !channelId) return [];
  let channel;
  try {
    channel = session?.channels?.list?.()?.channels?.find((c) => c.id === channelId);
  } catch {
    channel = undefined;
  }
  if (!channel) return [];
  const members = new Set(
    [...(channel.members ?? []), ...(channel.participants ?? [])]
      .filter((m) => typeof m === "string")
      .map((m) => m.toLowerCase()),
  );
  return [...members].filter((m) => agents.has(m)).map((pubkey) => ({ pubkey, name: agents.get(pubkey).name }));
}

/** The fields a line shows; a task whose fields are unchanged keeps its items. */
const lineKey = (t, agent, place) =>
  [place, t.status, t.label, t.workerName, t.workerPubkey, t.createdAt, t.startedAt, t.endedAt, t.channelId, t.threadRootId, t.originEventId, workerChannelOf(t), t.link, agent.name, t.error].join("\u0000");

/** The buzz:// link to the message that asked for a task, in the orchestrating chat. */
export function originLink(task) {
  const channel = typeof task?.channelId === "string" ? task.channelId : "";
  const id = typeof task?.originEventId === "string" ? task.originEventId : "";
  return channel && /^[0-9a-f]{64}$/i.test(id) ? `buzz://message?channel=${channel}&id=${id.toLowerCase()}` : "";
}

/**
 * The timeline items for one chat's tasks: a start line for each (after its
 * originEventId when known, else at its creation time) and, once it has
 * ended, a finish line at endedAt. An entry with `place: "worker"` is the
 * task that opened this chat (its worker's Solo chat): a "delegated from"
 * line at its creation time, at the top of the chat, and the same finish
 * line. `previous` maps each task's key to the last items, reused while a
 * task's shown fields are unchanged.
 */
export function delegationItems(entries, previous = new Map()) {
  const next = new Map();
  for (const { task: t, agent, place } of entries) {
    if (!t || typeof t.taskId !== "string" || !t.taskId) continue;
    const at = Number(t.createdAt) || Number(t.startedAt) || 0;
    if (!at) continue;
    const worker = place === "worker";
    const id = worker ? `worker:${t.taskId}` : t.taskId;
    if (next.has(id)) continue; // one set of lines per task
    const key = lineKey(t, agent, worker ? "worker" : "");
    const old = previous.get(id);
    if (old?.key === key) {
      next.set(id, old);
      continue;
    }
    const data = { task: t, agent };
    const items = worker
      ? [{ id: `${t.taskId}:from`, at, data: { ...data, line: "from" } }]
      : [
          {
            id: `${t.taskId}:start`,
            at,
            ...(typeof t.originEventId === "string" && t.originEventId ? { after: t.originEventId } : {}),
            data: { ...data, line: "start" },
          },
        ];
    const ended = Number(t.endedAt) || 0;
    if (!ORCH_LIVE_STATUSES.has(t.status) && ended)
      items.push({ id: `${t.taskId}:${worker ? "done" : "end"}`, at: ended, data: { ...data, line: worker ? "done" : "end" } });
    next.set(id, { key, items });
  }
  return next;
}

const BAD = new Set(["failed", "timed_out", "interrupted"]);

const CHAT_NAME_MAX = 32;
const shortName = (name) => {
  const chars = [...String(name ?? "")];
  return chars.length > CHAT_NAME_MAX ? `${chars.slice(0, CHAT_NAME_MAX - 1).join("").trimEnd()}…` : chars.join("");
};

/**
 * The words of one line, for `ui.TimelineNotice`: strings and named parts.
 * A part's `ref` says what it opens: "agent" / "worker" that agent's profile,
 * "chat" the worker's Solo chat, "origin" the asking message in the
 * orchestrating chat (`chatName` names that chat on a "from" line).
 */
export function lineParts({ line, task: t, agent, chatName }, now = Date.now()) {
  const worker = t.workerName || "A worker";
  const label = t.label || "a task";
  const inWorkerChat = line === "from" || line === "done";
  // The task label alone shortens on a narrow line (the host's TimelineNotice
  // keeps a line with a `truncate` part to one line); names, verb and time
  // never. A long chat name is cut to CHAT_NAME_MAX characters instead.
  const quote = { text: `“${label}”`, ref: inWorkerChat ? "origin" : "chat", truncate: true };
  const clock = () =>
    t.status === "queued" ? " · waiting for a free worker" : ORCH_LIVE_STATUSES.has(t.status) ? ` · running ${formatRunning(taskElapsed(t, now))}` : "";
  if (line === "start" || line === "from") {
    const parts =
      line === "start"
        ? [{ text: agent.name || "An agent", ref: "agent", name: true }, " started ", { text: worker, ref: "worker", name: true }, " on ", quote]
        : [{ text: agent.name || "An agent", ref: "agent", name: true }, " delegated ", quote, " from ", { text: shortName(chatName) || "its chat", ref: "origin", name: true }];
    const suffix = clock();
    if (suffix) parts.push(suffix);
    return parts;
  }
  const took = ` · ${formatElapsed(taskElapsed(t, now))}`;
  if (t.status === "completed") return [{ text: worker, ref: "worker", name: true }, " finished ", quote, took];
  if (t.status === "cancelled") return [{ text: worker, ref: "worker", name: true }, " was cancelled on ", quote, took];
  const verb = t.status === "timed_out" ? "timed out" : t.status === "interrupted" ? "was interrupted" : "failed";
  return [{ text: worker, ref: "worker", name: true }, " ", { text: verb, tone: BAD.has(t.status) ? "danger" : undefined }, " on ", quote, took];
}

const pageVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

/** A chat's name as the viewer's channel list has it, or "". */
export function chatName(session, channelId) {
  try {
    const channel = session?.channels?.list?.()?.channels?.find((c) => c.id === channelId);
    return typeof channel?.name === "string" ? channel.name.trim() : "";
  } catch {
    return "";
  }
}

/**
 * The timeline source. `client` is the shared buzz-host client; `openChat` /
 * `canOpenChat` open a worker's Solo chat through app navigation (the
 * fallback when the timeline can't open the task's buzz:// link itself), and
 * `openParentChat` / `canOpenParentChat` the chat that delegated it;
 * `notice()` returns the host's `ui.TimelineNotice`.
 */
export function createDelegationLines({
  React,
  client,
  openChat,
  canOpenChat,
  openParentChat = () => false,
  canOpenParentChat = () => false,
  notice,
  timers = globalThis,
  clock = () => Date.now(),
}) {
  const h = React.createElement;

  // Agents with Orchestrator on, across all machines: pubkey -> { name }.
  const orchAgents = (() => {
    let agents = new Map();
    let checkedAt = 0;
    let loading = null;
    let timer = null;
    const listeners = new Set();
    const load = () => {
      if (loading || Date.now() - checkedAt < AGENTS_MAX_AGE_MS) return;
      loading = client
        .call("list", {}, { timeoutMs: 20000, allMachines: true })
        .then((r) => {
          const next = new Map(
            (r?.agents ?? [])
              .filter((a) => a?.orchestrate === true && typeof a.pubkey === "string")
              .map((a) => [a.pubkey.toLowerCase(), { name: a.name || "" }]),
          );
          checkedAt = Date.now();
          const same = next.size === agents.size && [...next].every(([p, a]) => agents.get(p)?.name === a.name);
          if (!same) {
            agents = next;
            for (const l of [...listeners]) l();
          }
        })
        .catch(() => {
          checkedAt = Date.now() - AGENTS_MAX_AGE_MS + 10000; // retry in about 10 s
        })
        .finally(() => {
          loading = null;
        });
    };
    return {
      snapshot: () => agents,
      subscribe(listener) {
        listeners.add(listener);
        load();
        if (timer === null) timer = timers.setInterval(load, AGENTS_MAX_AGE_MS);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0 && timer !== null) {
            timers.clearInterval(timer);
            timer = null;
          }
        };
      },
    };
  })();

  // One watcher per chat on screen: polls its orchestrators' tasks for it.
  const chats = new Map();
  const EMPTY = Object.freeze([]);

  function watchChat(session, channelId) {
    const listeners = new Set();
    const tasks = new Map(); // agent pubkey -> tasks in this chat
    let lines = new Map();
    let items = EMPTY;
    let agents = [];
    let timer = null;
    let controller = null;
    let stopped = false;

    // This chat as a worker's Solo chat: the task that opened it, whichever
    // orchestrating agent (on any machine) owns it. Looked up for the first
    // WORKER_LOOKUP_MS a chat is on screen; once found, re-read until it ends.
    let origin = null; // { agent, task }
    let lookupUntil = 0;
    let lookupAgents = null;
    const lookingUp = () => !origin && clock() < lookupUntil;
    const originLive = () => !!origin && (ORCH_LIVE_STATUSES.has(origin.task.status) || !Number(origin.task.endedAt));
    const startLookup = () => {
      const all = orchAgents.snapshot();
      if (origin || !all.size || all === lookupAgents) return;
      lookupAgents = all;
      lookupUntil = clock() + WORKER_LOOKUP_MS;
    };
    const readOrigin = async (agent, params, signal) => {
      try {
        const r = await client.call("orchestrator.tasks", { pubkey: agent.pubkey, ...params }, { signal, timeoutMs: 15000 });
        // A host without the workerChannelId filter returns all of the agent's tasks.
        const found = (Array.isArray(r?.tasks) ? r.tasks : []).filter((t) => t?.channelId !== channelId && workerChannelOf(t) === channelId);
        return found.length ? { agent, task: found.reduce((a, b) => ((Number(b.createdAt) || 0) > (Number(a.createdAt) || 0) ? b : a)) } : null;
      } catch {
        return undefined;
      }
    };

    const rebuild = () => {
      const entries = [];
      for (const agent of agents) for (const task of tasks.get(agent.pubkey) ?? []) if (task?.channelId === channelId) entries.push({ task, agent });
      if (origin) entries.push({ ...origin, place: "worker" });
      const next = delegationItems(entries, lines);
      const changed = next.size !== lines.size || [...next].some(([id, v]) => lines.get(id) !== v);
      lines = next;
      if (!changed) return;
      const all = [...next.values()].flatMap((v) => v.items);
      items = all.length ? all : EMPTY;
      for (const l of [...listeners]) l();
    };

    const schedule = (live) => {
      if (stopped) return;
      if (timer !== null) timers.clearTimeout(timer);
      timer = timers.setTimeout(poll, live ? LINES_POLL_LIVE_MS : LINES_POLL_IDLE_MS);
    };
    async function poll() {
      timer = null;
      if (stopped) return;
      startLookup();
      if (!pageVisible() || (!agents.length && !lookingUp() && !originLive())) return schedule(false);
      controller?.abort();
      const mine = new AbortController();
      controller = mine;
      const originRead = origin
        ? originLive()
          ? readOrigin(origin.agent, { taskId: origin.task.taskId }, mine.signal).then((r) => (r === null ? origin : r))
          : Promise.resolve(origin)
        : lookingUp()
          ? Promise.all(
              [...orchAgents.snapshot()].map(([pubkey, a]) => readOrigin({ pubkey, name: a.name }, { workerChannelId: channelId }, mine.signal)),
            ).then((found) => found.find(Boolean) ?? null)
          : Promise.resolve(null);
      const reads = await Promise.all(
        agents.map(async (agent) => {
          try {
            const r = await client.call("orchestrator.tasks", { pubkey: agent.pubkey, channelId }, { signal: mine.signal, timeoutMs: 15000 });
            return [agent.pubkey, Array.isArray(r?.tasks) ? r.tasks : []];
          } catch {
            return [agent.pubkey, undefined]; // keep what we had
          }
        }),
      );
      const foundOrigin = await originRead;
      if (stopped || mine.signal.aborted) return;
      controller = null;
      for (const [pubkey, list] of reads) if (list) tasks.set(pubkey, list);
      if (foundOrigin) origin = foundOrigin;
      rebuild();
      schedule(originLive() || [...tasks.values()].some((list) => list.some((t) => ORCH_LIVE_STATUSES.has(t.status))));
    }

    const refreshAgents = () => {
      const next = chatOrchestrators(session, channelId, orchAgents.snapshot());
      const same = next.length === agents.length && next.every((a, i) => a.pubkey === agents[i].pubkey && a.name === agents[i].name);
      if (!origin && orchAgents.snapshot() !== lookupAgents && orchAgents.snapshot().size) {
        startLookup();
        if (same) return void poll();
      }
      if (same) return;
      agents = next;
      for (const pubkey of [...tasks.keys()]) if (!agents.some((a) => a.pubkey === pubkey)) tasks.delete(pubkey);
      rebuild();
      void poll();
    };
    const offAgents = orchAgents.subscribe(refreshAgents);
    const onVisible = () => {
      if (pageVisible() && controller === null) void poll();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
    refreshAgents();

    return {
      listeners,
      items: () => items,
      stop() {
        stopped = true;
        offAgents();
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
        if (timer !== null) timers.clearTimeout(timer);
        controller?.abort();
      },
    };
  }

  const chatKey = (scope) => `${scope.session?.viewer ?? ""}:${scope.channelId}`;

  function Line({ item, session, canOpen, open }) {
    const data = item.data;
    const [now, setNow] = React.useState(() => Date.now());
    const live = (data?.line === "start" || data?.line === "from") && ORCH_LIVE_STATUSES.has(data.task?.status);
    React.useEffect(() => {
      if (!live) return undefined;
      setNow(Date.now());
      const id = timers.setInterval(() => {
        if (pageVisible()) setNow(Date.now());
      }, 1000);
      return () => timers.clearInterval(id);
    }, [live, data]);
    const Notice = notice();
    if (!data?.task || !Notice) return null;
    const { task, agent } = data;
    const worker = task.workerName || "the worker";
    const link = typeof task.link === "string" ? task.link : "";
    const openWorker = link && canOpen(link) ? () => open(link) : canOpenChat(task) ? () => openChat(task) : null;
    // In the worker's chat: back to the asking message, else to its chat.
    const back = data.line === "from" || data.line === "done" ? originLink(task) : "";
    const parentName = data.line === "from" || data.line === "done" ? chatName(session, task.channelId) : "";
    const openOrigin =
      back && canOpen(back) ? () => open(back) : task.channelId && canOpenParentChat(task) ? () => openParentChat(task) : null;
    // A name or avatar opens that agent's profile panel (the app's own
    // `buzz:agent-profile:` target, as everywhere else); the task label opens
    // the worker's Solo chat.
    const profileOpener = (pubkey) => {
      const target = /^[0-9a-f]{64}$/i.test(String(pubkey ?? "")) ? `buzz:agent-profile:${String(pubkey).toLowerCase()}` : "";
      return target && canOpen(target) ? () => open(target) : null;
    };
    const openAgent = profileOpener(agent.pubkey);
    const openWorkerProfile = profileOpener(task.workerPubkey);
    const openers = { agent: openAgent, worker: openWorkerProfile, chat: openWorker, origin: openOrigin };
    const labelOf = (part) =>
      part.ref === "chat" ? `Open ${worker}'s chat` : part.ref === "origin" ? `Back to ${parentName || "the delegating chat"}` : `View ${part.text} profile`;
    const parts = lineParts({ ...data, chatName: parentName }, now).map((part) => {
      if (typeof part === "string") return part;
      const onClick = openers[part.ref] ?? null;
      const truncate = part.truncate ? { truncate: true } : {};
      if (onClick) return { text: part.text, onClick, label: labelOf(part), ...truncate };
      return { text: part.text, tone: part.tone ?? (part.name ? "strong" : undefined), ...truncate };
    });
    // Avatars: the start line shows the orchestrating agent and its worker,
    // the finish line the worker (each falls back to its initial).
    // Each opens its agent's profile, like its name.
    const avatarOf = (pubkey, name, onClick) => ({ pubkey, name, agent: true, ...(onClick ? { onClick, label: `View ${name} profile` } : {}) });
    const workerAvatar = task.workerPubkey ? [avatarOf(task.workerPubkey, worker, openWorkerProfile)] : [];
    // A "from" line in the worker's chat shows the orchestrating agent alone.
    const agentAvatar = agent.pubkey ? [avatarOf(agent.pubkey, agent.name, openAgent)] : [];
    const avatars =
      data.line === "start"
        ? [...agentAvatar, ...workerAvatar.filter((w) => w.pubkey.toLowerCase() !== String(agent.pubkey).toLowerCase())]
        : data.line === "from"
          ? agentAvatar
          : workerAvatar;
    const when = new Date(item.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    return h(
      "div",
      { "data-orch-line": data.line, "data-orch-task": task.taskId },
      h(Notice, {
        session,
        avatars,
        parts,
        title: `${when} · ${task.status}`,
      }),
    );
  }

  return {
    source: {
      id: "orchestrator-delegations",
      title: "Worker delegations",
      items: (scope) => chats.get(chatKey(scope))?.items() ?? EMPTY,
      subscribe(scope, listener) {
        const key = chatKey(scope);
        let chat = chats.get(key);
        if (!chat) {
          chat = watchChat(scope.session, scope.channelId);
          chats.set(key, chat);
        }
        chat.listeners.add(listener);
        return () => {
          chat.listeners.delete(listener);
          if (chat.listeners.size === 0) {
            chat.stop();
            if (chats.get(key) === chat) chats.delete(key);
          }
        };
      },
      component: Line,
    },
    /** Test seam: stop every chat watcher. */
    stopAll() {
      for (const chat of chats.values()) chat.stop();
      chats.clear();
    },
  };
}
