# Viewport

See and control the desktop of a self-hosted agent directly inside Buzz, and
steer the agent while you watch. Needs **Self-hosted Agents**, and uses its
connection to your machines. While Self-hosted Agents is off, Viewport adds
nothing.

## Getting started

1. Open a self-hosted agent and go to the **Desktop** tab.
2. Turn on **Desktop**. The agent gets its own virtual Linux desktop on your
   `buzz-host` machine, separate from your screen.
3. Choose **Open** beside **Open desktop**, or click the live preview under
   the agent's reply while it works on its desktop.

## What it adds

- **Desktop popup:** the agent's live desktop in a fullscreen viewer, like
  Buzz's image viewer, with **Take over** / **Hand back**, **Stop** and a
  close button. Escape or a click outside closes it, unless you have control:
  then keys, Escape included, go to the desktop while it has focus.
- **Side pane to steer the agent:** opened from a reply's preview, it shows
  that conversation with Buzz's composer. A message you send there goes to
  the same place as the agent's turn (its thread, or the top level of a Solo
  chat), so the running turn picks it up. Opened from the Desktop tab, it
  shows your DM with the agent if you have one. Typing there never reaches
  the desktop.
- **Desktop** tab on self-hosted agents: turn the desktop on or off, open it,
  or stop it.
- **In-chat preview:** while the agent works on its desktop, a live still
  appears under its reply, with **Take over** and **Stop**. Click it to open
  the popup. The popup's own side pane leaves it out.
- **On the Agents page:** **Open desktop** in an agent card's **…** menu for
  agents with a desktop, and a red dot beside the name while its desktop is
  running.

The popup needs a Buzz build with `conversation.ui.ReviewViewer` and
`conversation.ui.Chat`; older builds get a plain popup with the same controls.
There is no separate Viewport page any more. Old links to it open the popup
for the agent they name. The **…** menu entry and the dot need a Buzz build
with `agents.registerAction` and `agents.registerCardStatus`; on older builds
they are left out, and the old-link page may show in search.
