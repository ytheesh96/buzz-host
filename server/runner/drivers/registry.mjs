// Native runtime drivers that exist in this build. PR 3a ships none: the
// runtime drivers land in a follow-up PR. Until a runtime has an entry here a
// live agent must not be switched to the native harness, or it would start
// and fail every turn. Tests and the 3a acceptance flow opt into the mock
// driver explicitly with BUZZ_RUNNER_DRIVER=mock.
export const NATIVE_DRIVER_RUNTIMES = Object.freeze(new Set());

/** "mock" when the explicit mock-driver opt-in is set, else "". */
export function nativeDriverMode(env = process.env) {
  return String(env?.BUZZ_RUNNER_DRIVER ?? "").trim().toLowerCase() === "mock" ? "mock" : "";
}

export function hasNativeDriver(runtime, env = process.env) {
  return nativeDriverMode(env) === "mock" || NATIVE_DRIVER_RUNTIMES.has(String(runtime ?? ""));
}

/** Throw unless `runtime` can run under the native harness. */
export function assertNativeDriver(runtime, env = process.env, ErrorType = Error) {
  if (hasNativeDriver(runtime, env)) return;
  throw new ErrorType(
    `No native driver is available for runtime "${runtime || "unknown"}" yet; keep the "acp" harness ` +
      "(set BUZZ_RUNNER_DRIVER=mock to opt into the test mock driver).",
  );
}

/**
 * Guard for harness/settings writes: turning the native harness on, or
 * changing the runtime under it, needs a driver for the resulting runtime.
 * Leaving an already-native agent's runtime alone (e.g. a model change) is allowed.
 */
export function assertHarnessRunnable(next = {}, previous = {}, env = process.env, ErrorType = Error) {
  if (next.harness !== "native") return;
  if (previous.harness === "native" && previous.runtime === next.runtime) return;
  assertNativeDriver(next.runtime, env, ErrorType);
}
