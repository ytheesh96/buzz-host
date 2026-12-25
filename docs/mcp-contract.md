# MCP servers per agent: the `mcp.*` RPC contract

Connectors v2, Phase 2. Each buzz-host agent has its own MCP servers, in
upstream Buzz's `McpList` shape (block/buzz-app #4440,
`src/features/agents/mcp-servers.ts`), so the desktop can draw them with
upstream's `AgentMcpServers` (Phase 3).

## Shapes

```ts
type McpServer = { name: string; enabled: boolean; slot: string; tools?: ToolFilter } & (
  | { transport: "stdio"; command: string; args: string[]; env: string[] }
  | { transport: "http"; url: string; headers: string[] }
);
type McpList = { servers: McpServer[]; enabledInherited: string[] };
type ToolFilter = { mode: "allow" | "deny"; names: string[] }; // our addition (plan D5); globs * and ?
```

- `name` `^[A-Za-z0-9_-]{1,64}$`, never `buzz`. `slot` is 16 lowercase hex
  digits (upstream `newSlot`). `env`/`headers` are **names only**
  (`^[A-Za-z0-9_.-]{1,48}$`, distinct). Names and slots are unique in a list.
- A value is kept under `envName(slot, name)` = `BUZZMCP_<SLOT>_<HEX(name)>`
  (slot upper-cased, name's UTF-8 bytes in upper hex). Value names must match
  `^BUZZMCP_[0-9A-F]{16}_(?:[0-9A-F]{2})+$`.
- The validator is a port of upstream's `isServer`/`listOf`
  (`server/connectors/mcp-list.mjs`). `server/connectors/testing/upstream-mcp-fixtures.json`
  holds shared cases; upstream's own functions at `57c25e505` agree with every one.

## Where it lives

| What | Where |
|---|---|
| the list | `mcpServers` in the agent's record, `<agentDir>/meta.json` (0600) |
| values | `<agentDir>/mcp-values.json`, 0600, `{"version":1,"values":{"BUZZMCP_…":"…"}}` |
| a sandboxed agent's copy | `<run>/sandbox/<pk16>/agent/mcp-servers.json` + `mcp-values.json` (its servers' values only, no inherited servers), refreshed on `mcp.set` and on every sandbox start |
| start failures | `<agentDir>/mcp/failures/<name>.json` (in the sandbox's agent folder for sandboxed agents) |

The runner reads the list per new session, so **a change reaches the next new
session; the existing `restart` RPC applies it now.**

## Methods

Every method takes `pubkey` (the agent), which is also what the plugin's client
routes by: a call for an agent on m1 goes to m1's host (or pass
`{machineId}` as the call option).

| Method | Params | Result |
|---|---|---|
| `mcp.get` | `{pubkey}` | `View` |
| `mcp.set` | `{pubkey, list: McpList, base?: McpList, values?: [{name, value}], carry?: [{from, to}], removeUnused?: boolean}` | `View` |
| `mcp.values.names` | `{pubkey}` | `{names: string[]}` |
| `mcp.values.set` | `{pubkey, rows?: [{name, value}], remove?: string[]}` | `{names: string[]}` |
| `mcp.inherited` | `{pubkey, runtime?}` | `{servers: [{name, source}], runtime, error?}` |
| `mcp.test` | `{pubkey, name}` | `{name, status, latencyMs, toolCount, tools: string[], warnings, error?}` |
| `mcp.machine` | `{}` | `{inherited: [{name, source, runtime, offeredTo: pubkey[], usedBy: pubkey[]}], agents: [{pubkey, name, runtime, sandboxed, servers: [{name, enabled, transport, tools?: {mode, count}}], enabledInherited, listError?}]}` |

```ts
type View = {
  list: McpList;                       // { servers: [], enabledInherited: [] } when none
  valueNames: string[];                // names saved on this host, never values
  failures: Record<string, string>;    // upstream reportMcpFailures: own + switched-on names only, sanitized
  listError?: string;                  // the list or the harness config couldn't be used
  transports: ["stdio", "http"];       // upstream AgentType.mcpServers.transports
  carriesValues: true;                 // mcp.set takes `carry` (below)
  inheritedAllowed: boolean;           // false for sandboxed agents and guests
  sandboxed: boolean;
  runtime: string;
  appliesTo: "next-session";
};
```

- **`mcp.set`** is upstream's `saveMcp` as one locked transaction: stage
  `values` beside the saved ones and check they're there, write the list into
  the record, then, with `removeUnused`, delete values whose slot no server in
  the list uses, but only if the record still holds exactly the list written.
  A failure before the list write deletes nothing. A value for a slot that's
  not in `list` is refused. It also clears the agent's recorded failures.
- **`base`** is the list the change was made from, as `mcp.get` returned it. If
  another one is saved by now, `mcp.set` refuses and writes nothing: read the
  list again and redo the change. Without `base` it isn't checked (older apps).
