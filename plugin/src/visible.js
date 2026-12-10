// Timers that rest while Buzz's window is hidden.

export const pageVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

/** Calls `listener` each time the window is hidden or shown. Returns a stop function. */
export function onVisibility(listener) {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

/**
 * Calls `task` every `ms` while the window is visible, and at once when it
 * comes back after missing a turn. Returns a stop function.
 */
export function whileVisible(task, ms, timers = globalThis) {
  let timer = null;
  let due = Date.now() + ms;
  const update = () => {
    if (!pageVisible()) {
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    } else {
      timer ??= timers.setTimeout(run, Math.max(0, due - Date.now()));
    }
  };
  const run = () => {
    timer = null;
    due = Date.now() + ms;
    update();
    task();
  };
  const stopWatching = onVisibility(update);
  update();
  return () => {
    stopWatching();
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };
}
