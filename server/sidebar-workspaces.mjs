// The owner's sidebar Workspaces (the groups of chats in their Buzz sidebar),
// for the agents on this host. Not the folder an agent works in: that is
// workspace.mjs.
//
// Only the owner's app can read or write them, so a request waits here, signed
// with the agent's key and carrying its NIP-OA `auth` tag, until that app asks
// for it (`workspaces.next`, a long poll) and answers (`workspaces.answer`).
// The event is never published. The app checks the signature and that its own
// user attested the agent; this host only checks that the owner started the
// agent's turn. docs/sidebar-workspaces.md has the contract.

import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { signEvent } from "./attention-relay.mjs";
import { isSandboxed } from "./sandbox/index.mjs";

/** NIP-98's kind, as delegate.start signs with: an authorization, never a message. */
const REQUEST_KIND = 27235;
const PURPOSE = "buzz-host:workspaces";
const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How long a request waits for the owner's app before it is dropped. */
const WAITING_MAX_MS = 7 * 24 * 3600_000;
/** How long one app has to answer a request before another may take it. */
const LEASE_MS = 30_000;
const POLL_MAX_MS = 25_000;
/** A failed attempt is offered again after this long, `MAX_ATTEMPTS` times. */
const RETRY_MS = 15_000;
const MAX_ATTEMPTS = 5;
/** How long a tool call waits for an app that is open, or that may be. */
const WAIT_OPEN_MS = 12_000;
const WAIT_CLOSED_MS = 5_000;
const MAX_WAITING = 50;
const MAX_SETTLED = 100;
/** Workspaces each agent made, with the signed request that proves it. */
const MAX_CREATED = 200;

const str = { type: "string" };
const tool = (name, description, properties, required = []) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
});

const WAITING_NOTE =
  "Not done yet: it waits until your owner's Buzz app is open. Say that; workspace_list's `recent` shows when it is done.";

/** MCP tools for every host agent. Names are Buzz's own where it has one. */
export const WORKSPACE_TOOLS = [
  tool(
    "workspace_list",
    "List your owner's sidebar Workspaces (the groups of chats in their Buzz sidebar, not folders on this machine): each one's ID and name, and `recent`, what became of your recent requests. The names are private to your owner: don't repeat them where anyone else can read.",
    {},
  ),
  tool(
    "workspace_create",
    "Create a sidebar Workspace for your owner, when they ask. folders and instructions become the starting setup of new chats in it. Status `exists` means one with that name was already there and was left as it is.",
    {
      name: { ...str, description: "Up to 80 characters." },
      icon: { ...str, description: "One emoji." },
      folders: { type: "array", items: str, description: "Absolute paths, up to 20." },
      instructions: { ...str, description: "Markdown each new chat's agents read." },
    },
    ["name"],
  ),
  tool(
    "workspace_rename",
    "Rename a sidebar Workspace you created, when your owner asks. Others' Workspaces are your owner's to change in their sidebar.",
    {
      workspace: { ...str, description: "ID from workspace_create or workspace_list, or the name you gave it." },
      name: { ...str, description: "Up to 80 characters." },
    },
    ["workspace", "name"],
  ),
  tool(
    "workspace_remove",
    "Remove a sidebar Workspace you created, when your owner asks. Its chats go back to their usual places in the sidebar; none is deleted.",
    { workspace: { ...str, description: "ID from workspace_create or workspace_list, or the name you gave it." } },
    ["workspace"],
  ),
  tool(
    "workspace_order",
    "Move sidebar Workspaces you created to the top or bottom of your owner's Workspaces, when they ask. The others keep their order.",
    {
      workspaces: {
        type: "array",
        items: str,
        description: "Your Workspaces' IDs or names, in the order you want them, up to 20.",
      },
      at: { type: "string", enum: ["top", "bottom"], description: "Default: top." },
    },
    ["workspaces"],
  ),
  tool(
    "channel_move",
    "Move a conversation your owner can see to one of their sidebar Workspaces, when they ask.",
    {
      channel: { ...str, description: "Channel ID. Default: current." },
      workspace: { ...str, description: "ID from workspace_list or workspace_create, or the exact name." },
    },
    ["workspace"],
  ),
];
const NAMES = new Set(WORKSPACE_TOOLS.map((t) => t.name));
/** Tools whose call carries the session's chat, for the owner's-turn check. */
export const isWorkspaceTool = (name) => NAMES.has(name);

