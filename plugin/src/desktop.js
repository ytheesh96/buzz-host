// Agent desktop: the desktop popup, the Desktop tab, and the in-chat preview.
import { storedUrl } from "./config.js";
import { buildTurns } from "./activity.js";
import { novncClient } from "./generated/novnc-client.js";

const HEX_PUBKEY = /^[0-9a-f]{64}$/i;

/** The removed Viewport page's id. A hidden page under it forwards old links to the popup. */
export const VIEWPORT_PAGE_ID = "desktops";

/** Route params of an old Viewport link (`{ pubkey?, take? }`), or null if invalid. */
export function parseViewportRoute(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  if (Object.keys(params).some((k) => k !== "pubkey" && k !== "take")) return null;
  const pubkey = typeof params.pubkey === "string" && HEX_PUBKEY.test(params.pubkey) ? params.pubkey.toLowerCase() : "";
  if (params.pubkey !== undefined && !pubkey) return null;
  if (params.take !== undefined && typeof params.take !== "boolean" && params.take !== "1" && params.take !== "true")
    return null;
  const take = params.take === true || params.take === "1" || params.take === "true";
  if (take && !pubkey) return null;
  return { pubkey, take };
}

export function validateViewportRoute(params) {
  return parseViewportRoute(params) !== null;
}

/** "<agent> <turn> <live|done> <threadRoot>" per desktop agent working on this request. */
export function previewKeys(snap, channelId, messageId, agents) {
  if (!snap?.turns || !messageId || !agents.size) return "";
  const latest = new Map();
  for (const t of snap.turns) {
    if (t.channelId !== channelId || !agents.has(t.agent) || !t.triggeringEventIds?.includes(messageId)) continue;
    const prev = latest.get(t.agent);
    if (!prev || t.timestamp > prev.timestamp) latest.set(t.agent, t);
  }
  return [...latest.values()]
    .map((t) => `${t.agent} ${t.turnId} ${t.state === "working" ? "live" : "done"} ${t.threadRootId ?? ""}`)
    .join("\n");
}

