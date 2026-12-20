// Rate limit on the turns a person other than the owner starts in a 1:1 DM.
//
// In a DM no mention is needed, and the agent-to-agent guards (agent-guard.mjs)
// only run for senders recognised as the owner's own agents. Another owner's
// agent with respondTo "anyone" looks like a person here, so two such agents
// could answer each other in a DM forever. This caps the admitted turns per
// (channel, sender) over sliding windows: by default 6 per 10 minutes and 30
// per hour. State is in memory per runner; a restart forgets it.

export const DM_RATE_WINDOWS = Object.freeze([
  Object.freeze({ ms: 10 * 60_000, max: 6 }),
  Object.freeze({ ms: 60 * 60_000, max: 30 }),
]);
const KEY_CAP = 512;

export function createDmRateLimiter({ windows = DM_RATE_WINDOWS, now = Date.now, keyCap = KEY_CAP } = {}) {
  const longest = Math.max(...windows.map((w) => w.ms));
  const turns = new Map(); // `${channel}:${sender}` -> admitted turn times, oldest first

  function recent(key, at) {
    const times = (turns.get(key) ?? []).filter((t) => at - t < longest);
    if (times.length) turns.set(key, times);
    else turns.delete(key);
    return times;
  }

  return {
    /**
     * `{ ok: true }`, or `{ ok: false, windowMs, until }` naming the window that is full and when
     * a turn is allowed again; `until` stays the same for every drop in that stretch, so a caller
     * can log once per window.
     */
    check(channelId, sender) {
      const at = now();
      const times = recent(`${channelId}:${String(sender).toLowerCase()}`, at);
      for (const w of windows) {
        const inWindow = times.filter((t) => at - t < w.ms);
        if (inWindow.length >= w.max) return { ok: false, windowMs: w.ms, max: w.max, until: inWindow[inWindow.length - w.max] + w.ms };
      }
      return { ok: true };
    },
    /** Counts one admitted turn. */
    admit(channelId, sender) {
      const key = `${channelId}:${String(sender).toLowerCase()}`;
      const times = recent(key, now());
      turns.delete(key);
      if (turns.size >= keyCap) turns.delete(turns.keys().next().value);
      turns.set(key, [...times, now()]);
    },
  };
}
