// buzz-host Docs: the Docs plugin's agent tools for remote agents. The desktop
// app gives its plugins' tools only to agents it runs itself, so buzz-host
// serves its own copy: names, checks and record format are the plugin's
// (buzz-app src/bundled/docs tools.ts, model.ts, workspace.ts, Apache-2.0).
//
// A doc is a chain of kind 45010 artifact revisions (`type` buzz.doc, `d` its
// UUID, `prev` the revision it replaces) in a private system channel of its
// own, labelled buzz.docs and buzz.docs.<UUID>. The channel's members are the
// doc's readers and editors.
//
// The app creates that channel with the owner's key and adds the agent as a
// member. buzz-host has only the agent's key, so the agent creates it, makes
// its owner the channel's owner and steps down to member before it writes any
// content. Both end the same: the doc is among the owner's own Docs, they
// manage its sharing, and the agent can edit it. No tool here shares a doc.

import { randomUUID } from "node:crypto";
import { agentRelay } from "./memory.mjs";

export const DOC_KIND = 45010;
const DOC_TYPE = "buzz.doc";
const DOC_LABEL = "buzz.docs";
const MAX_DOC_BYTES = 256 * 1024;
const MAX_TITLE_BYTES = 512;
const LIST_PAGE = 100;
/** Whole bodies come back, so reads of many docs stay small. */
const BODY_PAGE = 10;
const MAX_OFFSET = 10_000;
const UUID = /^(?!00000000-0000-0000-0000-000000000000$)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** Tags this module writes itself; any other tag is carried to the next revision. */
const ENVELOPE = new Set(["ar", "d", "h", "type", "title", "op", "root", "prev", "preview", "doc", "auth", "ms"]);

const str = { type: "string" };
const address = { id: str, channel: str };
const tool = (name, description, properties, required = []) => ({
  name,
  description,
  inputSchema: { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false },
});

export const DOC_TOOLS = [
  tool(
    "doc_help",
    "Create document deliverables as live Docs instead of attaching .md files. Start here for the create/verify/link/update workflow, Docs plugin links, reading and updating shared docs, revision conflicts and permissions. Use doc_* tools for these docs; Canvas and `buzz notes` are different content.",
    {},
  ),
  tool(
    "doc_get",
    "Read a working doc from its Docs plugin URL, or id and channel. Search accessible docs by title with q, or omit arguments to list. Search/listing are paged; keep q and pass the returned cursor. Results include links and revisions for doc_set. For guidance use doc_help.",
    {
      ...address,
      url: str,
      q: str,
      cursor: {
        type: "object",
        properties: { until: { type: "integer" }, before_id: str },
        required: ["until", "before_id"],
        additionalProperties: false,
      },
    },
  ),
  tool(
    "doc_set",
    "Create or edit a live Markdown document in your owner's Buzz Docs; prefer this to .md attachments unless a file is requested. The result's message is a ready-to-post Doc link. Verify with doc_get, then reply using that link. To create, omit channel/revision and reuse a new UUID id on retries; only your owner and you receive access, and your owner owns it. Ask your owner to use Share doc if someone else needs access. To edit, use channel/revision from doc_get; on conflict read, merge and retry. Restore deleted docs with doc_delete restore:true. Pass text or a UTF-8 path in your folder.",
    { ...address, revision: str, title: str, text: str, path: str },
    ["id", "title"],
  ),
  tool(
    "doc_history",
    "Read retained revisions, newest first. Set metadataOnly to page titles, editors and revision IDs, then pass revision to read one version. Pass nextOffset as offset for more. To restore an older version, save its contents with doc_set against the current revision.",
    { ...address, offset: { type: "integer", minimum: 0, maximum: MAX_OFFSET }, revision: str, metadataOnly: { type: "boolean" } },
    ["id", "channel"],
  ),
  tool(
    "doc_delete",
    "Move a doc to Trash, or restore it, using its current revision. Restoring requires a title and Markdown text. Its history and sharing are kept.",
    { ...address, revision: str, restore: { type: "boolean" }, title: str, text: str },
    ["id", "channel", "revision"],
  ),
];
const NAMES = new Set(DOC_TOOLS.map((t) => t.name));
export const isDocTool = (name) => NAMES.has(name);

