// Delegation lines: quiet system lines in a chat's timeline, like "X joined
// the chat", for each worker an agent in that chat delegated to:
//
//   Giraffe started Po on “Fix flaky tests” · running 4m
//   Po finished “Fix flaky tests” · 15m 00s
//
// The start line follows the message that asked for the work (the task's
// originEventId); the finish line sits at the moment the task ended. Names
// and avatars are buttons that open that agent's profile (the orchestrating
// agent's or the worker's); the task label opens the worker's Solo chat. Nothing is published: the lines are
// the app's `conversation.registerTimelineItems` contribution, fed by
// `orchestrator.tasks` reads while the chat is on screen.

import { ORCH_LIVE_STATUSES, formatElapsed, orchestratorCalls, taskElapsed, workerChannelOf } from "./orchestrator.js";

/** Re-read a chat's tasks this often while one is live, and while none is. */
export const LINES_POLL_LIVE_MS = 4000;
export const LINES_POLL_IDLE_MS = 15000;
const AGENTS_MAX_AGE_MS = 30000;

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
const lineKey = (t, agent) =>
  [t.status, t.label, t.workerName, t.workerPubkey, t.createdAt, t.startedAt, t.endedAt, t.originEventId, workerChannelOf(t), t.link, agent.name, t.error].join("\u0000");

/**
 * The timeline items for one chat's tasks: a start line for each (after its
 * originEventId when known, else at its creation time) and, once it has
 * ended, a finish line at endedAt. `previous` maps taskId to the last items,
 * reused while a task's shown fields are unchanged.
 */
export function delegationItems(entries, previous = new Map()) {
  const next = new Map();
  for (const { task: t, agent } of entries) {
    if (!t || typeof t.taskId !== "string" || !t.taskId) continue;
    const at = Number(t.createdAt) || Number(t.startedAt) || 0;
    if (!at) continue;
    const key = lineKey(t, agent);
    const old = previous.get(t.taskId);
    if (old?.key === key) {
      next.set(t.taskId, old);
      continue;
    }
    const data = { task: t, agent };
    const items = [
      {
        id: `${t.taskId}:start`,
        at,
        ...(typeof t.originEventId === "string" && t.originEventId ? { after: t.originEventId } : {}),
        data: { ...data, line: "start" },
      },
    ];
    const ended = Number(t.endedAt) || 0;
    if (!ORCH_LIVE_STATUSES.has(t.status) && ended) items.push({ id: `${t.taskId}:end`, at: ended, data: { ...data, line: "end" } });
    next.set(t.taskId, { key, items });
  }
  return next;
}

const BAD = new Set(["failed", "timed_out", "interrupted"]);

/** The words of one line, for `ui.TimelineNotice`: strings and named parts. */
export function lineParts({ line, task: t, agent }, now = Date.now()) {
  const worker = t.workerName || "A worker";
  const label = t.label || "a task";
  // The task label alone shortens on a narrow line (the host's TimelineNotice
  // keeps a line with a `truncate` part to one line); names, verb and time never.
  const quote = { text: `“${label}”`, ref: "chat", truncate: true };
  if (line === "start") {
    const parts = [{ text: agent.name || "An agent", ref: "agent", name: true }, " started ", { text: worker, ref: "worker", name: true }, " on ", quote];
    if (t.status === "queued") parts.push(" · waiting for a free worker");
    else if (ORCH_LIVE_STATUSES.has(t.status)) parts.push(` · running ${formatRunning(taskElapsed(t, now))}`);
    return parts;
  }
  const took = ` · ${formatElapsed(taskElapsed(t, now))}`;
  if (t.status === "completed") return [{ text: worker, ref: "worker", name: true }, " finished ", quote, took];
  if (t.status === "cancelled") return [{ text: worker, ref: "worker", name: true }, " was cancelled on ", quote, took];
  const verb = t.status === "timed_out" ? "timed out" : t.status === "interrupted" ? "was interrupted" : "failed";
  return [{ text: worker, ref: "worker", name: true }, " ", { text: verb, tone: BAD.has(t.status) ? "danger" : undefined }, " on ", quote, took];
}

const pageVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

/**
 * The timeline source. `client` is the shared buzz-host client; `openChat` /
 * `canOpenChat` open a worker's Solo chat through app navigation (the
 * fallback when the timeline can't open the task's buzz:// link itself);
 * `notice()` returns the host's `ui.TimelineNotice`.
 */
export function createDelegationLines({ React, client, openChat, canOpenChat, notice, timers = globalThis }) {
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

    const rebuild = () => {
      const entries = [];
      for (const agent of agents) for (const task of tasks.get(agent.pubkey) ?? []) if (task?.channelId === channelId) entries.push({ task, agent });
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
      if (!pageVisible() || !agents.length) return schedule(false);
      controller?.abort();
      const mine = new AbortController();
      controller = mine;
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
      if (stopped || mine.signal.aborted) return;
      controller = null;
      for (const [pubkey, list] of reads) if (list) tasks.set(pubkey, list);
      rebuild();
      schedule([...tasks.values()].some((list) => list.some((t) => ORCH_LIVE_STATUSES.has(t.status))));
    }

    const refreshAgents = () => {
      const next = chatOrchestrators(session, channelId, orchAgents.snapshot());
      const same = next.length === agents.length && next.every((a, i) => a.pubkey === agents[i].pubkey && a.name === agents[i].name);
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
    const live = data?.line === "start" && ORCH_LIVE_STATUSES.has(data.task?.status);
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
    // A name or avatar opens that agent's profile panel (the app's own
    // `buzz:agent-profile:` target, as everywhere else); the task label opens
    // the worker's Solo chat.
    const profileOpener = (pubkey) => {
      const target = /^[0-9a-f]{64}$/i.test(String(pubkey ?? "")) ? `buzz:agent-profile:${String(pubkey).toLowerCase()}` : "";
      return target && canOpen(target) ? () => open(target) : null;
    };
    const openAgent = profileOpener(agent.pubkey);
    const openWorkerProfile = profileOpener(task.workerPubkey);
    const parts = lineParts(data, now).map((part) => {
      if (typeof part === "string") return part;
      const onClick = part.ref === "agent" ? openAgent : part.ref === "worker" ? openWorkerProfile : part.ref === "chat" ? openWorker : null;
      const truncate = part.truncate ? { truncate: true } : {};
      if (onClick) return { text: part.text, onClick, label: part.ref === "chat" ? `Open ${worker}'s chat` : `View ${part.text} profile`, ...truncate };
      return { text: part.text, tone: part.tone ?? (part.name ? "strong" : undefined), ...truncate };
    });
    // Avatars: the start line shows the orchestrating agent and its worker,
    // the finish line the worker (each falls back to its initial).
    // Each opens its agent's profile, like its name.
    const avatarOf = (pubkey, name, onClick) => ({ pubkey, name, agent: true, ...(onClick ? { onClick, label: `View ${name} profile` } : {}) });
    const workerAvatar = task.workerPubkey ? [avatarOf(task.workerPubkey, worker, openWorkerProfile)] : [];
    const avatars =
      data.line === "start"
        ? [
            ...(agent.pubkey ? [avatarOf(agent.pubkey, agent.name, openAgent)] : []),
            ...workerAvatar.filter((w) => w.pubkey.toLowerCase() !== String(agent.pubkey).toLowerCase()),
          ]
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
