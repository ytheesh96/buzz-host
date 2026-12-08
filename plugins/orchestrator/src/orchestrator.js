// Orchestrator: per-agent switch, worker task list and stop controls, shown
// as an agent-settings tab on self-hosted agents. Every call carries the
// agent's pubkey, so the shared client routes it to the machine that hosts
// that agent (pubkey → machine map), never to a remembered active machine.
//
// While a worker is live the tab re-reads its tasks every few seconds (only
// while the window is visible) and shows each worker's latest step and a
// ticking elapsed time; each row opens the worker's Solo chat.

export const ORCH_LIVE_STATUSES = new Set(["queued", "starting", "running"]);

const MAX_TASK_ROWS = 10;
/** How often the tab re-reads tasks while one of them is live. */
export const POLL_LIVE_MS = 4000;
const STEP_MAX_CHARS = 100;
const RESULT_MAX_CHARS = 140;

/**
 * The Orchestrator RPCs for one agent. Each call carries the agent's pubkey, so
 * the shared client routes it to the machine hosting that agent.
 */
export function orchestratorCalls(client, pubkey) {
  const tasks = (signal) => client.call("orchestrator.tasks", { pubkey }, { signal, timeoutMs: 30000 });
  const set = (enabled) => client.call("orchestrator.set", { pubkey, enabled }, { timeoutMs: 90000 });
  const cancel = (taskId) => client.call("orchestrator.cancel", { pubkey, taskId }, { timeoutMs: 20000 });
  const stopAll = (list) =>
    Promise.all((list ?? []).filter((t) => ORCH_LIVE_STATUSES.has(t.status)).map((t) => cancel(t.taskId)));
  return { tasks, set, cancel, stopAll };
}