/** One line for the MCP server's instructions. */
export const DOCS_SUMMARY =
  "Docs: live Markdown documents in your owner's Buzz Docs page, made and edited with doc_* tools. Prefer one to a .md attachment for a document, plan or report; doc_help explains how.";

/** The plugin's agent-guide.md, for agents on buzz-host. */
export const DOCS_GUIDE = `# Docs: agent guide

Use these tools for the docs on Buzz's Docs page, including links starting with \`buzz://plugin?id=buzz.docs\`. They are not a channel's Canvas or messages, and not \`buzz notes\`: those never show up in Docs, and an empty result there says nothing about a doc.

## Deliver documents as live Docs

When producing a document, plan, report or other Markdown deliverable, prefer a Doc to attaching a \`.md\` file unless the person asks for a file. Short conversational answers can stay in the message.

1. Call \`doc_set\` with a fresh UUID \`id\`, a \`title\`, and exactly one of \`text\` or \`path\` (a UTF-8 file in your folder). Omit \`channel\` and \`revision\`. Keep that UUID for retries.
2. Read the returned \`link\` with \`doc_get\` and check the saved title and Markdown. A rejected write or failed check is not a delivery.
3. Reply in the conversation with the returned \`message\` field: a ready-to-post \`[Doc title](<buzz://plugin?id=buzz.docs&...>)\` link that opens the live Doc beside the chat. Creating a Doc does not post a message.
4. On follow-up edits, reuse that Doc: read it again, merge the change into its latest Markdown, and call \`doc_set\` with its \`id\`, \`channel\`, exact \`revision\`, title and the full new contents. Don't create a new Doc for every revision.

A new Doc is private to your owner, who owns it, and you, who can edit it. A link gives nobody access. Never add people yourself: when someone else needs it, ask your owner to use **Share doc**.

## Open a shared link

Pass the complete link to \`doc_get\` as \`url\`. It must belong to the community this agent is in, and you must have access. A deleted doc's current content is empty; \`doc_history\` has what it held.

If \`doc_set\` reports a conflict, someone saved in between: read again, merge your change into the latest content and retry with the new revision. Your proposed text is not stored, so keep it.

## Other operations

- **Find:** \`doc_get\` with \`q\` searches titles; with no arguments it lists the docs you can open. When \`more\` is true, pass the returned \`cursor\` and the same \`q\`: one page is not the whole collection, and an empty page does not mean the doc is missing. If several titles match, ask which one.
- **History:** \`doc_history\` with \`metadataOnly: true\` lists revisions; pass \`revision\` to read one. To bring an older version back, save its title and Markdown with \`doc_set\` against the current revision.
- **Delete and restore:** \`doc_delete\` with the current \`revision\` moves a doc to Trash. To restore it, read its content from \`doc_history\`, then call \`doc_delete\` with \`restore: true\`, \`title\` and \`text\`.

The tools act as you, not as your owner: you see only docs you created or that were shared with you.
`;

const bytes = (text) => Buffer.byteLength(text, "utf8");
function string(args, key) {
  if (typeof args[key] !== "string") throw new Error(`${key} is required.`);
  return args[key];
}
/** A tag that appears once with one value; anything else is not trusted. */
function tagOf(event, name) {
  const found = event.tags.filter(([key]) => key === name);
  return found.length === 1 && found[0].length === 2 ? found[0][1] : undefined;
}
function addressOf(value) {
  const { id, channel } = value;
  if (typeof id !== "string" || !UUID.test(id) || typeof channel !== "string" || !UUID.test(channel))
    throw new Error("Invalid doc address.");
  return { id, channel };
}

