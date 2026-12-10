// Attention tab for self-hosted agents: Buzz's own Attention tab, fed from buzz-host.
// buzz-host runs Buzz's Attention for the agent and keeps its record in Buzz's
// format. Buzz's Attention plugin (bundled `buzz.watching`, with the owner's
// patch 0005) provides the tab as `attentionTab`; this module gives it the
// agent's record (`attention.view`), applies its edits (`attention.change`),
// and adds the on/off switch (a self-hosted agent restarts to gain or lose its
// tools) and a list of recent wakes on the server. Without that provider (stock
// Buzz, or Attention turned off) self-hosted agents show no Attention tab;
// their watches and timers still run on the server.

import { whileVisible } from "./visible.js";

export const relative = (at) => {
  if (!at) return "";
  const secs = Math.round(Date.now() / 1000 - at);
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return new Date(at * 1000).toLocaleDateString([], { month: "short", day: "numeric" });
};

export const WAKE_OUTCOME = { ok: "done", error: "failed", cancelled: "stopped", timeout: "timed out", lost: "lost", dropped: "dropped (busy)" };

/** Buzz's Attention tab factory, when this Buzz offers one. */
export function attentionTabFactory(ctx) {
  try {
    const provided = ctx.reflect?.get?.("attentionTab");
    return provided?.version === 1 ? provided : undefined;
  } catch {
    return undefined;
  }
}

