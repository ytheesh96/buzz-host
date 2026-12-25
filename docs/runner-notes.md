# Native runner notes: runtime behaviour

Facts the native runner (`server/runner/`) relies on for each runtime it
drives, with where each was verified. Update this file when a runtime changes
behaviour or a live check settles an open question.

## Runtimes

| Target | Driver | Protocol | Session cwd | Extra folders | Compact | Steering |
|---|---|---|---|---|---|---|
| `claude` | `drivers/claude/` | stream-json | chat's first folder | `--add-dir` | `/compact` | folded mid-turn (UUID-acknowledged) |
| `hermes`, `hermes:<profile>` | `drivers/acp/` | ACP v1 | agent workspace, always | not passed (note only) | `/compress` unless advertised | **queued** for the next turn |
| `antigravity` | `drivers/acp/` | ACP v1 | chat's first folder | ACP `additionalDirectories` | `/compact` unless advertised | **queued** for the next turn |
| `custom:<name>` | `drivers/acp/` | ACP v1 | chat's first folder (`--cwd workspace`: agent workspace) | ACP `additionalDirectories`, only when advertised | only an advertised command | **queued** for the next turn |
| `codex`, `pi`, `goose` | — | — | — | — | — | not supported on hosts |

An agent whose own runtime is one of those gets a stand-in driver
(`drivers/unsupported.mjs`) that answers each turn with why. A chat-settings
entry that names one (`runtime: "codex"`) does not crash the runner: its turns
run on the agent's own runtime, and `/status` and `/runtime` say so.

## Claude (`claude --print`, stream-json)

Verified live against 2.1.341, 2026-12-09:

- **Background agents hold `idle` back.** A message's own `result` and `command_lifecycle: completed` come as soon as it is answered, but `session_state_changed: idle` only once every background agent has ended and Claude has followed up on it. The turn stays open until then, so Stop, the activity bubble and "don't restart a busy agent" keep working.
- **It takes new messages meanwhile,** and answers them at once. So a turn that only background work holds open (`ClaudeSession.onlyBackground`) ends early when a message or a wake is waiting for it (`yieldTurn`); the background work goes on, and its follow-up belongs to whatever turn is running then.
- **Not covered:** an answer the agent only writes, instead of posting it, reaches the chat when its turn ends, so it can still wait for the background work.

## Hermes (`hermes-acp`)

Verified against the installed adapter source (`~/.hermes/hermes-agent/acp_adapter/server.py`) on omarchy, 2026-11-30:

- `initialize` advertises `loadSession: true` and `sessionCapabilities.resume`. The runner always sends `protocolVersion: 1`.
- `session/new` takes `cwd` and `mcpServers` only. There is no system-prompt parameter, so a new session's first prompt carries the standing context (`<base>`, `<agent-instructions>`), as buzz-acp does for such adapters. A resumed session doesn't get it again.
- `session/new` returns `models` (the unstable `availableModels` / `currentModelId` shape), not `configOptions`. The runner switches models with `session/set_model {sessionId, modelId}`. `session/set_config_option` is accepted but only stored, and it returns `configOptions: []`.
- `session/load` streams the stored history as `session/update` chunks before it answers. The runner drops updates while a load is in flight, so replayed history never becomes a turn's reply or activity. A load of an unknown session answers `null`, and the runner then starts a new session.
- **Steering:** a second `session/prompt` during a running turn is either redirected into that turn or queued by Hermes itself. Either way it answers `end_turn` at once, with its own "Queued…" or "Redirected…" chunk on the *same* session. `/steer <text>` behaves the same way. Because `session/update` carries no request id, those chunks would be counted in the running turn's reply. So the native driver reports `steer: false`, and the runner's queue holds the message and sends it as the next turn: the message is delayed, never lost.
- The prompt result carries a per-turn `usage` (`inputTokens`, `outputTokens`, `totalTokens`, `cachedReadTokens`). This feeds kind:44200. `usage_update` reports context pressure (`used`/`size`), not tokens.
- A failed provider call ends `end_turn` with the failure as the whole reply (for example `API call failed after 3 retries: HTTP 429: …`). A tool-free reply that is wholly such a notice is reported as `usageLimited` (`errorCode -32001`). An ordinary answer that mentions 429s is not.
- Hermes can stream its reasoning a second time as one quoted `💭` block that ends with the reply. Such a chunk is dropped (OpenMausBot `hermes-replay.ts`).
- Profiles: `HERMES_HOME=~/.hermes/profiles/<name>`, `HERMES_ACP_SKIP_CONFIGURED_MCP=1`. Before the first spawn on a host, the runner calls buzz-host `_ensure_hermes_profile` over `attention.sock`. That installs and enables the `buzz-host-session-env` plugin.

