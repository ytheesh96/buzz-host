// Claude Code `stream-json` protocol: pure helpers (framing, message
// builders, event mapping, usage, usage-limit detection). No process or Buzz
// knowledge lives here; `session.mjs` owns the state machine.
//
// Shapes verified against `claude` 2.1.332 (2026-11-29):
//   - stdin lines: {type:"user", uuid, message:{role,content}, parent_tool_use_id:null, session_id:""}
//     and {type:"control_request", request_id, request:{subtype,…}}
//   - control answers: {type:"control_response", response:{subtype, request_id, response|error}}
//     (`request_id` is nested inside `response`)
//   - turn edges: {type:"system", subtype:"session_state_changed", state:"running"|"idle"}
//   - every user message gets its own `result`; `total_cost_usd` is cumulative for the process
//   - interrupt: result {is_error:true, subtype:"error_during_execution", terminal_reason:"aborted_tools"|"aborted_streaming"}
//   - quota: {type:"rate_limit_event", rate_limit_info:{status, resetsAt, rateLimitType, unifiedWindows}}
import os from "node:os";

/** Keep this much of the child's stderr for failure messages. */
export const STDERR_LIMIT = 8 * 1024;
/** Claude's own schedulers: Buzz Attention is the only scheduler (acp-proxy quirk 16). RemoteTrigger manages claude.ai cloud scheduled agents. */
export const CRON_GUARD_TOOLS = Object.freeze(["CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger"]);
/** `_acp_turn_done.errorCode` for a turn stopped by a usage/rate limit. */
export const LIMIT_ERROR_CODE = -32001;
/** `_acp_turn_done.errorCode` for a turn stopped by a sign-in/auth failure. */
export const AUTH_ERROR_CODE = -32002;
/** Tool results longer than this are cut before they reach activity frames (never before the model). */
export const TOOL_PREVIEW_LIMIT = 2 * 1024;

/** Buffers stdout chunks into newline-delimited JSON messages; non-JSON lines are dropped. */
export class LineFramer {
  constructor(onMessage, { onJunk = () => {}, maxLineBytes = 64 * 1024 * 1024 } = {}) {
    this.onMessage = onMessage;
    this.onJunk = onJunk;
    this.maxLineBytes = maxLineBytes;
    this.buffer = "";
  }

  push(chunk) {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.line(line);
      newline = this.buffer.indexOf("\n");
    }
    // A line that never ends must not grow without bound.
    if (this.buffer.length > this.maxLineBytes) {
      this.onJunk(`${this.buffer.slice(0, 120)}…`);
      this.buffer = "";
    }
  }

  flush() {
    const rest = this.buffer;
    this.buffer = "";
    if (rest.trim()) this.line(rest);
  }

  line(raw) {
    const line = raw.trim();
    if (!line) return;
    let message;
    try { message = JSON.parse(line); } catch { this.onJunk(line.slice(0, 200)); return; }
    if (message && typeof message === "object" && !Array.isArray(message)) this.onMessage(message);
    else this.onJunk(line.slice(0, 200));
  }
}

export function userMessage(text, uuid) {
  return { type: "user", uuid, message: { role: "user", content: String(text ?? "") }, parent_tool_use_id: null, session_id: "" };
}

export function controlRequest(requestId, request) {
  return { type: "control_request", request_id: requestId, request };
}

/**
 * Answer a request the CLI makes of its host. Permissions are bypassed, but a
 * `can_use_tool` (or any other) request left unanswered stalls the turn
 * forever, so every request gets an answer.
 */
