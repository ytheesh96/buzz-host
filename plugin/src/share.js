// "Share access" view for self-hosted agents: whom the agent answers. Buzz
// shows it for each of the owner's agents on the Agents page's Shared tab
// (the type's `ShareAccess`), not as a tab of the agent's own panel.
//
// The owner picks Only me / Specific people / Everyone in this community. The
// choice is buzz-host's respondTo (+ respondToAllowlist), saved with
// `settings.set` into the agent's meta.json on its server; that save also asks
// agent-records.js to republish the owner's kind:30177 record so the people it
// is shared with see the agent in their Buzz. People are picked from the
// community's relay-signed member list (NIP-43 kind 13534, `["member",
// pubkey, role]` tags) with their kind:0 profiles.
//
// Named "Share access", not "Share": Buzz's own Share publishes an agent's
// definition (instructions, settings) to the Marketplace for others to copy.
// This one shares the running agent itself and changes nobody's copy.

import { HOST_SHARED_NOTE } from "./config.js";

export const KIND_MEMBERSHIP = 13534;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_SHOWN_AVATARS = 5;

export const SHARE_MODES = [
  { value: "owner-only", label: "Only me", hint: "The agent answers only you." },
  { value: "allowlist", label: "Specific people", hint: "The agent answers you and the people you pick." },
  { value: "anyone", label: "Everyone in this community", hint: "The agent answers every member who talks to it." },
];

export const HOST_NOTE = HOST_SHARED_NOTE;

/** Members of the newest relay-signed kind:13534 roster, in roster order. */
export function rosterMembers(events, relayAuthor) {
  const author = String(relayAuthor ?? "").toLowerCase();
  const signed = (events ?? []).filter((e) => e?.kind === KIND_MEMBERSHIP && (!author || e.pubkey === author));
  const latest = signed.sort((a, b) => b.created_at - a.created_at)[0];
  if (!latest) return [];
  const seen = new Set();
  const out = [];
  for (const [name, pubkey, role] of latest.tags ?? []) {
    const pk = String(pubkey ?? "").toLowerCase();
    if (name !== "member" || !HEX64.test(pk) || seen.has(pk)) continue;
    seen.add(pk);
    out.push({ pubkey: pk, role: role === "owner" || role === "admin" ? role : "member" });
  }
  return out;
}

/** pubkey -> { name, picture } from kind:0 events (newest per author). */
export function profilesFrom(events) {
  const newest = new Map();
  for (const event of events ?? []) {
    if (event?.kind !== 0 || !HEX64.test(event.pubkey ?? "")) continue;
    const prior = newest.get(event.pubkey);
    if (!prior || event.created_at > prior.created_at) newest.set(event.pubkey, event);
  }
  const out = new Map();
  for (const [pubkey, event] of newest) {
    try {
      const c = JSON.parse(event.content);
      const name = String(c?.display_name || c?.displayName || c?.name || "").trim();
      const picture = typeof c?.picture === "string" && /^https?:\/\//i.test(c.picture) ? c.picture : "";
      out.set(pubkey, { name, picture });
    } catch {
      // An unreadable profile shows the short key.
    }
  }
  return out;
}

export const shortKey = (pubkey) => `${String(pubkey).slice(0, 8)}…`;

/** One line naming whom the agent is shared with. */
export function shareSummary(respondTo, allowlist = [], names = new Map()) {
  if (respondTo === "anyone") return "Everyone in this community";
  if (respondTo !== "allowlist" || !allowlist.length) return "Only you";
  const named = allowlist.map((pk) => names.get(pk)?.name || shortKey(pk));
  if (named.length <= 2) return `You and ${named.join(" and ")}`;
  return `You, ${named[0]}, ${named[1]} and ${named.length - 2} more`;
}

