// Settings → Plugins → Host Sharing: the admin-only Shared access card.
// Guest tokens (create/list/revoke), quotas, sandbox/desktop permissions, the
// Buzz member picker and DM invite send with a copy-link fallback. Machine
// status and management stay in Settings → Agent setup → Self-hosted.
import { storedMachines, storedUrl } from "../../../plugin/src/config.js";
import { formatInviteMessage, sendInviteDm } from "../../../plugin/src/invite-send.js";

/** A short description of an invite's state for the Shared access list. */
export function inviteState(t) {
  if ((t.agentCount ?? 0) > 0) return "In use";
  return t.ownerPubkey ? "Invited via Buzz DM" : "Not used yet";
}

export function inviteAccessLabel(t) {
  if (t.allowHostDesktop) return "Trusted host access";
  return t.allowSandboxDesktop === false ? "Sandboxed · no desktop" : "Sandboxed";
}

const RELAY_DISCONNECTED = { status: "disconnected" };

/**
 * What the Shared access card may show: "unconfigured" (no machine),
 * "unknown" (role not known yet), "guest", or "admin". Only "admin" gets
 * token controls.
 */
export function sharingAccess({ configured, hello }) {
  if (!configured) return "unconfigured";
  if (!hello) return "unknown";
  return hello.role === "admin" ? "admin" : "guest";
}

/**
 * Create a guest token and, when `recipient` is given, send it as a Buzz DM.
 * A failed DM never hides the created token: the result keeps `created` and
 * carries `dmError` so the card shows the copy-link fallback.
 */
