// The runtimes a hosted agent can run on: Claude (`drivers/claude/`), Hermes
// (incl. profiles) and Antigravity (`drivers/acp/`).
// Tests opt into the mock driver explicitly with BUZZ_RUNNER_DRIVER=mock.
export const RUNTIME_TITLES = Object.freeze({ claude: "Claude Code", hermes: "Hermes", antigravity: "Antigravity" });
export const isSupportedRuntime = (runtime) => Object.hasOwn(RUNTIME_TITLES, String(runtime ?? ""));

/** Shown wherever someone names Codex: hosts ran it until 2026-12, and an app, a paired host or an agent saved back then still may. */
export const CODEX_UNSUPPORTED = "Codex isn't supported on hosts any more. Choose Claude Code, Hermes or Antigravity instead.";

/** Why `runtime` can't run here ("" when it can). */
export function runtimeProblem(runtime) {
  if (isSupportedRuntime(runtime)) return "";
  return runtime === "codex" ? CODEX_UNSUPPORTED : `Unknown runtime "${runtime || ""}"`;
}

/** "mock" when the explicit mock-driver opt-in is set, else "". */
export function nativeDriverMode(env = process.env) {
  return String(env?.BUZZ_RUNNER_DRIVER ?? "").trim().toLowerCase() === "mock" ? "mock" : "";
}
