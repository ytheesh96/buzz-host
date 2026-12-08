// Connectors plugin UI: the top-level Connectors page (machine selector,
// server list, add/edit with write-only secrets, Test, assign to agents) and
// the per-agent Connectors tab (switches, health, tools the agent gets, its
// own tool allow list, apply to active chats).
//
// Every call goes through the shared buzzHostClient over the owner's admin
// connection to that machine: page calls name the machine, tab calls carry
// the agent's pubkey (routed to the machine hosting it).
import {
  PAGE_ID,
  PLUGIN_ID,
  STATUS_COLOR,
  STATUS_TEXT,
  assignedAgents,
  budgetWarnings,
  connectorCalls,
  emptyForm,
  errorText,
  formToServer,
  formatAge,
  formatBytes,
  ownedMachines,
  parseToolList,
  policyText,
  probeSummary,
  serverToForm,
  statusOf,
  transportLabel,
  unpinnedHint,
} from "./model.js";

export function createConnectors({ React, client, uiKit, agentUi = () => undefined, navigate = () => false, isEligible = () => true, now = () => Date.now() }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback, useRef } = React;
  const { Row, Select, Text, Area, Note, control } = uiKit;
  const calls = connectorCalls(client);

  const Button = ({ children, variant = "subtle", ...props }) =>
    h(
      "button",
      { type: "button", "data-buzz-ui": "", className: "buzz-button", "data-variant": variant, "data-size": "sm", "data-button-shape": "capsule", "data-disabled": props.disabled ? "" : undefined, ...props },
      h("span", { className: "buzz-button-label" }, children),
    );
  const Dot = ({ status, title }) =>
    h("span", {
      role: "img",
      "aria-label": title ?? STATUS_TEXT[status] ?? status,
      title: title ?? STATUS_TEXT[status] ?? status,
      "data-connector-status": status,
      style: { display: "inline-block", width: 8, height: 8, borderRadius: 999, flex: "none", background: STATUS_COLOR[status] ?? STATUS_COLOR.untested },
    });
  const Switch = ({ on, label, disabled, onChange }) =>
    h(
      "button",
      {
        type: "button",
        role: "switch",
        "aria-checked": on,
        "aria-label": label,
        "data-buzz-ui": "",
        className: "buzz-switch-control",
        "data-checked": on ? "" : undefined,
        "data-unchecked": on ? undefined : "",
        "data-disabled": disabled ? "" : undefined,
        disabled,
        onClick: () => onChange(!on),
      },
      h("span", { className: "buzz-switch-thumb", "data-checked": on ? "" : undefined }),
    );
  const card = { border: "1px solid var(--border-standard)", borderRadius: "var(--radius-card, 10px)", padding: "var(--space-3)", display: "grid", gap: "var(--space-2)", minWidth: 0 };
  const muted = { color: "var(--text-subtle)" };
  const ellipsis = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 };
  const Warnings = ({ list }) => (list?.length ? h("div", { "data-connector-warnings": "", style: { display: "grid", gap: 2 } }, ...list.map((w, i) => h(Note, { key: i }, `⚠ ${w}`))) : null);

  /** The discovered tools of a probe, allowed ones first; disallowed struck through. */
  function ToolList({ probe, allowed }) {
    const tools = probe?.tools ?? [];
    if (!tools.length) return null;
    const isAllowed = (tool) => (allowed ? allowed.includes(tool.name) : tool.allowed !== false);
    return h(
      "ul",
      { "data-connector-tools": "", style: { margin: 0, paddingLeft: "1.1em", display: "grid", gap: 2, maxHeight: 260, overflow: "auto" } },
      ...tools.map((tool) =>
        h(
          "li",
          { key: tool.name, className: "text-body-sm", style: isAllowed(tool) ? undefined : { ...muted, textDecoration: "line-through" } },
          h("code", null, tool.name),
          tool.description ? ` — ${tool.description}` : "",
          h("span", { style: muted }, ` (${formatBytes(tool.schemaBytes)})`),
        ),
      ),
    );
  }

  /** Env / header rows: name, value, Secret. A saved secret shows its fingerprint; typing replaces it. */
  function KeyValueRows({ rows, onChange, kind }) {
    const set = (i, patch) => onChange(rows.map((row, j) => (j === i ? { ...row, ...patch } : row)));
    return h(
      "div",
      { style: { display: "grid", gap: "var(--space-1)" } },
      ...rows.map((row, i) =>
        h(
          "div",
          { key: i, "data-connector-row": kind, style: { display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1.6fr) auto auto", gap: "var(--space-1)", alignItems: "center" } },
          h(Text, { "aria-label": `${kind} name`, placeholder: kind === "env" ? "NAME" : "Header", value: row.key, onChange: (e) => set(i, { key: e.target.value }) }),
          h(Text, {
            "aria-label": `${kind} value`,
            type: row.secret ? "password" : "text",
            autoComplete: "off",
            placeholder: row.secret ? (row.secretId ? `Saved (${row.fingerprint || "secret"}); type to replace` : "Secret value") : "value",
            value: row.value,
            onChange: (e) => set(i, { value: e.target.value }),
          }),
          h(
            "label",
            { className: "text-body-sm", style: { display: "inline-flex", gap: 4, alignItems: "center" } },
            h("input", { type: "checkbox", checked: row.secret, "aria-label": `${row.key || kind} is secret`, onChange: (e) => set(i, { secret: e.target.checked, value: "", secretId: e.target.checked ? row.secretId : undefined }) }),
            "Secret",
          ),
          h(Button, { "aria-label": `Remove ${row.key || kind}`, onClick: () => onChange(rows.filter((_, j) => j !== i)) }, "✕"),
        ),
      ),
      h(Button, { onClick: () => onChange([...rows, { key: "", value: "", secret: kind === "header" }]) }, kind === "env" ? "+ Environment variable" : "+ Header"),
    );
  }

  /** Add / edit form with a Test that runs before saving. */
  function ServerForm({ machineId, initial, onSaved, onCancel }) {
    const [form, setForm] = useState(initial);
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const [probe, setProbe] = useState(null);
    const set = (patch) => setForm((f) => ({ ...f, ...patch }));
    const built = formToServer(form);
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
      } finally {
        setBusy("");
      }
    };
    const hint = unpinnedHint(built.server.transport);
    return h(
      "form",
      { "data-connector-form": form.isNew ? "add" : "edit", style: { ...card, gap: "var(--space-3)" }, onSubmit: (e) => (e.preventDefault(), void save()) },
      h("strong", null, form.isNew ? "Add MCP server" : `Edit ${form.name || form.id}`),
      h(
        "div",
        { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "var(--space-2)" } },
        h(Row, { label: "Id", hint: "Lowercase; becomes the tool prefix (mcp__<id>__…)." }, h(Text, { "aria-label": "Id", value: form.id, disabled: !form.isNew, onChange: (e) => set({ id: e.target.value }) })),
        h(Row, { label: "Name" }, h(Text, { "aria-label": "Name", value: form.name, onChange: (e) => set({ name: e.target.value }) })),
      ),
      h(Row, { label: "Transport" }, h(Select, { value: form.type, onChange: (type) => set({ type, rows: form.rows.map((r) => ({ ...r })) }), options: [{ value: "stdio", label: "Local command (stdio)" }, { value: "http", label: "Remote (Streamable HTTP)" }, { value: "sse", label: "Remote (legacy SSE)" }] })),
      form.type === "stdio"
        ? h(
            React.Fragment,
            null,
            h(Row, { label: "Command", hint: "Run directly, never through a shell." }, h(Text, { "aria-label": "Command", placeholder: "npx", value: form.command, onChange: (e) => set({ command: e.target.value }) })),
            h(Row, { label: "Arguments", hint: "One per line." }, h(Area, { "aria-label": "Arguments", rows: 3, value: form.args, onChange: (e) => set({ args: e.target.value }) })),
            h(Row, { label: "Working folder (optional)" }, h(Text, { "aria-label": "Working folder", value: form.cwd, onChange: (e) => set({ cwd: e.target.value }) })),
            h(Row, { label: "Environment" }, h(KeyValueRows, { kind: "env", rows: form.rows, onChange: (rows) => set({ rows }) })),
          )
        : h(
            React.Fragment,
            null,
            h(Row, { label: "URL", hint: "https:// (http:// only for localhost)." }, h(Text, { "aria-label": "URL", placeholder: "https://mcp.example.com/mcp", value: form.url, onChange: (e) => set({ url: e.target.value }) })),
            h(Row, { label: "Headers", hint: "Mark Authorization and API keys as Secret." }, h(KeyValueRows, { kind: "header", rows: form.rows, onChange: (rows) => set({ rows }) })),
          ),
      h(
        "div",
        { style: { display: "grid", gridTemplateColumns: "auto 1fr", gap: "var(--space-2)", alignItems: "end" } },
        h(Row, { label: "Tools" }, h(Select, { value: form.policyMode, onChange: (policyMode) => set({ policyMode }), options: [{ value: "all", label: "All tools" }, { value: "allow", label: "Only these" }, { value: "deny", label: "All except" }] })),
        form.policyMode !== "all" ? h(Text, { "aria-label": "Tool names", placeholder: "get_*, search_code", value: form.policyTools, onChange: (e) => set({ policyTools: e.target.value }) }) : h("span"),
      ),
      h(Row, { label: "Startup timeout (ms, optional)" }, h(Text, { "aria-label": "Startup timeout", inputMode: "numeric", placeholder: "15000", value: form.startupMs, onChange: (e) => set({ startupMs: e.target.value }) })),
      hint ? h(Note, null, `⚠ ${hint}`) : null,
      probe ? h(ProbeView, { probe }) : null,
      error ? h(Note, { tone: "error" }, error) : null,
      h(
        "div",
        { style: { display: "flex", gap: "var(--space-2)", justifyContent: "flex-end" } },
        h(Button, { onClick: onCancel, disabled: Boolean(busy) }, "Cancel"),
        h(Button, { onClick: () => void test(), disabled: Boolean(busy) }, busy === "test" ? "Testing…" : "Test connection"),
        h(Button, { variant: "solid", type: "submit", disabled: Boolean(busy) }, busy === "save" ? "Saving…" : "Save"),
      ),
    );
  }

  function ProbeView({ probe }) {
    const status = statusOf(probe);
    return h(
      "div",
      { "data-connector-probe": status, style: { display: "grid", gap: "var(--space-1)" } },
      h("div", { style: { display: "flex", gap: "var(--space-2)", alignItems: "center" } }, h(Dot, { status }), h("span", { className: "text-body-sm" }, `${STATUS_TEXT[status]} · ${probeSummary(probe)}`)),
      h(Warnings, { list: probe.warnings }),
      h(ToolList, { probe }),
    );
  }

  // ---------- page ----------

  function useMachineList(machineId, reloadKey) {
    const [state, setState] = useState({ loading: true, data: null, error: "" });
    useEffect(() => {
      if (!machineId) return setState({ loading: false, data: null, error: "" });
      const controller = new AbortController();
      setState((s) => ({ ...s, loading: true }));
      calls
        .list(machineId, {}, controller.signal)
        .then((data) => !controller.signal.aborted && setState({ loading: false, data, error: "" }))
        .catch((e) => !controller.signal.aborted && setState({ loading: false, data: null, error: errorText(e) }));
      return () => controller.abort();
    }, [machineId, reloadKey]);
    return state;
  }

  function ConnectorsPage(props = {}) {
    const machines = ownedMachines(client);
    const routeParams = props.navigation?.route?.params ?? props.route?.params ?? {};
    const [machineId, setMachineId] = useState(routeParams.machineId && machines.some((m) => m.id === routeParams.machineId) ? routeParams.machineId : machines[0]?.id ?? "");
    const [reloadKey, setReloadKey] = useState(0);
    const reload = () => setReloadKey((k) => k + 1);
    const { loading, data, error } = useMachineList(machineId, reloadKey);
    const [selected, setSelected] = useState(routeParams.serverId ?? "");
    const [editing, setEditing] = useState(null);
    const [busy, setBusy] = useState("");
    const [actionError, setActionError] = useState("");
    const [query, setQuery] = useState("");
    const servers = (data?.servers ?? []).filter((s) => !query || `${s.id} ${s.name}`.toLowerCase().includes(query.toLowerCase()));
    const current = data?.servers?.find((s) => s.id === selected) ?? servers[0] ?? null;

    const run = async (key, fn) => {
      setBusy(key);
      setActionError("");
      try {
        await fn();
        reload();
      } catch (e) {
        setActionError(errorText(e));
      } finally {
        setBusy("");
      }
    };

    if (!machines.length)
      return h("div", { "data-connectors-page": "", style: { padding: "var(--space-4)" } }, h("h1", { className: "text-title" }, "Connectors"), h(Note, null, "Add a machine in Settings → Agent setup → Machines to manage its MCP connectors."));

    const header = h(
      "div",
      { style: { display: "flex", gap: "var(--space-2)", alignItems: "center", flexWrap: "wrap" } },
      h("h1", { className: "text-title", style: { margin: 0, marginRight: "auto" } }, "Connectors"),
      h("label", { className: "text-body-sm", style: { display: "inline-flex", gap: 6, alignItems: "center" } }, "Machine", h(Select, { value: machineId, onChange: (id) => (setMachineId(id), setSelected(""), setEditing(null)), options: machines.map((m) => ({ value: m.id, label: m.name || m.id })) })),
      h(Text, { "aria-label": "Search servers", placeholder: "Search servers…", value: query, onChange: (e) => setQuery(e.target.value) }),
      h(Button, { variant: "solid", onClick: () => setEditing(emptyForm()), disabled: !data }, "+ Add MCP server"),
    );

    const agentsById = new Map((data?.agents ?? []).map((a) => [a.pubkey, a]));
    const serverRow = (server) => {
      const probe = data.probes?.[server.id];
      const status = server.enabled === false ? "disabled" : statusOf(probe);
      const count = assignedAgents(data, server.id).filter((a) => a.enabled !== false).length;
      const isCurrent = current?.id === server.id;
      return h(
        "button",
        {
          key: server.id,
          type: "button",
          "data-connector-server": server.id,
          "aria-current": isCurrent ? "true" : undefined,
          onClick: () => (setSelected(server.id), setEditing(null)),
          style: { all: "unset", cursor: "pointer", display: "grid", gap: 2, padding: "var(--space-2)", borderRadius: "var(--radius-control)", background: isCurrent ? "var(--surface-selected, var(--surface-inset))" : undefined },
        },
        h("span", { style: { display: "flex", gap: 8, alignItems: "center" } }, h(Dot, { status, title: server.enabled === false ? "Disabled" : undefined }), h("strong", { style: ellipsis }, server.name || server.id), h("span", { className: "text-body-sm", style: { ...muted, marginLeft: "auto" } }, `${count} agent${count === 1 ? "" : "s"}`)),
        h("span", { className: "text-body-sm", style: { ...muted, ...ellipsis } }, server.enabled === false ? "Disabled" : probe ? probeSummary(probe) : server.transport.type),
      );
    };

    const detail = current
      ? h(ServerDetail, {
          key: `${machineId}:${current.id}`,
          machineId,
          server: current,
          data,
          agentsById,
          busy,
          onEdit: () => setEditing(serverToForm(current, data.secrets)),
          onRemove: () => run("remove", () => calls.remove(machineId, current.id).then(() => setSelected(""))),
          onToggle: (enabled) => run("toggle", () => calls.update(machineId, current.id, { enabled })),
          onAssign: (pubkey, on) => run(`assign:${pubkey}`, () => (on ? calls.assign(machineId, pubkey, current.id) : calls.unassign(machineId, pubkey, current.id))),
          onTested: reload,
        })
      : h(Note, null, "No MCP servers on this machine yet. Add one to give your agents its tools.");

    return h(
      "div",
      { "data-connectors-page": machineId, style: { display: "grid", gap: "var(--space-3)", padding: "var(--space-4)", alignContent: "start", minWidth: 0 } },
      header,
      h(Note, null, "MCP servers live on each machine and reach only the agents you assign them to. Secrets stay on the machine: Buzz never shows them again or posts them."),
      error ? h(Note, { tone: "error" }, error) : null,
      actionError ? h(Note, { tone: "error" }, actionError) : null,
      loading && !data ? h(Note, null, "Reading connectors…") : null,
      editing
        ? h(ServerForm, { key: editing.id || "new", machineId, initial: editing, onCancel: () => setEditing(null), onSaved: (id) => (setEditing(null), setSelected(id), reload()) })
        : data
          ? h(
              "div",
              { style: { display: "grid", gridTemplateColumns: "minmax(200px, 280px) minmax(0, 1fr)", gap: "var(--space-3)", alignItems: "start" } },
              h("nav", { "aria-label": "MCP servers", style: { ...card, gap: 2 } }, h("span", { className: "text-body-sm", style: muted }, `SERVERS · ${machines.find((m) => m.id === machineId)?.name ?? machineId}`), ...servers.map(serverRow)),
              detail,
            )
          : null,
    );
  }

  function ServerDetail({ machineId, server, data, agentsById, busy, onEdit, onRemove, onToggle, onAssign, onTested }) {
    const [probe, setProbe] = useState(data.probes?.[server.id] ?? null);
    const [testing, setTesting] = useState(false);
    const [error, setError] = useState("");
    const [confirm, setConfirm] = useState(false);
    const test = async () => {
      setTesting(true);
      setError("");
      try {
        setProbe((await calls.test(machineId, { id: server.id })).probe);
        onTested?.();
      } catch (e) {
        setError(errorText(e));
      } finally {
        setTesting(false);
      }
    };
    const assigned = new Map(assignedAgents(data, server.id).map((a) => [a.pubkey, a]));
    const agents = data.agents ?? [];
    const t = server.transport;
    const envOrHeaders = Object.entries((t.type === "stdio" ? t.env : t.headers) ?? {});
    const hint = unpinnedHint(t);
    return h(
      "section",
      { "data-connector-detail": server.id, style: { ...card, gap: "var(--space-3)" } },
      h(
        "div",
        { style: { display: "flex", gap: "var(--space-2)", alignItems: "center", flexWrap: "wrap" } },
        h(Dot, { status: server.enabled === false ? "disabled" : statusOf(probe) }),
        h("strong", { style: { fontSize: "1.05em" } }, `${server.name || server.id}`),
        h("span", { className: "text-body-sm", style: muted }, `${server.id} · ${t.type}`),
        h("span", { style: { marginLeft: "auto", display: "inline-flex", gap: 6, alignItems: "center" } }, h(Switch, { on: server.enabled !== false, label: `${server.name || server.id} enabled on this machine`, disabled: Boolean(busy), onChange: onToggle })),
      ),
      h(
        "div",
        { style: { display: "flex", gap: "var(--space-2)", flexWrap: "wrap" } },
        h(Button, { onClick: () => void test(), disabled: testing }, testing ? "Testing…" : "Test connection"),
        h(Button, { onClick: onEdit }, "Edit"),
        confirm
          ? h(React.Fragment, null, h(Button, { variant: "danger", onClick: onRemove, disabled: Boolean(busy) }, `Remove from ${assigned.size} agent${assigned.size === 1 ? "" : "s"} and delete`), h(Button, { onClick: () => setConfirm(false) }, "Keep"))
          : h(Button, { onClick: () => setConfirm(true) }, "Remove…"),
      ),
      error ? h(Note, { tone: "error" }, error) : null,
      h(
        "dl",
        { className: "text-body-sm", style: { display: "grid", gridTemplateColumns: "auto 1fr", gap: "2px var(--space-3)", margin: 0 } },
        h("dt", { style: muted }, t.type === "stdio" ? "Command" : "URL"),
        h("dd", { style: { margin: 0, ...ellipsis } }, h("code", null, transportLabel(t))),
        ...envOrHeaders.flatMap(([key, entry]) => [
          h("dt", { key: `k:${key}`, style: muted }, key),
          h("dd", { key: `v:${key}`, style: { margin: 0 } }, entry.kind === "secret" ? `●●●●●● secret (${data.secrets?.find((s) => s.id === entry.secretId)?.fingerprint ?? "saved"})` : entry.value),
        ]),
        h("dt", { style: muted }, "Tools"),
        h("dd", { style: { margin: 0 } }, policyText(server.toolPolicy)),
      ),
      hint ? h(Note, null, `⚠ ${hint}`) : null,
      h("strong", { className: "text-body-sm" }, `Assigned agents (${[...assigned.values()].filter((a) => a.enabled !== false).length} of ${agents.filter((a) => a.eligible).length})`),
      h(
        "div",
        { "data-connector-assign": server.id, style: { display: "grid", gap: 4 } },
        ...agents.map((agent) => {
          const a = assigned.get(agent.pubkey);
          const on = Boolean(a && a.enabled !== false);
          return h(
            "label",
            { key: agent.pubkey, title: agent.reason, className: "text-body-sm", style: { display: "flex", gap: 8, alignItems: "center", ...(agent.eligible ? {} : muted) } },
            h("input", { type: "checkbox", checked: on, disabled: !agent.eligible || busy === `assign:${agent.pubkey}`, "aria-label": `Assign to ${agent.name || agent.pubkey.slice(0, 8)}`, onChange: (e) => onAssign(agent.pubkey, e.target.checked) }),
            h("span", null, `${agent.name || agent.pubkey.slice(0, 8)} (${agent.runtime})`),
            a?.overrides?.toolPolicy ? h("span", { style: muted }, ` · ${policyText(a.overrides.toolPolicy)}`) : null,
            !agent.eligible ? h("span", { style: muted }, ` · ${agent.reason}`) : null,
          );
        }),
        agents.length ? null : h(Note, null, "No agents on this machine."),
      ),
      h("strong", { className: "text-body-sm" }, probe?.tools?.length ? `Discovered tools (${probe.rawToolCount ?? probe.tools.length})` : "Discovered tools"),
      probe ? h(ProbeView, { probe }) : h(Note, null, "Test the connection to list its tools."),
      probe?.probedAt ? h(Note, null, `Last test ${formatAge(probe.probedAt, now())}.`) : null,
    );
  }

  // ---------- agent tab ----------

  function ConnectorsTab({ agent }) {
    const pubkey = agent?.pubkey ?? "";
    const name = agent?.name || "This agent";
    const [state, setState] = useState({ loading: true, list: null, status: null, error: "" });
    const [busy, setBusy] = useState("");
    const [note, setNote] = useState("");
    const [expanded, setExpanded] = useState("");
    const [policyEdit, setPolicyEdit] = useState(null);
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
    const openPage = (serverId) => navigate({ version: 1, kind: "page", pluginId: PLUGIN_ID, pageId: PAGE_ID, route: { version: 1, params: { ...(client.machineFor?.(pubkey)?.id ? { machineId: client.machineFor(pubkey).id } : {}), ...(serverId ? { serverId } : {}) } } });

    const head = h(
      "div",
      { style: { display: "flex", gap: "var(--space-2)", alignItems: "center", flexWrap: "wrap" } },
      h("strong", { style: { marginRight: "auto" } }, `Connectors for ${name}`),
      h(Button, { onClick: () => openPage("") }, "Manage all ↗"),
    );
    if (error) return h("div", { "data-connectors-tab": pubkey, style: { display: "grid", gap: "var(--space-2)" } }, head, h(Note, { tone: "error" }, error), h(Button, { onClick: () => void load() }, "Retry"));
    if (loading || !list) return h("div", { "data-connectors-tab": pubkey }, head, h(Note, null, "Reading connectors…"));
    if (me && !me.eligible) return h("div", { "data-connectors-tab": pubkey, style: { display: "grid", gap: "var(--space-2)" } }, head, h(Note, null, me.reason));

    const serverRows = list.servers.map((server) => {
      const a = assignments[server.id];
      const on = Boolean(a && a.enabled !== false);
      const row = rowFor(server.id);
      const probe = list.probes?.[`${server.id}@${pubkey}`] ?? list.probes?.[server.id];
      const st = server.enabled === false ? "disabled" : on ? row?.status ?? statusOf(probe) : statusOf(probe);
      const counts = on && row && row.toolCount !== null ? `${row.toolCount}${row.rawToolCount !== null && row.rawToolCount !== row.toolCount ? ` / ${row.rawToolCount}` : ""} tools · ~${formatBytes(row.totalSchemaBytes)}` : probe ? probeSummary(probe) : "Not tested yet";
      const policy = a?.overrides?.toolPolicy;
      const editingPolicy = policyEdit?.serverId === server.id ? policyEdit : null;
      return h(
        "div",
        { key: server.id, "data-connector-agent-row": server.id, style: { ...card } },
        h(
          "div",
          { style: { display: "flex", gap: "var(--space-2)", alignItems: "center" } },
          h(Dot, { status: st, title: server.enabled === false ? "Disabled on this machine" : undefined }),
          h("strong", { style: ellipsis }, server.name || server.id),
          h("span", { className: "text-body-sm", style: { ...muted, ...ellipsis } }, server.enabled === false ? "Disabled on this machine" : `${counts}${policy ? " · own tool list" : ""}`),
          h(
            "span",
            { style: { marginLeft: "auto" } },
            h(Switch, {
              on,
              label: `${server.name || server.id} for ${name}`,
              disabled: Boolean(busy) || server.enabled === false,
              onChange: (next) => void run(`toggle:${server.id}`, () => (next ? calls.assign("", pubkey, server.id) : calls.unassign("", pubkey, server.id)), () => `${next ? "Added" : "Removed"} ${server.name || server.id}: applies to ${name}'s new chats.`),
            }),
          ),
        ),
        row?.error && on ? h(Note, { tone: "error" }, row.error) : null,
        on
          ? h(
              "div",
              { style: { display: "flex", gap: "var(--space-2)", flexWrap: "wrap", alignItems: "center" } },
              h("span", { className: "text-body-sm", style: muted }, row?.probedAt ? `Last test ${formatAge(row.probedAt, now())}${row.latencyMs !== null ? ` (${row.latencyMs} ms)` : ""}` : "Not tested for this agent"),
              h(Button, { onClick: () => setExpanded(expanded === server.id ? "" : server.id) }, expanded === server.id ? "Hide tools" : "Tools"),
              h(Button, { onClick: () => setPolicyEdit({ serverId: server.id, mode: policy?.mode ?? "all", tools: (policy?.tools ?? []).join(", ") }) }, "Tool list"),
              h(Button, { disabled: Boolean(busy), onClick: () => void run(`test:${server.id}`, () => calls.test("", { id: server.id, pubkey })) }, busy === `test:${server.id}` ? "Testing…" : "Test"),
            )
          : null,
        editingPolicy
          ? h(
              "div",
              { "data-connector-policy": server.id, style: { display: "grid", gridTemplateColumns: "auto 1fr auto auto", gap: "var(--space-1)", alignItems: "center" } },
              h(Select, { value: editingPolicy.mode, onChange: (mode) => setPolicyEdit({ ...editingPolicy, mode }), options: [{ value: "all", label: server.toolPolicy ? "Machine default" : "All tools" }, { value: "allow", label: "Only these" }, { value: "deny", label: "All except" }] }),
              editingPolicy.mode === "all" ? h("span", { className: "text-body-sm", style: muted }, policyText(server.toolPolicy)) : h(Text, { "aria-label": "Tools for this agent", placeholder: "get_*, search", value: editingPolicy.tools, onChange: (e) => setPolicyEdit({ ...editingPolicy, tools: e.target.value }) }),
              h(Button, { onClick: () => setPolicyEdit(null) }, "Cancel"),
              h(
                Button,
                {
                  variant: "solid",
                  disabled: Boolean(busy),
                  onClick: () =>
                    void run(
                      `policy:${server.id}`,
                      () => calls.assign("", pubkey, server.id, { overrides: editingPolicy.mode === "all" ? null : { toolPolicy: { mode: editingPolicy.mode, tools: parseToolList(editingPolicy.tools) } } }),
                      () => (setPolicyEdit(null), `Tool list saved for ${name}: applies to new chats.`),
                    ),
                },
                "Save",
              ),
            )
          : null,
        expanded === server.id ? h(ToolList, { probe: probe ?? { tools: [] }, allowed: row?.tools }) : null,
      );
    });

    return h(
      "div",
      { "data-connectors-tab": pubkey, className: "grid gap-4 [container-type:inline-size]", style: { display: "grid", gap: "var(--space-3)" } },
      head,
      h(Note, null, `Tool budget: ${totals.totalTools} tool${totals.totalTools === 1 ? "" : "s"} from connectors (~${formatBytes(totals.totalSchemaBytes)} schema). Changes apply to ${name}'s new chats; chats already open keep their tools until ${name} restarts.`),
      h(Warnings, { list: warnings }),
      h(
        "div",
        { style: { display: "flex", gap: "var(--space-2)", alignItems: "center" } },
        h(Button, { disabled: Boolean(busy), onClick: () => void run("apply", () => calls.apply("", pubkey, "restart-idle"), () => `${name} restarts as soon as its current turns finish; open chats then resume with the new tools.`) }, busy === "apply" ? "Applying…" : "Apply to active chats"),
      ),
      note ? h(Note, null, note) : null,
      h(
        "div",
        { style: { ...card } },
        h("div", { style: { display: "flex", gap: "var(--space-2)", alignItems: "center" } }, h(Dot, { status: "ready", title: "Built in" }), h("strong", null, "buzz (built-in)"), h("span", { className: "text-body-sm", style: muted }, "Always on · memory, Attention, desktop, orchestrator")),
      ),
      ...serverRows,
      list.servers.length ? null : h(Note, null, "No MCP servers on this machine yet. Use Manage all to add one."),
    );
  }

  /** Sidebar badge: a dot when any enabled connector's last test failed on any machine. */
  function ConnectorsBadge() {
    const [failed, setFailed] = useState(0);
    useEffect(() => {
      let stop = false;
      Promise.allSettled(ownedMachines(client).map((m) => calls.list(m.id))).then((results) => {
        if (stop) return;
        let n = 0;
        for (const r of results) {
          if (r.status !== "fulfilled") continue;
          for (const s of r.value.servers ?? []) if (s.enabled !== false && ["failed", "auth_expired"].includes(r.value.probes?.[s.id]?.status)) n++;
        }
        setFailed(n);
      });
      return () => void (stop = true);
    }, []);
    return failed ? h("span", { "data-connectors-badge": failed, title: `${failed} connector${failed === 1 ? "" : "s"} failing`, style: { display: "inline-block", width: 8, height: 8, borderRadius: 999, background: STATUS_COLOR.failed } }) : null;
  }

  return { ConnectorsPage, ConnectorsTab, ConnectorsBadge, ServerForm };
}
