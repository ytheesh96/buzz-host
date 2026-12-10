// Notices a worker whose turn is gone: its runner was killed (out of memory)
// or restarted mid-turn, or its "turn done" was lost while buzz-host itself
// was restarting. Without this its task stays "running" until it times out.
//
// Each watched worker's runner is asked whether it has a turn running or
// waiting in the task's channel. Only "no", or no runner at all, for `goneMs`
// on end counts: that outlasts a restart that picks the turn up again, and a
// turn-done still being handled. Anything unclear (a runner that predates the
// question or doesn't answer in time, the old acp harness) counts as running.
import path from "node:path";
import { listControlSockets, querySocket } from "./control.mjs";
import { readJsonObjectSafe } from "./file-lock.mjs";
import { defaultHarness } from "./runner/drivers/registry.mjs";

export const WATCH_INTERVAL_MS = 15_000;
export const WORKER_GONE_MS = 60_000;

export const WORKER_RESTARTED =
  "The worker was restarted partway through, most likely because its computer ran out of memory. It won't finish this, and its files are as it left them: check what it got done, then delegate the rest again.";
export const WORKER_NOT_RUNNING =
  "The worker's agent stopped before it started on this. Nothing was done: delegate it again, or to another agent if this one stays down.";

/** Only the native runner can say what it is running. */
export const canWatch = (meta) => (meta?.harness || defaultHarness(meta?.runtime)) === "native";

/** "running", "none" or "unknown": what a worker's runner says about a channel. */
export async function workerState(runDir, workerPubkey, channelId, { timeoutMs = 5_000 } = {}) {
  const sockets = await listControlSockets(runDir, workerPubkey);
  const replies = await Promise.all(
    sockets.map((sock) => querySocket(sock, { op: "running", channel: channelId }, timeoutMs).catch(() => ({ ok: true, reply: null }))),
  );
  const answers = replies.filter((r) => r.ok).map((r) => r.reply?.running);
  if (answers.includes(true)) return "running";
  return answers.every((running) => running === false) ? "none" : "unknown";
}

/** How the turn started by wake file `wakeId` ended, as `_acp_turn_done` args; null without a record. */
async function recordedEnd(dataDir, workerPubkey, wakeId) {
  if (!wakeId) return null;
  const result = await readJsonObjectSafe(path.join(dataDir, workerPubkey, "wake", "results", `${wakeId}.json`), {}).catch(() => ({}));
  if (result.outcome === "ok") return { stopReason: "end_turn" };
  if (result.outcome === "cancelled") return { stopReason: "cancelled" };
  if (typeof result.outcome === "string") return { stopReason: "error", error: String(result.detail || `turn ended: ${result.outcome}`).slice(0, 2_000) };
  return null;
}

export function createWorkerWatch({ dataDir, runDir, state = workerState, intervalMs = WATCH_INTERVAL_MS, goneMs = WORKER_GONE_MS, clock = Date.now, log = console }) {
  const watches = new Map(); // key -> { workerPubkey, channelId, wakeId, started, onGone, since }
  let timer = null;
  let checking = null;

  async function checkOne(key, w) {
    const meta = await readJsonObjectSafe(path.join(dataDir, w.workerPubkey, "meta.json"), {});
    const now = canWatch(meta) ? await state(runDir, w.workerPubkey, w.channelId) : "unknown";
    if (watches.get(key) !== w) return;
    if (now !== "none") {
      w.since = null;
      return;
    }
    w.since ??= clock();
    if (clock() - w.since < goneMs) return;
    const end = await recordedEnd(dataDir, w.workerPubkey, w.wakeId);
    if (watches.get(key) !== w || w.since === null) return;
    watches.delete(key);
    const done = end ?? { stopReason: "error", error: w.started ? WORKER_RESTARTED : WORKER_NOT_RUNNING, restarted: true };
    log.warn?.(`worker watch: ${key} has no turn left in ${w.channelId.slice(0, 8)} (${end ? `its wake ended: ${done.stopReason}` : "worker restarted or stopped"})`);
    await w.onGone(done);
  }

  /** Check every watched worker now. */
  function check() {
    return (checking ??= Promise.all(
      [...watches].map(([key, w]) => checkOne(key, w).catch((error) => log.warn?.(`worker watch: ${key}: ${error.message}`))),
    ).finally(() => {
      checking = null;
    }));
  }

  return {
    check,
    /** Watch a turn that has just been asked for. `onGone(done)` gets `_acp_turn_done` args, once. */
    watch(key, { workerPubkey, channelId, wakeId = "", started = false, onGone }) {
      watches.set(key, { workerPubkey, channelId, wakeId, started, onGone, since: null });
      timer ??= setInterval(() => void check(), intervalMs);
      timer.unref?.();
    },
    /** The worker was just heard from. */
    seen(key, { started } = {}) {
      const w = watches.get(key);
      if (!w) return;
      w.since = null;
      if (started) w.started = true;
    },
    unwatch(key) {
      watches.delete(key);
      if (watches.size) return;
      clearInterval(timer);
      timer = null;
    },
    close() {
      watches.clear();
      clearInterval(timer);
      timer = null;
    },
  };
}
