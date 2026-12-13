// The runtimes a hosted agent can run on: Claude (`drivers/claude/`), Hermes
// (incl. profiles) and Antigravity (`drivers/acp/`), plus the owner's custom
// runtimes (`custom:<slug>`, any ACP CLI registered with `buzz-host runtimes
// add`; also `drivers/acp/`).
// Tests opt into the mock driver explicitly with BUZZ_RUNNER_DRIVER=mock.
import { customSlug, enabledCustomRuntimes, readDefinitions } from "./custom-runtimes.mjs";

export const RUNTIME_TITLES = Object.freeze({ claude: "Claude Code", hermes: "Hermes", antigravity: "Antigravity" });
export const BUILT_IN_RUNTIMES = Object.freeze(Object.keys(RUNTIME_TITLES));
export const isBuiltInRuntime = (runtime) => Object.hasOwn(RUNTIME_TITLES, String(runtime ?? ""));
export const isCustomRuntime = (runtime) => Boolean(customSlug(runtime));

/** A built-in runtime, or a custom one the owner has defined and enabled here. */
export function isSupportedRuntime(runtime, env = process.env) {
  if (isBuiltInRuntime(runtime)) return true;
  const slug = customSlug(runtime);
  return Boolean(slug && readDefinitions(env).runtimes[slug]?.enabled);
}

/** Every runtime this host offers its owner, in order: `{id, title, custom?}`. Guests and sandboxed agents get only BUILT_IN_RUNTIMES. */
export function runtimeList(env = process.env) {
  return [
    ...BUILT_IN_RUNTIMES.map((id) => ({ id, title: RUNTIME_TITLES[id] })),
    ...enabledCustomRuntimes(env).map((rt) => ({ id: rt.id, title: rt.title, custom: true, ...(rt.icon ? { icon: rt.icon } : {}) })),
  ];
}

/** The title of any runtime id ("" for one this host doesn't know). */
export function runtimeListTitle(runtime, env = process.env) {
  if (isBuiltInRuntime(runtime)) return RUNTIME_TITLES[runtime];
  const slug = customSlug(runtime);
  return slug ? readDefinitions(env).runtimes[slug]?.title || slug : "";
}

/** Shown wherever someone names Codex: hosts ran it until 2026-12, and an app, a paired host or an agent saved back then still may. */
export const CODEX_UNSUPPORTED = "Codex isn't supported on hosts any more. Choose Claude Code, Hermes or Antigravity instead.";

/** Why `runtime` can't run here ("" when it can). */
export function runtimeProblem(runtime, env = process.env) {
  if (isSupportedRuntime(runtime, env)) return "";
  const slug = customSlug(runtime);
  if (slug) {
    const defs = readDefinitions(env);
    if (defs.runtimes[slug]) return `${defs.runtimes[slug].title} (custom:${slug}) is disabled on this host (\`buzz-host runtimes enable ${slug}\`)`;
    return `There is no custom runtime "${slug}" on this host (\`buzz-host runtimes list\`)`;
  }
  return runtime === "codex" ? CODEX_UNSUPPORTED : `Unknown runtime "${runtime || ""}"`;
}

/** "mock" when the explicit mock-driver opt-in is set, else "". */
export function nativeDriverMode(env = process.env) {
  return String(env?.BUZZ_RUNNER_DRIVER ?? "").trim().toLowerCase() === "mock" ? "mock" : "";
}
