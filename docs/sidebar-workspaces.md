# The owner's sidebar Workspaces

The groups of chats in the owner's Buzz sidebar, which their agents on a host can list, add to and
create, and change the ones they created. Not a chat's working folders (README "Workspaces";
`orch_delegate`'s `workspace`).

They are private, encrypted records on the relay that only the owner's key can read or write, so the
owner's app does the work. Buzz's own workspace tools reach only agents that app runs.

## What an agent gets

| Tool | Does |
|---|---|
| `workspace_list` | IDs and names, and `recent`: what became of its last ten requests |
| `workspace_create` | A new Workspace: `name`, `icon`, and the `folders` and `instructions` new chats in it start with. One already there with that name is returned untouched (`exists`) |
| `workspace_rename` | Renames a Workspace the agent created, by ID or the name it gave it |
| `workspace_remove` | Removes a Workspace the agent created. Its chats go back to their usual places; none is deleted (the sidebar's own Remove) |
| `workspace_order` | Moves Workspaces the agent created to the `top` or `bottom` of the owner's Workspaces; the others, and the sidebar's own sections, keep their places |
| `channel_move` | Moves a conversation the owner can see into a Workspace, by ID or exact name |
| `orch_delegate` `sidebarWorkspace` | Files the worker's new chat. The worker starts either way; the task's `sidebarWorkspace.status` says how it went |

An agent can't change a Workspace it didn't create, or one's icon, folders or instructions. The owner
renames, removes and reorders any Workspace in the sidebar itself.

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
instructions}`, `{op: "file", channel, workspace, keep?}` (`keep`: leave a chat the owner filed),
`{op: "rename", workspace, name, proof}`, `{op: "remove", workspace, proof}` or `{op: "order",
workspaces, proofs, at?}`. A `proof` is the agent's own signed `create` request that made that
Workspace. The host keeps it, with the Workspace's ID and last name, in the same file once the app
answers `created`. An app that doesn't know an op answers with an error, which the tool reports.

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
- **Its own Workspaces only.** A created Workspace's ID comes from its `create` request's ID, so the
  app accepts a rename, remove or order only with a `proof` that the same agent signed for this
  community and purpose and that gives that ID. The owner's Workspaces, another agent's, and those
  made before this check (whose requests weren't kept) can't be proven. The host keeps the last 200
  per agent. A rename isn't checked against the owner's names (that would tell the agent one), so
  two Workspaces can end up with one name; filing by that name then asks for the ID.
- **Names** are listed only in a private chat whose members are all the owner and their agents, and no
  other answer gives a name the agent didn't (`order`'s answer has none). `file` needs a conversation
  the owner can see.

Tests: `server/sidebar-workspaces.test.mjs`; buzz-app `src/bundled/machines/agent-workspaces.test.ts`.
