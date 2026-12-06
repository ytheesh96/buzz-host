// Runtime schedulers (issues #1, #2): the owner-only "allow this agent's own
// runtime scheduler" switch and today's blocked attempts, for both Settings UIs.
import { Switch } from "./recovery.js";

export const SCHEDULERS_TITLE = "Allow runtime schedulers";
export const SCHEDULERS_WARNING =
  "Off by default. When on, this agent may use its runtime's own scheduler (Claude CronCreate/ScheduleWakeup, Antigravity schedule, Hermes cronjob). Those schedules are invisible in Buzz and die with the runtime process; Attention is the visible alternative. Saving restarts the agent.";

/** Whether the switch is offered: never to guests, and only for host agents (sandboxed agents always block). */
export function schedulersOffered(draft, serverInfo) {
  return serverInfo?.role !== "guest" && (draft?.runner || "host") === "host";
}

/** `settings.get`'s `schedulerDenials` as one line ("" when nothing was blocked today). */
export function formatDenials(summary) {
  const tools = Object.entries(summary?.tools ?? {}).filter(([, slot]) => Number(slot?.count) > 0);
  if (!tools.length) return "";
  return `Blocked today: ${tools.map(([tool, slot]) => `${tool} ×${slot.count}`).join(", ")}.`;
}

const subtitleOf = (draft, denials) => [SCHEDULERS_WARNING, formatDenials(denials)].filter(Boolean).join(" ");

/** Buzz agentUi rows. `draft.allowRuntimeSchedulers`; `onChange(boolean)`. */
export function RuntimeSchedulerRows({ React, ui, draft, onChange, disabled, serverInfo, denials }) {
  const h = React.createElement;
  if (!schedulersOffered(draft, serverInfo)) return formatDenials(denials) ? h(ui.PreferenceRow, { title: "Runtime schedulers", subtitle: formatDenials(denials) }) : null;
  return h(ui.PreferenceRow, {
    title: SCHEDULERS_TITLE,
    subtitle: subtitleOf(draft, denials),
    trailing: h(Switch, { h, on: draft.allowRuntimeSchedulers === true, label: SCHEDULERS_TITLE, disabled, onToggle: (on) => onChange(on) }),
  });
}

/** The same row with this plugin's own controls (a Buzz without agentUi). */
export function OwnRuntimeSchedulerRows({ uiKit, draft, onChange, disabled, serverInfo, denials }) {
  const { h, Row } = uiKit;
  if (!schedulersOffered(draft, serverInfo)) return formatDenials(denials) ? h(Row, { label: "Runtime schedulers", hint: formatDenials(denials) }) : null;
  return h(
    Row,
    { label: SCHEDULERS_TITLE, hint: subtitleOf(draft, denials) },
    h("input", { type: "checkbox", checked: draft.allowRuntimeSchedulers === true, disabled, "aria-label": SCHEDULERS_TITLE, onChange: (e) => onChange(e.target.checked) }),
  );
}
