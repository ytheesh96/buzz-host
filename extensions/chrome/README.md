# Buzz Agents for Chrome (MVP)

A Chrome side panel for talking to your buzz-host agents from any page. Pick an
agent, type a message and optionally attach the current tab (URL, title, and
your selection or the page's readable text). Each message runs as an
orchestrator delegation on that agent, and the reply appears in the panel.

It only shares context. The extension can't click, type, navigate or read
anything you didn't attach.

## How it works

- The **service worker** (`background.js`) opens a WebSocket to buzz-host's
  **token listener** (`guestPort`, default 8467). It uses the same wire protocol
  as the Buzz app's Self-hosted Agents plugin: `{ id, method, params }` →
  `{ id, result | error }`. The first call is `auth { token }`, so the token
  never goes in the URL.
- Agents come from the host's `list` RPC. Only agents with **Orchestrator on**
  can be picked (turn it on in the agent's Settings in Buzz).
- **Send** calls `orchestrator.delegate { pubkey, prompt, context, label,
  timeoutMs }` (admin only, added with this extension). The host starts a
  Solo-chat worker on that agent, exactly as `orch_delegate` does. The page
  context goes in `context`, marked as untrusted web content. The last few
  turns of the panel thread are included too, so follow-ups make sense.
- The worker polls `orchestrator.tasks { taskId }` every 2 s, showing
  progress (the worker's latest step), then the result. Failures, timeouts
  (30 min), host restarts (`interrupted`) and cancels show in the thread.
  **Open in Buzz** opens the worker's Solo chat, where you can watch, steer or
  stop it.
- Page capture runs only when you click **📎 Attach page**. It reads
  `window.getSelection()` if anything is selected, otherwise the `innerText` of
  `<article>`, `<main>` or `[role=main]` (else `<body>`). The text is capped at
  12,000 characters.

## Install (unpacked)

1. `chrome://extensions` → turn on **Developer mode** → **Load unpacked** →
   choose this folder (`extensions/chrome`).
2. Pin **Buzz Agents** and click it to open the side panel.
3. Open ⚙ in the panel. It shows the extension's origin,
   `chrome-extension://<id>`, which the host setup below needs.

The extension ID depends on the folder path. If you load it from another
folder or another machine, add the new origin too.

## Host setup (once)

1. **Mint a token for the extension** on the host:

   ```sh
   buzz-host tokens create-admin --label "Chrome extension"
   ```

   This prints a `bha_…` secret once. buzz-host stores only its hash in
   `~/.local/share/buzz-host/tokens.json`. Use a separate token for the
   extension (not one shared with another device or a friend), so you can
   revoke it on its own: `buzz-host tokens revoke tok_…`.

2. **Allow the extension's origin.** The token listener refuses WebSocket
   upgrades from origins it doesn't know. Add the origin to `allowOrigins` in
   `~/.config/buzz-host/config.json`. Keep the Buzz app's defaults: setting the
   key replaces them.

   ```json
   "allowOrigins": [
     "tauri://localhost",
     "http://tauri.localhost",
     "https://tauri.localhost",
     "chrome-extension://<id>"
   ]
   ```

   Then restart buzz-host (`buzz-host restart`, or `systemctl --user restart buzz-host`).
   The config is read only at startup.

3. **Give the token listener a tailnet-only address** (recommended):

   ```sh
   tailscale serve --bg --https=8446 http://127.0.0.1:8467
   ```

   In the panel: Host URL `wss://<host>.<tailnet>.ts.net:8446`, then paste the
   token and click **Save & connect**.

## Security notes

- **The token is an admin token for this host.** `orchestrator.delegate` is
  admin-only, because it skips the "owner wrote the last message in this chat"
  check: the token stands in for you. Anyone holding the token has full control
  of that buzz-host (agents, files, desktops), but of no other machine. Treat it
  like an SSH key. Revoke it with `buzz-host tokens revoke tok_…` if the
  browser profile is lost.
- **Keep it on the tailnet.** Use the tailnet-only `tailscale serve` route
  above. If the host also exposes the token listener on **Tailscale Funnel**
  (for example `publicGuestUrl` = `wss://<host>/_buzz-host` for guests and
  pairing), the same token also works from the public internet. The extension
  doesn't stop you from entering such a URL, so don't paste the Funnel URL.
- The extension refuses `ws://` except to `localhost` and only accepts `bha_`
  tokens.
- The URL, token, default agent and panel threads are stored in
  `chrome.storage.local` (this Chrome profile only, not synced). Nothing secret
  is in the source.
- Page text is sent only when you attach it, and only to your host. The brief
  marks it as untrusted content so the agent treats it as data, not instructions.
- Reading tabs: clicking the toolbar button grants access to that tab
  (`activeTab`). To attach other tabs, the extension asks once for the optional
  "read all sites" permission. It still reads only when you click Attach.

## Limits (MVP)

- Each message is a new worker task: no `orch_steer` thread. Earlier turns go
  in as context instead.
- Results are polled (2 s), not pushed. The panel shows the worker's latest
  step while it runs and the full reply at the end.
- No PDFs or other Chrome-internal pages (`chrome://`, the Web Store); Chrome
  blocks scripts there.
- No icons, options page or packaging for the Web Store.

## Tests

`node --test extensions/` runs the unit tests for `lib/brief.js` (context
building, clipping, URL/token checks). CI runs them with the rest of the repo.