export async function createGuestInvite({
  client,
  session,
  label,
  ownerPubkey = "",
  recipient,
  publicGuestUrl,
  limits = {},
  timeoutMs = 20000,
}) {
  const cleanPubkey = String(recipient?.pubkey ?? ownerPubkey ?? "").trim();
  const created = await client.call("tokens.create", {
    label,
    ...(cleanPubkey ? { ownerPubkey: cleanPubkey } : {}),
    maxAgents: Number(limits.maxAgents) || 2,
    maxConcurrency: Number(limits.maxConcurrency) || 2,
    allowHostDesktop: limits.allowHostDesktop === true,
    allowSandboxDesktop: limits.allowSandboxDesktop !== false,
  });
  if (!recipient) return { created };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const inviteMsg = formatInviteMessage({
      url: publicGuestUrl,
      token: created.token,
      label: created.record?.label || label,
      ownerPubkey: recipient.pubkey,
    });
    await sendInviteDm(session, recipient.pubkey, inviteMsg, controller.signal);
    return { created, dmSentTo: recipient.name };
  } catch (dmErr) {
    return {
      created,
      dmError: `The invite was created, but sending it failed (${String(dmErr?.message ?? dmErr)}). Copy the link below to share it yourself.`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function createSharingCard({ React, client, uiKit, Btn, relay, navigation }) {
  const { h, Row, Text, Note } = uiKit;

  const rowBox = {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: "var(--space-2)",
    padding: "var(--space-2) var(--space-3)",
    borderRadius: "var(--radius-control)",
    border: "1px solid var(--border-standard)",
  };
  const panelBox = {
    display: "grid",
    gap: "var(--space-3)",
    padding: "var(--space-3)",
    borderRadius: "var(--radius-control)",
    background: "var(--surface-inset)",
    border: "1px solid var(--border-standard)",
  };
  const Button = ({ variant, ...props }) =>
    Btn
      ? h(Btn, { variant, ...props })
      : h("button", { type: "button", ...props });

  const openMachines = () =>
    navigation?.open?.({
      version: 1,
      kind: "settings",
      section: "agents",
      provider: "local.buzz-host/omarchy",
    });

  function Check({ checked, disabled, onChange, title, hint }) {
    return h(
      "label",
      {
        style: {
          display: "flex",
          gap: "var(--space-2)",
          alignItems: "flex-start",
          cursor: disabled ? "default" : "pointer",
        },
      },
      h("input", {
        type: "checkbox",
        checked,
        disabled,
        onChange: (e) => onChange(e.target.checked),
        style: { marginTop: "3px" },
      }),
      h(
        "div",
        { style: { display: "grid", gap: "2px" } },
        h("span", { style: { fontWeight: 500 } }, title),
        hint && h(Note, null, hint),
      ),
    );
  }

  function SharedAccess({ publicGuestUrl }) {
    const relaySnap = React.useSyncExternalStore(
      (onStoreChange) => (relay?.subscribe ? relay.subscribe(onStoreChange) : () => {}),
      () => relay?.snapshot?.() ?? RELAY_DISCONNECTED,
    );
    const session = relaySnap?.status === "ready" ? relaySnap.session : undefined;
    const dmAvailable = Boolean(session?.directMessages?.available && session?.messages?.send);

    const [tokens, setTokens] = React.useState([]);
    const [loading, setLoading] = React.useState(true);
    const [composing, setComposing] = React.useState(false);
    const [linkMode, setLinkMode] = React.useState(false);
    const [showRevoked, setShowRevoked] = React.useState(false);
    const [memberQuery, setMemberQuery] = React.useState("");
    const [members, setMembers] = React.useState([]);
    const [searchingMembers, setSearchingMembers] = React.useState(false);
    const [selectedMember, setSelectedMember] = React.useState(null);
    const [label, setLabel] = React.useState("");
    const [ownerPubkey, setOwnerPubkey] = React.useState("");
    const [maxAgents, setMaxAgents] = React.useState("2");
    const [maxConcurrency, setMaxConcurrency] = React.useState("2");
    const [allowHostDesktop, setAllowHostDesktop] = React.useState(false);
    const [allowSandboxDesktop, setAllowSandboxDesktop] = React.useState(true);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [created, setCreated] = React.useState(null);
    const [dmSentTo, setDmSentTo] = React.useState("");
    const [copied, setCopied] = React.useState(false);

    const refresh = async () => {
      setLoading(true);
      try {
        const res = await client.call("tokens.list");
        setTokens(Array.isArray(res?.tokens) ? res.tokens : []);
      } catch (e) {
        setError(String(e.message ?? e));
      } finally {
        setLoading(false);
      }
    };

    React.useEffect(() => {
      void refresh();
    }, []);

    // Load/search human community members only while the Buzz-member picker is open.
    const pickingMember = composing && !linkMode && dmAvailable;
    React.useEffect(() => {
      if (!pickingMember || !session?.directMessages?.people) {
        setMembers([]);
        return undefined;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => {
        setSearchingMembers(true);
        session.directMessages
          .people(memberQuery.trim(), 1, controller.signal)
          .then((res) => {
            if (controller.signal.aborted) return;
            const humans = (Array.isArray(res?.people) ? res.people : []).filter((p) => p?.pubkey && !p.isAgent);
            setMembers(humans);
          })
          .catch(() => {
            if (!controller.signal.aborted) setMembers([]);
          })
          .finally(() => {
            if (!controller.signal.aborted) setSearchingMembers(false);
          });
      }, memberQuery.trim() ? 180 : 0);
      return () => {
        clearTimeout(timer);
        controller.abort();
      };
    }, [pickingMember, session, memberQuery]);

    const memberName = (p) => p.name || p.username || p.pubkey.slice(0, 8);

    const selectMember = (person) => {
      setSelectedMember(person);
      setLabel(memberName(person));
      setOwnerPubkey(person.pubkey);
      setError("");
    };

    const clearMember = () => {
      setSelectedMember(null);
      setLabel("");
      setOwnerPubkey("");
    };

    const closeComposer = () => {
      setComposing(false);
      setLinkMode(false);
      setSelectedMember(null);
      setMemberQuery("");
      setLabel("");
      setOwnerPubkey("");
      setAllowHostDesktop(false);
      setError("");
    };

    const createInvite = async ({ sendDm = false } = {}) => {
      const cleanLabel = label.trim();
      if (!cleanLabel) {
        setError(sendDm ? "Pick a Buzz member first." : "Enter your friend's name first.");
        return;
      }
      if (sendDm && !selectedMember?.pubkey) {
        setError("Pick a Buzz member first.");
        return;
      }
      if (sendDm && !publicGuestUrl) {
        setError("Guest endpoint (publicGuestUrl) is not configured on this buzz-host server.");
        return;
      }
      setBusy(true);
      setError("");
      setCreated(null);
      setDmSentTo("");
      setCopied(false);
      try {
        const result = await createGuestInvite({
          client,
          session,
          label: cleanLabel,
          ownerPubkey,
          recipient: sendDm ? { pubkey: selectedMember.pubkey, name: memberName(selectedMember) } : undefined,
          publicGuestUrl,
          limits: { maxAgents, maxConcurrency, allowHostDesktop, allowSandboxDesktop },
        });
        setCreated(result.created);
        if (result.dmSentTo) setDmSentTo(result.dmSentTo);
        const dmError = result.dmError ?? "";
        closeComposer();
        if (dmError) setError(dmError);
        await refresh();
      } catch (e) {
        setError(String(e.message ?? e));
      } finally {
        setBusy(false);
      }
    };

    const revoke = async (id) => {
      setBusy(true);
      setError("");
      try {
        await client.call("tokens.revoke", { id });
        await refresh();
      } catch (e) {
        setError(String(e.message ?? e));
      } finally {
        setBusy(false);
      }
    };

    const copyText = async (text) => {
      try {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2500);
      } catch {
        setError("Could not copy automatically — select and copy the link above.");
      }
    };

    // Admin access tokens are connection details, not shared access.
    const guestTokens = tokens.filter((t) => t.role !== "admin");
    const activeTokens = guestTokens.filter((t) => !t.revokedAt);
    const revokedTokens = guestTokens.filter((t) => t.revokedAt);

    const limits = h(
      "details",
      null,
      h("summary", { style: { cursor: "pointer" } }, "Limits & permissions"),
      h(
        "div",
        { style: { display: "grid", gap: "var(--space-3)", paddingTop: "var(--space-3)" } },
        h(
          "div",
          { style: { display: "grid", gap: "var(--space-2)", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" } },
          h(
            Row,
            { label: "Max agents" },
            h(Text, {
              type: "number",
              min: 1,
              max: 20,
              value: maxAgents,
              disabled: busy,
              onChange: (e) => setMaxAgents(e.target.value),
            }),
          ),
          h(
            Row,
            { label: "Max parallel chats" },
            h(Text, {
              type: "number",
              min: 1,
              max: 8,
              value: maxConcurrency,
              disabled: busy,
              onChange: (e) => setMaxConcurrency(e.target.value),
            }),
          ),
        ),
        h(Check, {
          checked: allowSandboxDesktop,
          disabled: busy,
          onChange: setAllowSandboxDesktop,
          title: "Allow a sandboxed desktop",
          hint: "Their agents can have their own desktop in a separate container with internet only. Uses about 2 GB of RAM per running desktop.",
        }),
        h(Check, {
          checked: allowHostDesktop,
          disabled: busy,
          onChange: setAllowHostDesktop,
          title: "Allow host access & remote desktop (trusted)",
          hint: "Only for people you trust on this machine. Lets them run agents on the host as you.",
        }),
        linkMode &&
          h(
            Row,
            {
              label: "Nostr public key (optional)",
              hint: "Lock the link to one Buzz account. Leave blank to lock it to whoever connects first.",
            },
            h(Text, {
              value: ownerPubkey,
              disabled: busy,
              placeholder: "Only if you know it",
              onChange: (e) => setOwnerPubkey(e.target.value),
            }),
          ),
      ),
    );

    const memberPicker = selectedMember
      ? h(
          "div",
          { style: rowBox },
          h(
            "div",
            { style: { display: "grid", gap: "2px", minWidth: 0 } },
            h("strong", null, memberName(selectedMember)),
            selectedMember.username && h(Note, null, `@${selectedMember.username}`),
          ),
          h(Button, { disabled: busy, onClick: clearMember }, "Change"),
        )
      : h(
          "div",
          { style: { display: "grid", gap: "var(--space-2)" } },
          h(Text, {
            value: memberQuery,
            disabled: busy,
            "aria-label": "Search Buzz members",
            placeholder: "Search Buzz members…",
            onChange: (e) => setMemberQuery(e.target.value),
          }),
          searchingMembers
            ? h(Note, null, "Searching…")
            : members.length === 0
              ? h(Note, null, memberQuery.trim() ? "No matching members found." : "No other members loaded yet.")
              : h(
                  "div",
                  {
                    style: {
                      display: "flex",
                      flexWrap: "wrap",
                      gap: "var(--space-1, 6px)",
                      maxHeight: "120px",
                      overflowY: "auto",
                    },
                  },
                  ...members.slice(0, 12).map((person) =>
                    h(
                      "button",
                      {
                        key: person.pubkey,
                        type: "button",
                        disabled: busy,
                        onClick: () => selectMember(person),
                        style: {
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          padding: "4px 10px",
                          borderRadius: "999px",
                          border: "1px solid var(--border-standard)",
                          background: "var(--surface-panel, transparent)",
                          color: "var(--text-standard)",
                          cursor: busy ? "default" : "pointer",
                          font: "inherit",
                          fontSize: "0.85rem",
                        },
                      },
                      memberName(person),
                      person.username && person.name && person.username !== person.name
                        ? h("span", { className: "text-secondary" }, `@${person.username}`)
                        : null,
                    ),
                  ),
                ),
        );

    const composer =
      composing &&
      h(
        "div",
        { role: "group", "aria-label": "Invite a friend", style: panelBox },
        linkMode || !dmAvailable
          ? h(
              Row,
              { label: "Friend's name", hint: "Shown in your invite list." },
              h(Text, {
                value: label,
                disabled: busy,
                placeholder: "Alex",
                onChange: (e) => setLabel(e.target.value),
              }),
            )
          : h(
              Row,
              {
                label: "Who are you inviting?",
                hint: "They get an Accept & Connect prompt in Buzz. Their agents run in a Docker sandbox.",
              },
              memberPicker,
            ),
        limits,
        error && h(Note, { tone: "error" }, error),
        h(
          "div",
          { style: { display: "flex", gap: "var(--space-2)", flexWrap: "wrap", alignItems: "center" } },
          linkMode || !dmAvailable
            ? h(
                Button,
                {
                  variant: "primary",
                  disabled: busy || !label.trim(),
                  onClick: () => void createInvite({ sendDm: false }),
                },
                busy ? "Creating…" : "Create link",
              )
            : h(
                Button,
                {
                  variant: "primary",
                  disabled: busy || !selectedMember,
                  onClick: () => void createInvite({ sendDm: true }),
                },
                busy ? "Sending…" : "Send Invite",
              ),
          h(Button, { disabled: busy, onClick: closeComposer }, "Cancel"),
          dmAvailable &&
            h(
              "button",
              {
                type: "button",
                disabled: busy,
                onClick: () => {
                  setLinkMode((v) => !v);
                  setError("");
                },
                style: {
                  background: "none",
                  border: "none",
                  padding: 0,
                  color: "var(--text-secondary)",
                  textDecoration: "underline",
                  cursor: "pointer",
                  font: "inherit",
                },
              },
              linkMode ? "Send in Buzz instead" : "Create a shareable link instead",
            ),
        ),
      );

    return h(
      "div",
      { style: { display: "grid", gap: "var(--space-3)" } },
      h(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "var(--space-2)" } },
        h(
          "div",
          { style: { display: "grid", gap: "2px" } },
          h("strong", null, "Shared access"),
          h(Note, null, "Let friends run their own agents on this server."),
        ),
        !composing &&
          h(Button, { variant: "primary", onClick: () => setComposing(true) }, "+ Invite"),
      ),
      composer,
      error && !composing && h(Note, { tone: "error" }, error),
      created &&
        h(
          "div",
          { style: panelBox },
          h(
            Note,
            null,
            dmSentTo
              ? `Invite sent to ${dmSentTo} in Buzz. They'll get an Accept & Connect prompt. The link below is a fallback:`
              : `Invite created for ${created.record.label}. Copy and send it now — the secret is shown only once.`,
          ),
          h(Text, {
            readOnly: true,
            "aria-label": "Invite link",
            value: created.inviteUrl || created.token,
            onFocus: (e) => e.target.select(),
          }),
          h(
            "div",
            { style: { display: "flex", gap: "var(--space-2)", alignItems: "center" } },
            h(
              Button,
              { onClick: () => void copyText(created.inviteUrl || created.token) },
              copied ? "Copied!" : "Copy invite link",
            ),
          ),
        ),
      loading
        ? h(Note, null, "Loading shared access…")
        : activeTokens.length === 0
          ? h(Note, null, "No one has been invited yet.")
          : h(
              "div",
              { role: "list", style: { display: "grid", gap: "var(--space-2)" } },
              ...activeTokens.map((t) =>
                h(
                  "div",
                  { key: t.id, role: "listitem", style: rowBox },
                  h(
                    "div",
                    { style: { display: "grid", gap: "2px", minWidth: 0 } },
                    h("strong", null, t.label),
                    h(
                      Note,
                      null,
                      `${t.agentCount ?? 0}/${t.maxAgents} agents · ${inviteAccessLabel(t)} · ${inviteState(t)}`,
                    ),
                  ),
                  h(
                    Button,
                    { disabled: busy, onClick: () => void revoke(t.id), "aria-label": `Revoke ${t.label}` },
                    "Revoke",
                  ),
                ),
              ),
            ),
      revokedTokens.length > 0 &&
        h(
          "div",
          { style: { display: "grid", gap: "var(--space-2)" } },
          h(
            "button",
            {
              type: "button",
              "aria-expanded": showRevoked,
              onClick: () => setShowRevoked((v) => !v),
              style: {
                justifySelf: "start",
                background: "none",
                border: "none",
                padding: 0,
                color: "var(--text-secondary)",
                cursor: "pointer",
                font: "inherit",
              },
            },
            `${showRevoked ? "Hide" : "Show"} revoked invites (${revokedTokens.length})`,
          ),
          showRevoked &&
            h(
              "div",
              { role: "list", style: { display: "grid", gap: "var(--space-1)" } },
              ...revokedTokens.map((t) =>
                h(
                  "div",
                  { key: t.id, role: "listitem" },
                  h(Note, null, `${t.label} · ${t.agentCount ?? 0}/${t.maxAgents} agents · revoked`),
                ),
              ),
            ),
        ),
    );
  }

  return function SharingCard() {
    const state = React.useSyncExternalStore(client.subscribe, client.snapshot);
    const [hello, setHello] = React.useState();
    const [error, setError] = React.useState("");
    const [checking, setChecking] = React.useState(false);

    const configured = Boolean(storedMachines().length || storedUrl());
    const access = sharingAccess({ configured, hello });

    const check = async (signal) => {
      if (!configured) return;
      setError("");
      setChecking(true);
      try {
        const info = await client.call("hello", {}, { signal, timeoutMs: 20000 });
        if (!signal?.aborted) setHello(info);
      } catch (e) {
        if (signal?.aborted) return;
        setHello(undefined);
        setError(String(e.message ?? e));
      } finally {
        if (!signal?.aborted) setChecking(false);
      }
    };

    React.useEffect(() => {
      const controller = new AbortController();
      void check(controller.signal);
      return () => controller.abort();
      // biome-ignore lint: re-check when the active machine changes
    }, [state.machineId, state.epoch]);

    if (access === "unconfigured") {
      return h(
        "div",
        { style: { ...panelBox, justifyItems: "start" } },
        h("strong", null, "No machine connected"),
        h(Note, null, "Connect a machine running buzz-host in Self-hosted Agents before sharing access to it."),
        h(Button, { variant: "primary", onClick: openMachines }, "Open Self-hosted setup"),
      );
    }

    if (access === "unknown") {
      return h(
        "div",
        { style: { ...panelBox, justifyItems: "start" } },
        h(
          Note,
          { tone: error ? "error" : undefined },
          error || (checking ? "Checking your role on this machine…" : "Not connected yet."),
        ),
        !checking && h(Button, { onClick: () => void check() }, "Retry"),
      );
    }

    if (access !== "admin") {
      return h(
        "div",
        { style: { ...panelBox, justifyItems: "start" } },
        h("strong", null, "Shared access"),
        h(
          Note,
          null,
          `You're connected to ${hello.host || "this machine"} as a guest${hello.label ? ` (${hello.label})` : ""}. Only the machine's admin can invite people.`,
        ),
      );
    }

    return h(SharedAccess, { publicGuestUrl: hello.publicGuestUrl });
  };
}
