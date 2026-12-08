# Orchestrator

Let a self-hosted agent hand self-contained tasks to Solo-chat workers on any
of your self-hosted agents, across Claude Code, Codex, Hermes, and Antigravity.
Needs **Self-hosted Agents**, and uses its connection to your machines. While
Self-hosted Agents is off, Orchestrator adds nothing.

## Getting started

1. Open a self-hosted agent and go to its **Orchestrator** tab.
2. Turn on **Orchestrator** for that agent. It is off for every agent until
   you turn it on; turning it on or off restarts the agent.
3. Ask the agent to delegate work. Its worker tasks show up in the tab.

## What it adds

- **Delegation lines** in the chat where an agent delegated: "Giraffe
  started Po on “Fix flaky tests” · running 4m" right after the message that
  asked for it, and "Po finished “Fix flaky tests” · 15m 00s" (or failed,
  timed out, cancelled) when it ends. They read like "joined the chat" lines:
  each agent's name and avatar (the orchestrator's and the worker's) open its
  profile, and the task opens the worker's Solo chat. The worker's Solo
  chat shows the mirror lines: "Giraffe delegated “Fix flaky tests” from
  Release prep · running 4m" at the top and the finish line at the end; the
  task and the chat name take you back to the message that asked for it.
  They are local to the app: nothing is posted. Needs a Buzz build with
  timeline items.
- **Orchestrator** tab on self-hosted agents, laid out like Buzz's Attention
  tab: the per-agent switch, then one card per worker task with the worker's
  avatar and name, runtime, when it started and how long it ran, and a status
  chip (Queued, Running, Done, Failed, Cancelled; the time is in the card's
  Elapsed / Took column).
  A live card shows the worker's latest step; a finished one its result or
  error. The chip's menu has **Open worker chat**, **Cancel task** (while it
  runs) and **Retry** / **Run again** (once it ended: the same brief, worker
  and runtime, as a new task in the same chat). **Stop all** stops running or
  queued workers. The tab re-reads every few seconds only while a worker is
  live and the window is visible. The worker's name opens its agent profile.
  Needs a Buzz build whose `agentUi` exposes the Attention controls; older
  builds get a plainer layout.
- **Workers on any machine:** calls go to the machine that hosts the agent,
  so an agent on one machine can use workers on another.
- **Sandboxed agents too:** an agent in the Docker sandbox, including one on
  a machine shared with you, can orchestrate. Its workers are limited to your
  other sandboxed agents on the same machine, the runtimes your access allows
  (Claude, Hermes, Antigravity; no Codex), and each worker's own /workspace.
