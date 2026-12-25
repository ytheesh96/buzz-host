import { randomUUID } from "node:crypto";
import { decrypt, encrypt, getConversationKey } from "../../nip44.mjs";
import { bytesToHex, hexToBytes, schnorr, sha256 } from "../../noble.mjs";
import { signEvent } from "../../attention-relay.mjs";

export const OBSERVER_KIND = 24200;
export const OBSERVER_BYTE_BUDGET = 65_535;
export const REPLAY_MAX_EVENTS = 1_000;
export const REPLAY_MAX_BYTES = 4 * 1024 * 1024;
/** Buzz drops a longer list of a turn's messages whole. */
const TURN_TRIGGER_LIMIT = 64;
/** Owner control frames older/newer than this are dropped (replay protection). */
export const CONTROL_FRESHNESS_SECS = 120;
export const CONTROL_REPLAY_TYPES = new Set(["replay", "replay_request", "request_replay"]);
const encoder = new TextEncoder();

// Structural keys in ACP payloads that must never be elided while trimming oversized bodies.
const STRUCTURAL_KEYS = new Set([
  "id",
  "method",
  "sessionId",
  "sessionUpdate",
  "type",
  "toolCallId",
  "status",
  "kind",
  "stopReason",
]);

function timestampNanos(now = Date.now()) {
  const ms = Math.floor(now);
  const iso = new Date(ms).toISOString();
  return iso.replace(/\.\d{3}Z$/, `.${String((ms % 1000) * 1_000_000).padStart(9, "0")}Z`);
}

function jsonBytes(value) {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function truncateUtf8Start(str, maxBytes) {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let end = 0;
  for (const ch of str) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > maxBytes) break;
    bytes += len;
    end += ch.length;
  }
  return str.slice(0, end);
}

function truncateUtf8End(str, maxBytes) {
  if (maxBytes <= 0) return "";
  const chars = [...str];
  let bytes = 0;
  let take = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const len = Buffer.byteLength(chars[i], "utf8");
    if (bytes + len > maxBytes) break;
    bytes += len;
    take++;
  }
  return take ? chars.slice(chars.length - take).join("") : "";
}

function elideString(value, targetBytes) {
  const currentBytes = Buffer.byteLength(value, "utf8");
  if (currentBytes <= targetBytes) return value;
  const markerOverhead = Buffer.byteLength(`…[elided ${currentBytes} bytes]…`, "utf8");
  const keepBytes = Math.max(0, targetBytes - markerOverhead);
  const leftBudget = Math.ceil(keepBytes / 2);
  const rightBudget = Math.floor(keepBytes / 2);
  const left = truncateUtf8Start(value, leftBudget);
  const right = truncateUtf8End(value, rightBudget);
  const removed = Math.max(0, currentBytes - Buffer.byteLength(left, "utf8") - Buffer.byteLength(right, "utf8"));
  const candidate = `${left}…[elided ${removed} bytes]…${right}`;
  if (Buffer.byteLength(candidate, "utf8") >= currentBytes) {
    return `…[elided ${currentBytes} bytes]…`;
  }
  return candidate;
}

function findLargestPayloadString(node, parent = null, key = null, best = null) {
  if (typeof node === "string") {
    if (typeof key === "string" && STRUCTURAL_KEYS.has(key)) return best;
    const bytes = Buffer.byteLength(node, "utf8");
    if (bytes >= 64 && (!best || bytes > best.bytes)) {
      return { parent, key, value: node, bytes };
    }
    return best;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      best = findLargestPayloadString(node[i], node, i, best);
    }
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      best = findLargestPayloadString(v, node, k, best);
    }
  }
  return best;
}

export function trimObserverEvent(event, maxBytes = OBSERVER_BYTE_BUDGET) {
  const output = structuredClone(event);
  let size = jsonBytes(output);
  if (size <= maxBytes) return output;
  let iteration = 0;
  while (size > maxBytes && iteration++ < 64) {
    const largest = findLargestPayloadString(output.payload, output, "payload");
    if (!largest || !largest.parent) break;
    const overBy = size - maxBytes;
    const shrinkBy = Math.max(overBy + 64, Math.ceil(largest.bytes / 4));
    const nextTarget = Math.max(0, largest.bytes - shrinkBy);
    const trimmed = elideString(largest.value, nextTarget);
    if (trimmed === largest.value) break;
    largest.parent[largest.key] = trimmed;
    const nextSize = jsonBytes(output);
    if (nextSize >= size) break;
    size = nextSize;
  }
  if (size > maxBytes) {
    output.payload = { elided: true, reason: "observer event exceeds byte budget" };
  }
  return output;
}

