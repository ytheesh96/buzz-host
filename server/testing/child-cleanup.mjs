// Test-only helpers for tests that spawn buzz-host: a teardown that always
// finishes, in a safe order, even when one of its steps fails.
//
// node:test runs a test's `t.after` hooks in the order they were added and
// stops at the first one that throws. A test that adds "delete the temp HOME"
// before "kill buzz-host" deletes the HOME while buzz-host is still writing
// into it. The delete can then fail with ENOTEMPTY, the kill hook never runs,
// and the live child (and its stdout/stderr pipes) keep the test file running.
import { once } from "node:events";

/**
 * One `t.after` hook that runs the added steps last-added-first (like `defer`).
 * Every step runs even if an earlier one throws; the errors are thrown at the end.
 * Add the temp-dir delete first and the child kill after it, so the kill runs first.
 */
export function cleanup(t) {
  const steps = [];
  t.after(async () => {
    const errors = [];
    for (const step of steps.reverse()) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "test cleanup failed");
  });
  return (step) => steps.push(step);
}

/**
 * SIGKILL a child spawned with `detached: true` together with its process group
 * (so anything it started dies too), and wait for it to exit, up to `timeoutMs`.
 * Its stdio pipes are closed either way, so they can't keep the test running.
 */
export async function stopChild(child, { timeoutMs = 5_000 } = {}) {
  if (!child) return;
  const running = child.exitCode === null && child.signalCode === null;
  const exited = running ? once(child, "exit") : null;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // No such group (already gone, or not spawned detached): kill the child itself.
    if (running) child.kill("SIGKILL");
  }
  let timer;
  try {
    if (exited) {
      await Promise.race([
        exited,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`child ${child.pid} did not exit within ${timeoutMs} ms of SIGKILL`)), timeoutMs);
        }),
      ]);
    }
  } finally {
    clearTimeout(timer);
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
  }
}