## Antigravity (`agy acp`)

`agy acp --help` on omarchy (agy 1.5.20, 2026-11-30) confirms `--dangerously-skip-permissions`, `--disable-telemetry`, `--cloud_code_endpoint` and `--add-dir`. Not yet verified live (needs the m1 stage-2 run):

- whether `available_commands_update` lists `compact` (the runner falls back to `/compact`);
- mid-turn steering. The driver queues, as for Hermes, until a live run shows a safe fold.

Handled from the OpenMausBot references (`antigravity-turn-outcome.ts`, `antigravity-usage-limits.ts`, `antigravity-acp.ts`):

- `stopReason: "refusal"` is how agy reports an exhausted quota (the SDK's `QUOTA_EXHAUSTED`). It becomes `usageLimited`. Harness lines such as `Error 429, Message: …, Status: RESOURCE_EXHAUSTED` or `RESOURCE_EXHAUSTED (code 429): …` (stderr, or the whole reply) do too, and so does a JSON-RPC error that names a quota. The reset time comes from `quotaResetTimeStamp`, `quotaResetDelay` or `retryDelay` when it falls within the next 8 days.
- A lost sign-in shows up as `Open the following link to authenticate the ACP server: …` on stderr. The runner never logs the link. It fails the running turns as `authFailed` (`errorCode -32002`) and stops the adapter. The next turn starts a fresh adapter, which recovers once the owner signs in again.
- Late `session/update`s after a cancel are ignored: only a running turn takes updates.

## Custom runtimes (`custom:<name>`)

Any ACP v1 CLI the owner registered with `buzz-host runtimes add`
(`drivers/custom-runtimes.mjs`). It gets none of Hermes' or agy's special
cases. Generic handling only:

- argv and env from `runtimes.json`, secret values from `runtime-secrets.json`
  into the child's env only; its stderr and JSON-RPC error text are redacted of
  those values (`AcpProcess` `redact`).
- An auth-shaped `session/new` refusal reports "not signed in" with the
  definition's `signInHint` (else the CLI's `authMethods`), so a `/runtime`
  move rolls back as for agy.
- A definition or secret change retires the idle process; the next turn starts
  the new one and loads each session back.
- `defaultModel` is set on each new session, and `/model default` returns to it.
- Never resolved in the Docker sandbox (`BUZZ_HOST_SANDBOX=1`) or for a guest's
  agent (`BUZZ_HOST_NO_CUSTOM_RUNTIMES=1` in its runtime.env). A chat on a
  removed or disabled one runs on the agent's own runtime.

## Shared ACP client behaviour

- One adapter process per target (`hermes`, `hermes:<profile>`, `antigravity`) per agent, in its own process group. Each scope gets its own ACP session inside it. When the last session of a target closes (lazy-pool idle release), the process exits.
- Adapter-initiated requests are answered with the adapter's original id. `session/request_permission` gets `allow_always`, else `allow_once`, so a turn never stalls. Every other method gets `-32601`.
- Crash failover: when an adapter exits, every in-flight request rejects with `-32000 "<runtime> adapter exited unexpectedly (<code>)"`. The turn settles, `_acp_turn_done` carries that error code, and the next turn respawns the adapter and reloads the session (`session/load`).
- `BUZZ_PRIVATE_KEY` is scrubbed from every MCP server `env` list. The adapter's own env keeps the agent markers (`BUZZ_HOST_AGENT`, `BUZZHOST_AGENT`, `BUZZ_MANAGED_AGENT`) that `buzz-host-guards` and the Hermes plugin key on.