/** A community's origin as Docs links carry it: https, no path. */
export function communityOrigin(relay) {
  const url = new URL(relay.trim().replace(/^ws/i, "http"));
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new Error("Use a community origin without credentials or a path.");
  url.protocol = "https:";
  if (url.hostname.endsWith(".")) url.hostname = url.hostname.slice(0, -1);
  return url.origin;
}
export function docUrl(doc, community) {
  const url = new URL("buzz://plugin");
  url.searchParams.set("id", DOC_LABEL);
  url.searchParams.set("page", "docs");
  url.searchParams.set("route.view", "doc");
  url.searchParams.set("route.community", community);
  url.searchParams.set("route.channel", doc.channel);
  url.searchParams.set("route.id", doc.id);
  return url.href;
}
export function parseDocUrl(value) {
  try {
    const url = new URL(value);
    const params = url.searchParams;
    if (
      !/^buzz:\/\/plugin\/?\?/i.test(value) ||
      url.hash ||
      [...params.keys()].sort().join() !== "id,page,route.channel,route.community,route.id,route.view" ||
      ![DOC_LABEL, "com.squareup.docs"].includes(params.get("id")) ||
      params.get("page") !== "docs" ||
      params.get("route.view") !== "doc"
    )
      return undefined;
    return {
      ...addressOf({ id: params.get("route.id"), channel: params.get("route.channel") }),
      community: communityOrigin(params.get("route.community")),
    };
  } catch {
    return undefined;
  }
}
const markdownLink = (doc, community) =>
  `[${doc.title.replace(/\s+/g, " ").replace(/[\\`*_[\]<>&~]/g, "\\$&")}](<${docUrl(doc, community)}>)`;

/** A 45010 event as a doc, or undefined when it is not one Docs would show. */
export function parseDoc(event) {
  const id = tagOf(event, "d");
  const channel = tagOf(event, "h");
  const op = tagOf(event, "op");
  if (event.kind !== DOC_KIND || tagOf(event, "ar") !== "1" || tagOf(event, "type") !== DOC_TYPE) return undefined;
  if (!UUID.test(id ?? "") || !UUID.test(channel ?? "")) return undefined;
  if (!["create", "update", "move", "delete", "restore"].includes(op)) return undefined;
  if (op !== "create" && !HEX64.test(tagOf(event, "prev") ?? "")) return undefined;
  const deleted = op === "delete";
  const title = tagOf(event, "title");
  if (deleted ? event.content !== "" : !title?.trim() || bytes(title) > MAX_TITLE_BYTES) return undefined;
  return {
    id,
    channel,
    revision: event.id,
    title: deleted ? "Deleted doc" : title,
    markdown: event.content,
    deleted,
    editable: deleted || (tagOf(event, "doc") === "1" && bytes(event.content) <= MAX_DOC_BYTES),
    event,
  };
}

/** The first words of a doc without Markdown marks, for its card in Docs. */
function previewOf(markdown) {
  const plain = markdown
    .slice(0, 4_000)
    .replace(/^\s*(?:```|~~~).*$/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/gm, "")
    .replace(/^[\s|:-]+$/gm, "")
    .replace(/\*\*|__|~~|`|\|/g, "")
    .replace(/\s+/g, " ")
    .trim();
  let text = [...plain].slice(0, 320).join("");
  while (bytes(text) > 512) text = [...text].slice(0, -1).join("");
  return text;
}

/** The unsigned event for a doc's next revision. */
export function docTemplate({ id, channel }, draft, previous, op = previous ? "update" : "create") {
  if (op !== "delete") {
    if (!draft.title.trim() || bytes(draft.title) > MAX_TITLE_BYTES) throw new Error("Give the doc a title of at most 512 bytes.");
    if (bytes(draft.markdown) > MAX_DOC_BYTES)
      throw new Error("Buzz saves up to 256 KiB per doc. Shorten this doc or split it into multiple docs.");
  }
  if (previous && !previous.editable) throw new Error("This doc uses an unsupported doc format.");
  const root = previous && tagOf(previous.event, "root");
  const preview = op === "delete" ? "" : previewOf(draft.markdown);
  const tags = [
    ["ar", "1"],
    ["d", id],
    ["h", channel],
    ["type", DOC_TYPE],
    ["op", op],
    ...(root ? [["root", root]] : []),
    ...(previous ? [["prev", previous.revision]] : []),
    ...(op === "delete"
      ? []
      : [
          ["title", draft.title.trim()],
          ["doc", "1"],
          ...(previous?.event.tags ?? []).filter(([key]) => key && !ENVELOPE.has(key)),
        ]),
    ...(preview ? [["preview", preview, previous?.revision ?? ""]] : []),
  ];
  return { kind: DOC_KIND, content: op === "delete" ? "" : draft.markdown, tags };
}

/** The doc a storage channel's kind 39000 names, or undefined when it is not a doc's own private or view-only channel. */
function storageAddress(event) {
  const channel = tagOf(event, "d");
  const [type, ...labels] = event.tags.filter(([key]) => key === "t").map(([, value]) => value);
  const ids = labels.filter((label) => label?.startsWith(`${DOC_LABEL}.`)).map((label) => label.slice(DOC_LABEL.length + 1));
  const isPublic = event.tags.some(([key]) => key === "public");
  const isPrivate = event.tags.some(([key]) => key === "private");
  if (event.kind !== 39000 || type !== "system" || !labels.includes(DOC_LABEL) || ids.length !== 1) return undefined;
  if (!UUID.test(channel ?? "") || !UUID.test(ids[0])) return undefined;
  if (isPublic === isPrivate || (isPublic && tagOf(event, "join_role") !== "guest")) return undefined;
  return { id: ids[0], channel };
}

/** One agent's Docs on its community. `relay` is memory.mjs `agentRelay`. */
export function docsClient(relay) {
  const community = communityOrigin(relay.url);
  const { query, publish } = relay;

  const format = (doc) =>
    JSON.stringify({
      id: doc.id,
      channel: doc.channel,
      revision: doc.revision,
      title: doc.title,
      deleted: doc.deleted,
      link: docUrl(doc, community),
      message: markdownLink(doc, community),
      markdown: doc.markdown,
    });
  const conflict = (current) =>
    new Error(
      `This request did not confirm your content as the current revision. Keep your proposed text, call doc_get, merge with the latest content and retry against its revision. Current doc: ${format(current)}`,
    );

  const heads = (channels, ids, limit) =>
    query({ kinds: [DOC_KIND], "#h": channels, "#d": ids, limit, consistency: "strong" });

  /** The current revision, chosen by the relay, never by the newest time. */
  async function readHead(at) {
    const [event] = await heads([at.channel], [at.id], 1);
    if (!event) throw new Error("This doc is unavailable or you no longer have access.");
    return own(event, at);
  }
  function own(event, at) {
    const doc = event && parseDoc(event);
    if (!doc || doc.id !== at.id || doc.channel !== at.channel) throw new Error("The relay returned an unsupported doc.");
    return doc;
  }

  /** Publishes and confirms it became the current revision. */
  async function save(template, at) {
    let saved;
    try {
      saved = await publish(template);
    } catch (error) {
      if (/\bconflict:/.test(error.message)) {
        const current = await readHead(at).catch(() => undefined);
        if (current) throw conflict(current);
      }
      throw error;
    }
    const current = await readHead(at);
    if (current.revision !== saved.id) throw conflict(current);
    return current;
  }

  async function roles(channel) {
    const [roster] = await query({ kinds: [39002], "#d": [channel], limit: 1, consistency: "strong" });
    return new Map((roster?.tags ?? []).filter(([key]) => key === "p").map((tag) => [tag[1], tag[3]]));
  }
  const grant = (channel, pubkey, role) =>
    publish({ kind: 9000, content: "", tags: [["h", channel], ["p", pubkey], ["role", role]] });

  /** The doc's own channel, found again on a retry, with the owner owning it and this agent a member. */
  async function storageFor(id) {
    const label = `${DOC_LABEL}.${id}`;
    const found = await query({ kinds: [39000], "#P": [relay.pubkey], "#t": [label], limit: 2, consistency: "strong" });
    if (found.length > 1) throw new Error("Multiple storage channels match this doc. Use a new doc ID.");
    let channel;
    if (found[0]) {
      const at = storageAddress(found[0]);
      if (at?.id !== id) throw new Error("The doc's storage channel has unexpected access settings. Use a new doc ID.");
      channel = at.channel;
    } else {
      channel = randomUUID();
      await publish({
        kind: 9007,
        content: "",
        tags: [
          ["h", channel],
          ["name", `Doc ${id.slice(0, 8)}`],
          ["visibility", "private"],
          ["channel_type", "system"],
          ["t", DOC_LABEL],
          ["t", label],
        ],
      });
    }
    if (relay.owner !== relay.pubkey) {
      // A retry can find any step undone. The owner comes first: a channel keeps an owner throughout.
      let now = await roles(channel);
      if (now.get(relay.owner) !== "owner") await grant(channel, relay.owner, "owner");
      if (now.get(relay.pubkey) !== "member") await grant(channel, relay.pubkey, "member");
      now = await roles(channel);
      if (now.get(relay.owner) !== "owner" || now.get(relay.pubkey) !== "member")
        throw new Error("The doc's access could not be confirmed, so nothing was written.");
    }
    return { id, channel };
  }

  async function create(id, draft) {
    if (!UUID.test(id)) throw new Error("Use a new lowercase UUID as id and reuse it when retrying.");
    docTemplate({ id, channel: id }, draft); // refuse a bad draft before making its channel
    try {
      const at = await storageFor(id);
      const [event] = await heads([at.channel], [id], 1);
      if (event) {
        const doc = own(event, at);
        if (doc.deleted || doc.title !== draft.title.trim() || doc.markdown !== draft.markdown) throw conflict(doc);
        return doc;
      }
      return await save(docTemplate(at, draft), at);
    } catch (error) {
      throw new Error(`${error.message} (To retry creating this doc, reuse id ${id}.)`);
    }
  }

  async function list(q, cursor) {
    if (
      cursor !== undefined &&
      (!Number.isSafeInteger(cursor?.until) || cursor.until < 0 || !HEX64.test(cursor.before_id ?? ""))
    )
      throw new Error("Invalid doc-list cursor.");
    const page = await query({
      kinds: [39000],
      "#t": ["system"],
      limit: LIST_PAGE,
      ...(cursor ? { until: cursor.until, before_id: cursor.before_id } : {}),
    });
    page.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
    const found = page.map(storageAddress).filter(Boolean);
    const wanted = new Set(found.map((at) => `${at.channel}:${at.id}`));
    const batches = [];
    for (let i = 0; i < found.length; i += BODY_PAGE) batches.push(found.slice(i, i + BODY_PAGE));
    const read = await Promise.all(
      batches.map((batch) => heads(batch.map((at) => at.channel), batch.map((at) => at.id), batch.length)),
    );
    const term = q?.trim().toLowerCase() ?? "";
    const docs = read
      .flat()
      .map(parseDoc)
      .filter((doc) => doc && !doc.deleted && wanted.has(`${doc.channel}:${doc.id}`) && doc.title.toLowerCase().includes(term))
      .map(({ id, channel, revision, title, deleted, ...doc }) => ({
        id,
        channel,
        revision,
        title,
        deleted,
        link: docUrl({ id, channel, ...doc }, community),
      }));
    const last = page.at(-1);
    const more = page.length === LIST_PAGE;
    return JSON.stringify({ docs, more, ...(more ? { cursor: { until: last.created_at, before_id: last.id } } : {}) });
  }

  const calls = {
    doc_help: async () => DOCS_GUIDE,

    async doc_get(args) {
      if (args.url === undefined && args.id === undefined && args.channel === undefined) {
        if (args.q !== undefined && (typeof args.q !== "string" || args.q.length > 512))
          throw new Error("Use a title query of at most 512 characters.");
        return list(args.q, args.cursor);
      }
      if (args.q !== undefined || args.cursor !== undefined) throw new Error("Read a doc address or search/list docs, not both.");
      if (args.url === undefined) return format(await readHead(addressOf(args)));
      const linked = parseDocUrl(string(args, "url"));
      if (!linked || args.id !== undefined || args.channel !== undefined)
        throw new Error("Provide one valid doc URL, or id and channel.");
      if (linked.community !== community)
        throw new Error(`This doc belongs to ${linked.community}; this agent is connected to ${community}. Ask from the doc's community.`);
      return format(await readHead(linked));
    },

    async doc_set(args) {
      const draft = { title: string(args, "title"), markdown: string(args, "text") };
      if (args.channel === undefined) {
        if (args.revision !== undefined)
          throw new Error("Editing requires channel and id from doc_get together with revision. Omit revision only when creating a new doc.");
        return format(await create(string(args, "id"), draft));
      }
      const at = addressOf(args);
      const revision = string(args, "revision");
      const base = await readHead(at);
      if (base.revision !== revision) throw conflict(base);
      if (base.deleted)
        throw new Error(
          "This doc is deleted. Read doc_history for its retained title and content, then use doc_delete with restore:true, the current revision, title and text to restore it.",
        );
      return format(await save(docTemplate(at, draft, base), at));
    },

    async doc_history(args) {
      const at = addressOf(args);
      if (args.revision !== undefined) {
        if (args.offset !== undefined || args.metadataOnly) throw new Error("Read one revision or list the history.");
        if (!HEX64.test(string(args, "revision"))) throw new Error("Invalid doc revision.");
        const [event] = await query({ kinds: [DOC_KIND], ids: [args.revision], "#h": [at.channel], limit: 1 });
        if (!event || event.id !== args.revision) throw new Error("This revision is unavailable or you no longer have access.");
        return format(own(event, at));
      }
      const offset = args.offset ?? 0;
      if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) throw new Error("History page is out of range.");
      const events = await query({
        kinds: [DOC_KIND],
        artifact: "history",
        "#h": [at.channel],
        "#d": [at.id],
        limit: BODY_PAGE,
        offset,
      });
      const more = events.length === BODY_PAGE && offset + BODY_PAGE <= MAX_OFFSET;
      return JSON.stringify({
        revisions: events.map((event) => {
          const { id, channel, revision, title, deleted, markdown } = own(event, at);
          return {
            id,
            channel,
            revision,
            title,
            deleted,
            editor: event.pubkey,
            createdAt: event.created_at,
            ...(args.metadataOnly === true ? {} : { markdown }),
          };
        }),
        more,
        ...(more ? { nextOffset: offset + BODY_PAGE } : {}),
      });
    },

    async doc_delete(args) {
      const at = addressOf(args);
      const revision = string(args, "revision");
      const restore = args.restore === true;
      const draft = restore ? { title: string(args, "title"), markdown: string(args, "text") } : { title: "", markdown: "" };
      const base = await readHead(at);
      if (base.revision !== revision) throw conflict(base);
      if (base.deleted !== restore) throw new Error(restore ? "This doc is not deleted." : "This doc is already deleted.");
      return format(await save(docTemplate(at, draft, base, restore ? "restore" : "delete"), at));
    },
  };
  return { call: (name, args) => calls[name](args) };
}

/** The service buzz-host runs: each call as the agent, from its files. */
export function createDocs({ dataDir, fetch }) {
  return {
    handles: isDocTool,
    async call(pubkey, name, args = {}) {
      if (!isDocTool(name)) throw new Error(`No tool ${name}`);
      return docsClient(await agentRelay({ dataDir, pubkey, fetch })).call(name, args);
    },
  };
}
