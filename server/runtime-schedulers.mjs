// Runtime-scheduler policy (issues #1, #2). Buzz-hosted agents default-deny
// their runtime's own scheduler (Claude CronCreate/ScheduleWakeup, Antigravity
// `schedule`, Hermes `cronjob`) so delayed work goes through Buzz Attention,
// which the owner can see. An owner can opt one host agent out with the
// per-agent `allowRuntimeSchedulers` setting (meta.json, default false); every
// guard reads it through BUZZ_HOST_ALLOW_RUNTIME_SCHEDULERS (runner, acp-proxy,
// the Antigravity hook) or meta.json (the Hermes gateway plugin).

/** The env line in runtime.env: "1" when the owner allowed runtime schedulers. */
export const ALLOW_RUNTIME_SCHEDULERS_ENV = "BUZZ_HOST_ALLOW_RUNTIME_SCHEDULERS";

/** Runtime-native scheduler tools the guards block (by runtime). */
export const RUNTIME_SCHEDULER_TOOLS = Object.freeze({
  claude: Object.freeze(["CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger"]),
  antigravity: Object.freeze(["schedule"]),
  hermes: Object.freeze(["cronjob", "cronjob_manage", "schedule_cronjob", "list_cronjobs", "remove_cronjob"]),
});
const ALL_TOOLS = new Set(Object.values(RUNTIME_SCHEDULER_TOOLS).flat());

/** Every guard's block message contains this; the runner spots a denial by it. */
export const DENIAL_MARKER = "is disabled for Buzz agents";

/** Prompt line for an agent whose owner allowed runtime schedulers (replaces the "never use" line). */
export const RUNTIME_SCHEDULERS_ALLOWED_NOTE =
  "Your owner has allowed your runtime's own scheduler for this agent, but prefer Buzz Attention (`interest_set` + `watch_add`) for delayed checks and recurring work: runtime schedules are invisible in Buzz and die with the runtime process.";

/** Same, for an agent whose owner has Attention off. */
export const RUNTIME_SCHEDULERS_ALLOWED_OFF_NOTE =
  "Your owner has allowed your runtime's own scheduler for this agent, and Attention is off. Tell your owner whenever you schedule something: runtime schedules are invisible in Buzz and die with the runtime process.";

/** The scheduler line for a prompt: the allowed note when the owner opted in, else `denyLine`. */
export function schedulerPolicyLine({ allowed = false, attentionEnabled = true, denyLine = "" } = {}) {
  if (!allowed) return denyLine;
  return attentionEnabled ? RUNTIME_SCHEDULERS_ALLOWED_NOTE : RUNTIME_SCHEDULERS_ALLOWED_OFF_NOTE;
}

/** Stored value: only `true` allows (absent, false or anything else is the default deny). */
export function storedAllowRuntimeSchedulers(value) {
  return value === true;
}

/** A settings input: `undefined`/`null` keeps `previous`; anything but a boolean is refused. */
export function normalizeAllowRuntimeSchedulers(value, previous = false) {
  if (value === undefined || value === null) return storedAllowRuntimeSchedulers(previous);
  if (typeof value !== "boolean") throw new Error("allowRuntimeSchedulers must be true or false");
  return value;
}

/** runtime.env lines: present only when allowed (an absent line is the default deny). */
export function allowRuntimeSchedulersEnv(value) {
  return storedAllowRuntimeSchedulers(value) ? { [ALLOW_RUNTIME_SCHEDULERS_ENV]: "1" } : {};
}

/** Whether `env` carries the owner's opt-in. */
export function runtimeSchedulersAllowed(env = process.env) {
  return String(env?.[ALLOW_RUNTIME_SCHEDULERS_ENV] ?? "") === "1";
}

/**
 * The scheduler tool a tool event names, or "". Only `runtime`'s own scheduler
 * tools count (any runtime's when it is unknown). Claude events carry the exact
 * `name`; ACP events only a `title`, which for agy and Hermes is the tool name
 * itself or "<tool>: …" (a shell command titled `schedule.sh` is not one). A
 * guard's block message ("Runtime scheduling (schedule) is disabled for Buzz
 * agents …") counts only on a *failed* tool call, so a command that merely
 * prints that text (grep, cat of the guard's source) is not a denial.
 */
export function schedulerToolOf(event = {}, runtime = "") {
  const tools = new Set(RUNTIME_SCHEDULER_TOOLS[runtime] ?? ALL_TOOLS);
  if (typeof event?.name === "string" && tools.has(event.name)) return event.name;
  const title = typeof event?.title === "string" ? event.title.trim() : "";
  const first = title.match(/^([A-Za-z_]+)(?::|$)/)?.[1] ?? "";
  if (first && tools.has(first)) return first;
  const text = typeof event?.text === "string" ? event.text : "";
  if (event?.status === "failed" && text.includes(DENIAL_MARKER)) {
    const named = text.match(/\(([A-Za-z_]+)\)\s+is disabled for Buzz agents/)?.[1] ?? "";
    return tools.has(named) ? named : "";
  }
  return "";
}