/** "8s", "4m 05s", "1h 02m". */
export function formatElapsed(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** How long a task has run: from start (or queueing) until it ended, or until `now`. */
export function taskElapsed(task, now = Date.now()) {
  const start = Number(task?.startedAt) || Number(task?.createdAt) || 0;
  if (!start) return Number(task?.elapsedMs) || 0;
  const end = Number(task.endedAt) || now;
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

function clip(text, max) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** What a task is doing now (live), or what it came to (finished): one line. */
export function taskStep(task) {
  if (ORCH_LIVE_STATUSES.has(task.status)) {
    const step = clip(task.latestStep?.title, STEP_MAX_CHARS);
    if (step) return step;
    return task.status === "queued" ? "Waiting for a free worker…" : "Starting the worker…";
  }
  if (task.error) return clip(task.error, RESULT_MAX_CHARS);
  return clip(task.result?.text, RESULT_MAX_CHARS) || clip(task.stopReason, RESULT_MAX_CHARS);
}

/** "Running · 4m 12s · Running vitest shard 3 of 8" / "Done · 7m 02s · PR #12 opened". */
export function taskActivity(task, now = Date.now()) {
  return [statusText(task.status), formatElapsed(taskElapsed(task, now)), taskStep(task)].filter(Boolean).join(" · ");
}

/** Who runs it: worker agent, harness, model. */
export function taskSubtitle(task) {
  return [task.workerName, task.runtime, task.model].filter(Boolean).join(" · ");
}

/** The worker's Solo-chat channel: workerChannelId, else the channel in its buzz:// link. */
export function workerChannelOf(task) {
  if (typeof task?.workerChannelId === "string" && task.workerChannelId) return task.workerChannelId;
  if (typeof task?.link !== "string" || !task.link) return "";
  try {
    return new URL(task.link).searchParams.get("channel") || "";
  } catch {
    return "";
  }
}

/**
 * The app navigation target for a worker's Solo chat, in the viewer's current
 * community (`relaySnapshot` is the relay service's snapshot), or null.
 */
export function workerChatTarget(task, relaySnapshot) {
  return chatTarget(workerChannelOf(task), relaySnapshot);
}

/** The app navigation target for a chat by channel id, in the viewer's current community, or null. */
export function chatTarget(channelId, relaySnapshot) {
  const viewer = String(relaySnapshot?.viewer ?? "").toLowerCase();
  const origin = relaySnapshot?.origin;
  if (!channelId || relaySnapshot?.status !== "ready" || !/^[0-9a-f]{64}$/.test(viewer) || typeof origin !== "string" || !origin)
    return null;
  return { version: 1, kind: "conversation", scope: { viewer, communityOrigin: origin }, channelId };
}

const pageVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

/**
 * Re-reads an agent's tasks: on refresh(), then every `intervalMs` while any
 * task is live and the page is visible, and once more right after a live task
 * finishes (to pick up its final result). Nothing runs while no task is live;
 * a newer read aborts the one in flight; stop() aborts and cancels everything.
 */
export function createTaskPoller({
  load,
  onData,
  onError,
  intervalMs = POLL_LIVE_MS,
  isVisible = pageVisible,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
}) {
  let stopped = false;
  let timer = null;
  let controller = null;
  let live = new Set();

  const clear = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };
  const schedule = () => {
    clear();
    if (stopped || live.size === 0 || !isVisible()) return;
    timer = timers.setTimeout(() => {
      timer = null;
      void refresh();
    }, intervalMs);
  };

  async function refresh() {
    if (stopped) return;
    clear();
    controller?.abort();
    const mine = new AbortController();
    controller = mine;
    let finished = false;
    try {
      const info = await load(mine.signal);
      if (stopped || mine.signal.aborted) return;
      const next = new Set(
        (info?.tasks ?? []).filter((t) => t && ORCH_LIVE_STATUSES.has(t.status)).map((t) => t.taskId),
      );
      finished = [...live].some((id) => !next.has(id));
      live = next;
      onData(info);
    } catch (e) {
      if (stopped || mine.signal.aborted) return;
      onError(e);
    } finally {
      if (controller === mine) controller = null;
    }
    if (finished) return refresh();
    schedule();
  }

  return {
    refresh,
    /** Call on `visibilitychange`: pauses while hidden, catches up when shown. */
    visibilityChanged() {
      if (stopped) return;
      if (!isVisible()) clear();
      else if (live.size > 0 && timer === null && controller === null) void refresh();
    },
    stop() {
      stopped = true;
      clear();
      controller?.abort();
      controller = null;
    },
    get polling() {
      return timer !== null;
    },
    get liveCount() {
      return live.size;
    },
  };
}

const PULSE_CSS =
  "@keyframes buzz-orch-pulse{0%,100%{opacity:1}50%{opacity:.35}}" +
  "[data-buzz-orch-dot=live]{animation:buzz-orch-pulse 1.6s ease-in-out infinite}" +
  "@media (prefers-reduced-motion:reduce){[data-buzz-orch-dot=live]{animation:none}}";

const DOT_COLOR = {
  live: "var(--text-success, #30a46c)",
  done: "var(--text-subtle, #8b8d98)",
  failed: "var(--text-danger, #e5484d)",
};

/** live / done / failed: the dot and tone for a task. */
export function taskTone(task) {
  if (ORCH_LIVE_STATUSES.has(task.status)) return "live";
  return task.status === "completed" || task.status === "cancelled" ? "done" : "failed";
}

/**
 * `openChat(task)` opens a worker's Solo chat in the app and returns whether it
 * did; `canOpenChat(task)` says whether it can. Either may be absent.
 * `isEligible(agent)` gates the tab (self-hosted agents only).
 */
export function createOrchestrator({ React, client, uiKit, agentUi, openChat, canOpenChat, isEligible }) {
  const { h, Note } = uiKit;

  function OrchestratorSettings({ ui, agent, open, canOpen }) {
    const pubkey = agent.pubkey;
    const name = agent.name || "the agent";
    const eligible = isEligible ? isEligible(agent) !== false : true;
    const [info, setInfo] = React.useState();
    const [busy, setBusy] = React.useState("");
    const [error, setError] = React.useState("");
    const [now, setNow] = React.useState(() => Date.now());
    const calls = React.useMemo(() => orchestratorCalls(client, pubkey), [pubkey]);
    const poller = React.useRef(null);

    React.useEffect(() => {
      if (!eligible) return undefined;
      const p = createTaskPoller({
        load: calls.tasks,
        onData: (next) => {
          setInfo(next);
          setError("");
          setNow(Date.now());
        },
        onError: (e) => setError(String(e?.message ?? e)),
      });
      poller.current = p;
      void p.refresh();
      const onVisibility = () => p.visibilityChanged();
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
      return () => {
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
        p.stop();
        if (poller.current === p) poller.current = null;
      };
    }, [calls, eligible]);
    const refresh = React.useCallback(() => poller.current?.refresh(), []);

    const tasks = info?.tasks ?? [];
    const liveCount = tasks.filter((t) => ORCH_LIVE_STATUSES.has(t.status)).length;

    // Elapsed times count up between reads, while something is live and on screen.
    React.useEffect(() => {
      if (liveCount === 0) return undefined;
      const id = setInterval(() => {
        if (pageVisible()) setNow(Date.now());
      }, 1000);
      return () => clearInterval(id);
    }, [liveCount]);

    if (!eligible) return h(Note, null, "Orchestrator is available for self-hosted agents only.");

    const act = async (label, task) => {
      setBusy(label);
      setError("");
      try {
        await task();
      } catch (e) {
        setError(String(e.message ?? e));
      } finally {
        setBusy("");
      }
    };
    const toggle = () =>
      act("toggle", async () => {
        await calls.set(!info.enabled);
        await refresh();
      });
    const stopAll = () =>
      act("stop", async () => {
        await calls.stopAll(info?.tasks);
        await refresh();
      });

    const cancel = (taskId) =>
      act(`cancel:${taskId}`, async () => {
        await calls.cancel(taskId);
        await refresh();
      });

    // Open a worker's chat: the app's own link opener when it takes the link,
    // else app navigation to the channel, else a plain buzz:// link.
    const opener = (t) => {
      const link = typeof t.link === "string" ? t.link : "";
      if (link && open && canOpen?.(link)) return () => open(link);
      if (openChat && (canOpenChat?.(t) ?? true) && workerChannelOf(t)) return () => openChat(t);
      return null;
    };

    const on = info?.enabled === true;
    const working = Boolean(busy);
    const state = !info
      ? ""
      : liveCount > 0
        ? ` ${liveCount} worker${liveCount === 1 ? "" : "s"} active now.`
        : tasks.length > 0
          ? ` ${tasks.length} recent task${tasks.length === 1 ? "" : "s"}.`
          : " No worker tasks yet.";

    const lineStyle = { display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" };
    const taskRow = (t) => {
      const tone = taskTone(t);
      const activity = taskActivity(t, now);
      const meta = taskSubtitle(t);
      const openFn = opener(t);
      const link = typeof t.link === "string" && t.link ? t.link : "";
      const title = t.label || t.taskId;
      return {
        key: `task:${t.taskId}`,
        icon: h("span", {
          role: "img",
          "aria-label": statusText(t.status),
          title: statusText(t.status),
          "data-buzz-orch-dot": tone,
          style: { display: "inline-block", width: 8, height: 8, borderRadius: 999, flex: "none", background: DOT_COLOR[tone] },
        }),
        title,
        subtitle: h(
          "span",
          { "data-buzz-orch-task": t.taskId, style: { display: "grid", gap: 1, minWidth: 0 } },
          h(
            "span",
            { "data-buzz-orch-activity": "", title: activity, style: { ...lineStyle, ...(tone === "failed" ? { color: DOT_COLOR.failed } : {}) } },
            activity,
          ),
          meta && h("span", { style: { ...lineStyle, color: "var(--text-subtle)" } }, meta),
        ),
        actions: [
          openFn
            ? { label: "Open", aria: `Open the worker chat for ${title}`, onClick: openFn, always: true }
            : link
              ? { href: link, label: "Open", aria: `Open the worker chat for ${title}` }
              : null,
          ORCH_LIVE_STATUSES.has(t.status) && {
            label: busy === `cancel:${t.taskId}` ? "Cancelling…" : "Cancel",
            aria: `Cancel ${title}`,
            onClick: () => void cancel(t.taskId),
          },
        ].filter(Boolean),
      };
    };

    const rows = [
      {
        key: "orchestrator",
        title: "Orchestrator",
        subtitle: error
          ? error
          : !info
            ? "Reading from buzz-host…"
            : busy === "toggle"
              ? `Restarting ${name}…`
              : on
                ? `${name} delegates tasks as real Solo chats (on itself or any remote agent) across Claude, Codex, Hermes, and Antigravity.${state} Turning it off restarts ${name}.`
                : `Off: ${name} has no orchestration tools. Turning it on restarts ${name} and adds 7 orch_* tools to its sessions.`,
        trailing: info
          ? h(
              "button",
              {
                type: "button",
                role: "switch",
                "aria-checked": on,
                "aria-label": `Orchestrator for ${name}`,
                "data-buzz-ui": "",
                className: "buzz-switch-control",
                "data-checked": on ? "" : undefined,
                "data-unchecked": on ? undefined : "",
                "data-disabled": working ? "" : undefined,
                disabled: working,
                onClick: () => void toggle(),
              },
              h("span", { className: "buzz-switch-thumb", "data-checked": on ? "" : undefined }),
            )
          : error
            ? h(ui?.Button ?? "button", { size: "sm", type: "button", onClick: () => refresh() }, "Retry")
            : null,
      },
      liveCount > 0 && {
        key: "stop-workers",
        title: "Stop active workers",
        subtitle: `Cancels all ${liveCount} running or queued worker task${liveCount === 1 ? "" : "s"} for ${name}.`,
        actions: [{ label: busy === "stop" ? "Stopping…" : "Stop all", onClick: () => void stopAll() }],
      },
      ...tasks.slice(0, MAX_TASK_ROWS).map(taskRow),
    ].filter(Boolean);

    const Btn = ui?.Button ?? "button";
    const actionsOf = (row) =>
      row.trailing ??
      (row.actions?.length
        ? h(
            "span",
            { style: { display: "inline-flex", gap: "var(--space-2)", alignItems: "center" } },
            ...row.actions.map((a) =>
              a.href
                ? h("a", { key: a.label, href: a.href, className: "text-body-sm", "aria-label": a.aria }, a.label)
                : h(
                    Btn,
                    {
                      key: a.label,
                      type: "button",
                      ...(ui ? { size: "sm", variant: a.always ? "outline" : undefined } : {}),
                      disabled: working && !a.always,
                      "aria-label": a.aria,
                      onClick: a.onClick,
                    },
                    a.label,
                  ),
            ),
          )
        : null);

    const pulse = liveCount > 0 ? h("style", { key: "pulse" }, PULSE_CSS) : null;
    if (ui)
      return h(
        React.Fragment,
        null,
        pulse,
        h(
          ui.SettingsGroup,
          null,
          ...rows.map((row) =>
            h(ui.PreferenceRow, {
              key: row.key,
              icon: row.icon,
              title: row.title,
              subtitle: row.subtitle,
              trailing: actionsOf(row),
            }),
          ),
        ),
      );
    return h(
      "div",
      { style: { display: "grid", gap: "var(--space-2)" } },
      pulse,
      ...rows.map((row) =>
        h(
          "div",
          { key: row.key, style: { display: "flex", gap: "var(--space-3)", alignItems: "center", justifyContent: "space-between" } },
          row.icon ?? null,
          h(
            "div",
            { style: { display: "grid", gap: 2, minWidth: 0, flex: 1 } },
            h("strong", null, row.title),
            typeof row.subtitle === "string"
              ? h(Note, { tone: row.key === "orchestrator" && error ? "error" : undefined }, row.subtitle)
              : row.subtitle,
          ),
          actionsOf(row),
        ),
      ),
    );
  }

  // Any agent the viewer owns can orchestrate, sandboxed agents included:
  // buzz-host keeps a sandboxed agent's workers to its owner's other
  // sandboxed agents on the same machine.
  function OrchestratorTab({ agent, open, canOpen }) {
    const ui = agentUi?.();
    return h("div", { className: "grid gap-4 [container-type:inline-size]" }, h(OrchestratorSettings, { ui, agent, open, canOpen }));
  }

  return { OrchestratorSettings, OrchestratorTab };
}
