// Native runtime drivers that exist in this build, and the harness each
// runtime runs on by default. Claude (`drivers/claude/`), Hermes (incl.
// profiles) and Antigravity (`drivers/acp/`) run on the native harness. Codex,
// Pi and Goose have no native driver yet: they stay on the legacy "acp"
// harness (patched buzz-acp + acp-proxy), and an agent must never be switched
// to native for them, or it would start and fail every turn.
//
// The legacy harness for a runtime that has a native driver is a rollback
// path only (`buzz-host harness set <agent> acp` / `buzz-host harness
// rollback`), kept until the next release. See server/harness-migration.mjs.
// Tests opt into the mock driver explicitly with BUZZ_RUNNER_DRIVER=mock.
export const NATIVE_DRIVER_RUNTIMES = Object.freeze(new Set(["claude", "hermes", "antigravity"]));

/** The harness a runtime runs on when meta.json names none: native when it has a driver. */
export function defaultHarness(runtime) {
  return NATIVE_DRIVER_RUNTIMES.has(String(runtime ?? "")) ? "native" : "acp";
}

/** The legacy harness on a runtime that has a native driver: the rollback path, removed next release. */
export function isLegacyRollback(runtime, harness) {
  return harness === "acp" && NATIVE_DRIVER_RUNTIMES.has(String(runtime ?? ""));
}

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
