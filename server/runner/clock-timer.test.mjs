// TMPDIR=/tmp node --test server/runner/clock-timer.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { atClockTime, MAX_WAIT_MS } from "./clock-timer.mjs";
import { SessionPool } from "./session/pool.mjs";

const HOUR = 3_600_000;

/** A clock and timers that stand still while the computer sleeps. */
function laptop() {
  let now = 1.8e12;
  let awake = 0;
  let timers = [];
  return {
    clock: () => now,
    setTimeout: (fn, ms) => { const timer = { fn, at: awake + ms }; timers.push(timer); return timer; },
    run(ms) {
      const end = awake + ms;
      for (;;) {
        const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((timer) => timer !== next);
        now += next.at - awake;
        awake = next.at;
        next.fn();
      }
      now += end - awake;
      awake = end;
    },
    sleep(ms) { now += ms; },
  };
}

test("a timer due while the computer slept runs within half a minute of waking up, once", () => {
  const pc = laptop();
  const at = [];
  const due = pc.clock() + HOUR;
  atClockTime(due, () => at.push(pc.clock()), pc);
  pc.run(10 * 60_000);
  pc.sleep(8 * HOUR);
  const woke = pc.clock();
  pc.run(2 * HOUR);
  assert.equal(at.length, 1);
  assert.ok(at[0] - woke <= MAX_WAIT_MS, `${at[0] - woke} ms after waking up`);

  const awake = [];
  const next = pc.clock() + HOUR;
  atClockTime(next, () => awake.push(pc.clock()), pc);
  atClockTime(next, () => awake.push("cleared"), pc).clear();
  pc.run(2 * HOUR);
  assert.deepEqual(awake, [next], "never early, and on time while awake");
});

test("the pool's Claude timers use the clock", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1.8e12;
  const pool = new SessionPool({ clock: () => now });
  let ran = 0;
  pool.setTimer(HOUR, () => { ran++; });
  t.mock.timers.tick(60_000);
  assert.equal(ran, 0);
  now += 8 * HOUR;
  t.mock.timers.tick(MAX_WAIT_MS);
  assert.equal(ran, 1);
});
