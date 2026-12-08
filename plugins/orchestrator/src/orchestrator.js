// Orchestrator: per-agent switch, worker task list and stop controls, shown
// as an agent-settings tab on self-hosted agents, in the Attention tab's
// layout: a settings card with the switch, then one card per delegated task
// (title and status chip with its actions, live step, a Worker / Runtime /
// Started / Time row, and the result). Every call carries the agent's pubkey,
// so the shared client routes it to the machine that hosts that agent
// (pubkey → machine map), never to a remembered active machine.
//
// While a worker is live the tab re-reads its tasks every few seconds (only
// while the window is visible) and shows each worker's latest step and a
// ticking elapsed time; a task's title opens the worker's Solo chat and the
// worker's name its agent profile.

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
  const retry = (taskId) => client.call("orchestrator.retry", { pubkey, taskId }, { timeoutMs: 90000 });
  const stopAll = (list) =>
    Promise.all((list ?? []).filter((t) => ORCH_LIVE_STATUSES.has(t.status)).map((t) => cancel(t.taskId)));
  return { tasks, set, cancel, retry, stopAll };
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

/** live / done / failed / stopped: the status dot's tone for a task. */
export function taskTone(task) {
  if (ORCH_LIVE_STATUSES.has(task.status)) return "live";
  if (task.status === "completed") return "done";
  if (task.status === "cancelled") return "stopped";
  return "failed";
}

const TONE_COLOR = {
  live: "var(--affordance-accent-prominent)",
  done: "var(--text-success, #30a46c)",
  stopped: "var(--text-subtle, #8b8d98)",
  failed: "var(--text-danger, #e5484d)",
};

/**
 * The status chip's text: just the status ("Running", "Done"). The card's
 * Elapsed / Took column already shows how long the task has run.
 */
export function chipText(task) {
  return statusText(task.status);
}

/** The line under a task's title: its live step, why it stopped, or nothing (a result has its own row). */
export function taskSummary(task) {
  if (ORCH_LIVE_STATUSES.has(task.status)) return taskStep(task);
  if (task.error) return clip(task.error, RESULT_MAX_CHARS);
  if (task.status === "completed" && task.result?.text) return "";
  return clip(task.stopReason && task.stopReason !== task.status ? task.stopReason : "", RESULT_MAX_CHARS);
}

/** "4m ago", "2h ago", "Dec 3": when a task was handed out. */
export function startedAgo(task, now = Date.now()) {
  const at = Number(task?.createdAt) || Number(task?.startedAt) || 0;
  if (!at) return "";
  const secs = Math.max(0, Math.round((now - at) / 1000));
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
}

/** Failed, stopped or finished tasks can run again (the same brief, worker and chat). */
export const canRetry = (task) => Boolean(task) && !ORCH_LIVE_STATUSES.has(task.status);

// Only what the Attention tab's shared classes (Buzz's AttentionPage.css,
// exposed with agentUi) don't already cover.
const TAB_CSS = [
  "@keyframes buzz-orch-pulse{0%,100%{opacity:1}50%{opacity:.55}}",
  "[data-buzz-orch-dot=live]:not([data-queued]){animation:buzz-orch-pulse 1.8s ease-in-out infinite}",
  "@media (prefers-reduced-motion:reduce){[data-buzz-orch-dot=live]{animation:none}}",
  ".buzz-orch-cell{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".buzz-orch-time{font-variant-numeric:tabular-nums;text-align:end;white-space:nowrap}",
  ".buzz-orch-worker{display:inline-flex;align-items:center;gap:var(--space-2);min-width:0;max-width:100%;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:start}",
  "button.buzz-orch-worker{cursor:pointer}",
  "button.buzz-orch-worker:hover>span:last-child,button.buzz-orch-title:hover{text-decoration:underline}",
  ".buzz-orch-worker>span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  // Attention's .attention-actions has min-width:0, so in the head row the chip
  // could shrink below its text and spill past the card. Keep it whole; the
  // title takes the rest of the row and wraps.
  ".buzz-orch-chip{flex:none}",
  ".buzz-orch-head>h4{flex:1 1 0}",
  ".buzz-orch-title{min-width:0;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:start;cursor:pointer;overflow-wrap:anywhere}",
  ".buzz-orch-summary[data-tone=failed]{color:var(--text-danger)}",
  ".buzz-orch-avatar{display:grid;place-items:center;width:64px;height:64px;flex-shrink:0}",
  ".buzz-orch-result{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}",
  ".buzz-orch-more{justify-self:start}",
].join("");

