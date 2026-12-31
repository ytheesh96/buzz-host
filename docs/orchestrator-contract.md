# Orchestrator v1.5 — Solo-chat workers & parallel conversations

Cross-runtime orchestration for buzz-host built on parallel conversations
(`BUZZ_ACP_AGENTS`, default 4), per-chat runtime dispatch in the runner, and
operator wake files (`$BUZZ_ACP_WAKE_DIR`). This file is the shared
contract consumed by `server/orchestrator.mjs`, `server/buzz-mcp.mjs`,
`server/buzz-host.mjs`, `server/runner/`, `server/control.mjs`,
`server/file-lock.mjs`, and Buzz's Orchestrator plugin
(`src/bundled/orchestrator/` in buzz-app).

## Model

1. **Parallel conversations** — a new agent starts at `concurrency: 2`
   (`BUZZ_ACP_AGENTS=2`, configurable `1..16` in agent Settings; agents made
   before that default keep their 4). The runner gives each a slot, so
   independent chats/threads run concurrently instead of queuing. One more turn
   may run only for a message the owner sends in their DM with the agent, so
   that chat answers while all the others are busy (wakes there, and everyone
   else, wait for a normal slot; low memory holds it back like any other).
   - A runner binds its Unix control socket under
     `$XDG_RUNTIME_DIR/buzz-host/<pubkey[:16]>.d/<pid>.sock` (16-hex prefix
     keeps paths well under Linux's 108-byte `sun_path` cap). `server/control.mjs`
     sends `state` / `cancel` / `new` / `compact` there.
   - Shared per-agent JSON files (`chat-settings.json`, `model-restore.json`,
     `turn-authors.json`, `session-chats.json`) are updated under an advisory
     cross-process `.lock` file (`server/file-lock.mjs`) with
     inode-verified unlock, serialized stale-lock reaping, and PID-unique atomic
     renames (mode `0600`).
2. **Per-chat runtime dispatch (backend)** — when a chat's session opens, the runner reads the chat's `runtime`
   from `chat-settings.json` (falling back to the agent's default runtime) and
   starts that runtime's driver (`claude`, `hermes`, `antigravity`).
3. **Solo-chat workers on any agent (including self)** — no dedicated `Workers`
   agent is required. Any activated Omarchy agent owned by the same owner —
   **defaulting to the orchestrator itself** (e.g. Conductor), or another agent
   passed via `orch_delegate({ agent })` — can run delegated Solo-chat workers.
   - `orch_delegate` writes `{ runtime, model?, effort?, workspace: [ws],
     noOrchestrate: true, expiresAt }` to the target agent's `chat-settings.json`,
     creates a private ephemeral Buzz Solo chat (`kind: 9007`, `t=buzz.solo`,
     `ttl=86400`) with the owner (and the target agent when distinct from the
     orchestrator), posts the visible task prompt, and drops an operator wake
     file into `<targetAgentDir>/wake/orch-<taskId>-<seq>.json` so its runner
     runs the turn in a parallel slot without needing a second identity to
     `@mention` it.
   - Because it is a real Buzz Solo chat, the owner can click the returned
     `buzz://message?channel=<uuid>&id=<event-id>` link to watch the worker's
     live activity bubble, inspect the Activity tab, Stop it, or type to steer.
   - The in-chat live worker card (`orchestrator-tasks` accessory) is removed;
     Conductor links directly to the worker Solo chats in its replies.
   - **`MAX_DEPTH = 1` is enforced per chat:** the runner sees
     `noOrchestrate: true` for the worker Solo chat and injects
     `BUZZHOST_NO_ORCHESTRATE=1` into `buzz-mcp.mjs`, hiding all `orch_*` tools
     for that session (even when Conductor delegates to itself). As defense in
     depth, `orchestrator.mjs` also refuses any `orch_*` call originating from a
     chat marked `noOrchestrate: true` or currently active in `soloByChannel`.

## Module surface

```js
import { createOrchestrator, ORCHESTRATOR_TOOLS } from "./orchestrator.mjs";

const orchestrator = createOrchestrator({
  dataDir,      // ~/.local/share/buzz-host/agents
  stateDir,     // ~/.local/share/buzz-host/orchestrator
  runDir,       // $XDG_RUNTIME_DIR/buzz-host (control sockets for cancel)
  catalog,      // optional: async (runtime) => ({ current, models: [{id,label,efforts:[{id,label}]}] })
  ensureHermes, // optional: async (profile) => void
  relay,        // optional: relay transport override (tests)
  wakeWorker,   // optional: ({ workerPubkey, wakeId, channelId, prompt }) => Promise<{ path }> (tests)
  cancelWorker, // optional: (workerPubkey, channelId) => Promise<{cancelled}> (tests)
  log,          // optional: console-like
});

orchestrator.handles(name)                  // true for /^orch_/ plus _acp_turn_start / _acp_turn_step / _acp_turn_done
await orchestrator.call(pubkey, name, args) // string (JSON) for attention.sock
await orchestrator.capabilities(pubkey, { retry })
await orchestrator.tasks({ pubkey, channelId, threadRootId, taskId, since, full })
await orchestrator.cancel({ pubkey, taskId })
await orchestrator.retry({ pubkey, taskId })   // a finished task again: same brief, worker, runtime, chat
await orchestrator.forget(pubkey)
await orchestrator.close()
```

## Task record

`orch_list` and `orchestrator.tasks` without `full` return **summaries** (no
`prompt`, `transcript` or `turnOutputs`, `result.text` clipped to 2,000 chars with
`resultTruncated: true`). `orch_status`, `orch_wait`, `orch_delegate`, and
`orchestrator.tasks` with `full: true` return the full record (`transcript`
included for `orch_status` and `full: true`).

```js
{
  taskId: "task-<base36 time>-<6 hex>",
  mode: "solo",
  agentPubkey: "<orchestrator pubkey>",
  workerPubkey: "<target agent pubkey (defaults to agentPubkey)>",
  workerName: "Conductor",
  workerChannelId: "<solo chat uuid>",
  promptEventId: "<hex64>",
  replyEventId: "" | "<hex64>",
  link: "" | "buzz://message?channel=<uuid>&id=<hex64>",
  chat: "<channelId>" | "<channelId>_<threadRootId>",
  channelId: "<uuid>",
  threadRootId: "" | "<hex64>",
  originEventId: "" | "<hex64>",
  runtime: "claude" | "hermes" | "antigravity",
  model: "" | "<model id>",
  effort: "" | "<effort id>",
  label: "short owner-facing label",
  prompt: "<first prompt, ≤ 64 KiB>",
  workspace: "/abs/path",
  sidebarWorkspace?: { workspace, status, requestId?, name?, error? }, // docs/sidebar-workspaces.md
  status: "queued" | "starting" | "running" | "completed" | "failed" | "cancelled" | "timed_out" | "interrupted",
  createdAt: 1763..., startedAt: 0, updatedAt: 1763..., endedAt: 0,
  elapsedMs: 0,
  latestStep: { kind: "tool" | "message" | "status", title: "...", at: 0 } | null, // running: never null; "tool" and "status" are not saved
  stopReason: "end_turn" | "max_tokens" | "refusal" | "cancelled" | "max_turn_requests" | "",
  steerQueued: 0,
  timeoutMs: 1200000,
  wakeOnDone: false,
  ownerDm: false,              // started (or continued) from the owner's DM
  revived?: 1,                 // times it went on after it had ended
  continuedIn?: "" | "<chat>", // the chat that did so, when not `chat`: that one is woken
  error: "",
  result: { text: "...", bytes: 0 } | null,
  transcript: [{ at: 0, kind: "user" | "message" | "thought" | "tool" | "status", text: "..." }]
}
```

## Turn lifecycle signals (runner → `buzz-host`)

Over `attention.sock` (internal only; never listed in `ORCHESTRATOR_TOOLS`):

- `_acp_turn_start`: `{ channel, root, runtime, model, effort }` — transitions
  an active Solo task for `channel` (matching `workerPubkey`) from `starting`
  to `running` and fills in resolved `model` / `effort`.
- `_acp_turn_step`: `{ channel, root, turnId, title, at }` — the turn's current
  tool call as a short label (the tool's own description or "Running a
  command"; never a command, argument or output). Sent when it changes, at most
  every 2 s, and again every 15 s while the call runs. Kept in memory as the
  live task's `latestStep` until its turn ends (a report of another turn is
  ignored); without one, a running task reads "Working".
- `_acp_turn_done`: `{ channel, root, runtime, stopReason, error, errorCode,
  model, effort, finalText, fallbackPosted }` — emitted after `session/prompt`
  finishes (and after `reply_fallback`, when applicable) or when `session/new`
  fails. Completes, fails (including quota banners via `runtimeRefusal` and
  auth errors recorded in `runtimes.json`), cancels, or dispatches the next
  queued `orch_steer` prompt.

## Guardrails

- **Concurrency**: at most 6 live (`starting` + `running`) tasks per
  orchestrator (`MAX_QUEUE = 16`). Note: when an orchestrator delegates to
  itself while waiting in `orch_wait`, its parent turn occupies 1 slot of its
  `BUZZ_ACP_AGENTS` pool.
- **The owner's DM is never waited in**: the runner marks a DM in
  `turn-authors.json` (`dm: true`). A task from there always wakes it at the end
  (as `wakeOnDone`; an `orch_cancel` doesn't); if the agent posts nothing in that
  turn, its final text is posted for it. `orch_wait` there returns at
  once with a `note` to end the turn. With `BUZZ_HOST_ORCHESTRATE=1` (written by
  buzz-host while `meta.orchestrate` is on) the runner adds the `<owner-dm>`
  lines to each turn the owner's message starts there: answer what can be
  answered now, start the rest in a Solo chat, say so and end the turn.
- **Timeout**: per-prompt wall-clock budget (default 20 min, or 2 h for a task
  from the owner's DM; clamped 10 s … 2 h; a paired host's `maxTaskMs` still caps it),
  reset on each steered follow-up. Timeout unlinks any pending wake file, sends
  `cancel` (`all: true`) to the target agent's control socket, and settles as
  `timed_out`. `all` covers every conversation in the task's worker channel
  (the channel and its `channel_<root>` scopes), never the agent's turns or
  pending resumes in other channels.
- **Killed or restarted worker**: a live task's runner is asked every 15 s
  whether anything is running or waiting in the worker's channel
  (`server/worker-watch.mjs`, control op `running`). When nothing is for a
  minute, or no runner answers at all, the task ends: as its wake's result
  file says, else `failed` ("The worker was restarted partway through…"), with
  the usual `wakeOnDone` wake. A buzz-host restart ends nothing: local tasks
  re-attach as remote ones do.
- **Owner-initiated chats**: `orch_delegate`, `orch_steer`, and `orch_cancel`
  require the latest person-turn in `chat` (`turn-authors.json`) to be
  `meta.owner`.
- **Continuing a finished task**: `orch_steer` on a `completed`, `failed` or
  `interrupted` task runs the same worker again in the same Solo chat, with a new
  time limit (`timeoutMs`, optional) and the checks and limits of a new task; the
  task record goes back to `queued`/`starting` with an empty `result`. Beyond the
  check above, the turn must have been started by the owner's own message: not by
  a wake, so a job's end can't keep a job going, and not by a message an Attention
  watch observed (`observed: true` in `turn-authors.json`). A `cancelled` or `timed_out` task
  is refused. `noOrchestrate` is written again first. The worker is told it may
  end with one clear question, and the woken chat that a result can be one.
- **Chained tasks (`MAX_CHAINED_JOBS = 20`)**: the runner marks a turn that a task's
  end began (`jobEnded: true` in `turn-authors.json`, also while such a turn's
  background work goes on) and when the first since the owner's last message in that
  chat was (`jobsSince`). `orch_delegate` marks the tasks it starts in such turns
  (`afterJob: true`) and refuses the 21st since then. A message or pick of the
  owner's there clears it. Turns from the owner or a timer neither count nor are
  refused, nor is the owner's Retry. Both records survive a restart. A sandboxed
  agent writes its own `turn-authors.json`, so there this only guards against mistakes.
- **No recursion (`MAX_DEPTH = 1`)**: worker Solo chats set `noOrchestrate: true`
  in `chat-settings.json`, hiding `orch_*` in `buzz-mcp.mjs` and refusing any
  `orch_*` call originating from a worker chat in `orchestrator.mjs`.
- **Opt-in**: `orch_*` tools are only served while `meta.orchestrate === true`.
  It starts on for a new agent of the machine's owner (set at its first
  `activate`), and off for anyone else's; an agent made before keeps what it has.
  The machine's owner is `config.ownerPubkey`, else the admin token's; with neither
  known, every agent the admin makes counts. `meta.orchestrateByDefault` marks one
  that nobody set by hand: a host-runner agent loses it when its owner is bound to a
  guest token (runtime.env and MCP wrapper rewritten, agent restarted).

## Host RPCs (WebSocket methods)

- `settings.get { pubkey }` → `{ runtime, model, profile, concurrency, status }`
- `settings.set { pubkey, runtime, model, profile, concurrency? }` → `{ status }`
- `chat.settings.set { pubkey, channelId, threadRootId?, runtime?, model?, effort? }` → `{ chat }`
  (any owner of the agent): the composer's pick saved in `chat-settings.json`, the entry `/model`,
  `/effort` and `/runtime` write. A worker chat (`noOrchestrate: true`) may change its model and
  effort but never its runtime. See README "Model, effort and session controls in the composer".
- `orchestrator.set { pubkey, enabled }` → `{ enabled }`. Toggling `enabled`
  rewrites the MCP wrapper and restarts the agent.
- `orchestrator.tasks { pubkey, channelId?, threadRootId?, taskId?, since?, full? }` →
  `{ enabled, tasks, task? }`.
- `orchestrator.cancel { pubkey, taskId }` → `{ task }`.
- `orchestrator.retry { pubkey, taskId }` → `{ task }` (the new task). Starts a finished task again
  with the same brief, worker, runtime, model and place, in the same chat, through the same checks
  as `orch_delegate`. The Orchestrator tab's Retry.
- `tokens.createDelegate` and `links.add | links.list | links.update | links.remove | links.test`
  (admin-only) manage cross-machine delegation links (`docs/cross-machine-delegation.md`).
- `delegate.hello | delegate.start | delegate.followup | delegate.cancel | delegate.release | delegate.sync`
  (delegate token allow-list only) run the narrow executor on peer host B.

## Cross-machine delegation

- `orch_capabilities` includes a `hosts` array of paired peer hosts (fetched in
  parallel within the 2.5 s catalog budget; offline hosts report cached
  capabilities with `online: false`).
- `orch_delegate` accepts an optional `host` (name, machineId, or linkId; omit
  or pass `"local"` for local execution). Task records carry `host: null |
  { machineId, name, linkId }` and `remoteRef`. Remote runtime auth failures
  are isolated per host (`<machineId>:<runtime>` in `runtimes.json`).

## Persistence

- `~/.local/share/buzz-host/orchestrator/<pubkey>.json`
  `{ "version": 1, "tasks": [...] }`, atomic tmp+rename, mode `0600`, newest 200.
- `~/.local/share/buzz-host/orchestrator/runtimes.json`
  `{ "<runtime>": { "reason": "...", "at": 0 } }`.
