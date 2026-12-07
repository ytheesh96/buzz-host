// Orchestrator: per-agent switch, worker task list and stop controls, shown
// as an agent-settings tab on self-hosted agents. Every call carries the
// agent's pubkey, so the shared client routes it to the machine that hosts
// that agent (pubkey → machine map), never to a remembered active machine.

export const ORCH_LIVE_STATUSES = new Set(["queued", "starting", "running"]);

const MAX_TASK_ROWS = 10;
const TAB_POLL_MS = 5000;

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

/** One line describing a worker task: status, worker, harness, model, error, and the latest step while live. */
export function taskSubtitle(task) {
  const step = ORCH_LIVE_STATUSES.has(task.status) ? task.latestStep?.title : "";
  return [task.status, task.workerName, task.runtime, task.model, task.error, step].filter(Boolean).join(" · ");
}

export function createOrchestrator({ React, client, uiKit, agentUi }) {
  const { h, Note } = uiKit;

  function OrchestratorSettings({ ui, agent }) {
    const pubkey = agent.pubkey;
    const name = agent.name || "the agent";
    const [info, setInfo] = React.useState();
    const [busy, setBusy] = React.useState("");
    const [error, setError] = React.useState("");
    const calls = React.useMemo(() => orchestratorCalls(client, pubkey), [pubkey]);
    const refresh = React.useCallback(
      async (signal) => {
        try {
          setInfo(await calls.tasks(signal));
          setError("");
        } catch (e) {
          if (!signal?.aborted) setError(String(e.message ?? e));
        }
      },
      [calls],
    );
    const anyLive = (info?.tasks ?? []).some((t) => ORCH_LIVE_STATUSES.has(t.status));
    // Reads once, then every few seconds while a worker runs, so steps and
    // statuses stay current while the tab is open.
    React.useEffect(() => {
      const controller = new AbortController();
      refresh(controller.signal);
      const timer = anyLive ? setInterval(() => refresh(controller.signal), TAB_POLL_MS) : undefined;
      return () => {
        clearInterval(timer);
        controller.abort();
      };
    }, [refresh, anyLive]);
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

    const on = info?.enabled === true;
    const tasks = info?.tasks ?? [];
    const liveCount = tasks.filter((t) => ORCH_LIVE_STATUSES.has(t.status)).length;
    const working = Boolean(busy);
    const state = !info
      ? ""
      : liveCount > 0
        ? ` ${liveCount} worker${liveCount === 1 ? "" : "s"} active now.`
        : tasks.length > 0
          ? ` ${tasks.length} recent task${tasks.length === 1 ? "" : "s"}.`
          : " No worker tasks yet.";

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
        action: { label: busy === "stop" ? "Stopping…" : "Stop all", onClick: () => void stopAll() },
      },
      ...tasks.slice(0, MAX_TASK_ROWS).map((t) => ({
        key: `task:${t.taskId}`,
        title: t.label || t.taskId,
        subtitle: taskSubtitle(t),
        action: ORCH_LIVE_STATUSES.has(t.status) && {
          label: busy === `cancel:${t.taskId}` ? "Cancelling…" : "Cancel",
          onClick: () => void cancel(t.taskId),
        },
      })),
    ].filter(Boolean);

    if (ui)
      return h(
        ui.SettingsGroup,
        null,
        ...rows.map((row) =>
          h(ui.PreferenceRow, {
            key: row.key,
            title: row.title,
            subtitle: row.subtitle,
            trailing:
              row.trailing ??
              (row.action && h(ui.Button, { size: "sm", disabled: working, onClick: row.action.onClick }, row.action.label)),
          }),
        ),
      );
    return h(
      "div",
      { style: { display: "grid", gap: "var(--space-2)" } },
      ...rows.map((row) =>
        h(
          "div",
          { key: row.key, style: { display: "flex", gap: "var(--space-3)", alignItems: "center", justifyContent: "space-between" } },
          h(
            "div",
            { style: { display: "grid", gap: 2, minWidth: 0 } },
            h("strong", null, row.title),
            h(Note, { tone: row.key === "orchestrator" && error ? "error" : undefined }, row.subtitle),
          ),
          row.trailing ?? (row.action && h("button", { type: "button", disabled: working, onClick: row.action.onClick }, row.action.label)),
        ),
      ),
    );
  }

  // Any agent the viewer owns can orchestrate, sandboxed agents included:
  // buzz-host keeps a sandboxed agent's workers to its owner's other
  // sandboxed agents on the same machine.
  function OrchestratorTab({ agent }) {
    const ui = agentUi?.();
    return h("div", { className: "grid gap-4 [container-type:inline-size]" }, h(OrchestratorSettings, { ui, agent }));
  }

  return { OrchestratorSettings, OrchestratorTab };
}