export function createDesktop({ React, client, ctx, uiKit, Btn, Icon }) {
  const { h, Note } = uiKit;

  // ----- Agent desktop: one inline live view per agent -----
  // Mounted in the desktop popup's stage (never monitor-wide browser
  // fullscreen). While someone has control, Esc goes to the remote desktop:
  // the stage stops it before the popup's Escape-to-close sees it.
  const viewers = new Map();
  function desktopViewer(pubkey) {
    let v = viewers.get(pubkey);
    if (!v) {
      v = createViewer(pubkey);
      viewers.set(pubkey, v);
    }
    return v;
  }
  ctx.effect(() => () => {
    for (const v of viewers.values()) v.dispose();
    viewers.clear();
  });

  function createViewer(pubkey) {
    const screen = document.createElement("div");
    screen.setAttribute("data-buzz-host-desktop-stage", "");
    screen.style.cssText = "width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:#000;outline:none";
    let rfb = null;
    let viewerId = "";
    let connecting = null;
    let state = { status: "off", mine: false, error: "", busy: "" };
    const listeners = new Set();
    const set = (patch) => {
      state = { ...state, ...patch };
      for (const l of listeners) l();
    };

    // While the user has control, keep Escape inside the remote desktop so no
    // Buzz ancestor listener intercepts it. noVNC's canvas handles keydown
    // first (target phase) and sends XK_ESCAPE to Xvnc before bubbling here.
    screen.addEventListener("keydown", (e) => {
      if (state.mine && e.key === "Escape") {
        e.stopPropagation();
      }
    });
    screen.addEventListener("pointerdown", () => {
      if (state.mine) rfb?.focus();
    });

    function repaint(r) {
      try {
        const d = r._display; // noVNC's Display: draw the whole back buffer again
        if (d?.width && d?.height) {
          d._damage(0, 0, d.width, d.height);
          d.flip();
        }
      } catch {}
    }
    function fit(r) {
      if (rfb !== r) return;
      try {
        r.scaleViewport = true; // rescales to the current box
      } catch {}
      repaint(r);
    }
    function refit() {
      const r = rfb;
      if (!r) return;
      // After layout, and again once any panel transition settles (WebKitGTK canvas repaint).
      requestAnimationFrame(() => requestAnimationFrame(() => fit(r)));
      setTimeout(() => fit(r), 250);
    }

    function connect() {
      if (rfb) return Promise.resolve();
      connecting ??= (async () => {
        set({ status: "connecting", error: "" });
        try {
          const v = await client.call("desktop.view", { pubkey }, { timeoutMs: 60000 });
          if (state.status !== "connecting") return; // disconnected meanwhile
          const { RFB } = novncClient();
          const desktopPath = v.ticket ? `/desktop?ticket=${encodeURIComponent(v.ticket)}` : v.path;
          let candidates = client.resolveUrlsForAgent
            ? await client.resolveUrlsForAgent(pubkey, desktopPath)
            : [];
          if (!candidates.length) {
            const baseUrl = (client.urlForAgent?.(pubkey) || storedUrl()).replace(/\/+$/, "");
            if (baseUrl) candidates = [{ routeType: "wss", url: `${baseUrl}${desktopPath}` }];
          }
          if (!candidates.length) {
            throw new Error("No buzz-host server URL configured for this agent desktop.");
          }
          if (state.status !== "connecting") return; // disconnected while resolving routes

          const startCandidate = (index) => {
            const candidate = candidates[index];
            let connected = false;
            let r;
            try {
              r = new RFB(screen, candidate.url, { wsProtocols: ["binary"], shared: true });
            } catch (err) {
              if (index + 1 < candidates.length) {
                startCandidate(index + 1);
                return;
              }
              throw err;
            }
            r.viewOnly = true;
            r.scaleViewport = true;
            r.resizeSession = false;
            r.background = "#000";
            r.addEventListener("connect", () => {
              if (rfb !== r) return;
              connected = true;
              set({ status: "live" });
              refit();
            });
            r.addEventListener("disconnect", (e) => {
              if (rfb !== r) return;
              if (!connected && index + 1 < candidates.length && state.status === "connecting") {
                rfb = null;
                try {
                  startCandidate(index + 1);
                  return;
                } catch {}
              }
              rfb = null;
              viewerId = "";
              set({
                status: "off",
                mine: false,
                error: e.detail?.clean
                  ? ""
                  : "The desktop view closed (the desktop stopped, another viewer took over, or the connection dropped).",
              });
            });
            rfb = r;
          };

          viewerId = v.viewer;
          startCandidate(0);
        } catch (e) {
          rfb = null;
          viewerId = "";
          set({ status: "off", error: String(e.message ?? e) });
          throw e;
        } finally {
          connecting = null;
        }
      })();
      return connecting;
    }

    function disconnect() {
      const r = rfb;
      rfb = null;
      viewerId = "";
      try {
        r?.disconnect(); // buzz-host hands control back when the view closes
      } catch {}
      set({ status: "off", mine: false });
    }

    async function lease(take) {
      if (!viewerId) return;
      const r = await client.call("desktop.lease", { pubkey, viewer: viewerId, take }, { timeoutMs: 20000 });
      if (rfb) rfb.viewOnly = !r.mine;
      set({ mine: r.mine });
      if (r.mine) rfb?.focus();
    }

    const act = (label, task) => {
      set({ busy: label, error: "" });
      return Promise.resolve()
        .then(task)
        .catch((e) => set({ error: String(e.message ?? e) }))
        .finally(() => set({ busy: "" }));
    };

    function open({ take = false } = {}) {
      return act(take ? "take" : "watch", async () => {
        await connect();
        if (take && !state.mine) await lease(true);
      });
    }

    const takeOver = () =>
      act("take", async () => {
        await connect();
        await lease(true);
      });

    const handBack = () =>
      act("back", async () => {
        await lease(false);
      });

    function attach(host) {
      if (!host) return () => {};
      if (screen.parentNode !== host) host.replaceChildren(screen);
      let observer = null;
      if (typeof ResizeObserver === "function") {
        observer = new ResizeObserver(() => refit());
        observer.observe(host);
      }
      refit();
      return () => {
        observer?.disconnect();
        if (screen.parentNode === host) screen.remove();
        disconnect();
      };
    }

    return {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => state,
      attach,
      refit,
      open,
      connect: () => open({ take: false }),
      disconnect,
      takeOver,
      handBack,
      dispose() {
        screen.remove();
        disconnect();
        listeners.clear();
      },
    };
  }

  // ----- Desktop popup: the live desktop with a side pane to steer the agent -----
  // One popup at a time. `turn` names the conversation the agent works in
  // ({ channelId, threadRootId }); a message sent from the side pane goes to
  // exactly that scope, so it steers the running turn instead of starting a
  // separate session.
  const popupStore = (() => {
    let state = null;
    const listeners = new Set();
    return {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => state,
      set(next) {
        state = next;
        for (const l of listeners) l();
      },
    };
  })();
  // The app overlay mounts one popup host for the whole app. Without it (a
  // build that doesn't bundle this plugin), the component that opened the
  // popup draws it while it stays mounted.
  let overlayHost = false;
  let opened = 0;

  function openDesktop(pubkey, { take = false, turn, owner } = {}) {
    if (typeof pubkey !== "string" || !HEX_PUBKEY.test(pubkey)) return;
    popupStore.set({
      key: ++opened,
      pubkey: pubkey.toLowerCase(),
      take: take === true,
      turn: turn?.channelId ? { channelId: turn.channelId, threadRootId: turn.threadRootId || "" } : null,
      owner,
    });
  }
  const closeDesktop = () => popupStore.set(null);
  // Identifies the component that opened the popup, for the no-overlay fallback.
  const usePopupOwner = () => React.useRef({}).current;

  function relaySnapshot() {
    try {
      return ctx.reflect?.get?.("relay")?.snapshot?.();
    } catch {
      return undefined;
    }
  }

  /** The owner's DM with `pubkey`, if the session knows one. */
  function directMessageWith(session, pubkey) {
    try {
      const viewer = session?.viewer;
      const { channels } = session.channels.list();
      return channels.find((c) => {
        if (c.channelType !== "dm") return false;
        // `participants` lists the DM's other members; `members` everyone.
        if (c.participants?.length) return c.participants.length === 1 && c.participants[0] === pubkey;
        const members = c.members ?? [];
        return members.includes(pubkey) && members.every((m) => m === pubkey || m === viewer) && members.length <= 2;
      });
    } catch {
      return undefined;
    }
  }

  function DesktopPopupHost({ owner } = {}) {
    const popup = React.useSyncExternalStore(popupStore.subscribe, popupStore.snapshot);
    if (!popup) return null;
    if (owner !== undefined ? popup.owner !== owner : !overlayHost) return null;
    return h(DesktopPopup, { key: popup.key, ...popup, close: closeDesktop });
  }

  function DesktopPopup({ pubkey, take, turn, close }) {
    const conversation = ctx.conversation;
    const ui = conversation?.ui;
    const agents = React.useSyncExternalStore(desktopAgents.subscribe, desktopAgents.snapshot);
    const name = agents.get(pubkey)?.name || pubkey.slice(0, 8);
    const viewer = desktopViewer(pubkey);
    const view = React.useSyncExternalStore(viewer.subscribe, viewer.snapshot);
    const stageRef = React.useRef(null);
    const [paneOpen, setPaneOpen] = React.useState(true);
    const [stopping, setStopping] = React.useState(false);
    const [stopError, setStopError] = React.useState("");
    const relay = relaySnapshot();
    const session = relay?.session;
    const scope = relay?.scope ?? session?.scope;
    // Where the side pane reads and posts: the turn's own scope, else the
    // owner's DM with the agent.
    const chat = React.useMemo(() => {
      if (turn) return { channelId: turn.channelId, threadRootId: turn.threadRootId || undefined };
      const dm = session && directMessageWith(session, pubkey);
      return dm ? { channelId: dm.id, channelName: dm.name || name } : null;
    }, [turn, session, pubkey, name]);

    React.useEffect(() => {
      const el = stageRef.current;
      if (!el) return undefined;
      const detach = viewer.attach(el);
      void viewer.open({ take });
      return detach;
    }, [viewer, take]);
    React.useEffect(() => {
      viewer.refit();
    }, [paneOpen, viewer]);

    const stop = async () => {
      setStopping(true);
      setStopError("");
      try {
        await client.call(
          "interrupt",
          { pubkey, channelId: turn.channelId, threadRootId: turn.threadRootId || undefined },
          { timeoutMs: 20000 },
        );
      } catch (e) {
        setStopError(String(e.message ?? e));
      } finally {
        setStopping(false);
      }
    };

    const live = view.status === "live";
    const working = Boolean(view.busy);
    const actions = h(
      React.Fragment,
      null,
      live &&
        h(
          "span",
          {
            "data-buzz-host-popup-status": view.mine ? "control" : "live",
            className: "text-caption",
            style: {
              display: "inline-flex", alignItems: "center", gap: 4, padding: "1px 8px", borderRadius: 999,
              whiteSpace: "nowrap", background: "var(--surface-inset, rgba(128,128,128,.14))", color: "var(--text-secondary)",
            },
          },
          h("span", { "aria-hidden": "true", style: { width: 6, height: 6, borderRadius: 999, background: "#e5484d" } }),
          view.mine ? "Live · You have control" : "Live",
        ),
      live &&
        (view.mine
          ? h(Btn, { size: "sm", variant: "outline", disabled: working, onClick: () => void viewer.handBack() },
              view.busy === "back" ? "Handing back…" : "Hand back")
          : h(Btn, { size: "sm", variant: "prominent", disabled: working, onClick: () => void viewer.takeOver() },
              view.busy === "take" ? "Taking over…" : "Take over")),
      turn &&
        h(Btn, { size: "sm", variant: "ghost", disabled: stopping, onClick: stop, "aria-label": "Stop the agent's turn" },
          stopping ? "Stopping…" : "Stop"),
    );

    const stage = h(
      "div",
      {
        "data-buzz-host-popup-stage": "",
        style: { position: "relative", width: "100%", height: "100%", minWidth: 0, minHeight: 0, display: "grid", placeItems: "center" },
      },
      // noVNC's host; React never manages its children.
      h("div", {
        ref: stageRef,
        style: { position: "absolute", inset: 0, display: live || view.status === "connecting" ? "block" : "none" },
      }),
      view.status === "connecting" &&
        h("div", { className: "ui-card", style: { position: "relative", zIndex: 1, padding: "var(--space-3) var(--space-4)" } },
          h("span", { className: "text-body-sm text-secondary" }, `Connecting to ${name}’s desktop…`)),
      view.status === "off" &&
        h(
          "div",
          { style: { position: "relative", zIndex: 1, display: "grid", gap: "var(--space-3)", justifyItems: "center", textAlign: "center", maxWidth: "28rem" } },
          view.error && h(Note, { tone: "error" }, view.error),
          h(Btn, { variant: "prominent", disabled: working, onClick: () => void viewer.open() }, view.busy === "watch" ? "Opening…" : "Open desktop"),
        ),
      stopError && h("div", { style: { position: "absolute", insetInline: 16, bottom: 16, zIndex: 2 } }, h(Note, { tone: "error" }, stopError)),
    );

    let pane =
      chat && session && scope
        ? ui?.Chat
          ? h(ui.Chat, {
              session,
              scope,
              channelId: chat.channelId,
              channelName: chat.channelName,
              threadRootId: chat.threadRootId,
              label: `Message ${name}`,
            })
          : chat.threadRootId && ui?.Thread
            ? h(ui.Thread, { session, scope, channelId: chat.channelId, channelName: chat.channelName ?? "", messageId: chat.threadRootId })
            : ui?.Conversation && ui?.Composer
              ? h(ui.Conversation, { session, scope, channelId: chat.channelId, channelName: chat.channelName }, () =>
                  h(ui.Composer, {
                    session,
                    scope,
                    channelId: chat.channelId,
                    channelName: chat.channelName ?? "",
                    ...(chat.threadRootId ? { threadRootId: chat.threadRootId } : {}),
                    label: `Message ${name}`,
                  }))
              : null
        : null;

    const title = `${name}’s desktop`;
    if (pane && InPopupPane) pane = h(InPopupPane.Provider, { value: true }, pane);
    if (ui?.ReviewViewer)
      return h(ui.ReviewViewer, {
        title,
        actions,
        stage,
        aside: pane
          ? {
              title: turn ? "Conversation" : "Messages",
              icon: Icon ? h(Icon, { name: "chat", size: 20 }) : undefined,
              open: paneOpen,
              onOpenChange: setPaneOpen,
              content: pane,
            }
          : undefined,
        onClose: close,
      });
    return h(FallbackPopup, { title, actions, stage, pane, paneOpen, setPaneOpen, close });
  }

  // A plain modal for an app without `conversation.ui.ReviewViewer`.
  function FallbackPopup({ title, actions, stage, pane, paneOpen, setPaneOpen, close }) {
    const dialogRef = React.useRef(null);
    React.useEffect(() => {
      dialogRef.current?.focus({ preventScroll: true });
    }, []);
    const content = h(
      "div",
      {
        role: "presentation",
        style: { position: "fixed", inset: 0, zIndex: 1000, display: "grid", placeItems: "center", padding: "2rem", background: "rgba(0,0,0,.6)" },
        onMouseDown: (e) => {
          if (e.button === 0 && e.target === e.currentTarget) close();
        },
      },
      h(
        "section",
        {
          ref: dialogRef,
          role: "dialog",
          "aria-modal": "true",
          "aria-label": title,
          tabIndex: -1,
          // The stage keeps Escape while someone controls the desktop (it stops the event).
          onKeyDown: (e) => {
            if (e.key === "Escape" && !e.defaultPrevented) {
              e.stopPropagation();
              close();
            }
          },
          style: {
            display: "grid", gridTemplateRows: "auto minmax(0,1fr)", gridTemplateColumns: pane && paneOpen ? "minmax(0,1fr) 24rem" : "minmax(0,1fr)",
            width: "min(96rem,100%)", height: "100%", overflow: "hidden", borderRadius: "var(--radius-card, 12px)",
            background: "var(--surface-panel, #1b1b1b)", boxShadow: "var(--elevation-popover)", outline: "none",
          },
        },
        h(
          "header",
          { "data-buzz-ui": "", className: "panel-header", style: { gridColumn: "1 / -1", display: "flex", alignItems: "center", gap: "var(--space-2)" } },
          h("h2", { className: "text-label text-primary", style: { margin: 0, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, title),
          actions,
          pane &&
            h(Btn, { size: "sm", variant: "ghost", "aria-pressed": paneOpen, "aria-label": paneOpen ? "Hide conversation" : "Show conversation", onClick: () => setPaneOpen(!paneOpen) },
              Icon ? h(Icon, { name: "sidebarRight", size: 16 }) : "Conversation"),
          h(Btn, { size: "sm", variant: "ghost", "aria-label": "Close", onClick: close }, Icon ? h(Icon, { name: "x", size: 16 }) : "Close"),
        ),
        h("div", { style: { minWidth: 0, minHeight: 0, background: "#000", padding: "var(--space-4)" } }, stage),
        pane && paneOpen &&
          h("aside", { "aria-label": "Conversation", style: { display: "flex", flexDirection: "column", minHeight: 0, borderInlineStart: "1px solid var(--border-standard)" } }, pane),
      ),
    );
    return content;
  }

  // ----- Desktop, in the agent's Settings / Desktop tab -----
  function DesktopSettings({ ui, agent }) {
    const pubkey = agent.pubkey;
    const name = agent.name || "the agent";
    const machine = client.machineFor?.(pubkey);
    const desktopUnsupported =
      machine?.capabilities?.desktop === false || machine?.platform === "darwin";
    const viewer = desktopViewer(pubkey);
    const view = React.useSyncExternalStore(viewer.subscribe, viewer.snapshot);
    const popupOwner = usePopupOwner();
    const [info, setInfo] = React.useState();
    const [busy, setBusy] = React.useState("");
    const [error, setError] = React.useState("");
    const refresh = React.useCallback(
      async (signal) => {
        if (desktopUnsupported) return;
        try {
          setInfo(await client.call("desktop.status", { pubkey }, { signal, timeoutMs: 30000 }));
          setError("");
        } catch (e) {
          if (!signal?.aborted) setError(String(e.message ?? e));
        }
      },
      [pubkey, desktopUnsupported],
    );
    React.useEffect(() => {
      if (desktopUnsupported) return undefined;
      const controller = new AbortController();
      refresh(controller.signal);
      return () => controller.abort();
    }, [refresh, desktopUnsupported]);
    if (desktopUnsupported) {
      const hostName = machine?.name || "this machine";
      const subtitle = `${name} runs on ${hostName} (macOS). Virtual Linux desktops in Viewport are only available on Linux hosts.`;
      if (ui) {
        return h(
          ui.SettingsGroup,
          null,
          h(ui.PreferenceRow, { title: "Desktop unavailable on macOS", subtitle }),
        );
      }
      return h(Note, null, subtitle);
    }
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
        const enabled = !info.enabled;
        if (!enabled) viewer.disconnect();
        setInfo(await client.call("desktop.set", { pubkey, enabled }, { timeoutMs: 90000 }));
      });
    const stop = () =>
      act("stop", async () => {
        viewer.disconnect();
        await client.call("desktop.stop", { pubkey }, { timeoutMs: 30000 });
        await refresh();
      });

    const on = info?.enabled === true;
    const working = Boolean(busy || view.busy);
    const state = !info
      ? ""
      : info.lease?.holder === "human"
        ? " Someone has taken over."
        : info.running
          ? " Running now."
          : " Stopped; it starts when used.";
    const rows = [
      {
        key: "desktop",
        title: "Desktop",
        subtitle: error
          ? error
          : !info
            ? "Reading from buzz-host…"
            : busy === "toggle"
              ? `Restarting ${name}…`
              : on
                ? `${name} has its own Linux desktop on your server (Xfce and a browser) and uses it through computer tools, never your screen.${state} Turning it off stops it and restarts ${name}.`
                : `Off: ${name} has no computer tools. Turning it on restarts ${name} and adds about 65 tools to its sessions.`,
        trailing: info
          ? h(
              "button",
              {
                type: "button",
                role: "switch",
                "aria-checked": on,
                "aria-label": `Desktop for ${name}`,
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
      on && {
        key: "open",
        title: "Open desktop",
        subtitle: `Opens ${name}'s desktop in a popup, beside your messages with ${name}. Take over there to use it yourself, for example to sign in to a site for the agent.`,
        action: { label: "Open", onClick: () => openDesktop(pubkey, { owner: popupOwner }) },
      },
      on &&
        info.running && {
          key: "stop",
          title: "Stop desktop",
          subtitle: "Closes its apps and browser. It starts again the next time it's used.",
          action: { label: busy === "stop" ? "Stopping…" : "Stop", onClick: () => void stop() },
        },
    ].filter(Boolean);

    const popupHost = !overlayHost && h(DesktopPopupHost, { owner: popupOwner });
    if (ui)
      return h(
        ui.SettingsGroup,
        null,
        popupHost,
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
      popupHost,
      ...rows.map((row) =>
        h(
          "div",
          { key: row.key, style: { display: "flex", gap: "var(--space-3)", alignItems: "center", justifyContent: "space-between" } },
          h("div", { style: { display: "grid", gap: 2, minWidth: 0 } }, h("strong", null, row.title), h(Note, { tone: row.key === "desktop" && error ? "error" : undefined }, row.subtitle)),
          row.trailing ?? (row.action && h("button", { type: "button", disabled: working, onClick: row.action.onClick }, row.action.label)),
        ),
      ),
    );
  }

  // ----- In-chat preview of the agent's desktop -----
  // Agents with a desktop, by pubkey: { name, running, human }. `running`:
  // its desktop is up; `human`: someone has control of it.
  const desktopAgents = (() => {
    let agents = new Map();
    let checkedAt = 0;
    let loading = null;
    const listeners = new Set();
    // Card status dots want fresher running state than previews' names.
    let watchers = 0;
    let timer;
    const same = (a, b) => a && b && a.name === b.name && a.running === b.running && a.human === b.human;
    const load = (maxAge = 60000) => {
      if (loading || Date.now() - checkedAt < maxAge) return;
      loading = client
        .call("list", {}, { timeoutMs: 20000, allMachines: true })
        .then((r) => {
          const next = new Map(
            (r.agents ?? [])
              .filter((a) => a.desktop && a.desktopSupported !== false && typeof a.pubkey === "string")
              .map((a) => [
                a.pubkey.toLowerCase(),
                { name: a.name || "", running: a.desktopRunning === true, human: a.desktopLease?.holder === "human" },
              ]),
          );
          checkedAt = Date.now();
          if (next.size !== agents.size || [...next].some(([p, a]) => !same(agents.get(p), a))) {
            agents = next;
            for (const l of listeners) l();
          }
        })
        .catch(() => (checkedAt = Date.now() - 45000)) // retry in about 15 s
        .finally(() => (loading = null));
    };
    return {
      subscribe(listener) {
        listeners.add(listener);
        load();
        return () => listeners.delete(listener);
      },
      /** Like `subscribe`, and polls every 15 s while anyone watches. */
      watch(listener) {
        listeners.add(listener);
        load(15000);
        if (watchers++ === 0) timer = setInterval(() => load(15000), 15000);
        return () => {
          listeners.delete(listener);
          if (--watchers === 0) clearInterval(timer);
        };
      },
      snapshot: () => agents,
    };
  })();
  // Set inside the popup's own side pane: the desktop is already open beside it.
  const InPopupPane = React.createContext ? React.createContext(false) : null;
  const useInPopupPane = () => (InPopupPane && React.useContext ? React.useContext(InPopupPane) : false);
  const stills = new Map(); // turnId -> the last still seen (survives a row remount)
  const turnStarts = new Map(); // turnId -> ms
  const noSubscribe = () => () => {};

  // Buzz's incoming-message geometry (Messages.module.css, hashed), so the card
  // lines up under the activity bubble; padding if a future Buzz renames it.
  let rowClasses;
  let rowLookedAt = 0;
  function messageRowClasses() {
    if (rowClasses || Date.now() - rowLookedAt < 5000) return rowClasses;
    rowLookedAt = Date.now();
    const modules = new Map();
    const scan = (rules) => {
      for (const rule of rules) {
        for (const [name, local, hash] of rule.selectorText?.matchAll(
          /\._(message|messageGutter|messageBody|messageContent|messageAvatar|messageBubble)_([a-z0-9]+)_\d+/g,
        ) ?? []) {
          const found = modules.get(hash) ?? {};
          found[local] ??= name.slice(1);
          modules.set(hash, found);
        }
        if (rule.cssRules) scan(rule.cssRules);
      }
    };
    for (const sheet of document.styleSheets) {
      try {
        scan(sheet.cssRules);
      } catch {}
    }
    rowClasses = [...modules.values()].find(
      (c) => c.message && c.messageGutter && c.messageBody && c.messageContent && c.messageAvatar && c.messageBubble,
    );
    return rowClasses;
  }
  function PreviewRow({ layout, children }) {
    const c = messageRowClasses();
    if (!c) return h("div", { style: { paddingInlineStart: "3.25rem", paddingBlock: "var(--space-1)" } }, children);
    return h(
      "div",
      { className: c.message, "data-layout": layout ?? "timeline", "data-stack-previous": "true" },
      h("span", { className: c.messageGutter }),
      h(
        "div",
        { className: c.messageBody },
        h(
          "div",
          { className: c.messageContent },
          h("div", { className: c.messageAvatar, "aria-hidden": "true" }),
          h("div", { className: c.messageBubble, style: { background: "none", padding: 0, border: "none", boxShadow: "none" } }, children),
        ),
      ),
    );
  }

  function DesktopPreview(props) {
    const inPane = useInPopupPane();
    if (inPane) return null;
    return h(DesktopPreviewRows, props);
  }
  function DesktopPreviewRows(props) {
    const { session, channelId, message } = props;
    const agents = React.useSyncExternalStore(desktopAgents.subscribe, desktopAgents.snapshot);
    const activity = session?.agentActivity;
    const keys = React.useSyncExternalStore(activity?.subscribe ?? noSubscribe, () =>
      previewKeys(activity?.snapshot(), channelId, message?.id, agents),
    );
    if (!keys) return null;
    return h(
      React.Fragment,
      null,
      ...keys.split("\n").map((k) => h(PreviewCard, { key: k.split(" ").slice(0, 2).join(" "), entry: k, session, channelId, layout: props.messageLayout })),
    );
  }

  function PreviewCard({ entry, session, channelId, layout }) {
    const [pubkey, turnId, phase, threadRootId] = entry.split(" ");
    const live = phase === "live";
    // When the turn started: from its activity records, else when first seen here.
    const since = React.useMemo(() => {
      if (!turnStarts.has(turnId)) {
        let at;
        try {
          at = buildTurns(session.agentActivity.snapshot().records, pubkey).find((t) => t.id === turnId)?.at;
        } catch {}
        turnStarts.set(turnId, Number.isFinite(at) ? at - 2000 : Date.now() - 5000);
      }
      return turnStarts.get(turnId);
    }, [turnId, pubkey, session]);
    const [still, setStill] = React.useState(() => stills.get(turnId));
    const popupOwner = usePopupOwner();
    const turn = { channelId, threadRootId };
    const open = (take = false) => openDesktop(pubkey, { take, turn, owner: popupOwner });
    const [stopping, setStopping] = React.useState(false);
    const [error, setError] = React.useState("");

    React.useEffect(() => {
      if (!live) return undefined;
      let stopped = false;
      let timer;
      const tick = async () => {
        if (stopped) return;
        let wait = 2500;
        if (document.visibilityState !== "hidden") {
          try {
            const prev = stills.get(turnId);
            const r = await client.call(
              "desktop.snapshot",
              { pubkey, width: 480, since, etag: prev?.etag, channelId, threadRootId: threadRootId || undefined },
              { timeoutMs: 15000 },
            );
            if (stopped) return;
            if (r.running && r.lastUse?.at >= since && (r.image || (r.same && prev))) {
              const next = {
                ...prev,
                ...(r.image ? { image: r.image, etag: r.etag, width: r.width, height: r.height } : {}),
                at: r.at,
                lease: r.lease,
              };
              stills.set(turnId, next);
              setStill(next);
              wait = 1500;
            }
          } catch {
            wait = 5000;
          }
        }
        if (!stopped) timer = setTimeout(tick, wait);
      };
      tick();
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    }, [live, pubkey, turnId, since, channelId, threadRootId]);

    if (!still?.image) return null;
    const humanHas = still.lease?.holder === "human";
    const stop = async () => {
      setStopping(true);
      setError("");
      try {
        await client.call("interrupt", { pubkey, channelId, threadRootId: threadRootId || undefined }, { timeoutMs: 20000 });
      } catch (e) {
        setError(String(e.message ?? e));
      } finally {
        setStopping(false);
      }
    };
    const time = new Date(still.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return h(
      PreviewRow,
      { layout },
      h(
        "div",
        {
          className: "ui-card",
          "data-buzz-host-preview": live ? "live" : "last",
          // Shrinks to fit a narrow column; never wider than the picture.
          style: {
            display: "grid", gap: "var(--space-2)", padding: "var(--space-2)", boxSizing: "border-box", minWidth: 0,
            width: `min(100%, calc(${live ? 320 : 200}px + 2 * var(--space-2)))`,
          },
        },
        h(
          "button",
          {
            type: "button",
            onClick: () => open(),
            title: "Open desktop",
            "aria-label": live ? "Open the agent's live desktop" : "Open the agent's desktop",
            style: {
              all: "unset",
              boxSizing: "border-box",
              cursor: "pointer",
              display: "block",
              position: "relative",
              width: "100%",
              aspectRatio: `${still.width} / ${still.height}`,
              borderRadius: "var(--radius-md, 8px)",
              overflow: "hidden",
              background: "#000",
            },
          },
          h("img", {
            src: still.image,
            alt: live ? "The agent's screen" : "The agent's screen when it finished",
            draggable: false,
            style: { display: "block", width: "100%", height: "100%", objectFit: "cover" },
          }),
          live &&
            h(
              "span",
              {
                style: {
                  position: "absolute", left: 6, top: 6, display: "inline-flex", gap: 4, alignItems: "center",
                  padding: "1px 6px", borderRadius: 999, background: "rgba(0,0,0,.6)", color: "#fff", fontSize: 11, lineHeight: "16px",
                },
              },
              h("span", { style: { width: 6, height: 6, borderRadius: 999, background: "#e5484d" } }),
              "Live",
            ),
        ),
        h(
          "div",
          { style: { display: "flex", gap: "var(--space-2)", alignItems: "center", flexWrap: "wrap", minWidth: 0 } },
          h("span", { className: "text-body-sm text-secondary", style: { flex: 1, minWidth: 0, whiteSpace: "nowrap" } },
            live ? (humanHas ? "You have control" : "Using its computer") : `Last screen · ${time}`),
          live && !humanHas && h(Btn, { size: "sm", variant: "prominent", onClick: () => open(true) }, "Take over"),
          live && humanHas && h(Btn, { size: "sm", variant: "outline", onClick: () => open() }, "Open"),
          live && h(Btn, { size: "sm", variant: "ghost", disabled: stopping, onClick: stop, "aria-label": "Stop the agent's turn" }, stopping ? "Stopping…" : "Stop"),
        ),
        error && h(Note, { tone: "error" }, error),
        !overlayHost && h(DesktopPopupHost, { owner: popupOwner }),
      ),
    );
  }

  // ----- On agent cards -----
  /** A dot beside the agent's name while its desktop is running. */
  function DesktopStatusDot({ agent }) {
    const agents = React.useSyncExternalStore(desktopAgents.watch, desktopAgents.snapshot);
    const pubkey = typeof agent?.pubkey === "string" ? agent.pubkey.toLowerCase() : "";
    const entry = agents.get(pubkey);
    if (!entry?.running) return null;
    const label = entry.human ? "You have control of its desktop" : "Its desktop is running";
    return h("span", {
      role: "img",
      "aria-label": label,
      title: label,
      "data-buzz-host-desktop-dot": entry.human ? "control" : "live",
      style: { display: "inline-block", width: 8, height: 8, borderRadius: 999, flex: "none", background: "#e5484d" },
    });
  }
  /** Whether the "Open desktop" card action applies (the agent has a desktop). */
  const hasDesktop = (agent) =>
    typeof agent?.pubkey === "string" && desktopAgents.snapshot().has(agent.pubkey.toLowerCase());

  // ----- The removed Viewport page's old links -----
  // A hidden page under the old id opens the popup for the link's agent, then
  // goes back. Without the app overlay it draws the popup itself and goes
  // back when it closes.
  function ForwardPage({ navigation: pageNav }) {
    const params = pageNav?.target?.kind === "page" ? pageNav.target.route?.params : undefined;
    const route = React.useMemo(() => parseViewportRoute(params), [params]);
    const owner = usePopupOwner();
    const popup = React.useSyncExternalStore(popupStore.subscribe, popupStore.snapshot);
    const opened = React.useRef(false);
    const back = React.useCallback(() => {
      try {
        ctx.navigation?.back?.();
      } catch {}
    }, []);
    React.useEffect(() => {
      // Back/Forward onto this visit: nothing to forward again.
      if (pageNav?.traversal === true || !route?.pubkey) {
        back();
        return;
      }
      openDesktop(route.pubkey, { take: route.take, owner: overlayHost ? undefined : owner });
      opened.current = true;
      if (overlayHost) back();
    }, [pageNav?.entryId]);
    React.useEffect(() => {
      if (opened.current && !overlayHost && !popup) back();
    }, [popup, back]);
    return h(
      "div",
      { style: { display: "grid", placeItems: "center", height: "100%", padding: "var(--space-4)" } },
      h("span", { className: "text-body-sm text-secondary" }, route?.pubkey ? "Opening the agent’s desktop…" : "Desktops now open from the agent’s card or chat."),
      !overlayHost && h(DesktopPopupHost, { owner }),
    );
  }

  return {
    DesktopStatusDot,
    ForwardPage,
    hasDesktop,
    subscribeDesktopAgents: desktopAgents.subscribe,
    desktopViewer,
    openDesktop,
    closeDesktop,
    DesktopSettings,
    DesktopPreview,
    DesktopPopupHost,
    /** Call once the app mounts `DesktopPopupHost` as an overlay. */
    setOverlayHost() {
      overlayHost = true;
    },
  };
}
