# The owner's sidebar Workspaces

The groups of chats in the owner's Buzz sidebar, which their agents on a host can list, add to and
create. Not a chat's working folders (README "Workspaces"; `orch_delegate`'s `workspace`).

They are private, encrypted records on the relay that only the owner's key can read or write, so the
owner's app does the work. Buzz's own workspace tools reach only agents that app runs.

## What an agent gets

| Tool | Does |
|---|---|
| `workspace_list` | IDs and names, and `recent`: what became of its last ten requests |
| `workspace_create` | A new Workspace: `name`, `icon`, and the `folders` and `instructions` new chats in it start with. One already there with that name is returned untouched (`exists`) |
| `channel_move` | Moves a conversation the owner can see into a Workspace, by ID or exact name |
| `orch_delegate` `sidebarWorkspace` | Files the worker's new chat. The worker starts either way; the task's `sidebarWorkspace.status` says how it went |

There is no rename, delete, or change to an existing Workspace.

## The path

1. `sidebar-workspaces.mjs` signs the request with the agent's key as an event carrying the agent's
   NIP-OA `auth` tag, and keeps it in `~/.local/share/buzz-host/sidebar-workspaces.json` (0600). It
   is never published.
2. The owner's app (buzz-app `src/bundled/machines/agent-workspaces.ts`) long-polls each of its own
   machines: `workspaces.next({owner, community, waitMs})` → `{request: {id, lease, event} | null}`.
3. It checks the event, does it with the stores its sidebar uses, and calls
   `workspaces.answer({owner, id, lease, result})` → `{accepted}`. `result` is `{status, workspace?,
   workspaces?}` or `{error, retry?}`.

The event is kind 27235 with tags `["u", "buzz-host:workspaces"]`, `["relay", <community>]`, a
`nonce` and `auth`; its content is `{op: "list", channel}`, `{op: "create", name, icon, folders,
instructions}` or `{op: "file", channel, workspace, keep?}` (`keep`: leave a chat the owner filed).

A tool call waits up to 12 s (5 s when no app has polled lately), then answers `waiting`. `create` and
`file` wait up to a week for an app; `list` isn't kept. An app has 30 s to answer before the request
goes to the next one, so two open apps don't do it twice; a created Workspace's ID comes from the
event's, so doing it twice makes one. A `retry` error is offered again, five times in all.

## Who can do what

- **The owner's app decides**, from the event alone: the agent signed it, the `auth` tag is the app's
  own user's signature over that agent, and it names this community and purpose, within eight days.
  What the machine or a message claims is no proof.
- It asks only machines that are the user's own, never one shared with them: whoever runs a machine
  holds its agents' keys. Both RPCs are admin-only here, so guests and linked machines can't take or
  answer requests.
- **An agent may ask** only in a turn its owner started (`turn-authors.json`, as `orch_delegate`), and
  not from a sandbox. So a friend messaging the owner's agent can't, and a delegated worker can't.
- **Names** are listed only in a private chat whose members are all the owner and their agents, and no
  other answer gives a name the agent didn't. `file` needs a conversation the owner can see.

Tests: `server/sidebar-workspaces.test.mjs`; buzz-app `src/bundled/machines/agent-workspaces.test.ts`.