export function createObserverEvent({ seq, kind, agentIndex, channelId, sessionId, turnId, startedAt, payload, now = Date.now() }) {
  return trimObserverEvent({
    seq,
    timestamp: timestampNanos(now),
    kind,
    ...(agentIndex !== undefined ? { agentIndex } : {}),
    ...(channelId ? { channelId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(startedAt ? { startedAt } : {}),
    payload,
  });
}

/** Relay filter for the owner's observer control frames addressed to this agent. */
export function observerControlFilter({ agentPubkey, ownerPubkey, now = Date.now() }) {
  return { kinds: [OBSERVER_KIND], authors: [ownerPubkey], "#p": [agentPubkey], since: Math.floor(now / 1000) - CONTROL_FRESHNESS_SECS };
}

function validSignature(event) {
  try {
    const id = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]))));
    return id === event.id && schnorr.verify(hexToBytes(event.sig), hexToBytes(event.id), hexToBytes(event.pubkey));
  } catch {
    return false;
  }
}

const EVENT_ID = /^[0-9a-f]{64}$/;
function triggerPayload({ triggeringEventIds, threadRootEventId } = {}) {
  const ids = [...new Set((Array.isArray(triggeringEventIds) ? triggeringEventIds : []).filter((id) => typeof id === "string" && EVENT_ID.test(id)))].slice(0, TURN_TRIGGER_LIMIT);
  return {
    ...(ids.length ? { triggeringEventIds: ids } : {}),
    ...(typeof threadRootEventId === "string" && EVENT_ID.test(threadRootEventId) ? { threadRootEventId } : {}),
  };
}

