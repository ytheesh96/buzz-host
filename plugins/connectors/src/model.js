// Connectors plugin: pure helpers (no React). RPC calls per machine/agent,
// form <-> server conversion (secrets are write-only: a saved secret field
// comes back as a fingerprint only, and an untouched one is sent without a
// value so the host keeps it), and display text.

export const PLUGIN_ID = "local.buzz-host.connectors";
export const PAGE_ID = "connectors";
export const SCHEMA_WARN_BYTES = 25 * 1024;
export const TOOL_WARN_COUNT = 20;
export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Connectors RPCs. Machine-wide calls name the machine; per-agent calls carry the pubkey (routed to its machine). */
export function connectorCalls(client) {
  const on = (machineId) => (machineId ? { machineId } : {});
  return {
    list: (machineId, params = {}, signal) => client.call("connectors.list", params, { ...on(machineId), signal, timeoutMs: 30000 }),
    status: (machineId, params = {}) => client.call("connectors.status", params, { ...on(machineId), timeoutMs: 120000 }),
    add: (machineId, server, inlineSecrets) => client.call("connectors.add", { server, inlineSecrets }, { ...on(machineId), timeoutMs: 30000 }),
    update: (machineId, id, patch, inlineSecrets, expectedUpdatedAt) =>
      client.call("connectors.update", { id, patch, inlineSecrets, expectedUpdatedAt }, { ...on(machineId), timeoutMs: 30000 }),
    remove: (machineId, id) => client.call("connectors.remove", { id }, { ...on(machineId), timeoutMs: 30000 }),
    test: (machineId, params) => client.call("connectors.test", params, { ...on(machineId), timeoutMs: 75000 }),
    assign: (machineId, pubkey, serverId, extra = {}) => client.call("connectors.assign", { pubkey, serverId, ...extra }, { ...on(machineId), timeoutMs: 30000 }),
    unassign: (machineId, pubkey, serverId) => client.call("connectors.unassign", { pubkey, serverId }, { ...on(machineId), timeoutMs: 30000 }),
    apply: (machineId, pubkey, mode = "restart-idle") => client.call("connectors.apply", { pubkey, mode }, { ...on(machineId), timeoutMs: 30000 }),
  };
}

/** Machines the owner manages (a guest share can't use Connectors). */
export function ownedMachines(client) {
  const list = typeof client?.listMachines === "function" ? client.listMachines() ?? [] : [];
  return list.filter((machine) => machine && machine.role !== "guest");
}

