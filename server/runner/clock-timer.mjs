/** Longest single wait: a timer set across a sleep is at most this late. */
export const MAX_WAIT_MS = 30_000;

/**
 * Run `fn` once the clock says `dueAt`. A plain timer stands still while the
 * computer sleeps, so one set for an hour comes an hour of waking time later;
 * this one waits in short steps and looks at the clock after each.
 * Returns `{ clear }`.
 */
export function atClockTime(dueAt, fn, { clock = Date.now, setTimeout: set = setTimeout, maxWaitMs = MAX_WAIT_MS } = {}) {
  let timer = null;
  let cleared = false;
  const step = () => {
    timer = set(() => {
      if (cleared) return;
      if (clock() >= dueAt) fn(); else step();
    }, Math.min(Math.max(0, dueAt - clock()), maxWaitMs));
    timer?.unref?.();
  };
  step();
  return { clear() { cleared = true; clearTimeout(timer); } };
}