export function createActivityPublisher({ privateKey, agentPubkey, ownerPubkey, relay, enabled = true, agentIndex = 0, log = console }) {
  let seq = 1;
  const replay = [];
  let replayBytes = 0;
  const turnRequests = new Map();
  /** turnId → { messages, root } of each running turn: the message ids it answers and its thread (null: the chat's top level). */
  const turnPlaces = new Map();
  const conversationKey = ownerPubkey ? getConversationKey(hexToBytes(privateKey), ownerPubkey) : null;
  function envelope(frame) {
    return signEvent(privateKey, {
      kind: OBSERVER_KIND,
      tags: [["p", ownerPubkey], ["agent", agentPubkey], ["frame", "telemetry"]],
      content: encrypt(JSON.stringify(frame), conversationKey),
    });
  }
  async function publish(kind, payload, context = {}) {
    if (!enabled || !conversationKey) return null;
    const frame = createObserverEvent({ seq: seq++, kind, agentIndex, payload, ...context });
    const frameBytes = jsonBytes(frame);
    const event = envelope(frame);
    replay.push(frame);
    replayBytes += frameBytes;
    while (replay.length > REPLAY_MAX_EVENTS || (replay.length > 1 && replayBytes > REPLAY_MAX_BYTES)) {
      const dropped = replay.shift();
      replayBytes = Math.max(0, replayBytes - jsonBytes(dropped));
    }
    await relay?.publish?.(event);
    return { event, frame };
  }
  /** Re-send buffered frames (same seq numbers) newer than `afterSeq`; best-effort per frame. */
  async function serveReplay({ afterSeq = 0 } = {}) {
    if (!enabled || !conversationKey) return 0;
    let sent = 0;
    for (const frame of replay.filter((item) => item.seq > afterSeq)) {
      try {
        await relay?.publish?.(envelope(frame));
        sent++;
      } catch (error) {
        log.warn?.(`observer replay: ${error.message}`);
        break;
      }
    }
    return sent;
  }
  /**
   * Handle one kind:24200 control frame. Only signed, fresh, owner-authored
   * `frame=control` events addressed to this agent are honored.
   */
  async function handleControl(event, { cancel, nowSecs = Math.floor(Date.now() / 1000) } = {}) {
    if (!event || event.kind !== OBSERVER_KIND || !conversationKey) return { handled: false, reason: "disabled" };
    if (String(event.pubkey ?? "").toLowerCase() !== String(ownerPubkey).toLowerCase()) return { handled: false, reason: "non-owner" };
    const tags = event.tags ?? [];
    if (!tags.some((tag) => tag?.[0] === "frame" && tag[1] === "control")) return { handled: false, reason: "not-control" };
    if (!tags.some((tag) => tag?.[0] === "p" && tag[1] === agentPubkey)) return { handled: false, reason: "not-addressed" };
    if (Math.abs(nowSecs - Number(event.created_at ?? 0)) > CONTROL_FRESHNESS_SECS) return { handled: false, reason: "stale" };
    if (!validSignature(event)) return { handled: false, reason: "bad-signature" };
    let frame;
    try { frame = JSON.parse(decrypt(event.content, conversationKey)); }
    catch { return { handled: false, reason: "undecryptable" }; }
    const type = String(frame?.type ?? frame?.kind ?? "");
    if (CONTROL_REPLAY_TYPES.has(type)) {
      const afterSeq = Number.isSafeInteger(frame.afterSeq ?? frame.sinceSeq) ? Number(frame.afterSeq ?? frame.sinceSeq) : 0;
      return { handled: true, type: "replay", sent: await serveReplay({ afterSeq }) };
    }
    if (type === "cancel_turn") {
      if (typeof frame.channelId !== "string" || !frame.channelId) return { handled: false, reason: "missing-channel" };
      const key = frame.root ? `${frame.channelId}_${frame.root}` : frame.channelId;
      return { handled: true, type, ...(await cancel?.(key, frame) ?? {}) };
    }
    return { handled: false, reason: "unknown-type", type };
  }
  return {
    replay,
    publish,
    serveReplay,
    handleControl,
    /**
     * `triggeringEventIds` (the messages this turn answers) and
     * `threadRootEventId` are how Buzz attaches the turn's live bubble and its
     * "Couldn't finish" outcome to the right chat message (buzz-acp parity).
     */
    async turnStarted(context = {}, triggers = {}) {
      const payload = triggerPayload(triggers);
      const root = triggers.placeRoot;
      turnPlaces.set(context.turnId, { messages: payload.triggeringEventIds ?? [], root: EVENT_ID.test(root ?? "") ? root : null });
      return publish("turn_started", payload, context);
    },
    /** A message folded into a running turn (steer) joins that turn's triggers. */
    async turnSteered(context = {}, triggers = {}) {
      const payload = triggerPayload(triggers);
      if (!payload.triggeringEventIds) return null;
      const place = turnPlaces.get(context.turnId);
      if (place) place.messages = [...new Set([...place.messages, ...payload.triggeringEventIds])].slice(0, TURN_TRIGGER_LIMIT);
      return publish("turn_steered", payload, context);
    },
    /**
     * The turn is still running (a long tool call sends no other frame), and
     * what an app opened mid-turn missed, since the relay keeps no frames:
     * - Where it runs. Until Buzz knows, it shows none of the turn's steps, not
     *   even new ones. So always the thread (`null`: the chat's top level) and
     *   the messages it answers, as a steer: naming them again adds nothing.
     * - `steps`, its unfinished tool calls (see openStepUpdate).
     * All in one envelope, a `batch` Buzz unpacks: one event and one kept record.
     */
    async liveness(context = {}, steps = []) {
      const { messages = [], root } = turnPlaces.get(context.turnId) ?? {};
      const alive = root === undefined ? {} : { threadRootEventId: root };
      if (!steps.length && !messages.length) return publish("turn_liveness", alive, context);
      // Buzz tells a turn's frames apart by seq, in a batch too.
      const child = (kind, payload) => ({ seq: seq++, timestamp: timestampNanos(), kind, agentIndex, ...context, payload });
      return publish("batch", {
        events: [
          child("turn_liveness", alive),
          ...(messages.length ? [child("turn_steered", { triggeringEventIds: messages })] : []),
          ...steps.map((step) => child("acp_read", { method: "session/update", params: { sessionId: context.sessionId, update: openStepUpdate(step) } })),
        ],
      }, context);
    },
    async promptWrite(prompt, context = {}, requestId = randomUUID()) {
      turnRequests.set(context.turnId, requestId);
      return publish("acp_write", { id: requestId, method: "session/prompt", params: { prompt: [{ type: "text", text: prompt }] } }, context);
    },
    async update(update, context = {}) {
      return publish("acp_read", { method: "session/update", params: { sessionId: context.sessionId, update } }, context);
    },
    async result(result, context = {}) {
      const id = turnRequests.get(context.turnId);
      if (id === undefined) return null;
      return publish("acp_read", { id, ...result }, context);
    },
    async finish({ error, ...context } = {}) {
      turnRequests.delete(context.turnId);
      turnPlaces.delete(context.turnId);
      if (error) return publish("turn_error", { error: String(error) }, context);
      return publish("turn_completed", {}, context);
    },
    getRequestId(turnId) { return turnRequests.get(turnId); },
  };
}