/** "An older buzz-host" for a host without connectors.*; else the message. */
export function errorText(error) {
  const message = String(error?.message ?? error ?? "Something went wrong");
  if (/Unknown method connectors\./.test(message)) return "This machine's buzz-host is too old for Connectors. Update buzz-host on it.";
  return message;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

export function formatAge(iso, now = Date.now()) {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const STATUS_TEXT = { ready: "Ready", degraded: "Warning", failed: "Failing", auth_expired: "Auth failed", untested: "Untested" };
/** Health pill tones: the app's Badge tones (neutral, success) plus warning and danger. */
export const STATUS_TONE = { ready: "success", degraded: "warning", failed: "danger", auth_expired: "danger", untested: "neutral", disabled: "neutral" };
export const TRANSPORT_TEXT = { stdio: "Local", http: "HTTP", sse: "SSE" };
export const RUNTIME_TEXT = { claude: "Claude Code", hermes: "Hermes", antigravity: "Antigravity", codex: "Codex" };
export const STATUS_COLOR = {
  ready: "var(--success, #2e9e5b)",
  degraded: "var(--warning, #c98a14)",
  failed: "var(--danger, #d14343)",
  auth_expired: "var(--danger, #d14343)",
  untested: "var(--text-subtle, #888)",
  disabled: "var(--text-subtle, #888)",
};
export const statusOf = (probe) => (probe?.status && STATUS_TEXT[probe.status] ? probe.status : "untested");

/** "3 / 24 tools · ~11.4 KB schema · 180 ms". */
export function probeSummary(probe) {
  if (!probe) return "Not tested yet";
  if (probe.status === "failed" || probe.status === "auth_expired") return probe.error || STATUS_TEXT[probe.status];
  const tools = probe.rawToolCount !== undefined && probe.rawToolCount !== probe.toolCount ? `${probe.toolCount} / ${probe.rawToolCount} tools` : `${probe.toolCount} tool${probe.toolCount === 1 ? "" : "s"}`;
  return [tools, `~${formatBytes(probe.totalSchemaBytes)} schema`, probe.latencyMs !== undefined && probe.latencyMs !== null ? `${probe.latencyMs} ms` : ""].filter(Boolean).join(" · ");
}

/** Budget warnings the UI shows for a tool set. */
export function budgetWarnings(toolCount, schemaBytes, runtime) {
  const out = [];
  if (toolCount > TOOL_WARN_COUNT) out.push(`${toolCount} tools: an allow list keeps ${runtime === "claude" ? "turns" : "Hermes and Antigravity turns"} lean.`);
  if (schemaBytes > SCHEMA_WARN_BYTES) out.push(`~${formatBytes(schemaBytes)} of tool schema${runtime === "antigravity" ? " (Antigravity's MCP budget is tight)" : ""}.`);
  return out;
}

export function transportLabel(transport) {
  if (!transport) return "";
  if (transport.type === "stdio") return [transport.command, ...(transport.args ?? [])].join(" ");
  return transport.url;
}

/** A path with the home folder as "~". */
export function tildePath(value) {
  return String(value ?? "").replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~");
}

/** Shown command: the program's base name and its arguments (home as ~); `full` is the exact value. */
export function commandText(transport) {
  if (!transport) return { short: "", full: "" };
  if (transport.type !== "stdio") return { short: transport.url ?? "", full: transport.url ?? "" };
  const program = String(transport.command ?? "").split(/[\\/]/).pop();
  const args = (transport.args ?? []).map(tildePath);
  return { short: [program, ...args].join(" "), full: [transport.command, ...(transport.args ?? [])].join(" ") };
}

/** An id from a display name: "Chrome DevTools" -> "chrome-devtools". */
export function slugify(name) {
  return String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** Names that usually hold a credential, so a new row starts as Secret. */
export const looksSecret = (key) => /token|secret|key|password|passwd|auth|credential|cookie/i.test(String(key ?? ""));

/** Tool names from free text: commas, spaces or new lines. */
export function parseToolList(text) {
  return [...new Set(String(text ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

export function policyText(policy) {
  if (!policy || policy.mode === "all" || !policy.mode) return "All tools";
  return `${policy.mode === "allow" ? "Only" : "All except"} ${policy.tools.join(", ")}`;
}

function globRe(pattern) {
  const body = String(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`);
}

/** Whether `name` passes `policy` ({mode, tools}); the host's own rule (store.mjs toolAllowed). */
export function toolAllowed(policy, name) {
  if (!policy || policy.mode === "all" || !policy.mode) return true;
  const hit = (policy.tools ?? []).some((pattern) => globRe(pattern).test(String(name)));
  return policy.mode === "allow" ? hit : !hit;
}

/** The policy entry that decides `name` other than its own exact entry (a wildcard), if any. */
export function patternFor(policy, name) {
  return (policy?.tools ?? []).find((pattern) => pattern !== name && /[*?]/.test(pattern) && globRe(pattern).test(String(name))) ?? "";
}

/** `policy` with `name` allowed or not, as an exact entry. */
export function withTool(policy, name, allowed) {
  const tools = (policy?.tools ?? []).filter((t) => t !== name);
  const listed = policy.mode === "allow" ? allowed : !allowed;
  return { mode: policy.mode, tools: listed ? [...tools, name] : tools };
}

/** A blank add form. */
export function emptyForm() {
  return {
    isNew: true,
    id: "",
    name: "",
    enabled: true,
    type: "stdio",
    command: "",
    args: "",
    cwd: "",
    url: "",
    rows: [],
    policyMode: "all",
    policyTools: "",
    startupMs: "",
    updatedAt: "",
  };
}

/** A saved server as an edit form. Secret rows carry their secretId and a fingerprint, never a value. */
export function serverToForm(server, secrets = []) {
  const t = server.transport ?? {};
  const map = t.type === "stdio" ? t.env : t.headers;
  const fp = new Map((secrets ?? []).map((s) => [s.id, s.fingerprint]));
  return {
    isNew: false,
    id: server.id,
    name: server.name ?? server.id,
    enabled: server.enabled !== false,
    type: t.type ?? "stdio",
    command: t.command ?? "",
    args: (t.args ?? []).join("\n"),
    cwd: t.cwd ?? "",
    url: t.url ?? "",
    rows: Object.entries(map ?? {}).map(([key, entry]) =>
      entry?.kind === "secret"
        ? { key, secret: true, value: "", secretId: entry.secretId, template: entry.template ?? "", fingerprint: fp.get(entry.secretId) ?? "" }
        : { key, secret: false, value: entry?.value ?? "" },
    ),
    policyMode: server.toolPolicy?.mode ?? "all",
    policyTools: (server.toolPolicy?.tools ?? []).join(", "),
    startupMs: server.timeouts?.startupMs ? String(server.timeouts.startupMs) : "",
    updatedAt: server.updatedAt ?? "",
  };
}

/**
 * Form → {server, inlineSecrets, problems}. A secret row with a typed value
 * is sent in inlineSecrets (keyed `env:NAME` / `header:Name`); an untouched
 * saved one is sent as its secretId only.
 */
export function formToServer(form) {
  const problems = [];
  const id = String(form.id ?? "").trim();
  if (!ID_RE.test(id)) problems.push("Id: lowercase letters, digits, - or _ (up to 64).");
  if (id === "buzz") problems.push("Id \"buzz\" is reserved for Buzz's own tools.");
  const prefix = form.type === "stdio" ? "env" : "header";
  const map = {};
  const inlineSecrets = {};
  for (const row of form.rows ?? []) {
    const key = String(row.key ?? "").trim();
    if (!key) continue;
    if (map[key]) problems.push(`${key} is listed twice.`);
    if (row.secret) {
      const entry = { kind: "secret" };
      if (row.secretId) entry.secretId = row.secretId;
      if (row.template) entry.template = row.template;
      if (row.value) inlineSecrets[`${prefix}:${key}`] = row.value;
      else if (!row.secretId) problems.push(`${key}: enter the secret value.`);
      map[key] = entry;
    } else {
      map[key] = { kind: "plain", value: String(row.value ?? "") };
    }
  }
  let transport;
  if (form.type === "stdio") {
    if (!String(form.command ?? "").trim()) problems.push("Command is required.");
    transport = {
      type: "stdio",
      command: String(form.command ?? "").trim(),
      args: String(form.args ?? "").split("\n").map((a) => a.trim()).filter(Boolean),
      env: map,
      ...(String(form.cwd ?? "").trim() ? { cwd: String(form.cwd).trim() } : {}),
    };
  } else {
    if (!String(form.url ?? "").trim()) problems.push("URL is required.");
    transport = { type: form.type, url: String(form.url ?? "").trim(), headers: map };
  }
  const server = { id, name: String(form.name ?? "").trim() || id, enabled: form.enabled !== false, transport };
  if (form.policyMode && form.policyMode !== "all") {
    const tools = parseToolList(form.policyTools);
    if (!tools.length) problems.push("List at least one tool for the tool policy.");
    server.toolPolicy = { mode: form.policyMode, tools };
  } else server.toolPolicy = null;
  const startup = Number(form.startupMs);
  if (String(form.startupMs ?? "").trim()) {
    if (!Number.isInteger(startup) || startup < 1000 || startup > 60000) problems.push("Startup timeout: 1000–60000 ms.");
    else server.timeouts = { startupMs: startup };
  } else server.timeouts = null;
  return { server, inlineSecrets, problems };
}

/** Whether an unpinned package runner is used (supply-chain hint). */
export function unpinnedHint(transport) {
  if (transport?.type !== "stdio") return "";
  const cmd = String(transport.command ?? "").split("/").pop();
  if (!["npx", "uvx", "bunx", "pnpx"].includes(cmd)) return "";
  const pkg = (transport.args ?? []).find((a) => !a.startsWith("-"));
  if (!pkg || /@\d|==\d/.test(pkg.replace(/^@/, ""))) return "";
  return `${cmd} runs the latest ${pkg} on every start. Pin a version (e.g. ${pkg}@1.2.3) to avoid surprise updates.`;
}

/** Assigned agent rows for a server on one machine's list result. */
export function assignedAgents(list, serverId) {
  return Object.entries(list?.assignments ?? {})
    .filter(([, map]) => map?.[serverId])
    .map(([pubkey, map]) => ({ pubkey, ...map[serverId] }));
}

/** The page route params, validated. */
export function validateRoute(params) {
  if (params === null || params === undefined) return true;
  if (typeof params !== "object" || Array.isArray(params)) return false;
  return Object.entries(params).every(([key, value]) => ["machineId", "serverId"].includes(key) && typeof value === "string" && value.length < 200);
}

/** An env/header row with Secret switched; the typed value is kept either way. Unsetting a saved secret drops the saved reference. */
export function setRowSecret(row, secret) {
  return { ...row, secret: Boolean(secret), touchedSecret: true, ...(secret ? {} : { secretId: undefined, fingerprint: undefined }) };
}

/** Tools whose name or description contains `query` (case-insensitive). */
export function filterTools(tools, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return tools ?? [];
  return (tools ?? []).filter((t) => String(t.name).toLowerCase().includes(q) || String(t.description ?? "").toLowerCase().includes(q));
}

/** How many of `tools` agents get under `policy` (or the explicit `allowedNames`), and their schema size. */
export function toolSummary(tools, policy, allowedNames) {
  let on = 0;
  let bytes = 0;
  for (const tool of tools ?? []) {
    const allowed = allowedNames ? allowedNames.includes(tool.name) : toolAllowed(policy, tool.name);
    if (!allowed) continue;
    on++;
    bytes += Number(tool.schemaBytes) || 0;
  }
  return { on, total: (tools ?? []).length, bytes };
}

