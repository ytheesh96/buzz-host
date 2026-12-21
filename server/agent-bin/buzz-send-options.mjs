// `buzz messages send … --option <id>=<label>`: the upstream buzz CLI can't
// add tags to a message, so agent-bin/buzz hands a send that offers options
// to this helper. It publishes the same kind 9 message the CLI would, plus the
// Buzz app's tap-to-choose tags:
//   ["option", "<id>", "<label>"]                 up to 4, in order
//   ["option-style", "<id>", "primary"|"danger"]  optional
// A tap in the app is a kind 7 reaction to the message, not a reply: content
// is the label, tags ["e", <message id>], ["p", <agent>], ["h", <channel>] and
// ["choice", "<id>"]. The runner wakes the agent with it (admission.mjs
// choiceReaction).
//
// `--draft-field <name>=<text>` (or `--draft-file <name>=<path>`) adds an
// editable draft the app shows above the buttons, one tag per field:
//   ["draft", "<name>", "<text>"]                 up to 4, in order
// and appends draftFallback to the content, so a client without drafts still
// shows the text (the app takes it back out). A tap then also carries the
// text as the person left it: ["draft", "<name>", "<edited text>"].
//
// It supports the send flags agents use with options: --channel, --content
// (or - for stdin), --reply-to, --mention, --relay. Anything else is refused,
// so nothing is silently dropped. @Name in the text notifies a channel member
// whose name matches, as the CLI does.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MAX_OPTIONS = 4;
export const MAX_LABEL = 40;
export const MAX_DRAFT_FIELDS = 4;
export const MAX_DRAFT_TEXT = 8000;
/** All fields together, in UTF-8 bytes: the content repeats them as a quote, and the app caps a
 * message's content at 32 KiB. */
export const MAX_DRAFT_BYTES = 16 * 1024;
export const MAX_CONTENT_BYTES = 32 * 1024;
const OPTION_ID = /^[A-Za-z0-9_-]{1,32}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export class UsageError extends Error {}

