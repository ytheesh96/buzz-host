import { encrypt, getConversationKey } from "../../nip44.mjs";
import { hexToBytes } from "../../noble.mjs";
import { signEvent } from "../../attention-relay.mjs";

function counts(snapshot = {}) {
  const input = snapshot.inputTokens ?? snapshot.input_tokens ?? snapshot.accumulatedInputTokens ?? snapshot.accumulated_input_tokens;
  const output = snapshot.outputTokens ?? snapshot.output_tokens ?? snapshot.accumulatedOutputTokens ?? snapshot.accumulated_output_tokens;
  const total = snapshot.totalTokens ?? snapshot.total_tokens ?? snapshot.accumulatedTotalTokens ?? snapshot.accumulated_total_tokens;
  const cost = snapshot.costUsd ?? snapshot.cost_usd ?? snapshot.accumulatedCost ?? snapshot.accumulated_cost;
  const cacheRead = snapshot.cacheReadTokens ?? snapshot.cache_read_tokens ?? snapshot.accumulatedCachedInputTokens ?? snapshot.accumulated_cached_input_tokens;
  const cacheWrite = snapshot.cacheWriteTokens ?? snapshot.cache_write_tokens ?? snapshot.accumulatedCacheWriteTokens ?? snapshot.accumulated_cache_write_tokens;
  return {
    inputTokens: Number.isSafeInteger(input) && input >= 0 ? input : null,
    outputTokens: Number.isSafeInteger(output) && output >= 0 ? output : null,
    totalTokens: Number.isSafeInteger(total) && total >= 0 ? total : null,
    costUsd: Number.isFinite(cost) && cost >= 0 ? cost : null,
    ...(Number.isSafeInteger(cacheRead) && cacheRead >= 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(Number.isSafeInteger(cacheWrite) && cacheWrite >= 0 ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

function delta(current, previous) {
  if (current == null || previous == null || current < previous) return null;
  return current - previous;
}

export class UsageTracker {
  constructor() { this.sessions = new Map(); }

  record(sessionId, snapshot, { cumulative = true } = {}) {
    if (!sessionId) throw new Error("sessionId is required for usage tracking");
    const current = counts(snapshot);
    const previous = this.sessions.get(sessionId);
    const inputEverPoisoned = (previous?.inputEverPoisoned ?? false) || (cumulative && current.inputTokens == null);
    const outputEverPoisoned = (previous?.outputEverPoisoned ?? false) || (cumulative && current.outputTokens == null);

    let turn = null;
    let deltaReliable = false;
    if (!cumulative) {
      turn = current;
      deltaReliable = current.inputTokens != null && current.outputTokens != null;
    } else if (previous) {
      const inDelta = delta(current.inputTokens, previous.inputTokens);
      const outDelta = delta(current.outputTokens, previous.outputTokens);
      deltaReliable = !inputEverPoisoned && !outputEverPoisoned && inDelta != null && outDelta != null;
      if (deltaReliable) {
        turn = {
          inputTokens: inDelta,
          outputTokens: outDelta,
          totalTokens: delta(current.totalTokens, previous.totalTokens),
          costUsd: delta(current.costUsd, previous.costUsd),
          ...(Object.hasOwn(current, "cacheReadTokens")
            ? { cacheReadTokens: delta(current.cacheReadTokens, previous.cacheReadTokens) }
            : {}),
          ...(Object.hasOwn(current, "cacheWriteTokens")
            ? { cacheWriteTokens: delta(current.cacheWriteTokens, previous.cacheWriteTokens) }
            : {}),
        };
      } else {
        turn = null;
      }
    }

    const seq = previous ? previous.seq + 1 : 1;
    this.sessions.set(sessionId, {
      ...current,
      seq,
      inputEverPoisoned,
      outputEverPoisoned,
    });
    return { turn, cumulative: cumulative ? current : null, turnSeq: seq, deltaReliable };
  }
}

function metricCounts(value) {
  if (!value) return null;
  return {
    inputTokens: value.inputTokens ?? null,
    outputTokens: value.outputTokens ?? null,
    totalTokens: value.totalTokens ?? null,
    costUsd: value.costUsd ?? null,
    ...(Object.hasOwn(value, "cacheReadTokens") ? { cacheReadTokens: value.cacheReadTokens } : {}),
    ...(Object.hasOwn(value, "cacheWriteTokens") ? { cacheWriteTokens: value.cacheWriteTokens } : {}),
  };
}

function stopReason(reason) {
  if (["end_turn", "max_tokens", "cancelled", "error"].includes(reason)) return reason;
  if (reason === "canceled" || reason === "interrupt") return "cancelled";
  return "unknown";
}

export function usageOfTurn({ sessionId, turnId, channelId, harness = "buzz-host-native", model = null, usage, tracker, stop = "end_turn", now = new Date() }) {
  if (!usage || !Object.keys(usage).length) return null;
  const isCumulative = usage.cumulative === true || Object.hasOwn(usage, "accumulatedInputTokens") || Object.hasOwn(usage, "accumulated_input_tokens");
  const tracked = tracker ? tracker.record(sessionId, usage, { cumulative: isCumulative }) : {
    turn: isCumulative ? null : counts(usage),
    cumulative: isCumulative ? counts(usage) : null,
    turnSeq: 1,
    deltaReliable: !isCumulative && counts(usage).inputTokens != null && counts(usage).outputTokens != null,
  };
  return {
    harness,
    model: model || usage.model || null,
    channelId: channelId || null,
    sessionId: sessionId || null,
    turnId: turnId || null,
    turnSeq: tracked.cumulative ? tracked.turnSeq : null,
    timestamp: now instanceof Date ? now.toISOString() : String(now),
    turn: metricCounts(tracked.turn),
    cumulative: metricCounts(tracked.cumulative),
    deltaReliable: tracked.deltaReliable,
    stopReason: stopReason(stop),
  };
}

export function createUsagePublisher({ privateKey, agentPubkey, ownerPubkey, relay, enabled = true }) {
  const key = getConversationKey(hexToBytes(privateKey), ownerPubkey);
  return async function publishUsage(payload) {
    if (!enabled || !payload) return null;
    if (payload.turn?.costUsd != null && (!Number.isFinite(payload.turn.costUsd) || payload.turn.costUsd < 0)) throw new Error("turn.costUsd must be finite and non-negative");
    if (payload.cumulative?.costUsd != null && (!Number.isFinite(payload.cumulative.costUsd) || payload.cumulative.costUsd < 0)) throw new Error("cumulative.costUsd must be finite and non-negative");
    const event = signEvent(privateKey, {
      kind: 44200,
      tags: [["p", ownerPubkey], ["agent", agentPubkey]],
      content: encrypt(JSON.stringify(payload), key),
    });
    await relay?.publish?.(event);
    return event;
  };
}

export { counts as normalizeUsageCounts };
