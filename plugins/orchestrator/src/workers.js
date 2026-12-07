// Workers strip: a live view, above the composer, of the Solo-chat workers
// that the agents in this conversation are delegating to. Polls
// `orchestrator.tasks` (the same call as the Orchestrator tab) for each
// orchestrating agent in the chat while the strip is on screen. Calls carry the
// agent's pubkey, so the shared client routes each to the machine hosting that
// agent, a remote or shared machine included.

import { ORCH_LIVE_STATUSES, orchestratorCalls } from "./orchestrator.js";

/** Poll interval while a worker runs, and while none does. */
export const POLL_LIVE_MS = 3000;
export const POLL_IDLE_MS = 8000;
/** How long a finished task stays in the strip (unless dismissed). */
export const DONE_LINGER_MS = 10 * 60 * 1000;
const MAX_ROWS = 6;
const AGENTS_MAX_AGE_MS = 30000;

/**
 * Tasks to show in a chat, newest first with running ones on top: tasks this
 * chat delegated, plus (in the agent's DM) every live task of that agent, and
 * finished ones for DONE_LINGER_MS after they end, until dismissed.
 */
export function visibleTasks(tasks, { channelId, dm = false, now = Date.now(), dismissed } = {}) {
  const out = [];
  for (const t of tasks ?? []) {
    if (!t || typeof t.taskId !== "string") continue;
    if (dismissed?.has(t.taskId)) continue;
    const live = ORCH_LIVE_STATUSES.has(t.status);
    const here = t.channelId === channelId;
    if (!here && !(dm && live)) continue;
    if (!live) {
      const ended = t.endedAt || t.updatedAt || 0;
      if (!ended || now - ended > DONE_LINGER_MS) continue;
    }
    out.push(t);
  }
  const rank = (t) => (ORCH_LIVE_STATUSES.has(t.status) ? 0 : 1);
  out.sort((a, b) => rank(a) - rank(b) || (b.createdAt || 0) - (a.createdAt || 0));
  return out.slice(0, MAX_ROWS);
}