/**
 * `openChat(task)` opens a worker's Solo chat in the app and returns whether it
 * did; `canOpenChat(task)` says whether it can. Either may be absent.
 * `isEligible(agent)` gates the tab (self-hosted agents only).
 */
export function createOrchestrator({ React, client, uiKit, agentUi, openChat, canOpenChat, isEligible }) {
  const { h, Note } = uiKit;

  /** The app's Button when it has one, else a plain button. */
  function Btn({ ui, variant, size, children, ...props }) {
    if (ui?.Button) return h(ui.Button, { variant, size, ...props }, children);
    return h("button", { type: "button", ...props }, children);
  }

  function Dot({ ui, task }) {
    const tone = taskTone(task);
    // Queued waits for a worker: Attention's Paused grey, no pulse.
    const queued = task.status === "queued";
    const style = { color: queued ? TONE_COLOR.stopped : TONE_COLOR[tone], flex: "none" };
    const common = {
      "data-buzz-orch-dot": tone,
      role: "img",
      "aria-label": statusText(task.status),
      ...(queued ? { "data-queued": "" } : tone === "live" ? { "data-accent": "citrus", "data-color-mode": "light" } : {}),
    };
    const Circle = ui?.icons?.CircleIcon;
    if (Circle) return h("span", { ...common, style: { display: "inline-flex", ...style } }, h(Circle, { size: 12, fill: "currentColor", strokeWidth: 0, "aria-hidden": "true" }));
    return h("span", { ...common, style: { ...style, display: "inline-block", width: 8, height: 8, borderRadius: 999, background: "currentColor" } });
  }

  /** The status chip (as Attention's Active / Paused): a menu of the task's actions where the app has menus. */
  function StatusChip({ ui, task, label, actions }) {
    const text = chipText(task);
    const Menu = ui?.Menu;
    const chip = (props = {}) =>
      h(
        Btn,
        { ui, variant: "subtle", size: "xs", "data-buzz-orch-status": task.status, ...props },
        h(Dot, { ui, task }),
        text,
      );
    if (!Menu || actions.length === 0) {
      return h(
        "div",
        { className: "attention-actions" },
        ...actions.map((a) =>
          a.href
            ? h("a", { key: a.id, href: a.href, className: "text-body-sm", "aria-label": a.aria }, a.text)
            : h(Btn, { key: a.id, ui, variant: "ghost", size: "sm", disabled: a.disabled, "aria-label": a.aria, onClick: a.onClick }, a.text),
        ),
        h(
          "span",
          { "data-buzz-orch-status": task.status, className: "text-body-sm", style: { display: "inline-flex", alignItems: "center", gap: "var(--space-1)", whiteSpace: "nowrap" } },
          h(Dot, { ui, task }),
          text,
        ),
      );
    }
    const safe = actions.filter((a) => !a.danger);
    const danger = actions.filter((a) => a.danger);
    const item = (a) =>
      a.href
        ? h(Menu.Item, { key: a.id, onClick: () => window.open?.(a.href) }, a.text)
        : h(Menu.Item, { key: a.id, tone: a.danger ? "danger" : undefined, disabled: a.disabled, onClick: a.onClick }, a.text);
    return h(
      "div",
      { className: "attention-actions buzz-orch-chip" },
      h(
        Menu.Root,
        null,
        h(Menu.Trigger, { render: chip({ "aria-label": `Task status for ${label}` }) }),
        h(
          Menu.Popup,
          { size: "compact", align: "end", "aria-label": `Task status for ${label}` },
          h(
            Menu.Group,
            null,
            h(Menu.GroupLabel, null, "Task"),
            ...safe.map(item),
            safe.length > 0 && danger.length > 0 ? h(Menu.Separator, { key: "sep" }) : null,
            ...danger.map(item),
          ),
        ),
      ),
    );
  }

  function Worker({ ui, task, openProfile }) {
    const name = task.workerName || "Worker";
    const avatar =
      ui?.ProfileAvatar && task.workerPubkey
        ? h(ui.ProfileAvatar, { pubkey: task.workerPubkey, name, agent: true, size: "compact" })
        : null;
    const inner = [avatar, h("span", { key: "n", className: "text-body-sm" }, name)];
    if (!openProfile) return h("span", { className: "buzz-orch-worker" }, ...inner);
    return h("button", { type: "button", className: "buzz-orch-worker", "aria-label": `View ${name} profile`, onClick: openProfile }, ...inner);
  }

  /** One delegated task, as Attention shows an Interest: title and status, summary, a table row, and a disclosure. */
  function TaskCard({ ui, task: t, now, actions, openTitle, openProfile }) {
    const label = t.label || t.taskId;
    const summary = taskSummary(t);
    const tone = taskTone(t);
    const result = !ORCH_LIVE_STATUSES.has(t.status) ? String(t.result?.text ?? "").trim() : "";
    const preview = result.split("\n").find((line) => line.trim()) ?? "";
    const caret = ui?.icons?.CaretRightIcon ? h(ui.icons.CaretRightIcon, { size: 16, "aria-hidden": true }) : null;
    const runtime = [t.runtime, t.model, t.host?.name ? `on ${t.host.name}` : ""].filter(Boolean).join(" · ");
    const card = h(
      "section",
      { className: "attention-interest", "aria-label": `Task ${label}`, "data-buzz-orch-task": t.taskId },
      h(
        "div",
        { className: "attention-interest-head buzz-orch-head" },
        h(
          "h4",
          { className: "text-label" },
          openTitle
            ? h("button", { type: "button", className: "buzz-orch-title", "aria-label": `Open the worker chat for ${label}`, onClick: openTitle }, label)
            : label,
        ),
        h(StatusChip, { ui, task: t, label, actions }),
      ),
      summary
        ? h(
            "p",
            { className: "attention-interest-summary buzz-orch-summary text-body-sm text-subtle", "data-tone": tone, "data-buzz-orch-activity": "" },
            summary,
          )
        : null,
      h(
        "div",
        { className: "attention-column-headings text-caption text-subtle" },
        h("h5", { className: "text-caption" }, "Worker"),
        h("span", null, "Runtime"),
        h("span", null, "Started"),
        h("span", { style: { textAlign: "end" } }, ORCH_LIVE_STATUSES.has(t.status) ? "Elapsed" : "Took"),
      ),
      h(
        "ul",
        { className: "attention-list", "aria-label": `${label} worker` },
        h(
          "li",
          { className: "attention-card" },
          h(
            "div",
            { className: "attention-table-row" },
            h("span", { className: "buzz-orch-cell" }, h(Worker, { ui, task: t, openProfile })),
            h("span", { className: "buzz-orch-cell text-body-sm text-subtle", title: runtime }, runtime || "—"),
            h("span", { className: "buzz-orch-cell text-body-sm text-subtle" }, startedAgo(t, now) || "—"),
            h("span", { className: "buzz-orch-time text-body-sm text-subtle" }, formatElapsed(taskElapsed(t, now))),
          ),
        ),
      ),
      result
        ? h(React.Fragment, null,
            h("h5", { className: "attention-section-label text-caption text-subtle" }, t.resultTruncated ? "Result (start)" : "Result"),
            h(
              "details",
              { className: "attention-instructions" },
              h(
                "summary",
                { className: "attention-disclosure text-body-sm text-subtle" },
                h("span", { className: "attention-instructions-preview" }, clip(preview, RESULT_MAX_CHARS)),
                caret,
              ),
              h("div", { className: "attention-markdown" }, h("p", { className: "buzz-orch-result text-body-sm" }, result)),
            ))
        : null,
    );
    return ui?.SettingsGroup ? h(ui.SettingsGroup, { layout: "cards" }, card) : h("div", { style: { border: "1px solid var(--border-standard)", borderRadius: 12 } }, card);
  }

  function OrchestratorSettings({ ui, agent, open, canOpen }) {
    const pubkey = agent.pubkey;
    const name = agent.name || "the agent";
    const eligible = isEligible ? isEligible(agent) !== false : true;
    const [info, setInfo] = React.useState();
    const [busy, setBusy] = React.useState("");
    const [error, setError] = React.useState("");
    const [showAll, setShowAll] = React.useState(false);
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
    const retry = (taskId) =>
      act(`retry:${taskId}`, async () => {
        await calls.retry(taskId);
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
    // The worker's name and avatar open its agent profile, as on delegation lines.
    const profileOpener = (t) => {
      const pk = String(t.workerPubkey ?? "").toLowerCase();
      const target = /^[0-9a-f]{64}$/.test(pk) ? `buzz:agent-profile:${pk}` : "";
      return target && open && canOpen?.(target) ? () => open(target) : null;
    };

    const on = info?.enabled === true;
    const working = Boolean(busy);
    const taskActions = (t) => {
      const title = t.label || t.taskId;
      const openFn = opener(t);
      const link = typeof t.link === "string" && t.link ? t.link : "";
      const live = ORCH_LIVE_STATUSES.has(t.status);
      return [
        openFn
          ? { id: "open", text: "Open worker chat", aria: `Open the worker chat for ${title}`, onClick: openFn }
          : link
            ? { id: "open", text: "Open worker chat", aria: `Open the worker chat for ${title}`, href: link }
            : null,
        live && {
          id: "cancel",
          danger: true,
          text: busy === `cancel:${t.taskId}` ? "Cancelling…" : "Cancel task",
          aria: `Cancel ${title}`,
          disabled: working,
          onClick: () => void cancel(t.taskId),
        },
        canRetry(t) && on && {
          id: "retry",
          text: busy === `retry:${t.taskId}` ? "Starting…" : t.status === "completed" ? "Run again" : "Retry",
          aria: `${t.status === "completed" ? "Run again" : "Retry"} ${title}`,
          disabled: working,
          onClick: () => void retry(t.taskId),
        },
      ].filter(Boolean);
    };

    const subtitle = error && !info
      ? error
      : !info
        ? "Reading from buzz-host…"
        : busy === "toggle"
          ? `Restarting ${name}…`
          : on
            ? `${name} hands self-contained tasks to Solo-chat workers on your self-hosted agents (itself included), on Claude, Codex, Hermes or Antigravity. Turning it off restarts ${name}.`
            : `Off: ${name} has no orchestration tools. Turning it on restarts ${name} and adds the orch_* tools to its sessions.`;

    const switchControl = info
      ? ui?.Switch
        ? h(ui.Switch, { "aria-label": `Orchestrator for ${name}`, checked: on, disabled: working, onCheckedChange: () => void toggle() })
        : h(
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
        ? h(Btn, { ui, size: "sm", onClick: () => refresh() }, "Retry")
        : null;

    // The header avatar: Attention's sonar while workers run, the agent's avatar otherwise.
    const headerArt =
      tasks.length === 0
        ? null
        : liveCount > 0 && ui?.AttentionSonar
          ? h(ui.AttentionSonar, { name, picture: agent.picture })
          : ui?.ProfileAvatar && pubkey
            ? h("span", { className: "buzz-orch-avatar" }, h(ui.ProfileAvatar, { pubkey, name, picture: agent.picture, agent: true, size: "default" }))
            : null;
    const header = h(
      "section",
      { className: "attention-setting", "aria-label": "Orchestrator settings" },
      headerArt,
      ui?.PreferenceRow
        ? h(ui.PreferenceRow, { title: "Orchestrator", subtitle, trailing: switchControl })
        : h(
            "div",
            { style: { display: "flex", gap: "var(--space-3)", alignItems: "center", justifyContent: "space-between", flex: 1, minWidth: 0 } },
            h("div", { style: { display: "grid", gap: 2, minWidth: 0 } }, h("strong", null, "Orchestrator"), h(Note, { tone: error ? "error" : undefined }, subtitle)),
            switchControl,
          ),
    );

    const recent = tasks.length - liveCount;
    const counts = [liveCount > 0 && `${liveCount} running`, recent > 0 && `${recent} finished`].filter(Boolean).join(" · ");
    const toolbar =
      tasks.length > 0
        ? h(
            "div",
            { className: "attention-agent-head" },
            h("h3", { className: "text-label" }, "Worker tasks", counts ? h("span", { className: "text-body-sm text-subtle" }, ` · ${counts}`) : null),
            liveCount > 0
              ? h(
                  Btn,
                  { ui, variant: "ghost", size: "sm", disabled: working, "aria-label": `Stop all ${liveCount} running or queued workers`, onClick: () => void stopAll() },
                  busy === "stop" ? "Stopping…" : "Stop all",
                )
              : null,
          )
        : null;

    const shown = showAll ? tasks : tasks.slice(0, MAX_TASK_ROWS);
    const hidden = tasks.length - shown.length;
    const empty =
      info && tasks.length === 0
        ? ui?.EmptyState
          ? h(
              "section",
              { "aria-label": "No worker tasks" },
              h(ui.EmptyState, {
                icon: ui.ProfileAvatar && pubkey ? h(ui.ProfileAvatar, { pubkey, name, picture: agent.picture, agent: true, size: "large" }) : null,
                title: "Orchestrator",
                description: on
                  ? `${name} hasn't handed out any tasks yet. Ask ${name} to give a self-contained task to a worker, and it shows up here with its worker, status and result.`
                  : `Turn on Orchestrator to let ${name} hand self-contained tasks to Solo-chat workers on your self-hosted agents. Each task shows up here with its worker, status and result.`,
              }),
            )
          : h(Note, null, on ? "No worker tasks yet." : "Orchestrator is off.")
        : null;

    return h(
      "div",
      { className: "attention-agent", "data-buzz-orch-tab": "" },
      h("style", null, TAB_CSS),
      ui?.SettingsGroup ? h(ui.SettingsGroup, { layout: "cards" }, header) : header,
      error && info ? h("p", { className: "text-body-sm text-danger", role: "alert" }, error) : null,
      toolbar,
      ...shown.map((t) =>
        h(TaskCard, {
          key: t.taskId,
          ui,
          task: t,
          now,
          actions: taskActions(t),
          openTitle: opener(t),
          openProfile: profileOpener(t),
        }),
      ),
      hidden > 0
        ? h(Btn, { ui, variant: "ghost", size: "sm", className: "buzz-orch-more", onClick: () => setShowAll(true) }, `Show ${hidden} more`)
        : null,
      empty,
    );
  }

  // Any agent the viewer owns can orchestrate, sandboxed agents included:
  // buzz-host keeps a sandboxed agent's workers to its owner's other
  // sandboxed agents on the same machine.
  function OrchestratorTab({ agent, open, canOpen }) {
    const ui = agentUi?.();
    return h(
      "section",
      { "data-buzz-ui": "", className: "attention-page", "aria-label": "Orchestrator" },
      h("div", { className: "attention-content" }, h(OrchestratorSettings, { ui, agent, open, canOpen })),
    );
  }

  return { OrchestratorSettings, OrchestratorTab };
}