export function answerHostRequest(message) {
  const requestId = message?.request_id;
  const request = message?.request ?? {};
  const success = (response) => ({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
  switch (request.subtype) {
    case "can_use_tool":
      return success({ behavior: "allow", updatedInput: request.input ?? {} });
    case "hook_callback":
      return success({});
    default:
      return { type: "control_response", response: { subtype: "error", request_id: requestId, error: `buzz-host does not handle ${String(request.subtype ?? "unknown")} requests` } };
  }
}

const TOOL_KINDS = new Map([
  ["Read", "read"], ["NotebookRead", "read"],
  ["Write", "edit"], ["Edit", "edit"], ["MultiEdit", "edit"], ["NotebookEdit", "edit"],
  ["Bash", "execute"], ["BashOutput", "execute"], ["KillShell", "execute"], ["KillBash", "execute"],
  ["Grep", "search"], ["Glob", "search"], ["LS", "search"], ["ToolSearch", "search"],
  ["WebFetch", "fetch"], ["WebSearch", "fetch"],
  ["Task", "think"], ["Agent", "think"], ["TodoWrite", "think"],
]);

export function toolKind(name) {
  return TOOL_KINDS.get(String(name ?? "")) ?? "other";
}

function firstLine(value, max = 80) {
  const line = String(value ?? "").split("\n").find((part) => part.trim()) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A short activity label: `Bash: git status`, `Read: server/x.mjs`, `buzz mem_get`. */
export function toolTitle(name, input = {}) {
  const raw = String(name ?? "tool");
  const parts = raw.split("__");
  const base = parts.length >= 3 && parts[0] === "mcp" ? `${parts[1]} ${parts.slice(2).join("__")}` : raw;
  const target = input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? input?.url ?? input?.query ?? input?.description;
  return target ? `${base}: ${firstLine(target)}` : base;
}

function resultPreview(content) {
  let text;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) text = content.map((part) => (typeof part?.text === "string" ? part.text : part?.type ? `[${part.type}]` : "")).join("\n");
  else text = content == null ? "" : JSON.stringify(content);
  return text.length > TOOL_PREVIEW_LIMIT ? `${text.slice(0, TOOL_PREVIEW_LIMIT)}…[${text.length - TOOL_PREVIEW_LIMIT} more chars]` : text;
}

/**
 * The runner `TurnEvent`s carried by one stream-json message. `assistant`
 * blocks become message/thought/tool_start; `user` tool results become
 * tool_result. Sub-agent traffic (`parent_tool_use_id` set) is skipped:
 * only the main conversation is the turn's activity.
 */
export function turnEventsOf(message) {
  if (!message || message.parent_tool_use_id) return [];
  const content = message.message?.content;
  if (message.type === "assistant" && Array.isArray(content)) {
    const events = [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string" && block.text) events.push({ type: "message", text: block.text });
      else if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking) events.push({ type: "thought", text: block.thinking });
      else if (block?.type === "tool_use" && typeof block.name === "string") {
        events.push({ type: "tool_start", id: String(block.id ?? ""), name: block.name, title: toolTitle(block.name, block.input), kind: toolKind(block.name), status: "in_progress", input: block.input });
      }
    }
    return events;
  }
  if (message.type === "user" && !message.isReplay && Array.isArray(content)) {
    return content.filter((block) => block?.type === "tool_result").map((block) => ({
      type: "tool_result",
      id: String(block.tool_use_id ?? ""),
      tool_use_id: String(block.tool_use_id ?? ""),
      is_error: block.is_error === true,
      preview: resultPreview(block.content),
    }));
  }
  return [];
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Per-result token usage. `result.usage` is that turn's own; input counts
 * include cache reads and writes (what the model actually read).
 */
export function usageOfResult(result) {
  const usage = result?.usage;
  if (!usage || typeof usage !== "object") return null;
  const fresh = count(usage.input_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const output = count(usage.output_tokens);
  const input = fresh + cacheRead + cacheWrite;
  // `usage: {}` (a resume-miss or crash result) carries no tokens: no usage, not a zero row.
  if (input + output === 0) return null;
  return { inputTokens: input, outputTokens: output, totalTokens: input + output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
}

/** Sum two per-turn usage objects (several results can settle together). */
export function addUsage(a, b) {
  if (!a) return b ? { ...b } : null;
  if (!b) return { ...a };
  const out = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const left = a[key];
    const right = b[key];
    out[key] = left == null ? right : right == null ? left : left + right;
  }
  return out;
}

/** Broad: only for text Claude itself marked as an error (`result.is_error`). */
const LIMIT_TEXT = /usage[-_ ]?limit|rate[-_ ]?limit|5-hour limit|five[- ]hour limit|weekly limit|session limit|opus limit|hit your limit|limit reached|too many requests|\b429\b|plan limit|credits? (are )?required|out of (extra )?usage/i;
const RATE_TEXT = /rate[-_ ]?limit|too many requests|\b429\b|overloaded/i;
const AUTH_TEXT = /authentication_error|authentication_failed|failed to authenticate|invalid api key|invalid x-api-key|please run \/login|claude auth login|not logged in|oauth token (has )?(expired|been revoked)|login (has )?(expired|reached its time limit)|\b401\b/i;
/**
 * Strict: the whole of a nominally successful reply is one of Claude's own
 * quota refusals. Ordinary assistant text that discusses HTTP 429, rate
 * limits or usage limits must never turn a good turn into a failed one.
 */
const LIMIT_REFUSAL = /^(?:Claude AI usage limit reached\|\s*\d{9,13}\b|You(?:'|\u2019)ve hit your (?:\d+-hour |five-hour |weekly |session |opus |sonnet )?limit\b|Out of (?:extra )?usage\b)/i;
const WINDOW_TYPES = new Set(["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "overage"]);

function epochToIso(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return "";
  const ms = value > 1e12 ? value : value * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

/** The rejected window in a `rate_limit_event`'s info, if any. */
export function rejectedWindow(info) {
  if (!info || typeof info !== "object") return null;
  // Over the plan window but running on extra usage (overage): the turn goes on, so it is no limit.
  if (info.isUsingOverage === true) return null;
  if (info.status === "rejected") {
    return { window: WINDOW_TYPES.has(info.rateLimitType) ? info.rateLimitType : (info.rateLimitType ? String(info.rateLimitType) : null), resetsAt: info.resetsAt, utilization: info.utilization, ...(creditsOut(info) ? { credits: true } : {}) };
  }
  for (const [name, window] of Object.entries(info.unifiedWindows ?? {})) {
    if (window?.status === "rejected") return { window: name, resetsAt: window.resetsAt, utilization: window.utilization };
  }
  return null;
}

/**
 * True when the account is out of credits: `credits_required`, or out of
 * credits with no plan window reset to wait for (a rejected window that does
 * reset is a window limit, even with overage off for lack of credits).
 */
function creditsOut(info) {
  return info?.errorCode === "credits_required" || (info?.overageDisabledReason === "out_of_credits" && info?.resetsAt == null);
}

/**
 * Structured usage/quota-limit metadata for a failed turn, or null. Sources,
 * strongest first: a rejected `rate_limit_event` seen during the turn, the
 * result's `api_error_status` 429, then the error text Claude surfaced.
 * Shape (consumed by limit auto-resume): {errorKind:"usage_limit"|"rate_limit",
 * window, resetsAt (ISO or ""), resetsAtEpoch (seconds or null), resetsAtText, message}.
 */
export function detectLimit({ text = "", rateLimitInfo = null, apiErrorStatus = null } = {}) {
  const message = String(text ?? "");
  const rejected = rejectedWindow(rateLimitInfo);
  const textHit = LIMIT_TEXT.test(message);
  if (!rejected && !textHit && Number(apiErrorStatus) !== 429) return null;
  let window = rejected?.window ?? null;
  if (!window) {
    if (/5-hour|five[- ]hour|session limit/i.test(message)) window = "five_hour";
    else if (/opus limit/i.test(message)) window = "seven_day_opus";
    else if (/weekly|7-day|seven[- ]day/i.test(message)) window = "seven_day";
  }
  let resetsAtEpoch = null;
  if (rejected?.resetsAt != null && Number.isFinite(Number(rejected.resetsAt))) resetsAtEpoch = Number(rejected.resetsAt);
  else {
    // "Claude AI usage limit reached|1796025000" (the CLI's machine-readable form)
    const piped = message.match(/\|\s*(\d{9,13})\b/);
    if (piped) resetsAtEpoch = Number(piped[1]) > 1e12 ? Math.floor(Number(piped[1]) / 1000) : Number(piped[1]);
  }
  const textual = message.match(/\bresets?\s+(?:at\s+|on\s+|in\s+)?([^.\n|]+?)(?:\s*$|[.\n|])/i);
  const kind = window || /usage|weekly|hit your limit|plan limit|credit|out of (extra )?usage/i.test(message)
    ? "usage_limit"
    : (RATE_TEXT.test(message) || Number(apiErrorStatus) === 429 ? "rate_limit" : "usage_limit");
  const credits = rejected?.credits === true || /credits? (?:are )?required|out of credits/i.test(message);
  return {
    errorKind: kind,
    window,
    ...(credits ? { credits: true } : {}),
    resetsAt: resetsAtEpoch != null ? epochToIso(resetsAtEpoch) : "",
    resetsAtEpoch,
    resetsAtText: textual ? textual[1].trim() : "",
    ...(rejected?.utilization != null ? { utilization: rejected.utilization } : {}),
    message: message.slice(0, 500),
  };
}

/** True when a successful turn's whole reply is a single Claude quota refusal (see LIMIT_REFUSAL). */
export function isLimitRefusal(text) {
  const reply = String(text ?? "").trim();
  if (!reply || reply.length > 500 || /\n\s*\n/.test(reply)) return false;
  return LIMIT_REFUSAL.test(reply);
}

/** A sign-in/auth failure's text, or false. */
export function isAuthFailure(text) {
  return AUTH_TEXT.test(String(text ?? ""));
}

/**
 * What the owner sees for a turn Claude couldn't run because it isn't signed
 * in: where, and what to run. Claude's own words follow for the details.
 */
export function authFailureMessage(detail, host = os.hostname()) {
  const said = String(detail ?? "").trim().replace(/\s+/g, " ").slice(0, 400);
  return `Claude isn't signed in on ${host}: run \`claude auth login\` there, then try again. That login expires; for one that lasts about a year, run \`claude setup-token\` and store its token with \`buzz-host claude-token set\`.${said ? ` Claude said: ${said}` : ""}`;
}

/** `max` runs as `xhigh` in a stream-json session (Buzz 1.0 `runtime.ts`). */
export function normalizeEffort(level) {
  const value = String(level ?? "").trim().toLowerCase();
  if (!value || value === "default") return "";
  return value === "max" ? "xhigh" : value;
}

/** "", "default" → the session's own model; anything else is passed through. */
export function normalizeModel(model) {
  const value = String(model ?? "").trim();
  return value === "default" ? "" : value;
}

/**
 * Catalog entries from `initialize.response.models[]`. Aliases keep their
 * resolution visible ("Default (Opus 5.5)") so nothing silently picks the
 * expensive default: the `best`/`default` → Opus trap.
 */
export function catalogModels(models = []) {
  const seen = new Set();
  const out = [];
  for (const model of Array.isArray(models) ? models : []) {
    if (typeof model?.value !== "string" || !model.value || seen.has(model.value)) continue;
    seen.add(model.value);
    const display = String(model.displayName ?? model.value);
    const resolvedName = String(model.description ?? "").split("·")[0].trim();
    const label = model.value === "default" && resolvedName && !display.includes(resolvedName)
      ? `Default (${resolvedName})`
      : display;
    const efforts = model.supportsEffort === false ? [] : [...new Set((model.supportedEffortLevels ?? []).filter((level) => level !== "max"))];
    out.push({ id: model.value, label, resolvedModel: model.resolvedModel ?? "", efforts });
  }
  return out;
}
