import { randomUUID } from "node:crypto";
import { encrypt, getConversationKey } from "../../nip44.mjs";
import { hexToBytes } from "../../noble.mjs";
import { signEvent } from "../../attention-relay.mjs";

export const OBSERVER_KIND = 24200;
export const OBSERVER_BYTE_BUDGET = 65_535;
export const REPLAY_MAX_EVENTS = 1_000;
export const REPLAY_MAX_BYTES = 4 * 1024 * 1024;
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

export function createActivityPublisher({ privateKey, agentPubkey, ownerPubkey, relay, enabled = true, agentIndex = 0 }) {
  let seq = 1;
  const replay = [];
  let replayBytes = 0;
  const turnRequests = new Map();
  const conversationKey = getConversationKey(hexToBytes(privateKey), ownerPubkey);
  async function publish(kind, payload, context = {}) {
    if (!enabled) return null;
    const frame = createObserverEvent({ seq: seq++, kind, agentIndex, payload, ...context });
    const serialized = JSON.stringify(frame);
    const frameBytes = Buffer.byteLength(serialized, "utf8");
    const content = encrypt(serialized, conversationKey);
    const event = signEvent(privateKey, {
      kind: OBSERVER_KIND,
      tags: [["p", ownerPubkey], ["agent", agentPubkey], ["frame", "telemetry"]],
      content,
    });
    replay.push(frame);
    replayBytes += frameBytes;
    while (replay.length > REPLAY_MAX_EVENTS || (replay.length > 1 && replayBytes > REPLAY_MAX_BYTES)) {
      const dropped = replay.shift();
      replayBytes = Math.max(0, replayBytes - jsonBytes(dropped));
    }
    await relay?.publish?.(event);
    return { event, frame };
  }
  return {
    replay,
    publish,
    async turnStarted(context = {}) {
      return publish("turn_started", {}, context);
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
      if (error) return publish("turn_error", { error: String(error) }, context);
      return publish("turn_completed", {}, context);
    },
    getRequestId(turnId) { return turnRequests.get(turnId); },
  };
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
