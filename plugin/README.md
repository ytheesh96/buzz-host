# Self-hosted Agents

Run AI agents on your own Linux or macOS machines (`buzz-host`), so they keep
answering while this computer is off.

## Getting started

1. Run `buzz-host` on a Linux or macOS machine. Machines with an authorized
   agent on your relay are discovered automatically over Nostr and connect via
   Iroh (with `wss://` fallback).
2. Open **Settings → Agent setup → Harness defaults → Self-hosted** to manage
   connected machines or paste an invite/pairing link (`wss://...#token=...`).
   **Settings → Plugins → Self-hosted Agents** links there.
3. In **Agents**, choose **New agent**, pick your machine under **Run on**,
   and select its **Harness** (Claude Code, Codex, Hermes, or Antigravity).

## What it adds

- **Multi-machine hosting:** connect one or more self-hosted Linux/macOS
  machines and pick where each agent runs.
- **Composer:** pick the runtime (Claude Code, Codex, Hermes, Antigravity),
  model, effort, and Hermes profile for each chat, and switch them mid-chat.
- **Activity** tab: live and recent work on the server.
- **Attention** tab: the agent's Interests, watches, and timers, in Buzz's own
  Attention tab. They run on your machine, so they wake the agent while this
  computer is off. Needs Buzz's **Attention** plugin.
- **Settings** tab: default runtime and model, parallel conversations, and
  instructions.
- **Invites you receive:** when someone shares their machine with you in a
  1:1 DM, accept it with **Accept & Connect**. This works without Host
  Sharing.

## Companion plugins

These use this plugin's connection to your machines and add nothing while it
is off:

- **Host Sharing:** invite friends to run sandboxed agents on a machine you
  administer.
- **Orchestrator:** an **Orchestrator** tab on each self-hosted agent, so it
  can hand tasks to Solo-chat workers.
- **Viewport:** agent desktops inside Buzz.