/** "8s", "4m 05s", "1h 02m". */
export function formatElapsed(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Elapsed time now: from when it started (or was queued) until it ended. */
export function elapsedNow(task, now = Date.now()) {
  const start = task.startedAt || task.createdAt || 0;
  if (!start) return Number(task.elapsedMs) || 0;
  const end = task.endedAt || now;
  return Math.max(0, end - start);
}

const STATUS_TEXT = {
  queued: "Queued",
  starting: "Starting",
  running: "Running",
  completed: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  timed_out: "Timed out",
  interrupted: "Interrupted",
};
export function statusText(status) {
  return STATUS_TEXT[status] ?? (status ? status[0].toUpperCase() + status.slice(1) : "Unknown");
}

/** The one line under a task: its latest step while live, its result or error after. */
export function stepLine(task) {
  if (ORCH_LIVE_STATUSES.has(task.status)) {
    const step = task.latestStep?.title;
    if (step) return step;
    return task.status === "queued" ? "Waiting for a free worker…" : "Starting the worker…";
  }
  if (task.error) return task.error;
  const text = String(task.result?.text ?? "").replace(/\s+/g, " ").trim();
  if (text) return text.length > 160 ? `${text.slice(0, 159)}…` : text;
  return task.latestStep?.title || task.stopReason || "";
}

/** Orchestrating agents in this chat: members with Orchestrator on. `dm` when the chat is a 1:1 with one. */
export function chatOrchestrators(session, channelId, agents) {
  if (!agents?.size || !channelId) return [];
  let channel;
  try {
    channel = session?.channels?.list?.()?.channels?.find((c) => c.id === channelId);
  } catch {
    channel = undefined;
  }
  if (!channel) return [];
  const viewer = session?.viewer;
  const members = new Set(
    [...(channel.members ?? []), ...(channel.participants ?? [])]
      .filter((m) => typeof m === "string")
      .map((m) => m.toLowerCase()),
  );
  const others = [...members].filter((m) => m !== viewer);
  const dm = channel.channelType === "dm" && others.length === 1;
  return others.filter((m) => agents.has(m)).map((pubkey) => ({ pubkey, name: agents.get(pubkey).name, dm }));
}

export function createWorkers({ React, client, uiKit, Btn }) {
  const h = React.createElement;
  const { Note } = uiKit;

  // Agents with Orchestrator on, across all machines: pubkey -> { name }.
  const orchAgents = (() => {
    let agents = new Map();
    let checkedAt = 0;
    let loading = null;
    let timer;
    const listeners = new Set();
    const load = () => {
      if (loading || Date.now() - checkedAt < AGENTS_MAX_AGE_MS) return;
      loading = client
        .call("list", {}, { timeoutMs: 20000, allMachines: true })
        .then((r) => {
          const next = new Map(
            (r.agents ?? [])
              .filter((a) => a.orchestrate === true && typeof a.pubkey === "string")
              .map((a) => [a.pubkey.toLowerCase(), { name: a.name || "" }]),
          );
          checkedAt = Date.now();
          const same = next.size === agents.size && [...next].every(([p, a]) => agents.get(p)?.name === a.name);
          if (!same) {
            agents = next;
            for (const l of listeners) l();
          }
        })
        .catch(() => (checkedAt = Date.now() - AGENTS_MAX_AGE_MS + 10000)) // retry in about 10 s
        .finally(() => (loading = null));
    };
    return {
      subscribe(listener) {
        listeners.add(listener);
        load();
        if (listeners.size === 1) timer = setInterval(load, AGENTS_MAX_AGE_MS);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) clearInterval(timer);
        };
      },
      snapshot: () => agents,
    };
  })();

  /** Polls one agent's tasks while mounted; faster while one of them is live. */
  function useAgentTasks(pubkey) {
    const calls = React.useMemo(() => orchestratorCalls(client, pubkey), [pubkey]);
    const [state, setState] = React.useState({ tasks: [], error: "" });
    const [tick, setTick] = React.useState(0);
    const refresh = React.useCallback(() => setTick((n) => n + 1), []);
    React.useEffect(() => {
      let stopped = false;
      let timer;
      const controller = new AbortController();
      const poll = async () => {
        let live = false;
        if (typeof document === "undefined" || document.visibilityState !== "hidden") {
          try {
            const r = await calls.tasks(controller.signal);
            if (stopped) return;
            const tasks = Array.isArray(r?.tasks) ? r.tasks : [];
            live = tasks.some((t) => ORCH_LIVE_STATUSES.has(t.status));
            setState({ tasks, error: "" });
          } catch (e) {
            if (stopped) return;
            setState((s) => ({ ...s, error: String(e?.message ?? e) }));
          }
        }
        if (!stopped) timer = setTimeout(poll, live ? POLL_LIVE_MS : POLL_IDLE_MS);
      };
      void poll();
      return () => {
        stopped = true;
        clearTimeout(timer);
        controller.abort();
      };
    }, [calls, tick]);
    return { ...state, calls, refresh };
  }

  // Dismissed finished tasks, for this app session.
  const dismissed = new Set();

  function AgentWorkers({ agent, channelId, canOpen, open }) {
    const { tasks, error, calls, refresh } = useAgentTasks(agent.pubkey);
    const [, setDismissals] = React.useState(0);
    const [busy, setBusy] = React.useState("");
    const [actionError, setActionError] = React.useState("");
    const [now, setNow] = React.useState(() => Date.now());
    const rows = visibleTasks(tasks, { channelId, dm: agent.dm, now, dismissed });
    const anyLive = rows.some((t) => ORCH_LIVE_STATUSES.has(t.status));
    // Elapsed times count up between polls.
    React.useEffect(() => {
      if (!anyLive) return undefined;
      const id = setInterval(() => setNow(Date.now()), 1000);
      return () => clearInterval(id);
    }, [anyLive]);
    React.useEffect(() => setNow(Date.now()), [tasks]);
    if (!rows.length) return null;

    const cancel = async (taskId) => {
      setBusy(taskId);
      setActionError("");
      try {
        await calls.cancel(taskId);
      } catch (e) {
        setActionError(String(e?.message ?? e));
      } finally {
        setBusy("");
        refresh();
      }
    };
    const dismiss = (taskId) => {
      dismissed.add(taskId);
      setDismissals((n) => n + 1);
    };
    const liveCount = rows.filter((t) => ORCH_LIVE_STATUSES.has(t.status)).length;
    return h(
      "section",
      {
        className: "ui-card",
        "data-buzz-host-workers": agent.pubkey,
        "aria-label": `${agent.name || "Agent"}'s workers`,
        style: {
          display: "grid",
          gap: "var(--space-1)",
          // Inset so the dots and the label sit clear of the rounded edge.
          padding: "var(--space-2) var(--space-3)",
          // The composer's own corner, so the two cards read as a pair.
          borderRadius: "calc(var(--radius-icon-button) + var(--space-1h) + 1px)",
          minWidth: 0,
          boxSizing: "border-box",
        },
      },
      h(
        "div",
        { className: "text-body-sm text-secondary", style: { display: "flex", gap: "var(--space-2)", alignItems: "center" } },
        h("strong", null, "Workers"),
        h(
          "span",
          null,
          `${agent.name || "Agent"} · ${liveCount ? `${liveCount} running` : "finished"}`,
        ),
      ),
      ...rows.map((t) =>
        h(WorkerRow, {
          key: t.taskId,
          task: t,
          now,
          busy: busy === t.taskId,
          canOpen,
          open,
          onCancel: () => void cancel(t.taskId),
          onDismiss: () => dismiss(t.taskId),
        }),
      ),
      (actionError || error) && h(Note, { tone: "error" }, actionError || error),
    );
  }

  const DOT = { live: "var(--accent-standard, #3e63dd)", ok: "var(--success-standard, #30a46c)", bad: "var(--danger-standard, #e5484d)" };

  function WorkerRow({ task, now, busy, canOpen, open, onCancel, onDismiss }) {
    const live = ORCH_LIVE_STATUSES.has(task.status);
    const ok = !live && !task.error && task.status === "completed";
    const link = typeof task.link === "string" && task.link ? task.link : "";
    const openable = link && (canOpen?.(link) ?? false);
    const step = stepLine(task);
    const worker = task.workerName || (task.workerPubkey ? task.workerPubkey.slice(0, 8) : "worker");
    return h(
      "div",
      {
        "data-task": task.taskId,
        "data-status": task.status,
        style: { display: "flex", gap: "var(--space-2)", alignItems: "center", minWidth: 0 },
      },
      h("span", {
        "aria-hidden": "true",
        style: {
          flex: "none", width: 8, height: 8, borderRadius: 999,
          background: live ? DOT.live : ok ? DOT.ok : DOT.bad,
          animation: live ? "buzz-host-workers-pulse 1.6s ease-in-out infinite" : undefined,
        },
      }),
      h(
        "div",
        { style: { display: "grid", minWidth: 0, flex: 1 } },
        h(
          "div",
          { style: { display: "flex", gap: "var(--space-2)", minWidth: 0, alignItems: "baseline" } },
          h("strong", { style: { whiteSpace: "nowrap" } }, worker),
          h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 } }, task.label || task.taskId),
        ),
        h(
          "span",
          {
            className: "text-body-sm text-secondary",
            title: step,
            style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 },
          },
          `${statusText(task.status)} · ${formatElapsed(elapsedNow(task, now))}${step ? ` · ${step}` : ""}`,
        ),
      ),
      link &&
        (openable
          ? h(Btn, { size: "sm", variant: "outline", onClick: () => open(link), "aria-label": `Open ${worker}'s chat` }, "Open")
          : h("a", { href: link, className: "text-body-sm", "aria-label": `Open ${worker}'s chat` }, "Open")),
      live
        ? h(Btn, { size: "sm", variant: "ghost", disabled: busy, onClick: onCancel, "aria-label": `Cancel ${task.label || "task"}` }, busy ? "Cancelling…" : "Cancel")
        : h(Btn, { size: "sm", variant: "ghost", onClick: onDismiss, "aria-label": `Hide ${task.label || "task"}` }, "Hide"),
    );
  }

  let styled = false;
  function ensureStyle() {
    if (styled || typeof document === "undefined" || !document.head) return;
    styled = true;
    const el = document.createElement("style");
    // The app renders composer accessories outside the composer's centered
    // column, so the strip takes the same column itself: the composer's width
    // rule (Messages.module.css .composer, incl. its narrow-pane and compact
    // variants), centered, with a gap above the composer card.
    const S = "[data-buzz-host-workers-strip]";
    el.textContent = [
      "@keyframes buzz-host-workers-pulse{0%,100%{opacity:1}50%{opacity:.35}}",
      `${S}{box-sizing:border-box;width:min(calc(100% - 2 * var(--space-4)),var(--buzz-message-width,52rem));margin:0 auto var(--space-2)}`,
      `@media (max-width:40.625rem){${S}{width:min(calc(100% - 2 * var(--space-3)),var(--buzz-message-width,52rem))}}`,
      `html[data-message-density="compact"] ${S}{width:calc(100% - 2 * var(--space-4))}`,
    ].join("\n");
    document.head.appendChild(el);
  }

  /** Composer accessory: one block per orchestrating agent in this chat. */
  function WorkersStrip({ session, channelId, canOpen, open }) {
    const agents = React.useSyncExternalStore(orchAgents.subscribe, orchAgents.snapshot);
    const orchestrators = chatOrchestrators(session, channelId, agents);
    React.useEffect(ensureStyle, []);
    if (!orchestrators.length) return null;
    return h(
      "div",
      { "data-buzz-host-workers-strip": "", style: { display: "grid", gap: "var(--space-1)", minWidth: 0 } },
      ...orchestrators.map((agent) => h(AgentWorkers, { key: agent.pubkey, agent, channelId, canOpen, open })),
    );
  }

  return { WorkersStrip, AgentWorkers, orchAgents };
}