/** The send's flags. Throws UsageError on anything the helper can't honor. */
export function parseSendArgs(argv) {
  const out = { mentions: [], options: [], styles: new Map(), draft: [] };
  for (let i = 0; i < argv.length; i++) {
    let flag = argv[i];
    let value;
    const eq = flag.startsWith("--") ? flag.indexOf("=") : -1;
    if (eq > 0) {
      value = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    const take = () => {
      if (value !== undefined) return value;
      if (i + 1 >= argv.length) throw new UsageError(`${flag} needs a value`);
      return argv[++i];
    };
    switch (flag) {
      case "--channel": out.channel = take(); break;
      case "--content": out.content = take(); break;
      case "--reply-to": out.replyTo = take().toLowerCase(); break;
      case "--relay": out.relay = take(); break;
      case "--mention": out.mentions.push(take()); break;
      case "--option": {
        const raw = take();
        const at = raw.indexOf("=");
        if (at < 1) throw new UsageError(`--option must be <id>=<label>, got "${raw}"`);
        out.options.push({ id: raw.slice(0, at), label: raw.slice(at + 1) });
        break;
      }
      case "--option-style": {
        const raw = take();
        const at = raw.indexOf("=");
        if (at < 1) throw new UsageError(`--option-style must be <id>=primary|danger, got "${raw}"`);
        out.styles.set(raw.slice(0, at), raw.slice(at + 1));
        break;
      }
      case "--draft-field":
      case "--draft-file": {
        const raw = take();
        const at = raw.indexOf("=");
        if (at < 1) throw new UsageError(`${flag} must be <name>=<${flag === "--draft-file" ? "path" : "text"}>, got "${raw}"`);
        const name = raw.slice(0, at);
        const value = raw.slice(at + 1);
        out.draft.push(flag === "--draft-file" ? { name, path: value } : { name, text: value });
        break;
      }
      default:
        throw new UsageError(`${flag} can't be combined with --option; send the options without it`);
    }
  }
  if (!out.channel) throw new UsageError("--channel is required");
  if (out.content === undefined) throw new UsageError("--content is required");
  if (out.replyTo !== undefined && !HEX64.test(out.replyTo))
    throw new UsageError("--reply-to must be an event id");
  return out;
}

/** The option tags, checked as the app checks them, so buttons never fail to show. */
export function optionTags(options, styles = new Map()) {
  if (!options.length) throw new UsageError("give at least one --option");
  if (options.length > MAX_OPTIONS) throw new UsageError(`give at most ${MAX_OPTIONS} options`);
  const seen = new Set();
  const tags = [];
  for (const { id, label: raw } of options) {
    if (!OPTION_ID.test(id)) throw new UsageError(`option id "${id}" must be 1-32 letters, digits, - or _`);
    if (seen.has(id)) throw new UsageError(`option id "${id}" is repeated`);
    seen.add(id);
    const label = raw.replace(/\s+/g, " ").trim();
    if (!label || Array.from(label).length > MAX_LABEL)
      throw new UsageError(`option "${id}" needs a label of 1-${MAX_LABEL} characters`);
    tags.push(["option", id, label]);
    const style = styles.get(id);
    if (style !== undefined) {
      if (style !== "primary" && style !== "danger")
        throw new UsageError(`option "${id}" style must be primary or danger`);
      tags.push(["option-style", id, style]);
    }
  }
  for (const id of styles.keys())
    if (!seen.has(id)) throw new UsageError(`--option-style names no option "${id}"`);
  return tags;
}

/** The draft's tags, checked as the app checks them, so the card never fails to show. */
export function draftTags(fields) {
  if (fields.length > MAX_DRAFT_FIELDS) throw new UsageError(`give at most ${MAX_DRAFT_FIELDS} draft fields`);
  const seen = new Set();
  const tags = fields.map(({ name, text: raw }) => {
    if (!OPTION_ID.test(name)) throw new UsageError(`draft field "${name}" must be 1-32 letters, digits, - or _`);
    // A client may keep fields in a plain object: "constructor" or "toString" would clash.
    if (name in Object.prototype) throw new UsageError(`draft field "${name}" is a reserved name; pick another`);
    if (seen.has(name)) throw new UsageError(`draft field "${name}" is repeated`);
    seen.add(name);
    const text = raw.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    if (Array.from(text).length > MAX_DRAFT_TEXT)
      throw new UsageError(`draft field "${name}" is longer than ${MAX_DRAFT_TEXT} characters`);
    return ["draft", name, text];
  });
  const bytes = tags.reduce((sum, [, , text]) => sum + Buffer.byteLength(text, "utf8"), 0);
  if (bytes > MAX_DRAFT_BYTES)
    throw new UsageError(`the draft fields together are ${bytes} bytes; keep them under ${MAX_DRAFT_BYTES} (16 KB)`);
  return tags;
}

/**
 * What the content ends with, so a client without drafts shows the draft as a quote: the `body`
 * field as is, any other as `**name:** text`. Keep in step with the Buzz app's draftFallback
 * (src/features/relay/message-choices.ts), which removes exactly this text again.
 */
export function draftFallback(tags) {
  if (!tags.length) return "";
  const quoted = (text) => text.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
  return `\n\n${tags.map(([, name, text]) => quoted(name === "body" ? text : `**${name}:** ${text}`)).join("\n>\n")}`;
}

/** Members whose name the text tags as @Name. Longest names first, so
 * "@Alice Smith" isn't read as "@Alice". */
export function namedMembers(content, profiles, self) {
  const names = profiles
    .flatMap((profile) =>
      [profile.display_name, profile.name]
        .filter((name) => typeof name === "string" && name.trim())
        .map((name) => ({ pubkey: profile.pubkey, name: name.trim() })),
    )
    .sort((a, b) => b.name.length - a.name.length);
  const found = new Set();
  const taken = new Set();
  const lower = content.toLowerCase();
  for (const { pubkey, name } of names) {
    const needle = `@${name.toLowerCase()}`;
    for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
      const next = lower[at + needle.length];
      // A longer name already read here owns this tag.
      if (taken.has(at) || (next !== undefined && /[\p{L}\p{N}_]/u.test(next))) continue;
      taken.add(at);
      if (pubkey !== self) found.add(pubkey);
    }
  }
  return [...found];
}

/** The thread tags for a reply: a reply to any message in a thread joins the
 * thread's root, as the app's composer and the CLI do. */