/** Tool kinds whose input `description` is the model's own one-line summary of the
 * step (Claude's Bash and Task/Agent). Other tools (e.g. MCP) may use a
 * `description` argument for content, so theirs is never carried. */
const DESCRIBED_KINDS = new Set(["execute", "think"]);
export const TOOL_DESCRIPTION_MAX = 80;

/**
 * The tool's own plain-English description, for the app's compact "working"
 * label: only the input's `description` field (never the command or other
 * arguments), with control and bidi characters removed, whitespace collapsed,
 * and capped at TOOL_DESCRIPTION_MAX characters. "" when there is none.
 */
export function toolDescription(kind, input) {
  if (!DESCRIBED_KINDS.has(kind) || !input || typeof input !== "object") return "";
  return compactLabel(input.description);
}

/** Untrusted text as one short line: no control or bidi characters, at most TOOL_DESCRIPTION_MAX characters. */
export function compactLabel(raw) {
  if (typeof raw !== "string") return "";
  const text = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...text];
  return chars.length > TOOL_DESCRIPTION_MAX ? `${chars.slice(0, TOOL_DESCRIPTION_MAX - 1).join("").trimEnd()}…` : text;
}

/** ACP `_meta` carrying a tool's description (`{ buzz: { description } }`), or {} when there is none. */
export function toolDescriptionMeta(kind, input) {
  const description = toolDescription(kind, input);
  return description ? { _meta: { buzz: { description } } } : {};
}

/** What a tool of each kind does, in Buzz's own words for its compact label. */
const STEP_VERBS = new Map([
  ["read", "Reading"],
  ["edit", "Editing"],
  ["delete", "Deleting"],
  ["move", "Moving"],
  ["search", "Searching"],
  ["fetch", "Fetching"],
  ["execute", "Running a command"],
  ["think", "Working"],
]);

/** One short label for a turn's unfinished steps ({ kind, description }): never a command, argument or output. */
export function stepLabel(steps) {
  if (steps.length > 1) return `Running ${steps.length} tools`;
  const [step] = steps;
  if (!step) return "";
  return step.description || STEP_VERBS.get(step.kind) || "Running a tool";
}

/**
 * An unfinished tool call, sent again. An update, not a start, so Buzz folds it
 * into the step it already shows and never reopens a finished one. It has no
 * title: a title can hold the command.
 */
export function openStepUpdate({ id, kind, status, description }) {
  return { sessionUpdate: "tool_call_update", toolCallId: id, status, kind, ...(description ? { _meta: { buzz: { description } } } : {}) };
}

export function buildAcpMessageUpdate(text) {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(text ?? "") } };
}
export function buildAcpThoughtUpdate(text) {
  return { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: String(text ?? "") } };
}
export function buildAcpToolUpdate({ id, title, status = "in_progress", kind = "execute" }) {
  return { sessionUpdate: "tool_call", toolCallId: id, title, status, kind };
}
export function buildAcpToolResultUpdate({ id, title, status = "completed", kind }) {
  return { sessionUpdate: "tool_call_update", toolCallId: id, ...(title ? { title } : {}), status, ...(kind ? { kind } : {}) };
}

export { timestampNanos, jsonBytes };
