// Connectors plugin UI, built from the Plugins page's own pieces (ListRow,
// SettingsGroup, SectionHeader, EmptyState, SearchField, Segmented):
//
// - MachineConnectors: a section in each machine's Machines-page inspector
//   (that machine's MCP servers as compact rows, Add server).
// - ServerDetail: a wide dialog for one server (who gets it, its tools with
//   filter and summary, connection with secrets masked, Test/Edit/Remove).
// - ServerDialog: add/edit (Local command or HTTP, inline Test, Save/Cancel).
// - ConnectorsTab: the per-agent tab (a switch per server, its tool list,
//   apply to active chats).
// - ConnectorsPage: only on hosts without the Machines-page slot.
//
// Every call goes through the shared buzzHostClient over the owner's admin
// connection to that machine: machine calls name the machine, tab calls carry
// the agent's pubkey (routed to the machine hosting it).
import { createCatalogIcon } from "./catalog.js";
import { createKit } from "./kit.js";
import {
  RUNTIME_TEXT,
  STATUS_TEXT,
  STATUS_TONE,
  TRANSPORT_TEXT,
  assignedAgents,
  budgetWarnings,
  commandText,
  connectorCalls,
  emptyForm,
  errorText,
  filterTools,
  formToServer,
  formatAge,
  formatBytes,
  looksSecret,
  ownedMachines,
  patternFor,
  probeSummary,
  serverToForm,
  setRowSecret,
  slugify,
  statusOf,
  tildePath,
  toolAllowed,
  toolSummary,
  unpinnedHint,
  withTool,
} from "./model.js";

const FORM_ID = "buzz-connector-form";
/** The Machines page (registered by Self-hosted Agents). */
export const MACHINES_PAGE = Object.freeze({ version: 1, kind: "page", pluginId: "local.buzz-host", pageId: "machines" });