## Low memory

Before a turn opens a *new* session, the runner checks that there is memory for
it (`server/runner/session/memory.mjs`). It needs 512 MB of room
(`BUZZ_HOST_MEMORY_FLOOR_MB`, 0 turns the check off) below the agent unit's
`MemoryHigh`/`MemoryMax` and in the machine's `MemAvailable`, and `full` memory
pressure (PSI: machine, unit and the slices above it) under 10% over the last
10 s and minute. systemd-oomd kills on pressure, at 60% for 10 s, and a unit
held at its own `MemoryHigh` builds that pressure while the machine still has
memory. On macOS only the kernel's critical pressure level counts.

Without room, the runner first closes the agent's idle sessions (their next
turn resumes them), then the turn waits, checked every 3 s. It is logged, its
chat is told after 30 s (not for wakes or worker chats), `/stop` ends it, and
after 5 minutes it starts anyway, one such turn a minute; after 1 minute when
only the agent's own limit is full. That limit is a quarter of the computer's
memory (`MemoryHigh=25%`, `MemoryMax=50%` in `buzz-agent@.service`). Turns in open
sessions go ahead meanwhile, and an agent with nothing else open never waits.

## Runtime switching

`/runtime <target> [<model>]`, `/profile <name>` and a composer pick that
names another runtime (`hermes:career-lead::go:flash`, or a `runtime` tag)
all move the chat. The move rewrites the chat's settings entry: the old
runtime's model and effort go, and `handoff {from, at}` is set. The scope
then starts a fresh session on the new target. That session's first turn
gets a `<conversation-history>` note: the last 2 messages within 2,000
bytes, skipping `/runtime` noise. If the new runtime cannot open a session
(for example, it isn't signed in), the move is rolled back, the chat is
told, and the turn runs on the previous runtime. Worker chats
(`noOrchestrate`) refuse moves.

## Quota recovery

Two per-agent settings in Self-hosted Agents → Settings (meta.json
`quotaRecovery`, passed to the runner as `BUZZ_HOST_QUOTA_*`). Auto-resume is on by default: an unset
`autoResume` means on, and only an explicit `false` (the toggle switched
off) turns it off (`BUZZ_HOST_QUOTA_AUTO_RESUME=0`; a runtime.env with no
such line also means on). The backup runtime is off unless one is chosen.

- **Auto-resume after quota reset.** When a turn hits a usage limit that
  names its reset time, the runner arms a resume at the reset plus 30 s.
  When it fires, the runner replays the unanswered message, or sends a
  continuation prompt if the turn had already run tools or posted something.
  When several chats wait on the same quota, one probes first. If the
  provider refuses again at the boundary, the runner retries after 1, 3, 5
  and 10 minutes, then stops and says so. A limit with no reset time is
  never retried blindly.
- **Backup runtime.** While the primary is held, turns run on the backup
  runtime (its own model and Hermes profile) with a short
  `<conversation-history>` note. After the reset the next turn switches back
  and posts one notice. If the backup is limited too, the runner arms one
  auto-resume for the earlier of the two resets. Only Claude, Hermes and
  Antigravity can be the backup; the runner ignores any other.

With auto-resume off, a message that arrives while every usable target is
held until a named reset is not sent to the runtime: the chat gets a reply
with the reset time instead. A hold with no named reset (guessed) never
blocks a message; each one that hits the limit again is told so.

Holds are per quota meter: Claude's account vs. its per-model weekly
windows, Antigravity's quota families (Gemini, argon, carbon, and the shared
Claude/GPT allowance), and Hermes per profile and provider. Claude overage
is not treated as a limit.

