# Connectors

Add MCP servers once per machine and give them to the self-hosted agents you
choose. Needs **Self-hosted Agents**, and uses its connection to your
machines. While Self-hosted Agents is off, Connectors adds nothing.

## Getting started

1. Open **Machines** and select a machine. Its details have a
   **Connectors** section.
2. **Add server**: a local command or a remote server over HTTP (Streamable
   HTTP or legacy SSE). Mark tokens and API keys as **Secret**.
3. **Test** before saving: you see the tools it offers, how many, how much
   schema they add to every turn, and how long it took to start.
4. Open the server and switch on the agents that should get it. Their next
   new chat has its tools.

## What it adds

- **Connectors on the Machines page:** each machine's MCP servers with their
  health (Ready, Warning, Failing, Auth failed). A server's details show which
  of the machine's agents get it, its tools (with a filter, a summary of how
  many are on, and all / only selected / all except), and its connection with
  secrets masked; Test, Edit and Remove are there too. On a Buzz without the
  Machines-page section, a **Connectors** page in the sidebar stands in.
- **Connectors tab** on self-hosted agents: a switch per server, its health
  and tool count for that agent, the agent's own tool list (only these / all
  except), the agent's total tool budget with warnings past 20 tools or
  25 KB of schema, and **Apply to active chats**.
- **Per-agent, not global:** connectors reach an agent through its own
  sessions only. Your `~/.claude.json`, `~/.hermes/config.yaml` and other
  CLI configs are never changed, and an agent you didn't assign sees none of
  the connector's tools.
- **Tool lists everywhere:** every connector runs through buzz-host's
  connectors proxy, which hides tools outside the list from `tools/list` and
  refuses calls to them, the same way on Claude Code, Hermes and Antigravity.
  Remote (HTTP/SSE) servers work on every runtime through the same proxy.

## Secrets

Secret values are sent once, to the machine, and stored there
(`~/.config/buzz-host/connectors-secrets.json`, mode 0600). Buzz never gets
them back: the app shows a fingerprint only, and to change one you type a
new value. They are never in `connectors.json`, RPC answers, logs, process
arguments or anything posted to the relay. Errors from a connector are
redacted before they reach the app.

## When changes apply

Saving writes the agent's connector files at once. New chats pick them up;
chats already open keep their tools until the agent restarts. **Apply to
active chats** restarts the agent as soon as its current turns finish, and
open chats resume (Claude `--resume`, ACP `session/load`) with the new tools.

## Limits (for now)

- Claude Code, Hermes and Antigravity agents on the native harness. Not
  Codex, not the legacy harness, not sandboxed (Docker) agents.
- Only the owner manages connectors; shared (guest) and delegate access can't.
- No OAuth sign-in for remote servers yet: use a token header.
