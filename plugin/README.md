# Self-hosted Agents

Run AI agents on your own Linux or macOS machines (`buzz-host`), so they keep
answering while this computer is off.

## Getting started

1. Run `buzz-host` on a Linux or macOS machine. Machines with an authorized
   agent on your relay are discovered automatically over Nostr and connect via
   Iroh (with `wss://` fallback).
2. Open **Machines** in the dock to see your machines, add one (pairing link
   `wss://...#token=...`, SSH, or this computer), and share it with friends.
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
- **Sharing a machine:** Buzz's Machines page shows a **Share** dialog per
  machine. Invite a community member (sent as a 1:1 DM), set their limits (max
  agents, parallel chats, runtimes, sandboxed desktop), or remove them. Guests
  are always sandboxed; host access is only for the machine's own CLI.
- **Invites you receive:** when someone shares their machine with you in a
  1:1 DM, accept it with **Accept & Connect**. The machine then shows on your
  Machines page as "Shared by" them, with your agents and their desktops.

## Companion plugins

These use this plugin's connection to your machines and add nothing while it
is off:

- **Host Sharing (retired):** sharing moved to the Machines page; the plugin
  adds nothing now.
- **Orchestrator:** an **Orchestrator** tab on each self-hosted agent, so it
  can hand tasks to Solo-chat workers.
- **Viewport:** agent desktops inside Buzz.