export function createAttention({ React, client, ctx, Icon }) {
  const h = React.createElement;

  function AttentionTab(props) {
    const factory = attentionTabFactory(ctx);
    return factory ? h(NativeAttention, { ...props, factory }) : null;
  }

  /** buzz-host's view of one agent's Attention, as the source Buzz's tab
   * reads: snapshot (the agent in `running`, with its attention fields),
   * subscribe (polls while shown) and save (Buzz's AgentChange edits); and
   * `setting`, Buzz's Attention row for it: where it runs, and its switch. */
  function hostedAttention(pubkey) {
    let view;
    let agent;
    let error = "";
    let busy = false;
    let snapshot = Object.freeze({ status: "loading", classifier: "unavailable", running: [], agents: [] });
    let state = Object.freeze({ view, error });
    const listeners = new Set();
    let stopPolling;
    let shownAs = "";
    const emit = () => {
      for (const listener of [...listeners]) listener();
    };
    const build = () => {
      state = Object.freeze({ view, error, busy });
      if (!view || !agent) return;
      const r = view.record;
      const shown = Object.freeze({
        ...agent,
        attention: r.attention,
        skipped: r.skipped ?? {},
        timers: r.timers ?? {},
        ...(r.attentionHistory ? { attentionHistory: r.attentionHistory } : {}),
        ...(r.sourceRuns ? { sourceRuns: r.sourceRuns } : {}),
      });
      // buzz-host runs no message filters yet (Buzz then says so above them).
      snapshot = Object.freeze({ status: "ready", classifier: "unavailable", running: [shown], agents: [shown] });
    };
    const changed = () => {
      shownAs = "";
      build();
      emit();
    };
    // After a read: redraw for news, or for "3m ago" to move on.
    const changedSince = () => {
      const now = JSON.stringify([view, error, busy, Math.floor(Date.now() / 60_000)]);
      if (now === shownAs) return;
      changed();
      shownAs = now;
    };
    const refresh = async () => {
      try {
        view = await client.call("attention.view", { pubkey }, { timeoutMs: 30000 });
        error = "";
      } catch (e) {
        error = String(e.message ?? e);
      }
      changedSince();
    };
    const subscribe = (listener) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        void refresh();
        stopPolling = whileVisible(refresh, 10000);
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) stopPolling();
      };
    };
    // Turning it on or off restarts the agent, so its sessions gain or lose the tools.
    const toggle = async () => {
      if (busy || !view) return;
      busy = true;
      error = "";
      changed();
      try {
        await client.call("attention.set", { pubkey, enabled: !view.enabled }, { timeoutMs: 90000 });
      } catch (e) {
        error = String(e.message ?? e);
      }
      busy = false;
      await refresh();
    };
    const setting = (shown) => {
      const name = shown.name || "the agent";
      const on = view?.enabled === true;
      const work = on && view && (view.queued > 0 || view.inFlight.length > 0) ? ` ${view.inFlight.length} running · ${view.queued} waiting.` : "";
      return {
        subtitle: error
          ? error
          : busy
            ? `Restarting ${name}…`
            : on
              ? `Let ${name} watch for updates and check in on a schedule. Runs on your server, also while this computer is off.${work}`
              : `Off: ${name} has no Attention tools, and its saved watches and timers wake nothing. Turning it on restarts ${name}.`,
        trailing: h(
          "button",
          {
            type: "button",
            role: "switch",
            "aria-checked": on,
            "aria-label": `Attention for ${name}`,
            "data-buzz-ui": "",
            className: "buzz-switch-control",
            "data-checked": on ? "" : undefined,
            "data-unchecked": on ? undefined : "",
            "data-disabled": busy ? "" : undefined,
            disabled: busy,
            onClick: () => void toggle(),
          },
          h("span", { className: "buzz-switch-thumb", "data-checked": on ? "" : undefined }),
        ),
      };
    };
    return {
      source: {
        snapshot: () => snapshot,
        subscribe,
        async save(_key, change) {
          view = await client.call("attention.change", { pubkey, change }, { timeoutMs: 60000 });
          changed();
        },
      },
      setting,
      state: () => state,
      subscribe,
      setAgent(next) {
        if (next === agent) return;
        agent = next;
        changed();
      },
    };
  }

  function NativeAttention({ agent, factory }) {
    const pubkey = agent.pubkey;
    const store = React.useMemo(() => hostedAttention(pubkey), [pubkey]);
    const Tab = React.useMemo(() => factory.create(store.source, store.setting), [factory, store]);
    React.useEffect(() => store.setAgent(agent), [store, agent]);
    const { view, error } = React.useSyncExternalStore(store.subscribe, store.state, store.state);
    const page = (children) =>
      h("section", { "data-buzz-ui": "", className: "attention-page", "aria-label": "Attention on your server" }, h("div", { className: "attention-content" }, children));
    return h(
      React.Fragment,
      null,
      !view && error && page(h("p", { role: "alert", className: "text-body-sm text-danger" }, error)),
      h(Tab, { agent: { key: agent.key } }),
      view?.history.length > 0 &&
        page(
          h(
            "details",
            { className: "attention-watch-activity" },
            h(
              "summary",
              { className: "attention-disclosure text-body-sm text-subtle" },
              h("span", { className: "attention-disclosure-icon" }, h(Icon, { name: "clock" })),
              "Recent wakes on your server",
              h("span", { className: "attention-detail-preview" }, `${view.history.length}`),
              h(Icon, { name: "caret" }),
            ),
            h(
              "ol",
              { className: "attention-timeline" },
              ...view.history.slice(0, 30).map((wake, i) =>
                h(
                  "li",
                  { key: wake.id ?? i, className: "attention-timeline-event" },
                  h(
                    "div",
                    { className: "attention-activity-row" },
                    h(Icon, { name: wake.type === "timer" ? "clock" : "chat" }),
                    h(
                      "span",
                      { className: "attention-activity-summary text-body-sm text-secondary" },
                      `${wake.type === "timer" ? "Timer" : wake.type === "catch-up" ? `Catch-up (${wake.count} missed)` : "Watch"} ${String(wake.slug).replace(/^watch\//, "")} · ${wake.outcome ? WAKE_OUTCOME[wake.outcome] ?? wake.outcome : "running…"}${wake.text ? ` · ${wake.text}` : ""}`,
                    ),
                    h("span", { className: "attention-activity-time text-caption text-subtle" }, relative(wake.at)),
                  ),
                ),
              ),
            ),
          ),
        ),
    );
  }

  return { AttentionTab, available: () => !!attentionTabFactory(ctx), hostedAttention };
}