/** The Workspace a create request makes: the app derives it from the request's ID. */
const workspaceId = (eventId) => String(eventId).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");

const clean = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** A relay URL's host: ws(s):// and http(s):// spellings of one community match. */
function communityHost(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** An app's answer, keeping only what a tool reports. */
function readAnswer(raw) {
  const workspace = (w) => ({ id: clean(w?.id, 256), name: clean(w?.name, 256) });
  if (typeof raw?.error === "string" && raw.error) return { error: raw.error.slice(0, 500), retry: raw.retry === true };
  const status = ["listed", "created", "exists", "filed", "kept", "renamed", "removed", "ordered"].find((s) => s === raw?.status);
  if (!status) return { error: "The app's answer could not be read." };
  return {
    status,
    ...(raw.workspace ? { workspace: workspace(raw.workspace) } : {}),
    ...(Array.isArray(raw.workspaces) ? { workspaces: raw.workspaces.slice(0, 200).map(workspace) } : {}),
  };
}

/**
 * @param {object} options
 * @param {string} options.dataDir  agents dir (key, auth.json, meta.json, turn-authors.json per agent)
 * @param {string} options.file     where waiting requests are kept
 * @param {object} [options.limits] test overrides
 */
export function createSidebarWorkspaces({ dataDir, file, log = console, now = Date.now, limits = {} }) {
  const waitOpenMs = limits.waitOpenMs ?? WAIT_OPEN_MS;
  const waitClosedMs = limits.waitClosedMs ?? WAIT_CLOSED_MS;
  const leaseMs = limits.leaseMs ?? LEASE_MS;
  const retryMs = limits.retryMs ?? RETRY_MS;

  /** id → { id, pubkey, owner, community, op, event, status, createdAt, … } */
  let requests = null;
  /** Workspace ID → { id, pubkey, name, proof, at }: what each agent made. */
  let created = null;
  /** id → { lease, until }: which app is working on it. Not kept across a restart. */
  const leases = new Map();
  /** id → earliest next attempt. */
  const notBefore = new Map();
  const attempts = new Map();
  /** `owner@community` → when an app last had a poll open. */
  const seen = new Map();
  const listeners = new Set();
  const changed = () => {
    for (const listener of [...listeners]) listener();
  };
  /** Resolves on the next change, or after `ms`. */
  const nextChange = (ms) =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        listeners.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(1, ms));
      listeners.add(done);
    });

  let loading = null;
  const load = () =>
    (loading ??= (async () => {
      const saved = await readJson(file, {});
      requests = new Map();
      for (const r of Array.isArray(saved.requests) ? saved.requests : []) {
        if (typeof r?.id === "string") requests.set(r.id, r);
      }
      created = new Map();
      for (const w of Array.isArray(saved.created) ? saved.created : []) {
        if (typeof w?.id === "string" && HEX64.test(String(w.pubkey))) created.set(w.id, w);
      }
    })());

  let saving = Promise.resolve();
  function save() {
    const t = now();
    for (const r of requests.values()) {
      if (r.status !== "waiting" || t - r.createdAt < WAITING_MAX_MS) continue;
      settle(r, { error: "Your owner's Buzz app wasn't opened within a week." });
    }
    const settled = [...requests.values()].filter((r) => r.status !== "waiting").sort((a, b) => b.settledAt - a.settledAt);
    for (const r of settled.slice(MAX_SETTLED)) requests.delete(r.id);
    // Per agent, so one agent's many Workspaces don't drop another's.
    const perAgent = new Map();
    for (const w of [...created.values()].sort((a, b) => b.at - a.at)) {
      const count = (perAgent.get(w.pubkey) ?? 0) + 1;
      perAgent.set(w.pubkey, count);
      if (count > MAX_CREATED) created.delete(w.id);
    }
    const body = `${JSON.stringify({ requests: [...requests.values()], created: [...created.values()] })}\n`;
    saving = saving
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.writeFile(tmp, body, { mode: 0o600 });
        await fs.rename(tmp, file);
      })
      .catch((error) => log.error?.(`workspaces: could not save requests: ${error.message}`));
    return saving;
  }

  function settle(request, result) {
    remember(request, result);
    request.status = result.error ? "failed" : result.status;
    if (result.error) request.error = result.error;
    if (result.workspace) request.workspace = result.workspace;
    // A list's answer is the owner's names: only the waiting call gets it.
    if (result.workspaces) Object.defineProperty(request, "workspaces", { value: result.workspaces });
    request.settledAt = now();
    delete request.event;
    leases.delete(request.id);
    attempts.delete(request.id);
    notBefore.delete(request.id);
    if (request.op === "list") requests.delete(request.id);
  }

  /** Keeps what a settled request did to the agent's own Workspaces. */
  function remember(request, result) {
    if (result.status === "created" && request.event && result.workspace?.id === workspaceId(request.event.id)) {
      const { id, name } = result.workspace;
      created.set(id, { id, pubkey: request.pubkey, name, proof: request.event, at: now() });
    }
    const mine = created.get(request.target);
    if (!mine || mine.pubkey !== request.pubkey) return;
    mine.at = now();
    if (result.status === "renamed" && result.workspace?.name) mine.name = result.workspace.name;
    if (result.status === "removed") created.delete(mine.id);
  }

  /** One of `pubkey`'s own Workspaces, by ID or the name it last gave it. */
  function own(pubkey, workspace) {
    const wanted = clean(workspace, 256);
    if (!wanted) throw new Error("workspace is required");
    const mine = [...created.values()].filter((w) => w.pubkey === pubkey);
    const byId = mine.find((w) => w.id === wanted);
    if (byId) return byId;
    const byName = mine.filter((w) => w.name.toLowerCase() === wanted.toLowerCase());
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) throw new Error(`You created more than one Workspace called “${wanted}”. Use its ID.`);
    throw new Error(
      `“${wanted}” isn't a Workspace you created, or your owner's app hasn't made it yet, or your owner renamed it (use its ID from workspace_list). You can change only your own; your owner changes the others in their sidebar.`,
    );
  }

  async function hostAgent(pubkey) {
    if (!HEX64.test(String(pubkey))) throw new Error("Invalid agent pubkey.");
    const meta = await readJson(path.join(dataDir, pubkey, "meta.json"), null);
    const owner = String(meta?.owner ?? "").toLowerCase();
    if (!HEX64.test(owner)) throw new Error("Agent has no verified owner.");
    if (isSandboxed(meta)) throw new Error("Your owner's Workspaces aren't available to sandboxed agents.");
    return { meta, owner };
  }

  /** As orch_delegate's: the chat's latest turn must be the owner's alone. */
  async function requireOwnerTurn(pubkey, owner, chat) {
    const authors = await readJson(path.join(dataDir, pubkey, "turn-authors.json"), {});
    const author = chat && Object.hasOwn(authors, chat) ? authors[chat]?.author : "";
    if (String(author ?? "").toLowerCase() !== owner)
      throw new Error("Your owner's Workspaces are only available in a turn they started.");
  }

  const isOpen = (key) => now() - (seen.get(key) ?? -Infinity) < 10_000;

  /** Adds a signed request and waits a while for the owner's app to do it. */
  async function ask(pubkey, op, body, { waitMs } = {}) {
    const { meta, owner } = await hostAgent(pubkey);
    await load();
    const community = communityHost(meta.community);
    if ([...requests.values()].filter((r) => r.pubkey === pubkey && r.status === "waiting").length >= MAX_WAITING)
      throw new Error(`${MAX_WAITING} requests already wait for your owner's Buzz app.`);
    const key = (await fs.readFile(path.join(dataDir, pubkey, "key"), "utf8")).trim();
    const authTag = await readJson(path.join(dataDir, pubkey, "auth.json"), null);
    if (!Array.isArray(authTag) || authTag[0] !== "auth") throw new Error("Agent has no owner attestation.");
    const event = signEvent(key, {
      kind: REQUEST_KIND,
      tags: [["u", PURPOSE], ["relay", String(meta.community)], ["nonce", randomBytes(8).toString("hex")], authTag],
      content: JSON.stringify({ op, ...body }),
      created_at: Math.floor(now() / 1000),
    });
    const request = {
      id: event.id,
      pubkey,
      owner,
      community,
      op,
      ...(body.name || body.workspace ? { about: body.name || body.workspace } : {}),
      ...(body.channel ? { channel: body.channel } : {}),
      ...(op === "rename" || op === "remove" ? { target: body.workspace } : {}),
      event,
      status: "waiting",
      createdAt: now(),
    };
    requests.set(request.id, request);
    if (op !== "list") await save();
    changed();
    const deadline = now() + (waitMs ?? (isOpen(`${owner}@${community}`) ? waitOpenMs : waitClosedMs));
    while (request.status === "waiting" && now() < deadline) await nextChange(deadline - now());
    if (request.status === "waiting" && op === "list") requests.delete(request.id);
    return request;
  }

  function view(request) {
    if (request.status === "failed") throw new Error(request.error);
    return {
      requestId: request.id,
      status: request.status,
      ...(request.workspace ? { workspace: request.workspace } : {}),
      ...(request.status === "waiting" ? { note: WAITING_NOTE } : {}),
      ...(request.status === "exists" ? { note: "A Workspace with this name was already there; nothing changed." } : {}),
      ...(request.status === "removed" ? { note: "Its chats went back to their usual places in the sidebar." } : {}),
    };
  }

  /** What the owner's app made of a request, for a task record. */
  function status(id) {
    const r = requests?.get(id);
    return r && { status: r.status, ...(r.workspace ? { name: r.workspace.name } : {}), ...(r.error ? { error: r.error } : {}) };
  }

  const tools = {
    async workspace_list(pubkey, _args, channel) {
      const request = await ask(pubkey, "list", { channel });
      // Names only with the list, which the app gives only where the owner and
      // their agents alone can read.
      const named = request.status === "listed";
      const recent = [...requests.values()]
        .filter((r) => r.pubkey === pubkey)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 10)
        .map(({ id, op, about, status, error, ...r }) => ({
          requestId: id,
          op,
          status,
          ...(named ? { about, ...(r.channel ? { channel: r.channel } : {}), ...(error ? { error } : {}) } : {}),
        }));
      if (request.status === "failed") return { status: "unavailable", reason: request.error, recent };
      if (request.status === "waiting")
        return { status: "unavailable", reason: "Your owner's Buzz app isn't open, so their Workspaces can't be read now.", recent };
      return { workspaces: request.workspaces ?? [], recent };
    },

    async workspace_create(pubkey, args) {
      const name = clean(args.name, 200);
      if (!name || name.length > 80) throw new Error("name must be 1 to 80 characters");
      const folders = args.folders ?? [];
      if (!Array.isArray(folders) || folders.length > 20 || folders.some((f) => typeof f !== "string" || !path.isAbsolute(f.trim())))
        throw new Error("folders must be up to 20 absolute paths");
      const instructions = typeof args.instructions === "string" ? args.instructions : "";
      if (Buffer.byteLength(instructions) > 48 * 1024) throw new Error("instructions exceed 48 KiB");
      const request = await ask(pubkey, "create", {
        name,
        icon: clean(args.icon, 128),
        folders: folders.map((f) => f.trim()),
        instructions,
      });
      // Until the app has made it, chats are filed into it by name.
      return { workspace: { name }, ...view(request) };
    },

    async workspace_rename(pubkey, args) {
      const name = clean(args.name, 200);
      if (!name || name.length > 80) throw new Error("name must be 1 to 80 characters");
      await load();
      const mine = own(pubkey, args.workspace);
      const request = await ask(pubkey, "rename", { workspace: mine.id, name, proof: mine.proof });
      return { workspace: { id: mine.id, name }, ...view(request) };
    },

    async workspace_remove(pubkey, args) {
      await load();
      const mine = own(pubkey, args.workspace);
      return { workspace: { id: mine.id }, ...view(await ask(pubkey, "remove", { workspace: mine.id, proof: mine.proof })) };
    },

    async workspace_order(pubkey, args) {
      const wanted = args.workspaces;
      if (!Array.isArray(wanted) || !wanted.length || wanted.length > 20) throw new Error("workspaces must list 1 to 20 Workspaces");
      if (args.at !== undefined && args.at !== "top" && args.at !== "bottom") throw new Error("at must be top or bottom");
      await load();
      const mine = wanted.map((w) => own(pubkey, w));
      const ids = mine.map((w) => w.id);
      if (new Set(ids).size !== ids.length) throw new Error("List each Workspace once.");
      const request = await ask(pubkey, "order", {
        workspaces: ids,
        proofs: mine.map((w) => w.proof),
        ...(args.at ? { at: args.at } : {}),
      });
      return { workspaces: ids, ...view(request) };
    },

    async channel_move(pubkey, args, current) {
      const channel = clean(args.channel, 100) || current;
      const workspace = clean(args.workspace, 256);
      if (!UUID.test(channel)) throw new Error("channel must be a channel ID");
      if (!workspace) throw new Error("workspace is required");
      return view(await ask(pubkey, "file", { channel, workspace }));
    },
  };

  return {
    handles: isWorkspaceTool,

    async call(pubkey, name, args = {}) {
      if (!isWorkspaceTool(name)) throw new Error(`No tool ${name}`);
      const { owner } = await hostAgent(pubkey);
      const chat = typeof args.chat === "string" ? args.chat.trim() : "";
      await requireOwnerTurn(pubkey, owner, chat);
      return JSON.stringify(await tools[name](pubkey, args, chat.split("_")[0]));
    },

    /** Whether `pubkey` may file chats: throws when it may not. */
    check: async (pubkey) => void (await hostAgent(pubkey)),

    /** Files a chat this host just made for `pubkey`'s owner. The caller has
     * checked the owner's turn. Leaves a chat the owner filed meanwhile. */
    async file(pubkey, { channel, workspace }) {
      const request = await ask(pubkey, "file", { channel, workspace, keep: true });
      return { requestId: request.id, ...status(request.id) };
    },
    status,

    /** `workspaces.next`: one request for this owner's app, waiting up to `waitMs`. */
    async next({ owner, community, waitMs } = {}) {
      const viewer = String(owner ?? "").toLowerCase();
      const place = communityHost(community);
      if (!HEX64.test(viewer) || !place) throw new Error("owner and community are required");
      await load();
      const deadline = now() + Math.min(Math.max(Number(waitMs) || 0, 0), POLL_MAX_MS);
      for (;;) {
        const t = now();
        seen.set(`${viewer}@${place}`, t);
        const mine = [...requests.values()].filter((r) => r.owner === viewer && r.community === place && r.status === "waiting");
        // One at a time per owner, oldest first: a chat filed into a new
        // Workspace must not overtake its creation in another open app.
        const busy = mine.some((r) => (leases.get(r.id)?.until ?? 0) > t);
        const request = busy ? null : mine[0];
        if (request && (notBefore.get(request.id) ?? 0) <= t) {
          const lease = randomBytes(12).toString("hex");
          leases.set(request.id, { lease, until: t + leaseMs });
          return { request: { id: request.id, lease, event: request.event } };
        }
        if (t >= deadline) return { request: null };
        // Short steps: a lease or a retry's wait may end without a change.
        await nextChange(Math.min(deadline - t, 2_000));
      }
    },

    /** `workspaces.answer`: what the app holding `lease` did. */
    async answer({ owner, id, lease, result } = {}) {
      await load();
      const request = requests.get(String(id ?? ""));
      if (!request || request.status !== "waiting" || request.owner !== String(owner ?? "").toLowerCase()) return { accepted: false };
      if (!lease || leases.get(request.id)?.lease !== lease) return { accepted: false };
      const answer = readAnswer(result);
      const tries = (attempts.get(request.id) ?? 0) + 1;
      if (answer.retry && tries < MAX_ATTEMPTS) {
        attempts.set(request.id, tries);
        notBefore.set(request.id, now() + retryMs);
        leases.delete(request.id);
      } else {
        settle(request, answer);
        if (request.op !== "list") await save();
      }
      changed();
      return { accepted: true };
    },
  };
}