export function createConnectors({ React, client, uiKit, hostUi = () => undefined, agentUi = () => undefined, navigate = () => false, isEligible = () => true, now = () => Date.now() }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback, useRef } = React;
  const { Note } = uiKit;
  const calls = connectorCalls(client);
  const { kit, Icon, Badge, Avatar, Mono } = createKit({ React, uiKit, hostUi, agentUi });
  const CatalogIcon = createCatalogIcon(React);
  const muted = { color: "var(--text-subtle)" };
  const ellipsis = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 };
  const stack = (gap = "var(--space-3)") => ({ display: "grid", gap, minWidth: 0, alignContent: "start" });
  const inline = (gap = "var(--space-2)") => ({ display: "flex", gap, alignItems: "center", minWidth: 0 });
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const serverName = (server) => server?.name || server?.id || "Server";
  const agentName = (agent) => agent?.name || agent?.pubkey?.slice(0, 8) || "Agent";

  /** Ready / Warning / Failing / Auth failed / Untested / Off. */
  const Health = ({ status, title }) => h(Badge, { tone: STATUS_TONE[status] ?? "neutral", dot: true, title, "data-connector-status": status }, status === "disabled" ? "Off" : STATUS_TEXT[status] ?? status);
  const TransportBadge = ({ type }) => h(Badge, { "data-connector-transport": type }, TRANSPORT_TEXT[type] ?? type);
  const Warning = ({ children }) => h("p", { className: "m-0 text-body-sm", "data-connector-warning": "", style: { ...inline("var(--space-1h, 6px)"), alignItems: "flex-start", margin: 0, color: "var(--text-warning, var(--text-subtle))" } }, h(Icon, { name: "alert", size: 14, style: { marginTop: 2 } }), h("span", null, children));
  const Warnings = ({ list }) => (list?.length ? h("div", { "data-connector-warnings": "", style: stack("var(--space-1)") }, ...list.map((w, i) => h(Warning, { key: i }, w))) : null);
  /** The plain-language status line for a server row. */
  const statusLine = (server, probe, agents) => {
    if (server.enabled === false) return "Turned off on this machine";
    const status = statusOf(probe);
    if (status === "failed" || status === "auth_expired") return probe?.error || STATUS_TEXT[status];
    const who = agents.length ? plural(agents.length, "agent") : "No agents";
    return probe ? `${who} · ${plural(probe.toolCount ?? 0, "tool")}` : `${who} · not tested yet`;
  };
  const onAgents = (data, serverId) => {
    const byKey = new Map((data?.agents ?? []).map((a) => [a.pubkey, a]));
    return assignedAgents(data, serverId)
      .filter((a) => a.enabled !== false)
      .map((a) => ({ pubkey: a.pubkey, name: agentName(byKey.get(a.pubkey) ?? a) }));
  };

  /** Copies `text`; the label flips to "Copied" for a moment. */
  function CopyButton({ text, label }) {
    const K = kit();
    const [copied, setCopied] = useState(false);
    useEffect(() => {
      if (!copied) return undefined;
      const timer = setTimeout(() => setCopied(false), 1800);
      return () => clearTimeout(timer);
    }, [copied]);
    return h(K.Button, { variant: "ghost", size: "sm", title: text, "aria-label": label, onClick: () => void Promise.resolve(globalThis.navigator?.clipboard?.writeText?.(text)).then(() => setCopied(true), () => {}) }, copied ? "Copied" : "Copy");
  }

  // ---------- tools ----------

  const POLICY_ITEMS = [
    { value: "all", label: "All tools" },
    { value: "allow", label: "Only selected" },
    { value: "deny", label: "All except" },
  ];

  /**
   * A server's tools (Hermes-style tool panel): a summary ("12 of 26 on ·
   * ~18 KB"), which tools agents get (all / only selected / all except), a
   * filter, and a row per tool with a switch while the list is selective.
   * `inherit` (an agent's own list) adds "Same as server".
   */
  function ToolsPanel({ tools, policy, base, onPolicy, busy, allowedNames, inherit }) {
    const K = kit();
    const [query, setQuery] = useState("");
    const effective = policy ?? base ?? { mode: "all", tools: [] };
    const mode = inherit && !policy ? "inherit" : effective.mode ?? "all";
    const editable = Boolean(onPolicy) && mode !== "inherit" && effective.mode !== "all";
    const summary = toolSummary(tools, effective, allowedNames);
    const shown = filterTools(tools, query);
    const change = (next) => {
      if (next === mode || !onPolicy) return;
      if (next === "inherit") return onPolicy(null);
      if (next === "all") return onPolicy({ mode: "all", tools: [] });
      const names = tools.map((t) => t.name);
      // Start from what agents get now, so switching changes nothing until a tool is switched.
      if (next === "allow") return onPolicy({ mode: "allow", tools: names.length ? names.filter((n) => toolAllowed(effective, n)) : ["*"] });
      return onPolicy({ mode: "deny", tools: names.filter((n) => !toolAllowed(effective, n)) });
    };
    const patterns = (effective.tools ?? []).filter((t) => /[*?]/.test(t));
    const items = [...(inherit ? [{ value: "inherit", label: "Same as server" }] : []), ...POLICY_ITEMS];
    return h(
      "div",
      { "data-connector-tools": "", "data-connector-policy": mode, style: stack("var(--space-3)") },
      onPolicy ? h("div", null, h(K.Segmented, { label: "Tools agents get", value: mode, items: items.map((i) => ({ ...i, disabled: busy })), onValueChange: change })) : null,
      h("span", { className: "text-body-sm", "data-connector-tool-summary": "" }, h("strong", null, `${summary.on} of ${summary.total}`), ` tools on · ~${formatBytes(summary.bytes)} of schema per turn`),
      inherit && mode === "inherit" ? h("span", { className: "text-caption", style: muted }, `Same as the server: ${inherit}.`) : null,
      patterns.length
        ? h("div", { style: { ...inline("var(--space-1)"), flexWrap: "wrap" } }, h("span", { className: "text-caption", style: muted }, "Wildcards:"), ...patterns.map((p) => h(Badge, { key: p }, h(Mono, null, p))))
        : null,
      tools.length > 6 ? h(K.SearchField, { label: "Filter tools", placeholder: `Filter ${tools.length} tools…`, value: query, onValueChange: setQuery }) : null,
      h(
        K.SettingsGroup,
        null,
        ...shown.map((tool) => {
          const allowed = allowedNames ? allowedNames.includes(tool.name) : toolAllowed(effective, tool.name);
          const pattern = editable ? patternFor(effective, tool.name) : "";
          // An allow list needs one tool; the last one stays on.
          const last = editable && effective.mode === "allow" && allowed && summary.on <= 1;
          return h(K.ListRow, {
            key: tool.name,
            density: "compact",
            muted: !allowed,
            title: h(Mono, { "data-connector-tool": tool.name, "data-allowed": allowed ? "true" : "false" }, tool.name),
            badges: allowed ? null : h(Badge, null, "Off"),
            description: tool.description || undefined,
            meta: `~${formatBytes(tool.schemaBytes)}`,
            actions: editable
              ? pattern
                ? h("span", { className: "text-caption", title: `Set by ${pattern} in the tool list`, style: muted }, h(Mono, null, pattern))
                : h(K.Switch, { checked: allowed, disabled: busy || last, "aria-label": `Allow ${tool.name}`, onCheckedChange: (on) => onPolicy(withTool(effective, tool.name, on)) })
              : undefined,
          });
        }),
      ),
      query && !shown.length ? h(Note, null, `No tool matches “${query}”.`) : null,
    );
  }

  // ---------- add / edit dialog ----------

  /** Env or header rows: name, value, Secret. A saved secret shows its fingerprint; typing replaces it. */
  function KeyValueRows({ rows, onChange, kind }) {
    const K = kit();
    const set = (i, next) => onChange(rows.map((row, j) => (j === i ? next(row) : row)));
    const noun = kind === "env" ? "variable" : "header";
    return h(
      "div",
      { style: stack("var(--space-2)") },
      ...rows.map((row, i) =>
        h(
          "div",
          { key: i, "data-connector-row": kind, style: { display: "grid", gridTemplateColumns: "minmax(0, 0.9fr) minmax(0, 1.4fr) auto auto", gap: "var(--space-2)", alignItems: "center" } },
          h(K.Input, {
            "aria-label": `${kind} name`,
            placeholder: kind === "env" ? "NAME" : "Header",
            value: row.key,
            // A new row named like a credential starts as Secret; the typed value stays.
            onValueChange: (key) => set(i, (r) => ({ ...r, key, ...(!r.touchedSecret && !r.secretId && looksSecret(key) !== r.secret ? { secret: looksSecret(key) } : {}) })),
          }),
          h(K.Input, {
            "aria-label": `${kind} value`,
            type: row.secret ? "password" : "text",
            placeholder: row.secret ? (row.secretId ? `Saved (${row.fingerprint || "secret"}); type to replace` : "Secret value") : "Value",
            value: row.value,
            onValueChange: (value) => set(i, (r) => ({ ...r, value })),
          }),
          h(K.Switch, { label: "Secret", checked: Boolean(row.secret), onCheckedChange: (secret) => set(i, (r) => setRowSecret(r, secret)) }),
          h(K.Button, { variant: "ghost", size: "sm", "aria-label": `Remove ${row.key || noun}`, title: `Remove ${row.key || noun}`, onClick: () => onChange(rows.filter((_, j) => j !== i)) }, h(Icon, { name: "x", size: 14 })),
        ),
      ),
      h("div", null, h(K.Button, { variant: "ghost", size: "sm", onClick: () => onChange([...rows, { key: "", value: "", secret: kind === "header" }]) }, h(Icon, { name: "plus", size: 14 }), kind === "env" ? "Add variable" : "Add header")),
    );
  }

  /** The Test result inside the dialog: health, counts, warnings, the first tools. */
  function ProbeResult({ probe }) {
    const K = kit();
    const status = statusOf(probe);
    const tools = probe.tools ?? [];
    return h(
      "div",
      { "data-connector-probe": status, style: stack("var(--space-2)") },
      h("div", { style: inline() }, h(Health, { status }), h("span", { className: "text-body-sm", style: ellipsis }, probeSummary(probe))),
      probe.error && (status === "failed" || status === "auth_expired") ? h(Note, { tone: "error" }, probe.error) : null,
      h(Warnings, { list: probe.warnings }),
      tools.length
        ? h(
            K.SettingsGroup,
            null,
            ...tools.slice(0, 4).map((tool) => h(K.ListRow, { key: tool.name, density: "compact", title: h(Mono, null, tool.name), description: tool.description || undefined })),
            tools.length > 4 ? h(K.ListRow, { key: "more", density: "compact", title: h("span", { style: muted }, `and ${tools.length - 4} more`) }) : null,
          )
        : null,
    );
  }

  /** Add or edit a server in the host's dialog; Test runs the draft before saving. */
  function ServerDialog({ machineId, machineName, initial, onClose, onSaved }) {
    const K = kit();
    const [form, setForm] = useState(initial);
    const [idTouched, setIdTouched] = useState(!initial.isNew || Boolean(initial.id));
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const [probe, setProbe] = useState(null);
    const [advanced, setAdvanced] = useState(Boolean(initial.cwd || initial.startupMs || initial.policyMode !== "all"));
    const set = (patch) => setForm((f) => ({ ...f, ...patch }));
    const built = formToServer(form);
    const remote = form.type !== "stdio";
    const test = async () => {
      setBusy("test");
      setError("");
      try {
        const out = await calls.test(machineId, { draft: built.server, inlineSecrets: built.inlineSecrets });
        setProbe(out.probe);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy("");
      }
    };
    const save = async () => {
      if (built.problems.length) return setError(built.problems.join(" "));
      setBusy("save");
      setError("");
      try {
        if (form.isNew) {
          const { toolPolicy, timeouts, ...rest } = built.server;
          await calls.add(machineId, { ...rest, ...(toolPolicy ? { toolPolicy } : {}), ...(timeouts ? { timeouts } : {}) }, built.inlineSecrets);
        } else {
          const { id, ...patch } = built.server;
          await calls.update(machineId, id, patch, built.inlineSecrets, form.updatedAt || undefined);
        }
        onSaved?.(built.server.id);
      } catch (e) {
        setError(errorText(e));
        setBusy("");
      }
    };
    const hint = unpinnedHint(built.server.transport);
    const label = (text) => h("span", { className: "text-label-sm", style: { fontWeight: 600 } }, text);
    const body = h(
      "form",
      { id: FORM_ID, "data-connector-form": form.isNew ? "add" : "edit", style: stack("var(--space-4)"), onSubmit: (e) => (e.preventDefault(), void save()) },
      h(
        "div",
        { style: { display: "grid", gridTemplateColumns: "auto minmax(0, 1.3fr) minmax(0, 1fr)", gap: "var(--space-3)", alignItems: "start" } },
        h("span", { style: { width: 40, height: 40, marginTop: 22 } }, h(CatalogIcon, { server: built.server })),
        h(K.Field, { label: "Name" }, h(K.Input, { "aria-label": "Name", placeholder: "GitHub", value: form.name, onValueChange: (name) => set({ name, ...(idTouched ? {} : { id: slugify(name) }) }) })),
        h(K.Field, { label: "Id", description: form.id ? `Tools show up as mcp__${form.id}__…` : "Lowercase; prefixes its tools." }, h(K.Input, { "aria-label": "Id", placeholder: "github", value: form.id, disabled: !form.isNew, onValueChange: (id) => (setIdTouched(true), set({ id })) })),
      ),
      h(
        "div",
        { style: stack("var(--space-2)") },
        label("Runs as"),
        h(K.Segmented, {
          label: "Runs as",
          value: remote ? "remote" : "stdio",
          items: [
            { value: "stdio", label: "Local command" },
            { value: "remote", label: "HTTP" },
          ],
          onValueChange: (next) => set({ type: next === "stdio" ? "stdio" : form.type === "sse" ? "sse" : "http", rows: form.rows.map((r) => ({ ...r })) }),
        }),
      ),
      !remote
        ? h(
            React.Fragment,
            null,
            h(K.Field, { label: "Command", description: "Runs directly on the machine, never through a shell." }, h(K.Input, { "aria-label": "Command", placeholder: "npx", value: form.command, onValueChange: (command) => set({ command }) })),
            h(K.Field, { label: "Arguments", description: "One per line." }, h(K.Textarea, { "aria-label": "Arguments", variant: "code", rows: 3, placeholder: "-y\n@modelcontextprotocol/server-filesystem\n~/Projects", value: form.args, onChange: (e) => set({ args: e.target.value }) })),
            h("div", { style: stack("var(--space-2)") }, label("Environment"), h(KeyValueRows, { kind: "env", rows: form.rows, onChange: (rows) => set({ rows }) })),
          )
        : h(
            React.Fragment,
            null,
            h(K.Field, { label: "URL", description: "https:// (http:// only for localhost)." }, h(K.Input, { "aria-label": "URL", placeholder: "https://api.githubcopilot.com/mcp/", value: form.url, onValueChange: (url) => set({ url }) })),
            h(
              "div",
              { style: stack("var(--space-2)") },
              label("Protocol"),
              h(K.Segmented, { label: "Protocol", value: form.type, items: [{ value: "http", label: "Streamable HTTP" }, { value: "sse", label: "Legacy SSE" }], onValueChange: (type) => set({ type }) }),
            ),
            h("div", { style: stack("var(--space-2)") }, label("Headers"), h(KeyValueRows, { kind: "header", rows: form.rows, onChange: (rows) => set({ rows }) })),
          ),
      hint ? h(Warning, null, hint) : null,
      h(
        "div",
        { style: stack("var(--space-3)") },
        h("div", null, h(K.Button, { variant: "ghost", size: "sm", onClick: () => setAdvanced(!advanced) }, h(Icon, { name: advanced ? "chevronDown" : "chevronRight", size: 14 }), "Advanced")),
        advanced
          ? h(
              "div",
              { style: stack("var(--space-3)") },
              !remote ? h(K.Field, { label: "Working folder", optional: true }, h(K.Input, { "aria-label": "Working folder", placeholder: "~/Projects", value: form.cwd, onValueChange: (cwd) => set({ cwd }) })) : null,
              h(K.Field, { label: "Startup timeout (ms)", optional: true }, h(K.Input, { "aria-label": "Startup timeout", placeholder: "15000", value: form.startupMs, onValueChange: (startupMs) => set({ startupMs }) })),
              h("div", { style: stack("var(--space-2)") }, label("Tools agents get"), h(K.Segmented, { label: "Tools agents get", value: form.policyMode, items: POLICY_ITEMS, onValueChange: (policyMode) => set({ policyMode }) })),
              form.policyMode !== "all" ? h(K.Field, { label: "Tool names", description: "Commas or spaces; * matches any text." }, h(K.Input, { "aria-label": "Tool names", placeholder: "get_*, search_code", value: form.policyTools, onValueChange: (policyTools) => set({ policyTools }) })) : null,
            )
          : null,
      ),
      h(
        "section",
        { "aria-label": "Test", "data-connector-test": "", style: { ...stack("var(--space-3)"), padding: "var(--space-3) var(--space-4)", borderRadius: "var(--radius-container)", border: "1px solid var(--border-standard)" } },
        h(
          "div",
          { style: inline("var(--space-3)") },
          h("span", { style: { ...stack("var(--space-half, 2px)"), flex: 1 } }, label("Test connection"), h("span", { className: "text-caption", style: muted }, busy === "test" ? `Starting it on ${machineName || "the machine"} and listing its tools…` : "Starts the server on the machine and lists its tools, without saving.")),
          h(K.Button, { size: "sm", loading: busy === "test", disabled: Boolean(busy) && busy !== "test", onClick: () => void test() }, probe ? "Test again" : "Test"),
        ),
        probe ? h(ProbeResult, { probe }) : null,
      ),
      error ? h(Note, { tone: "error" }, error) : null,
    );
    return h(K.Dialog, {
      open: true,
      onOpenChange: (open) => (open ? undefined : onClose()),
      title: form.isNew ? "Add MCP server" : `Edit ${serverName(initial)}`,
      description: form.isNew ? `Runs on ${machineName || "this machine"}. Its tools reach only the agents you turn it on for.` : undefined,
      dismissOnOutsideClick: false,
      preventClose: busy === "save",
      actions: h(
        React.Fragment,
        null,
        h(K.Button, { onClick: onClose, disabled: busy === "save" }, "Cancel"),
        h(K.Button, { variant: "prominent", type: "submit", form: FORM_ID, loading: busy === "save", disabled: Boolean(busy) && busy !== "save" }, form.isNew ? "Add server" : "Save"),
      ),
      children: body,
    });
  }

  // ---------- server detail ----------

  /** One server, in a wide dialog: identity, who gets it, its tools, its connection. */
  function ServerDetail({ machineId, machineName, server, data, onClose, onEdit, onRemoved, onChanged }) {
    const K = kit();
    const [probe, setProbe] = useState(data.probes?.[server.id] ?? null);
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const [confirm, setConfirm] = useState(false);
    useEffect(() => setProbe(data.probes?.[server.id] ?? null), [data, server.id]);
    const run = async (key, fn) => {
      setBusy(key);
      setError("");
      try {
        await fn();
        onChanged?.();
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy("");
      }
    };
    const test = () =>
      run("test", async () => {
        setProbe((await calls.test(machineId, { id: server.id })).probe);
      });
    const assigned = new Map(assignedAgents(data, server.id).map((a) => [a.pubkey, a]));
    const agents = data.agents ?? [];
    const eligible = agents.filter((a) => a.eligible);
    const onCount = [...assigned.values()].filter((a) => a.enabled !== false).length;
    const t = server.transport;
    const status = server.enabled === false ? "disabled" : statusOf(probe);
    const cmd = commandText(t);
    const entries = Object.entries((t.type === "stdio" ? t.env : t.headers) ?? {});
    const fingerprintOf = (entry) => data.secrets?.find((s) => s.id === entry.secretId)?.fingerprint ?? "saved";
    const hint = unpinnedHint(t);
    const policy = server.toolPolicy ?? { mode: "all", tools: [] };
    const tools = probe?.tools ?? [];
    const failing = probe && (probe.status === "failed" || probe.status === "auth_expired");

    const identity = h(
      "div",
      { style: { ...inline("var(--space-4)"), flexWrap: "wrap" } },
      h("span", { style: { width: 48, height: 48, flex: "none" } }, h(CatalogIcon, { server })),
      h(
        "div",
        { style: { ...stack("var(--space-1)"), flex: "1 1 240px" } },
        h("div", { style: { ...inline(), flexWrap: "wrap" } }, h(TransportBadge, { type: t.type }), h(Health, { status }), h("span", { className: "text-caption", style: muted }, probe?.probedAt ? `Tested ${formatAge(probe.probedAt, now())}` : "Not tested yet")),
        h(Mono, { title: cmd.full, style: { ...ellipsis, display: "block" } }, cmd.short),
        h("span", { className: "text-caption", style: muted }, `Runs on ${machineName} · tools show up as mcp__${server.id}__…`),
      ),
      h(
        "div",
        { style: inline("var(--space-2)") },
        h(K.Button, { size: "sm", loading: busy === "test", disabled: Boolean(busy) && busy !== "test", onClick: () => void test() }, "Test"),
        h(K.Menu, {
          "aria-label": `More actions for ${serverName(server)}`,
          align: "end",
          items: [
            { label: server.enabled === false ? "Turn on" : "Turn off on this machine", disabled: Boolean(busy), onSelect: () => void run("toggle", () => calls.update(machineId, server.id, { enabled: server.enabled === false })) },
            { label: "Remove…", tone: "destructive", onSelect: () => setConfirm(true) },
          ],
        }),
      ),
    );

    const agentSection = h(
      "section",
      { "data-connector-assign": server.id, style: stack("var(--space-2)") },
      h(K.SectionHeader, { title: "Agents", subtitle: `${onCount} of ${plural(eligible.length, "agent")} on ${machineName} get its tools in new chats` }),
      agents.length
        ? h(
            K.SettingsGroup,
            null,
            ...agents.map((agent) => {
              const a = assigned.get(agent.pubkey);
              const on = Boolean(a && a.enabled !== false);
              const own = a?.overrides?.toolPolicy;
              return h(K.ListRow, {
                key: agent.pubkey,
                icon: h(Avatar, { name: agentName(agent), id: agent.pubkey, size: "default" }),
                title: agentName(agent),
                badges: h(Badge, null, RUNTIME_TEXT[agent.runtime] ?? agent.runtime),
                description: !agent.eligible ? agent.reason : own ? `Own tool list: ${own.mode === "allow" ? "only" : "all except"} ${own.tools.join(", ")}` : on ? "Gets its tools" : "Off",
                muted: !agent.eligible || !on,
                actions: h(K.Switch, { checked: on, disabled: !agent.eligible || Boolean(busy) || server.enabled === false, "aria-label": `Give ${serverName(server)} to ${agentName(agent)}`, onCheckedChange: (next) => void run(`assign:${agent.pubkey}`, () => (next ? calls.assign(machineId, agent.pubkey, server.id) : calls.unassign(machineId, agent.pubkey, server.id))) }),
              });
            }),
          )
        : h(K.EmptyState, { icon: h(Icon, { name: "sparkles", size: 20 }), title: "No agents on this machine", description: "Create an agent on this machine, then turn this server on for it." }),
    );

    const toolSection = h(
      "section",
      { style: stack("var(--space-2)") },
      h(K.SectionHeader, { title: "Tools", subtitle: "Which of its tools these agents get" }),
      probe ? h(Warnings, { list: probe.warnings }) : null,
      failing ? h(Note, { tone: "error" }, probe.error || STATUS_TEXT[probe.status]) : null,
      tools.length
        ? h(ToolsPanel, { tools, policy, busy: Boolean(busy), onPolicy: (next) => void run("policy", () => calls.update(machineId, server.id, { toolPolicy: next?.mode === "all" ? null : next })) })
        : h(K.EmptyState, { icon: h(Icon, { name: "tool", size: 20 }), title: probe ? "No tools listed" : "Not tested yet", description: probe ? "The server answered but offers no tools." : "Test the connection to list the tools this server offers.", action: probe ? undefined : h(K.Button, { size: "sm", loading: busy === "test", onClick: () => void test() }, "Test") }),
    );

    const connection = h(
      "section",
      { style: stack("var(--space-2)") },
      h(K.SectionHeader, { title: "Connection" }),
      h(
        K.SettingsGroup,
        null,
        h(K.ListRow, { title: t.type === "stdio" ? "Command" : "URL", description: h(Mono, { title: cmd.full }, cmd.short), actions: h(CopyButton, { text: cmd.full, label: t.type === "stdio" ? "Copy command" : "Copy URL" }) }),
        t.cwd ? h(K.ListRow, { title: "Working folder", description: h(Mono, null, tildePath(t.cwd)) }) : null,
        ...entries.map(([key, entry]) =>
          h(K.ListRow, {
            key,
            title: h(Mono, { "data-secret": entry.kind === "secret" ? key : undefined }, key),
            badges: entry.kind === "secret" ? h(Badge, null, h(Icon, { name: "lock", size: 11 }), "Secret") : null,
            description: entry.kind === "secret" ? h("span", { title: `Stored on ${machineName} (${fingerprintOf(entry)})` }, "•••••••• ", h("span", { style: muted }, `· stored on ${machineName}`)) : h(Mono, null, entry.value),
            meta: t.type === "stdio" ? "Environment variable" : "Header",
          }),
        ),
        server.timeouts?.startupMs ? h(K.ListRow, { title: "Startup timeout", description: `${server.timeouts.startupMs} ms` }) : null,
      ),
      hint ? h(Warning, null, hint) : null,
    );

    return h(
      React.Fragment,
      null,
      h(K.Dialog, {
        open: true,
        size: "wide",
        onOpenChange: (open) => (open ? undefined : onClose()),
        title: serverName(server),
        actions: h(React.Fragment, null, h(K.Button, { onClick: onEdit, disabled: Boolean(busy) }, "Edit"), h(K.Button, { variant: "prominent", onClick: onClose }, "Done")),
        children: h("div", { "data-connector-detail": server.id, style: stack("var(--space-6)") }, identity, error ? h(Note, { tone: "error" }, error) : null, agentSection, toolSection, connection),
      }),
      h(K.Dialog, {
        open: confirm,
        onOpenChange: setConfirm,
        size: "compact",
        title: `Remove ${serverName(server)}?`,
        description: onCount ? `${plural(onCount, "agent")} lose${onCount === 1 ? "s" : ""} its tools in new chats, and its saved secrets are deleted from ${machineName}.` : `Its saved secrets are deleted from ${machineName}.`,
        preventClose: busy === "remove",
        actions: h(
          React.Fragment,
          null,
          h(K.Button, { onClick: () => setConfirm(false) }, "Keep"),
          h(K.Button, { variant: "destructive", loading: busy === "remove", onClick: () => void run("remove", () => calls.remove(machineId, server.id).then(() => (setConfirm(false), onRemoved()))) }, "Remove server"),
        ),
      }),
    );
  }

  // ---------- one machine's servers ----------

  function useMachineList(machineId, enabled, reloadKey) {
    const [state, setState] = useState({ loading: true, data: null, error: "" });
    useEffect(() => {
      if (!machineId || !enabled) return setState({ loading: false, data: null, error: "" });
      const controller = new AbortController();
      setState((s) => ({ ...s, loading: true }));
      calls
        .list(machineId, {}, controller.signal)
        .then((data) => !controller.signal.aborted && setState({ loading: false, data, error: "" }))
        .catch((e) => !controller.signal.aborted && setState({ loading: false, data: null, error: errorText(e) }));
      return () => controller.abort();
    }, [machineId, enabled, reloadKey]);
    return state;
  }

  /**
   * A machine's MCP servers: rows that open the detail, and Add server.
   * `compact` for the Machines inspector; the fallback page uses the Plugins
   * page's full rows.
   */
  function MachineConnectors({ machine, density = "compact", initialServerId = "" }) {
    const K = kit();
    const machineId = machine?.id ?? "";
    const machineName = machine?.name || machineId;
    const online = machine?.online !== false;
    const [reloadKey, setReloadKey] = useState(0);
    const reload = () => setReloadKey((k) => k + 1);
    const { loading, data, error } = useMachineList(machineId, online, reloadKey);
    const [selected, setSelected] = useState(initialServerId);
    const [editing, setEditing] = useState(null);
    const servers = data?.servers ?? [];
    const current = selected ? servers.find((s) => s.id === selected) ?? null : null;
    const compact = density === "compact";
    const addButton = h(K.Button, { size: "sm", variant: servers.length ? "subtle" : "prominent", disabled: !data, onClick: () => setEditing(emptyForm()) }, h(Icon, { name: "plus", size: 14 }), "Add server");
    const wrap = (...children) => h("div", { "data-connectors-machine": machineId, style: stack(compact ? "var(--space-2)" : "var(--space-3)") }, ...children);
    const caption = (text, tone) => h("p", { className: `m-0 text-caption ${tone === "error" ? "text-danger" : "text-subtle"}`, role: tone === "error" ? "alert" : undefined, style: { margin: 0 } }, text);

    if (!online) return wrap(caption("Connect to this machine to see its MCP servers."));
    if (error) return wrap(caption(error, "error"), h("div", null, h(K.Button, { size: "sm", onClick: reload }, "Retry")));
    if (loading && !data) return wrap(caption("Reading MCP servers…"));

    const row = (server) => {
      const probe = data.probes?.[server.id];
      const status = server.enabled === false ? "disabled" : statusOf(probe);
      const agents = onAgents(data, server.id);
      const failing = status === "failed" || status === "auth_expired";
      const line = statusLine(server, probe, agents);
      return h(K.ListRow, {
        key: server.id,
        density,
        icon: h(CatalogIcon, { server }),
        title: h("span", { "data-connector-server": server.id }, serverName(server)),
        badges: status === "ready" || (compact && status === "untested") ? null : h(Health, { status }),
        description: compact ? h("span", { style: failing ? { color: "var(--text-danger)" } : undefined }, line) : h(Mono, { title: commandText(server.transport).full }, commandText(server.transport).short),
        meta: compact ? undefined : h("span", { style: failing ? { color: "var(--text-danger)" } : undefined }, line),
        muted: server.enabled === false,
        selected: selected === server.id,
        "aria-label": `${serverName(server)}: ${line}`,
        onClick: () => setSelected(server.id),
      });
    };

    return wrap(
      compact ? caption("Tools for this machine's agents. Secrets stay on the machine.") : null,
      servers.length
        ? h(K.SettingsGroup, null, ...servers.map(row))
        : h(K.EmptyState, {
            icon: h(Icon, { name: "plug", size: 20 }),
            title: "No MCP servers yet",
            description: compact ? "Add one, test it, then choose which agents get its tools." : `Add a server to ${machineName}, test it, then choose which agents get its tools.`,
            action: addButton,
          }),
      servers.length ? h("div", null, addButton) : null,
      current
        ? h(ServerDetail, {
            key: `${machineId}:${current.id}`,
            machineId,
            machineName,
            server: current,
            data,
            onClose: () => setSelected(""),
            onEdit: () => (setSelected(""), setEditing(serverToForm(current, data.secrets))),
            onRemoved: () => (setSelected(""), reload()),
            onChanged: reload,
          })
        : null,
      editing ? h(ServerDialog, { key: editing.id || "new", machineId, machineName, initial: editing, onClose: () => setEditing(null), onSaved: (id) => (setEditing(null), setSelected(id), reload()) }) : null,
    );
  }

  /** The machine section's body for the app's slot: `{ machine: { id, name, online } }`. */
  function MachineSection({ machine }) {
    // Guests can't use Connectors; the slot already hides it for them.
    if (!ownedMachines(client).some((m) => m.id === machine?.id)) return h("p", { className: "m-0 text-caption text-subtle", style: { margin: 0 } }, "Connectors need buzz-host's admin access to this machine.");
    return h(MachineConnectors, { machine, density: "compact" });
  }

  // ---------- fallback page (hosts without the Machines-page slot) ----------

  function ConnectorsPage(props = {}) {
    const K = kit();
    const machines = ownedMachines(client);
    const routeParams = props.navigation?.route?.params ?? props.route?.params ?? {};
    const [machineId, setMachineId] = useState(routeParams.machineId && machines.some((m) => m.id === routeParams.machineId) ? routeParams.machineId : machines[0]?.id ?? "");
    const machine = machines.find((m) => m.id === machineId);
    return h(
      "div",
      { "data-connectors-page": machineId, style: { ...stack("var(--space-5)"), padding: "var(--space-6) var(--space-6) var(--space-8)", maxWidth: 880, width: "100%", marginInline: "auto", boxSizing: "border-box" } },
      h("h1", { className: "text-title", style: { margin: 0 } }, "Connectors"),
      h("p", { className: "text-body text-secondary", style: { margin: 0, maxWidth: 620 } }, "MCP servers give your agents extra tools. Each one lives on a machine, keeps its secrets there, and reaches only the agents you turn it on for."),
      machines.length > 1 ? h(K.Segmented, { label: "Machine", size: "md", value: machineId, items: machines.slice(0, 4).map((m) => ({ value: m.id, label: m.name || m.id })), onValueChange: setMachineId }) : null,
      machine
        ? h(MachineConnectors, { key: machineId, machine: { id: machine.id, name: machine.name || machine.id, online: true }, density: "default", initialServerId: routeParams.serverId ?? "" })
        : h(K.EmptyState, { icon: h(Icon, { name: "plug", size: 20 }), title: "No machine yet", description: "Add a machine on the Machines page to manage its MCP servers." }),
    );
  }

  // ---------- agent tab ----------

  function ConnectorsTab({ agent }) {
    const K = kit();
    const pubkey = agent?.pubkey ?? "";
    const name = agent?.name || "This agent";
    const [state, setState] = useState({ loading: true, list: null, status: null, error: "" });
    const [busy, setBusy] = useState("");
    const [note, setNote] = useState("");
    const [expanded, setExpanded] = useState("");
    const alive = useRef(true);
    useEffect(() => () => void (alive.current = false), []);
    const load = useCallback(async () => {
      if (!pubkey) return;
      try {
        const [list, status] = await Promise.all([client.call("connectors.list", { pubkey }, { timeoutMs: 30000 }), client.call("connectors.status", { pubkey }, { timeoutMs: 60000 })]);
        if (alive.current) setState({ loading: false, list, status, error: "" });
      } catch (e) {
        if (alive.current) setState({ loading: false, list: null, status: null, error: errorText(e) });
      }
    }, [pubkey]);
    useEffect(() => void load(), [load]);
    if (!isEligible(agent)) return null;
    const run = async (key, fn, done) => {
      setBusy(key);
      setNote("");
      try {
        const out = await fn();
        if (done) setNote(done(out));
        await load();
      } catch (e) {
        setNote(errorText(e));
      } finally {
        if (alive.current) setBusy("");
      }
    };
    const { list, status, error, loading } = state;
    const me = list?.agents?.find((a) => a.pubkey === pubkey);
    const assignments = list?.assignments?.[pubkey] ?? {};
    const rows = status?.perAgent?.[pubkey]?.effectiveServers ?? [];
    const rowFor = (id) => rows.find((r) => r.serverId === id);
    const totals = status?.perAgent?.[pubkey] ?? { totalTools: 0, totalSchemaBytes: 0 };
    const warnings = budgetWarnings(totals.totalTools, totals.totalSchemaBytes, me?.runtime);
    const machineName = client.machineFor?.(pubkey)?.name || "its machine";

    const wrap = (...children) => h("div", { "data-connectors-tab": pubkey, style: stack("var(--space-5)") }, ...children);
    const head = h(K.SectionHeader, {
      title: "Connectors",
      subtitle: `MCP servers on ${machineName} that ${name} can use. Changes apply to new chats.`,
      actions: h(K.Button, { variant: "ghost", size: "sm", onClick: () => navigate(MACHINES_PAGE) }, "Manage on Machines", h(Icon, { name: "chevronRight", size: 14 })),
    });
    if (error) return wrap(head, h(Note, { tone: "error" }, error), h("div", null, h(K.Button, { size: "sm", onClick: () => void load() }, "Retry")));
    if (loading || !list) return wrap(head, h(Note, null, "Reading connectors…"));
    if (me && !me.eligible) return wrap(head, h(K.EmptyState, { icon: h(Icon, { name: "plug", size: 20 }), title: "Connectors aren't available here", description: me.reason }));

    const serverRow = (server) => {
      const a = assignments[server.id];
      const on = Boolean(a && a.enabled !== false);
      const row = rowFor(server.id);
      const probe = list.probes?.[`${server.id}@${pubkey}`] ?? list.probes?.[server.id];
      const st = server.enabled === false ? "disabled" : on ? row?.status ?? statusOf(probe) : statusOf(probe);
      const own = a?.overrides?.toolPolicy;
      const counts =
        on && row && row.toolCount !== null
          ? `${row.toolCount}${row.rawToolCount !== null && row.rawToolCount !== row.toolCount ? ` of ${row.rawToolCount}` : ""} tools · ~${formatBytes(row.totalSchemaBytes)}`
          : probe
            ? probeSummary(probe)
            : "Not tested yet";
      const isOpen = on && expanded === server.id;
      const tools = probe?.tools ?? [];
      const machinePolicy = server.toolPolicy ?? { mode: "all", tools: [] };
      const setPolicy = (next) =>
        void run(
          `policy:${server.id}`,
          () => calls.assign("", pubkey, server.id, { overrides: !next || next.mode === "all" ? (next ? { toolPolicy: { mode: "all", tools: [] } } : null) : { toolPolicy: next } }),
          () => `Tool list saved for ${name}: applies to new chats.`,
        );
      return h(
        React.Fragment,
        { key: server.id },
        h(K.ListRow, {
          icon: h(CatalogIcon, { server }),
          title: h("span", { "data-connector-agent-row": server.id }, serverName(server)),
          badges: st === "ready" ? null : h(Health, { status: st, title: server.enabled === false ? "Turned off on this machine" : undefined }),
          description: server.enabled === false ? "Turned off on this machine" : `${counts}${own ? " · own tool list" : ""}`,
          meta: row?.error && on ? h("span", { style: { color: "var(--text-danger)" } }, row.error) : undefined,
          muted: !on,
          selected: isOpen,
          onClick: on ? () => setExpanded(isOpen ? "" : server.id) : undefined,
          "aria-label": on ? `${isOpen ? "Hide" : "Show"} ${serverName(server)} tools` : undefined,
          actions: h(K.Switch, {
            checked: on,
            "aria-label": `${serverName(server)} for ${name}`,
            disabled: Boolean(busy) || server.enabled === false,
            onCheckedChange: (next) => void run(`toggle:${server.id}`, () => (next ? calls.assign("", pubkey, server.id) : calls.unassign("", pubkey, server.id)), () => `${next ? "Added" : "Removed"} ${serverName(server)}: applies to ${name}'s new chats.`),
          }),
        }),
        isOpen
          ? h(
              "div",
              { "data-connector-agent-tools": server.id, style: { ...stack("var(--space-3)"), padding: "var(--space-2) 0 var(--space-4)" } },
              tools.length
                ? h(ToolsPanel, { tools, policy: own ?? null, base: machinePolicy, allowedNames: own ? undefined : row?.tools, busy: Boolean(busy), onPolicy: setPolicy, inherit: machinePolicy.mode === "all" ? "all tools" : `${machinePolicy.mode === "allow" ? "only" : "all except"} ${machinePolicy.tools.join(", ")}` })
                : h(Note, null, "Test the connection to list its tools."),
              h("div", null, h(K.Button, { size: "sm", loading: busy === `test:${server.id}`, disabled: Boolean(busy), onClick: () => void run(`test:${server.id}`, () => calls.test("", { id: server.id, pubkey })) }, "Test for this agent")),
            )
          : null,
      );
    };

    return wrap(
      head,
      h(
        K.SettingsGroup,
        null,
        h(K.ListRow, {
          title: "Tool budget",
          description: `${plural(totals.totalTools, "tool")} from connectors · ~${formatBytes(totals.totalSchemaBytes)} of schema in every turn`,
          meta: `Open chats keep their tools until ${name} restarts.`,
          actions: h(K.Button, { size: "sm", loading: busy === "apply", disabled: Boolean(busy) && busy !== "apply", onClick: () => void run("apply", () => calls.apply("", pubkey, "restart-idle"), () => `${name} restarts as soon as its current turns finish; open chats then resume with the new tools.`) }, "Apply to active chats"),
        }),
      ),
      h(Warnings, { list: warnings }),
      note ? h(Note, null, note) : null,
      h(
        "section",
        { style: stack("var(--space-2)") },
        h(K.SectionHeader, { title: "Servers", level: 4 }),
        h(
          K.SettingsGroup,
          null,
          h(K.ListRow, { icon: h("span", { style: { display: "grid", placeItems: "center", width: "100%", height: "100%", borderRadius: "24%", background: "var(--surface-inset)" } }, h(Icon, { name: "sparkles", size: 18 })), title: "Buzz", badges: h(Badge, { tone: "success" }, "Always on"), description: "Memory, Attention, desktop and orchestrator" }),
          ...list.servers.map(serverRow),
        ),
        list.servers.length ? null : h(Note, null, `No MCP servers on ${machineName} yet. Add one on the Machines page.`),
      ),
    );
  }

  return { MachineConnectors, MachineSection, ConnectorsPage, ConnectorsTab, ServerDialog, ServerDetail };
}
