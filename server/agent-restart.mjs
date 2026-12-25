// Restart agents without cutting off a turn: each running agent is restarted
// as soon as all of its workers report no turn in progress (control.mjs
// agentBusy). A busy agent is polled until its turns end. Used by
// `buzz-host update` after an upgrade and `buzz-host restart --when-idle`;
// auto-deploy.sh can call the latter.

import { agentBusy } from "./control.mjs";

export const DEFAULT_POLL_MS = 5_000;
export const DEFAULT_MAX_WAIT_MS = 6 * 60 * 60 * 1000;
const RUNNING = new Set(["active", "activating", "reloading"]);
const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `agents`: [{pubkey, name}]. `services`: service-manager (status, restart).
 * `probe(pubkey)` -> agentBusy result (defaults to the control sockets in `runDir`).
 * Returns one row per agent:
 *   {pubkey, name, result, waitedMs, before?, after?, error?}
 * result: "restarted" | "not-running" (left alone) | "unsupported" (runner too
 * old to say whether it is mid-turn; not restarted) | "timeout" (still busy
 * after maxWaitMs; not restarted) | "failed" (the restart itself failed).
 */
export async function restartAgentsWhenIdle({
  agents,
  services,
  runDir,
  probe = (pubkey) => agentBusy(runDir, pubkey),
  pollMs = DEFAULT_POLL_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  now = Date.now,
  sleep = sleepFor,
  log = () => {},
  onProgress = () => {},
}) {
  const started = now();
  const rows = new Map();
  let pending = [];
  for (const a of agents) {
    const before = await services.status(a.pubkey).catch(() => "unknown");
    if (!RUNNING.has(before)) rows.set(a.pubkey, { pubkey: a.pubkey, name: a.name, result: "not-running", waitedMs: 0, before });
    else pending.push({ ...a, before });
  }
  const announced = new Set();
  while (pending.length) {
    const still = [];
    for (const a of pending) {
      const busy = await probe(a.pubkey);
      if (busy.state === "busy" || busy.state === "unknown") {
        if (!announced.has(a.pubkey)) {
          announced.add(a.pubkey);
          log(`${a.name}: ${busy.state === "busy" ? `mid-turn (${busy.turns || 1}); restarting when it finishes` : `not answering (${busy.error ?? "no reply"}); waiting`}`);
        }
        still.push(a);
        continue;
      }
      const row = { pubkey: a.pubkey, name: a.name, waitedMs: now() - started, before: a.before };
      if (busy.state === "unsupported") {
        log(`${a.name}: its runner can't report turns (older build); not restarted. Run \`buzz-host restart ${a.name}\` when it is idle.`);
        rows.set(a.pubkey, { ...row, result: "unsupported" });
        continue;
      }
      try {
        // Stopped by hand while this waited for its turn: it stays stopped.
        const state = await services.status(a.pubkey).catch(() => "unknown");
        if (state === "inactive") {
          rows.set(a.pubkey, { ...row, result: "not-running", before: state });
          continue;
        }
        await services.restart(a.pubkey);
        rows.set(a.pubkey, { ...row, result: "restarted", after: await services.status(a.pubkey).catch(() => "unknown") });
        log(`restarted ${a.name}`);
      } catch (error) {
        rows.set(a.pubkey, { ...row, result: "failed", error: String(error.stderr || error.message || error).trim() });
        log(`${a.name}: restart failed: ${error.message}`);
      }
    }
    pending = still;
    onProgress({ pending: pending.map((a) => ({ pubkey: a.pubkey, name: a.name })), done: [...rows.values()] });
    if (!pending.length) break;
    if (now() - started >= maxWaitMs) {
      for (const a of pending) {
        rows.set(a.pubkey, { pubkey: a.pubkey, name: a.name, result: "timeout", waitedMs: now() - started, before: a.before });
        log(`${a.name}: still busy after ${Math.round(maxWaitMs / 60_000)} min; not restarted`);
      }
      break;
    }
    await sleep(pollMs);
  }
  return agents.map((a) => rows.get(a.pubkey));
}

/**
 * Restart one agent when it is idle, from buzz-host itself (a settings or
 * instructions save): `request(pubkey, name)` returns at once with "now"
 * (not running, or idle: restarted right away, awaited) or "when-idle" (a
 * turn is running: restarted in the background as soon as its turns end).
 * Requests for an agent already waiting share that one restart: it reads
 * runtime.env when it happens, so it applies every save made before it. A
 * save that comes while the restart itself runs gets one more.
 *
 * Unlike `restart --when-idle`, a save must take effect: a runner too old to
 * report turns is restarted at once, one that doesn't answer for
 * `unknownGraceMs` is restarted anyway, and so is one still busy after
 * `maxWaitMs`.
 */
export function createIdleRestarter({
  services,
  runDir,
  probe = (pubkey) => agentBusy(runDir, pubkey),
  pollMs = DEFAULT_POLL_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  unknownGraceMs = 2 * 60_000,
  now = Date.now,
  sleep = sleepFor,
  log = () => {},
}) {
  const pending = new Map(); // pubkey -> { again, done }

  async function busy(pubkey, since) {
    const r = await probe(pubkey).catch((error) => ({ state: "unknown", error: error.message }));
    if (r.state === "busy") return true;
    if (r.state === "unknown") return now() - since < unknownGraceMs;
    return false; // idle, stopped, unsupported
  }

  async function restart(pubkey, name) {
    try {
      await services.restart(pubkey);
    } catch (error) {
      log(`${name}: restart failed: ${error.message}`);
    }
  }

  async function waitThenRestart(pubkey, name, entry) {
    const started = now();
    while (now() - started < maxWaitMs && (await busy(pubkey, started))) await sleep(pollMs);
    for (;;) {
      entry.again = false;
      await restart(pubkey, name);
      log(`restarted ${name} after its turn`);
      if (!entry.again) break;
    }
  }

  async function request(pubkey, name = pubkey.slice(0, 8)) {
    const entry = pending.get(pubkey);
    if (entry) {
      entry.again = true;
      return "when-idle";
    }
    const state = await services.status(pubkey).catch(() => "unknown");
    if (!RUNNING.has(state) || !(await busy(pubkey, now()))) {
      await restart(pubkey, name);
      return "now";
    }
    log(`${name}: mid-turn; restarting when it finishes`);
    const next = { again: false };
    pending.set(pubkey, next);
    next.done = waitThenRestart(pubkey, name, next).finally(() => pending.delete(pubkey));
    return "when-idle";
  }

  return { request, pending: (pubkey) => pending.get(pubkey)?.done ?? null };
}