export function threadTags(target) {
  if (!target) return [];
  const marked = (marker) =>
    (target.tags ?? []).findLast(([name, id, , m]) => name === "e" && m === marker && HEX64.test(id ?? ""))?.[1];
  // A lone reply marker names the root: replies nest one level.
  return [["e", marked("root") ?? marked("reply") ?? target.id, "", "reply"]];
}

function cli(real, args) {
  return JSON.parse(execFileSync(real, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}

function decodePubkey(value) {
  const hex = value.toLowerCase();
  if (HEX64.test(hex)) return hex;
  throw new UsageError(`--mention must be a hex pubkey here, got "${value}"`);
}

async function main(argv) {
  const real = process.env.BUZZ_REAL_CLI;
  const key = (process.env.BUZZ_PRIVATE_KEY ?? "").trim().toLowerCase();
  if (!real) throw new Error("BUZZ_REAL_CLI is not set");
  if (!HEX64.test(key)) throw new UsageError("--option needs this agent's hex private key in BUZZ_PRIVATE_KEY");
  const args = parseSendArgs(argv);
  const text = args.content === "-" ? readFileSync(0, "utf8") : args.content;
  if (!text.trim()) throw new UsageError("refusing to send an empty message");
  const options = optionTags(args.options, args.styles);
  const draft = draftTags(
    args.draft.map(({ name, text, path }) => ({ name, text: path === undefined ? text : readFileSync(path, "utf8") })),
  );
  const content = draft.length ? `${text.replace(/\s+$/, "")}${draftFallback(draft)}` : text;
  if (Buffer.byteLength(content, "utf8") > MAX_CONTENT_BYTES)
    throw new UsageError(`the message with its draft is over ${MAX_CONTENT_BYTES} bytes; shorten the text or the draft`);
  const relayArgs = args.relay ? ["--relay", args.relay] : [];
  const relay = (args.relay ?? process.env.BUZZ_RELAY_URL ?? "").replace(/^http/, "ws");
  if (!relay) throw new UsageError("no relay: set BUZZ_RELAY_URL or pass --relay");

  const { signEvent } = await import("../attention-relay.mjs");
  const { RelayClient } = await import("../runner/relay/client.mjs");
  const self = signEvent(key, { kind: 1, tags: [], content: "" }).pubkey;
  const members = cli(real, ["channels", "members", "--channel", args.channel, ...relayArgs])
    .map((member) => member.pubkey)
    .filter((pubkey) => HEX64.test(pubkey ?? ""));
  const profiles = members.length
    ? cli(real, ["users", "get", ...members.flatMap((pubkey) => ["--pubkey", pubkey]), ...relayArgs])
    : [];
  const mentions = [
    ...new Set([...args.mentions.map(decodePubkey), ...namedMembers(text, profiles, self)]),
  ].filter((pubkey) => pubkey !== self);

  const client = new RelayClient({
    url: relay,
    privateKey: key,
    pubkey: self,
    authTag: process.env.BUZZ_AUTH_TAG,
    noPresence: true,
    noTyping: true,
    log: { warn() {}, info() {}, error() {} },
  });
  try {
    await client.connect();
    let target;
    if (args.replyTo) {
      [target] = await client.query({ ids: [args.replyTo], limit: 1 });
      if (!target) throw new UsageError(`no message ${args.replyTo}`);
    }
    let auth = [];
    try {
      const tag = JSON.parse(process.env.BUZZ_AUTH_TAG ?? "null");
      if (Array.isArray(tag) && tag[0] === "auth") auth = [tag];
    } catch {}
    const event = signEvent(key, {
      kind: 9,
      content,
      tags: [
        ["h", args.channel],
        ...threadTags(target),
        ...mentions.map((pubkey) => ["p", pubkey]),
        ...options,
        ...draft,
        ...auth,
      ],
    });
    await client.publish(event);
    process.stdout.write(`${JSON.stringify({ event_id: event.id, accepted: true, mention_pubkeys: mentions })}\n`);
  } finally {
    await client.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (error) => {
      const user = error instanceof UsageError;
      process.stderr.write(
        `${JSON.stringify({ error: user ? "user_error" : "other", message: error.message, retryable: false })}\n`,
      );
      process.exit(user ? 1 : 4);
    },
  );
}
