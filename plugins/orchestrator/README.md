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

- **Orchestrator** tab on self-hosted agents: the per-agent switch, recent
  worker tasks, and **Stop all** for running or queued workers.
- **Workers strip** above the message box, in any chat with an agent that
  has Orchestrator on: each worker it delegated to, with the task, its latest
  step, how long it has run, and its status. **Open** goes to the worker's
  Solo chat, **Cancel** stops a running worker, and a finished task shows its
  result for 10 minutes or until you **Hide** it. In the agent's DM the strip
  shows all of its running workers; in other chats, only the ones that chat
  started. It reads every 3 seconds while a worker runs, and every 8 seconds
  otherwise.
- **Workers on any machine:** calls go to the machine that hosts the agent,
  so an agent on one machine can use workers on another.
- **Sandboxed agents too:** an agent in the Docker sandbox, including one on
  a machine shared with you, can orchestrate. Its workers are limited to your
  other sandboxed agents on the same machine, the runtimes your access allows
  (Claude, Hermes, Antigravity; no Codex), and each worker's own /workspace.
