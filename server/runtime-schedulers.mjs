// Runtime-scheduler policy (issues #1, #2; owner decision 2026-12-12).
//
// Claude's own CronCreate, CronDelete, CronList and ScheduleWakeup are always
// allowed for hosted agents: the runner mirrors them into Buzz, so the owner
// sees them as waiting items (server/runner/runtime-timers.mjs). What stays
// blocked is what Buzz can't see: Claude's RemoteTrigger (claude.ai cloud
// tasks), Antigravity's `schedule` and Hermes's cron jobs. There is no
// per-agent switch; an old saved `allowRuntimeSchedulers` is ignored.

/** Runtime-native scheduler tools the guards still block (by runtime). */
export const RUNTIME_SCHEDULER_TOOLS = Object.freeze({
  claude: Object.freeze(["RemoteTrigger"]),
  antigravity: Object.freeze(["schedule"]),
  hermes: Object.freeze(["cronjob", "cronjob_manage", "schedule_cronjob", "list_cronjobs", "remove_cronjob"]),
});
const ALL_TOOLS = new Set(Object.values(RUNTIME_SCHEDULER_TOOLS).flat());

/** Claude's timer tools the runner mirrors into Buzz (never blocked). */
export const CLAUDE_TIMER_TOOLS = Object.freeze(["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"]);

/** Every guard's block message contains this; the runner spots a denial by it. */
export const DENIAL_MARKER = "is disabled for Buzz agents";

/** The Claude prompt line (Attention on): its own timers are fine and visible. */
export const CLAUDE_TIMERS_NOTE =
  "You may use CronCreate and ScheduleWakeup: your owner sees them in Buzz as waiting items, and when one fires its turn runs in the chat that set it (your final text is posted there unless you end with [no-reply]). Use Buzz Attention (`interest_set` + `watch_add`) for waits that should wake you in another channel or outlive a day. RemoteTrigger is blocked.";

/** The Claude prompt line when the owner has Attention off. */
export const CLAUDE_TIMERS_OFF_NOTE =
  "Attention is off. You may still use CronCreate and ScheduleWakeup for timed follow-ups in this chat: your owner sees them in Buzz as waiting items, and a fired timer's turn runs in the chat that set it. Tell your owner when you need a longer or cross-channel wait. RemoteTrigger is blocked.";

/**
 * The scheduler line for a prompt: Claude's (its own timers are allowed),
 * else `denyLine` (Hermes and Antigravity keep the block).
 */
export function schedulerPolicyLine({ runtime = "", attentionEnabled = true, denyLine = "" } = {}) {
  if (runtime === "claude") return attentionEnabled ? CLAUDE_TIMERS_NOTE : CLAUDE_TIMERS_OFF_NOTE;
  return denyLine;
}

/**
 * The scheduler tool a tool event names, or "". Only `runtime`'s own blocked
 * scheduler tools count (any runtime's when it is unknown). Claude events carry the exact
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