- **`carry`** is upstream's edit (AgentMcpServers `submit` in #4440): an
  edited server moves to a new slot, and the values saved under its old slot
  go with it. Upstream's form reads them back and re-stages them; values never
  leave this host, so the form sends `carry: [{from: oldSlot, to: newSlot}]`
  and the host copies them inside the same locked transaction, before the list
  write. For each env/header name both the saved `from` server and the `to`
  server list, the value saved as `envName(from, name)` is staged as
  `envName(to, name)`, unless `values` sets that name (a typed value wins).
  Names the server no longer lists aren't copied, nor is a value left under
  `from` for a name its server had already dropped; new names have no value
  until entered. The view's `carriesValues: true` says a host takes `carry`
  (one without it would ignore the param, and `removeUnused` would then drop
  the old slot's values). Slots must be 16 lowercase
  hex digits (the `<SLOT>` of `BUZZMCP_<SLOT>_<HEX>`); `to` must be a slot of
  a server in `list` that the saved list doesn't have, and `from` a slot of
  the saved list that `list` drops; anything else (an unknown `from`, a slot
  carried twice) is refused and nothing changes. With `removeUnused`, the old
  slot's values are then deleted. The owner saving a guest-written list
  carries nothing (every value not entered is dropped, below).

  Like upstream, a carried value follows the server across *any* edit:
  a rename, a new URL (even another host), a new stdio command or transport.
  Upstream doesn't ask the owner to re-enter values when the URL host or the
  command changes; this host matches it rather than diverging, so a bearer
  header saved for one URL is sent to the edited URL. That is an upstream-level
  concern, tracked in the PR.
- **`mcp.values.set`** adds `rows` and deletes `remove`, leaving every other
  value (upstream `agent_mcp_env_set`), under `mcp.set`'s lock. Values are
  strings up to 16 KiB, at most 256 per agent and 1 MiB in all; a new value must belong to a server in
  the agent's list (`mcp.set` stages a new server's values).
- **`mcp.inherited`**: the servers the harness's own config on this machine
  defines, by the agent's runtime (or `runtime`): Claude `~/.claude.json`
  (the workspace folder's local scope, then user scope, then the servers of
  enabled user-scope plugins, named `plugin:<plugin>:<server>`), Hermes
  `<HERMES_HOME>/config.yaml` `mcp_servers` (the agent's profile), and
  Antigravity `~/.gemini/antigravity/mcp_config.json` or
  `~/.gemini/config/mcp_config.json`. They are **off until the list's
  `enabledInherited` names them**. A switched-on one starts through
  connectors-proxy with its config's definition; a list server of the same
  name gives way to it. Names and sources only: definitions never leave the host.
- **`mcp.test`** starts one of the agent's own servers on the host and lists
  its tools (host-run agents only). Its error is redacted against the agent's values.
  The Self-hosted settings' Tools picker lists these names.
- **`mcp.machine`** is the Machines page's read-only view (plan D6): per
  harness config on this host, the servers it defines and which agents
  switched each on, plus each agent's own server names. It never returns a
  command, URL or value. Owner (admin) only.
- **`tools`** on a server (`{mode: "allow"|"deny", names}`; `*`/`?` match
  any run/one character) reaches every runtime through connectors-proxy:
  `tools/list` answers carry only the allowed tools, and a `tools/call` for
  another is refused.

## Who may call them

| Caller | Host-run agent | Sandboxed agent |
|---|---|---|
| admin (tailnet login, `bha_` token, the owner's desktop) | all | all but `mcp.test`; no `enabledInherited` |
| guest (`bhg_`), its own agent | refused | `get/set/values.*`; `enabledInherited` refused; `inherited` empty; no `mcp.test` |
| guest, another's agent | "Agent not found" | "Agent not found" |
| delegate (`bhd_`) | refused (not in `DELEGATE_ALLOWED_METHODS`) | refused |

`mcp.machine` is admin-only: guests and delegates are refused.

**Provenance.** The record keeps who last wrote the list (`mcpServersBy`:
`"owner"` or `"guest"`); a guest's `mcp.set` or `mcp.values.set` makes it
`"guest"`. A guest-written list runs only in a sandbox: if the agent is moved to
the host runner, its sessions start without it (reported as `listError`) and
`mcp.test` refuses it, until the owner saves the list again. That owner save
drops every stored value not entered in the same save, so a guest's value
never runs on the host unseen. Lists are capped at 256 KiB.

A sandboxed agent's list and the values its servers use are copied by the host
into `<agent>/sandbox-mcp` (a folder only the host writes) and mounted
read-only at `/run/buzz-sandbox/mcp` (`BUZZ_HOST_MCP_DIR`).

A sandboxed agent's stdio servers run inside its container (the runner is
there), and its HTTP servers go through the sandbox's egress like anything
else it does. The agent can read its own servers' values there (as any
process its servers run as could).

## Values never come back

No method returns a value: lists hold names, `mcp.values.names` names, and
`failures`, `listError` and `mcp.test` errors are redacted against the
agent's values (and common token shapes) before they leave the host.