The owner always wins. `/stop`, `/new`, Stop in Buzz, or a control-socket
`cancel` cancels the chat's armed resume. A further message joins it: all of
them are answered after the reset, in order (at most 32 KB per chat; if one
more doesn't fit, the chat is told and the earlier ones stay). `/model`,
`/effort`, `/runtime`, `/profile` and a composer pick (runtime, model or
effort) end a failover, and the commands also let what waits try at once.
Worker chats (`noOrchestrate`) and heartbeat wakes are never failed over or
resumed.

A chat's wake (a delegated task that ended, a timer, a watch) that meets the
limit waits in `<agentDir>/wake/.held-<id>.json` and runs after the reset,
also after a restart; the chat gets no notice. While the limit is known, that
costs no call. Of wakes with the same prompt in one conversation only the
newest waits. Several tasks that ended meanwhile are one turn, up to 25 (or
64 KB) at a time. At most 100 wait, for at most 8 days; `/stop` and Stop drop
those of the chat. With auto-resume off, nothing waits.

State lives in `<agentDir>/recovery-state.json` (0600), never in
`chat-settings.json`. On restart, a resume due while the runner was down
fires 5 s after start. One whose turn was running when the agent crashed
gets one new try; if that crashes too, the chat is told. Resumes more than 24 h overdue are dropped, as is
anything for a feature that was turned off. Control ops:
`recovery_status`, `recovery_cancel` and `recovery_release_hold` (the
Settings card's "Cancel auto-resume" and "Try primary now").

## Messages from while the agent was off

`<agentDir>/inbox.json` (0600; ids and times, no text) records which messages
the runner took, which are dealt with, and when the relay was last heard. At
start the runner asks the relay for what came since then, and answers it
(`intake/inbox.mjs`, `intake/missed.mjs`):

- **The rule:** when in doubt, an old request isn't run. Whoever sent it is told
  and can send it again.
- **How far back:** 12 hours, and never from before the agent had this file,
  so the first start after an update answers nothing old. If the relay can't
  be asked, the runner tries again after 5 s, 20 s, 60 s, then every 5 minutes,
  or later if the relay says so, and asks only for what is still missing.
  After 10 minutes it gives up: nothing from before is run, the owner is told
  once, in the chat used last, and what waited for the answer goes on.
- **Which:** messages from people that would have started a turn. Not those of
  other agents, not those a post of the agent answers (a reply to the message, or
  a later post in its thread), and no commands.
- **Taken back:** `/stop`, `/new` and Buzz's Stop, sent while the agent was off
  or while it starts, also cover what was asked there before them, read already
  or not. That is kept in `inbox.json`, so a restart changes nothing. One from a
  clock that is ahead covers nothing sent after it arrived. While a chat's type
  isn't known, the owner's `/stop` counts at once, for all of the chat.
- **Interrupted turns:** a task result, timer or watch that a restart or crash
  cut short, or that waited behind it, and a saved resume, start only after their
  chat was read. `/stop` and `/new` from meanwhile drop them, and the chat is told.
  Newer messages go first, and the interrupted turn is shown what the owner wrote.
- **Order:** new messages wait up to 30 s for the relay's answer. Old and new of
  one conversation are one turn, in order; the old ones carry a "Late" line, and
  what their sender or the owner wrote in the chat since is shown too. If it
  takes longer,
  the new ones are answered, and an older one found afterwards is told, not run.
- **Not known:** while the relay doesn't say what kind of chat it is, or whether
  the sender is another agent, nothing from there runs. After 10 minutes it is
  given up; the owner (or, in a known chat, the sender) is told.
- **How many:** the newest 10 per chat and 50 in all, the chat that waited
  longest first.
- **Notices:** one per chat, or per thread for what was written in one; at most
  10 per start, the owner's first.
- **Cut short by a crash:** one new try, which is told to check what it had
  already done. If the agent crashes on that too, the chat is told and the
  message is not tried again.
- **Task results and crashes:** one whose turn crashed runs once more, alone;
  after a second crash it is given up and its chat is told. Those that only
  waited behind it don't count as tried. A runner that is stopping starts none:
  they stay in `<agentDir>/wake` for the next one (`.waits` never began, `.cut`
  began, `.again` crashed once).
- **Cut short by a restart:** goes on the same way, and doesn't count as a crash.
- **Another version or computer ran the agent meanwhile** (a post or reaction of the
  agent, or a file an older version writes, from while this runner was off):
  nothing sent before this start is run, because it may be done already.