/** The settings.set params for a picked mode and people (owner and agent left out). */
export function shareParams(pubkey, respondTo, picked, { owner = "", agent = "" } = {}) {
  const drop = new Set([String(owner).toLowerCase(), String(agent).toLowerCase()]);
  const list = respondTo === "allowlist" ? [...new Set(picked.map((pk) => String(pk).toLowerCase()))].filter((pk) => HEX64.test(pk) && !drop.has(pk)) : [];
  // An allowlist of no one is owner-only (buzz-acp always admits the owner).
  if (respondTo === "allowlist" && !list.length) return { pubkey, respondTo: "owner-only", respondToAllowlist: [] };
  return { pubkey, respondTo, respondToAllowlist: list };
}

export function createShareAccess({ React, client, relay, ctx }) {
  const h = React.createElement;
  const agentUi = () => {
    try {
      const value = ctx?.reflect?.get?.("agentUi");
      return value?.version === 1 ? value : undefined;
    } catch {
      return undefined;
    }
  };

  /** The community's members and their profiles, read through Buzz's session. */
  function useMembers() {
    const [state, setState] = React.useState({ members: undefined, profiles: new Map(), error: "", viewer: "" });
    React.useEffect(() => {
      let cancelled = false;
      const load = async () => {
        const snap = relay?.snapshot?.();
        const session = snap?.session;
        if (snap?.status !== "ready" || typeof session?.read !== "function") {
          setState((s) => ({ ...s, members: s.members, error: s.members ? "" : "Connecting to the community…" }));
          return;
        }
        try {
          const author = session.relayAuthor;
          const roster = await session.read(
            [{ kinds: [KIND_MEMBERSHIP], ...(author ? { authors: [author] } : {}), limit: 1 }],
            { fresh: true },
          );
          const members = rosterMembers(roster, author);
          const keys = members.map((m) => m.pubkey);
          const profiles = keys.length
            ? profilesFrom(await session.read([{ kinds: [0], authors: keys, limit: keys.length * 2 }], {}))
            : new Map();
          if (!cancelled) setState({ members, profiles, error: "", viewer: String(snap.viewer ?? "").toLowerCase() });
        } catch (e) {
          if (!cancelled) setState((s) => ({ ...s, members: s.members ?? [], error: `Member list unavailable: ${e?.message ?? e}` }));
        }
      };
      void load();
      const stop = relay?.subscribe?.(() => {
        if (relay.snapshot?.()?.status === "ready") void load();
      });
      return () => {
        cancelled = true;
        stop?.();
      };
    }, []);
    return state;
  }

  function Avatar({ pubkey, profile, size = 28 }) {
    const label = profile?.name || shortKey(pubkey);
    const style = {
      width: size,
      height: size,
      borderRadius: "50%",
      flex: "none",
      objectFit: "cover",
      background: "var(--surface-inset)",
      display: "inline-grid",
      placeItems: "center",
      fontSize: size * 0.42,
      fontWeight: 600,
      color: "var(--text-secondary)",
      border: "1px solid var(--border-standard)",
    };
    return profile?.picture
      ? h("img", { src: profile.picture, alt: "", title: label, style, referrerPolicy: "no-referrer" })
      : h("span", { "aria-hidden": true, title: label, style }, label.slice(0, 1).toUpperCase());
  }

  function SharedWith({ respondTo, allowlist, profiles }) {
    const shown = respondTo === "allowlist" ? allowlist.slice(0, MAX_SHOWN_AVATARS) : [];
    return h(
      "div",
      { style: { display: "flex", alignItems: "center", gap: "var(--space-2)" } },
      shown.length > 0 &&
        h(
          "span",
          { style: { display: "inline-flex" } },
          shown.map((pk, i) =>
            h("span", { key: pk, style: { marginLeft: i ? -8 : 0 } }, h(Avatar, { pubkey: pk, profile: profiles.get(pk), size: 24 })),
          ),
        ),
      h("span", { className: "text-body-sm" }, shareSummary(respondTo, allowlist, profiles)),
    );
  }

  function ShareAccess({ agent }) {
    const pubkey = agent?.pubkey;
    const ui = agentUi();
    const { members, profiles, error: membersError, viewer } = useMembers();
    const [loaded, setLoaded] = React.useState();
    const [loadError, setLoadError] = React.useState("");
    const [mode, setMode] = React.useState("owner-only");
    const [picked, setPicked] = React.useState([]);
    const [query, setQuery] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [notice, setNotice] = React.useState("");
    const [revision, setRevision] = React.useState(0);

    React.useEffect(() => {
      const controller = new AbortController();
      setLoadError("");
      client.call("settings.get", { pubkey }, { signal: controller.signal }).then(
        (s) => {
          if (controller.signal.aborted) return;
          const next = {
            respondTo: s.respondTo || "owner-only",
            allowlist: Array.isArray(s.respondToAllowlist) ? s.respondToAllowlist.map((k) => String(k).toLowerCase()) : [],
            runner: s.runner || "host",
          };
          setLoaded(next);
          setMode(next.respondTo);
          setPicked(next.allowlist);
        },
        (e) => !controller.signal.aborted && setLoadError(String(e?.message ?? e)),
      );
      return () => controller.abort();
    }, [pubkey, revision]);

    if (!loaded) {
      return h(
        "div",
        { className: "grid gap-2 justify-items-start" },
        loadError
          ? [
              h("p", { key: "e", role: "alert", className: "buzz-field-error" }, loadError),
              h("button", { key: "r", type: "button", className: "buzz-button", onClick: () => setRevision((r) => r + 1) }, "Retry"),
            ]
          : h("p", { role: "status", className: "m-0 text-body-sm text-secondary" }, "Loading from buzz-host…"),
      );
    }

    const owner = String(agent?.owner ?? viewer ?? "").toLowerCase();
    const params = shareParams(pubkey, mode, picked, { owner: owner || viewer, agent: pubkey });
    const dirty =
      params.respondTo !== loaded.respondTo ||
      [...params.respondToAllowlist].sort().join() !== [...(loaded.respondTo === "allowlist" ? loaded.allowlist : [])].sort().join();
    const save = async () => {
      setBusy(true);
      setError("");
      setNotice("");
      try {
        await client.call("settings.set", params);
        setLoaded({ ...loaded, respondTo: params.respondTo, allowlist: params.respondToAllowlist });
        setMode(params.respondTo);
        setPicked(params.respondToAllowlist);
        setNotice("Saved. The agent restarted with the new access; Buzz updates who can see it in a few seconds.");
      } catch (e) {
        setError(String(e?.message ?? e));
      } finally {
        setBusy(false);
      }
    };

    const toggle = (pk) => setPicked((list) => (list.includes(pk) ? list.filter((k) => k !== pk) : [...list, pk]));
    const skip = new Set([owner, viewer, pubkey].filter(Boolean));
    const people = (members ?? []).filter((m) => !skip.has(m.pubkey));
    // People on the allowlist the roster no longer lists stay visible (and removable).
    for (const pk of picked) if (!skip.has(pk) && !people.some((m) => m.pubkey === pk)) people.push({ pubkey: pk, role: "former" });
    const q = query.trim().toLowerCase();
    const visible = q
      ? people.filter((m) => (profiles.get(m.pubkey)?.name || "").toLowerCase().includes(q) || m.pubkey.startsWith(q))
      : people;

    const Button = ui?.Button;
    const modeRow = (m) =>
      h(
        "label",
        {
          key: m.value,
          style: { display: "flex", gap: "var(--space-2)", alignItems: "flex-start", cursor: busy ? "default" : "pointer" },
        },
        h("input", {
          type: "radio",
          name: `share-access-${pubkey}`,
          value: m.value,
          checked: mode === m.value,
          disabled: busy,
          onChange: () => setMode(m.value),
          style: { marginTop: 3 },
        }),
        h(
          "span",
          { style: { display: "grid" } },
          h("span", { style: { fontWeight: 600 } }, m.label),
          h("span", { className: "text-body-sm text-secondary" }, m.hint),
        ),
      );

    const picker =
      mode === "allowlist" &&
      h(
        "div",
        { className: "grid gap-2" },
        h("input", {
          type: "search",
          placeholder: "Search members",
          "aria-label": "Search members",
          value: query,
          disabled: busy,
          onChange: (e) => setQuery(e.target.value),
          style: {
            font: "inherit",
            color: "var(--text-standard)",
            background: "var(--surface-inset)",
            border: "1px solid var(--border-standard)",
            borderRadius: "var(--radius-control)",
            padding: "var(--space-1) var(--space-2)",
          },
        }),
        members === undefined
          ? h("p", { role: "status", className: "m-0 text-body-sm text-secondary" }, membersError || "Reading the member list…")
          : h(
              "ul",
              {
                "aria-label": "Community members",
                style: { listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 2, maxHeight: 320, overflowY: "auto" },
              },
              visible.length === 0 &&
                h("li", { className: "text-body-sm text-secondary" }, q ? "No member matches." : "No other members in this community."),
              visible.map((m) => {
                const profile = profiles.get(m.pubkey);
                return h(
                  "li",
                  { key: m.pubkey },
                  h(
                    "label",
                    {
                      style: {
                        display: "flex",
                        alignItems: "center",
                        gap: "var(--space-2)",
                        padding: "var(--space-1)",
                        borderRadius: "var(--radius-control)",
                        cursor: busy ? "default" : "pointer",
                      },
                    },
                    h("input", {
                      type: "checkbox",
                      checked: picked.includes(m.pubkey),
                      disabled: busy,
                      onChange: () => toggle(m.pubkey),
                    }),
                    h(Avatar, { pubkey: m.pubkey, profile }),
                    h(
                      "span",
                      { style: { display: "grid", minWidth: 0 } },
                      h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, profile?.name || shortKey(m.pubkey)),
                      (m.role === "admin" || m.role === "owner" || m.role === "former") &&
                        h(
                          "span",
                          { className: "text-body-sm text-secondary" },
                          m.role === "former" ? "Not in the member list" : m.role === "owner" ? "Community owner" : "Admin",
                        ),
                    ),
                  ),
                );
              }),
            ),
        membersError && members !== undefined && h("p", { role: "alert", className: "buzz-field-error" }, membersError),
      );

    const saveButton = Button
      ? h(Button, { onClick: save, disabled: busy || !dirty }, busy ? "Saving…" : "Save access")
      : h("button", { type: "button", className: "buzz-button", onClick: save, disabled: busy || !dirty }, busy ? "Saving…" : "Save access");

    return h(
      "div",
      { className: "grid gap-4", style: { maxWidth: 560 } },
      h(
        "div",
        { className: "grid gap-1" },
        h("span", { className: "text-body-sm text-secondary" }, "Shared with"),
        h(SharedWith, { respondTo: loaded.respondTo, allowlist: loaded.allowlist, profiles }),
      ),
      h(
        "fieldset",
        { style: { border: 0, margin: 0, padding: 0, display: "grid", gap: "var(--space-2)" } },
        h("legend", { style: { fontWeight: 600, marginBottom: "var(--space-2)" } }, "Who can talk to this agent"),
        SHARE_MODES.map(modeRow),
      ),
      picker,
      loaded.runner === "host" && h("p", { className: "m-0 text-body-sm text-secondary" }, HOST_NOTE),
      h(
        "div",
        { style: { display: "flex", gap: "var(--space-2)", alignItems: "center" } },
        saveButton,
        dirty && !busy && h("span", { className: "text-body-sm text-secondary" }, "Saving restarts the agent."),
      ),
      error && h("p", { role: "alert", className: "buzz-field-error" }, error),
      notice && h("p", { role: "status", className: "m-0 text-body-sm text-secondary" }, notice),
    );
  }

  return { ShareAccess };
}
