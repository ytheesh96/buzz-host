// One ACP session (= one scope's conversation) inside a target's adapter
// process: `session/new` | `session/load` | `session/resume`,
// `session/prompt`, `session/cancel`, `session/set_config_option` (and the
// unstable `session/set_model` Hermes uses), `configOptions` +
// `availableCommands` tracking, `session/update` → TurnEvents, the reply
// text after the last tool call, usage, and the clean turn outcome
// (usage limits and sign-in failures included). Ports acp-proxy's per-sid
// bookkeeping (option cache K9, commands, turn text) with no sid aliasing:
// the runner owns every session, so ids stay the adapter's own.
import { AUTH_ERROR_CODE, LIMIT_ERROR_CODE } from "../claude/protocol.mjs";
import { AcpError, EXIT_ERROR_CODE, errorText } from "./process.mjs";
import { DENIAL_MARKER } from "../../../runtime-schedulers.mjs";

export const MODEL_KEYS = Object.freeze(new Set(["model"]));
export const EFFORT_KEYS = Object.freeze(new Set(["thought_level", "effort", "reasoning_effort", "reasoning", "thinking"]));
export const COMPACT_COMMANDS = Object.freeze(["compact", "compress"]);
export const COMPACT_TIMEOUT_MS = 900_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 1_500_000;
export const DEFAULT_HARD_TIMEOUT_MS = 7_200_000;
/** After `session/cancel`, a turn the adapter never answers settles on its own. */
export const DEFAULT_CANCEL_GRACE_MS = 10_000;
export const SESSION_TIMEOUT_MS = 120_000;
export const CONFIG_TIMEOUT_MS = 30_000;

export { LIMIT_ERROR_CODE, AUTH_ERROR_CODE };

// ---------- option helpers (acp-proxy option_by / choices) ----------

export function optionBy(options, keys) {
  return (options ?? []).find((option) => keys.has(option?.category) || keys.has(option?.id) || keys.has(option?.configId)) ?? null;
}

export function optionId(option) {
  return option?.id ?? option?.configId ?? "";
}

/** `[value, name]` pairs of an option, flattening grouped options. */
export function choices(option) {
  const out = [];
  for (const value of option?.options ?? []) {
    if (value && typeof value === "object" && "value" in value) out.push([String(value.value), String(value.name ?? value.value)]);
    else if (value && Array.isArray(value.options)) {
      for (const inner of value.options) if (inner && "value" in inner) out.push([String(inner.value), String(inner.name ?? inner.value)]);
    }
  }
  return out;
}

// ---------- usage limits (Antigravity + Hermes) ----------

// The Go harness's rendering of a Google API error (agy), and agy 1.5's "STATUS (code NNN): message".
const API_ERROR = /Error (\d{3}), Message: (.+?), Status: ([A-Z_]+)/s;
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
const QUOTA_EXHAUSTED = /\breason:QUOTA_EXHAUSTED\b/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp:([^\s\]]+)/;
const RESET_DELAY = /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]]|$)/;
const RETRY_DELAY = /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]]|$)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_UNIT_MS = { ns: 1e-6, us: 1e-3, µs: 1e-3, μs: 1e-3, ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
/** Google's longest window is a week: a reset further off (or past) is not a reset time. */
const MAX_RESET_AHEAD_MS = 8 * 24 * 3_600_000;
/** Broad: only for text the adapter marked as an error (a JSON-RPC error). */
const LIMIT_TEXT = /usage[-_ ]?limit|rate[-_ ]?limit|quota (?:exceeded|exhausted)|insufficient_quota|RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|too many requests|\b429\b|limit reached|credits? (?:are )?required|out of (?:extra )?usage/i;
const RATE_TEXT = /rate[-_ ]?limit|too many requests|retryDelay/i;
/** Hermes reports a failed provider call as its whole reply ("API call failed after 3 retries: HTTP 429: …"). */
const HERMES_FAILURE = /^\W*(?:API (?:call |request )?(?:failed|error)|Error(?: code)?:?|HTTP \d{3}|Request failed|Provider error)\b[^\n]{0,400}?\b(?:HTTP 429|Error code: 429|status(?: code)?:? 429|rate[- ]?limit(?:ed)?|usage limit|quota (?:exceeded|exhausted)|insufficient_quota|RESOURCE_EXHAUSTED)/i;
const AUTH_TEXT = /not signed in|not logged in|please (?:sign|log) ?in|authenticat(?:e|ion) (?:required|failed)|invalid api key|unauthorized|\b401\b|no (?:inference )?provider (?:is )?configured/i;

function resetAtFrom(text, now) {
  const within = (at) => Number.isFinite(at) && at > now && at <= now + MAX_RESET_AHEAD_MS;
  const stamp = RESET_TIMESTAMP.exec(text)?.[1];
  const at = stamp && /^\d{4}-\d{2}-\d{2}T/.test(stamp) ? Date.parse(stamp) : Number.NaN;
  if (within(at)) return at;
  const delay = RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1];
  if (!delay) return null;
  let ms = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) ms += Number(amount) * (GO_UNIT_MS[unit] ?? 0);
  const after = Math.round(now + ms);
  return within(after) ? after : null;
}

function limitOf(text, now, kind = "usage_limit") {
  const message = String(text ?? "");
  const resetMs = resetAtFrom(message, now);
  return {
    errorKind: kind,
    window: null,
    resetsAt: resetMs != null ? new Date(resetMs).toISOString() : "",
    resetsAtEpoch: resetMs != null ? Math.floor(resetMs / 1000) : null,
    resetsAtText: "",
    message: message.slice(0, 500),
  };
}

/** True when a harness line (agy stderr, an error step's text) reports an exhausted quota. */
export function isQuotaLine(line) {
  const text = String(line ?? "");
  const api = API_ERROR.exec(text);
  const status = STATUS_ERROR.exec(text);
  return QUOTA_EXHAUSTED.test(text)
    || api?.[1] === "429" || api?.[3] === "RESOURCE_EXHAUSTED"
    || status?.[2] === "429" || status?.[1] === "RESOURCE_EXHAUSTED";
}

/**
 * Structured usage/rate-limit metadata for a turn, or null. Same shape as
 * the Claude driver's `detectLimit` (the PR 3b `usageLimited` + -32001
 * contract). Sources, strongest first: Antigravity's typed `refusal` stop
 * (it maps only the SDK's QUOTA_EXHAUSTED to it), a quota line the harness
 * printed during the turn, the adapter's JSON-RPC error text, then a
 * tool-free reply that is wholly one of the runtime's own failure notices
 * (Antigravity and Hermes both report upstream failures as a chat message
 * plus `end_turn`). An ordinary answer that talks about 429s is never a limit.
 */
export function detectAcpLimit({ runtime = "", stopReason = "", errorMessage = "", replyText = "", hadTool = false, harnessLines = [], now = Date.now() } = {}) {
  const quotaLine = harnessLines.find(isQuotaLine);
  if (quotaLine) return limitOf(quotaLine, now);
  if (runtime === "antigravity" && stopReason === "refusal") return limitOf(errorMessage || replyText || "Antigravity quota exhausted", now);
  if (errorMessage && (isQuotaLine(errorMessage) || LIMIT_TEXT.test(errorMessage))) {
    return limitOf(errorMessage, now, RATE_TEXT.test(errorMessage) && !/usage|quota|credit/i.test(errorMessage) ? "rate_limit" : "usage_limit");
  }
  const reply = String(replyText ?? "").trim();
  if (!hadTool && reply && reply.length <= 2_000 && !/\n\s*\n/.test(reply)) {
    if (isQuotaLine(reply)) return limitOf(reply, now);
    if (runtime === "hermes" && HERMES_FAILURE.test(reply)) return limitOf(reply, now, RATE_TEXT.test(reply) && !/usage|quota|credit/i.test(reply) ? "rate_limit" : "usage_limit");
  }
  return null;
}

export function isAuthFailureText(text) {
  return AUTH_TEXT.test(String(text ?? ""));
}

// ---------- Hermes reasoning replay ----------

/** Hermes can stream its reasoning again as one quoted "💭" block ending with the reply already streamed. */
export function isHermesReasoningReplay(chunk, streamed) {
  const reply = String(streamed ?? "").trim();
  const replay = String(chunk ?? "").trim();
  return reply !== "" && /^(?:> |-# )?💭/u.test(replay) && replay.endsWith(reply)
    && /\n\n[ \t]*$/.test(replay.slice(0, -reply.length));
}

// ---------- usage ----------

const int = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

/** A prompt response's per-turn `usage` (ACP `Usage`) as the runner's usage counts. */
export function usageOfPromptResult(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = int(usage.inputTokens ?? usage.input_tokens);
  const output = int(usage.outputTokens ?? usage.output_tokens);
  if (input == null && output == null) return null;
  const total = int(usage.totalTokens ?? usage.total_tokens);
  const cacheRead = int(usage.cachedReadTokens ?? usage.cacheReadTokens ?? usage.cached_read_tokens);
  const cacheWrite = int(usage.cachedWriteTokens ?? usage.cacheWriteTokens);
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total ?? (input != null && output != null ? input + output : null),
    ...(cacheRead != null ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite != null ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

/** A `usage_update` that carries cumulative token counts (goose-style accumulated_*), else null. */
export function cumulativeUsageOf(update) {
  const has = ["accumulatedInputTokens", "accumulated_input_tokens", "accumulatedOutputTokens", "accumulated_output_tokens"].some((key) => Object.hasOwn(update ?? {}, key));
  if (!has) return null;
  const { sessionUpdate: _drop, ...rest } = update;
  return { ...rest, cumulative: true };
}

// ---------- the session ----------

function textOf(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOf).join("");
  return content.type === "text" && typeof content.text === "string" ? content.text : "";
}

/** A tool call's content text (ACP `[{type:"content", content:{type:"text",text}}]`), only when it is a guard's block message. */
function denialTextOf(content) {
  const parts = Array.isArray(content) ? content : content ? [content] : [];
  const text = parts.map((part) => textOf(part?.type === "content" ? part.content : part)).join("\n");
  return text.includes(DENIAL_MARKER) ? text.slice(0, 500) : "";
}

/** The ACP fields a tool event carries beyond id/title/status: raw input and a guard's block message. */
function toolExtras(update) {
  const extras = {};
  if (update.rawInput !== undefined) extras.input = update.rawInput;
  const denial = denialTextOf(update.content) || denialTextOf(update.rawOutput);
  if (denial) extras.text = denial;
  return extras;
}

export class AcpSession {
  constructor({
    runtime = "",
    target = "",
    cwd = "",
    additionalDirectories = [],
    mcpServers = [],
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    hardTimeoutMs = DEFAULT_HARD_TIMEOUT_MS,
    cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
    sessionTimeoutMs = SESSION_TIMEOUT_MS,
    // A custom runtime's own sign-in instructions (`buzz-host runtimes add --sign-in-hint`).
    signInHint = "",
    clock = Date.now,
    log = console,
  } = {}) {
    Object.assign(this, { runtime, target, cwd, additionalDirectories, mcpServers, idleTimeoutMs, hardTimeoutMs, cancelGraceMs, sessionTimeoutMs, signInHint, clock, log });
    this.id = "";
    this.sessionId = "";
    this.process = null;
    this.configOptions = [];
    this.models = null;
    this.availableCommands = null;
    this.ownModel = "";
    this.ownEffort = "";
    this.resumed = false;
    this.resumeMiss = "";
    this.loading = false;
    this.turn = null;
    this.compacting = false;
    this.closed = false;
    this.contextUsage = null;
    this.cumulativeUsage = null;
  }

  newParams() {
    const params = { cwd: this.cwd, mcpServers: this.mcpServers };
    if (this.additionalDirectories?.length) params.additionalDirectories = this.additionalDirectories;
    return params;
  }

  /**
   * Open on `process`: resume `resumeSessionId` (session/load when the
   * adapter can, else session/resume) and fall back to session/new when the
   * adapter no longer has it. History an adapter replays during a load is
   * not a turn and is dropped.
   */
  async open(process, { resumeSessionId = "" } = {}) {
    this.process = process;
    const caps = process.agentCapabilities ?? {};
    if (resumeSessionId) {
      const method = caps.loadSession ? "session/load" : (caps.sessionCapabilities?.resume ? "session/resume" : "");
      if (method) {
        this.loading = true;
        try {
          const result = await process.request(method, { sessionId: resumeSessionId, ...this.newParams() }, { timeoutMs: this.sessionTimeoutMs });
          // Hermes answers a missing load with null; resume with a *new* id.
          const resumedId = result && typeof result === "object" ? (result.sessionId || resumeSessionId) : "";
          if (resumedId === resumeSessionId) {
            this.adopt(resumeSessionId, result);
            this.resumed = true;
            return this;
          }
          if (resumedId) {
            this.adopt(resumedId, result);
            this.resumeMiss = resumeSessionId;
            return this;
          }
        } catch (error) {
          if (error?.data?.exitCode !== undefined) throw error;
          this.log.warn?.(`${this.target}: ${method} ${resumeSessionId} failed (${error.message}); starting a new session`);
        } finally {
          this.loading = false;
        }
      }
      this.resumeMiss = resumeSessionId;
    }
    const result = await process.request("session/new", this.newParams(), { timeoutMs: this.sessionTimeoutMs });
    if (!result?.sessionId) throw new AcpError(`${this.target} did not start a session`, { code: EXIT_ERROR_CODE });
    this.adopt(result.sessionId, result);
    return this;
  }

  adopt(sessionId, result = {}) {
    this.id = sessionId;
    this.sessionId = sessionId;
    if (Array.isArray(result?.configOptions)) this.configOptions = result.configOptions;
    if (result?.models && typeof result.models === "object") this.models = result.models;
    if (Array.isArray(result?.availableCommands)) this.availableCommands = result.availableCommands.map((c) => c?.name).filter(Boolean);
    this.ownModel ||= this.activeModel();
    this.ownEffort ||= this.activeEffort();
  }

  activeModel() {
    const option = optionBy(this.configOptions, MODEL_KEYS);
    if (option?.currentValue != null) return String(option.currentValue);
    return String(this.models?.currentModelId ?? "");
  }

  activeEffort() {
    const option = optionBy(this.configOptions, EFFORT_KEYS);
    return option?.currentValue != null ? String(option.currentValue) : "";
  }

  /** `session/update` for this session (driver routes by sessionId). */
  handleUpdate(update = {}) {
    const kind = update.sessionUpdate;
    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      this.configOptions = update.configOptions;
      return;
    }
    if (kind === "available_commands_update") {
      this.availableCommands = (update.availableCommands ?? []).map((command) => command?.name).filter(Boolean);
      return;
    }
    if (kind === "current_model_update" && update.currentModelId) {
      this.models = { ...(this.models ?? {}), currentModelId: update.currentModelId };
      return;
    }
    if (kind === "usage_update") {
      this.contextUsage = { used: update.used, size: update.size };
      const cumulative = cumulativeUsageOf(update);
      if (cumulative) this.cumulativeUsage = cumulative;
      return;
    }
    // A load's history replay, a compaction's own output, and late updates for a settled turn are not a turn.
    const turn = this.turn;
    if (this.loading || !turn || turn.settled || turn.compacting) return;
    turn.lastActivity = this.clock();
    turn.armIdle?.();
    for (const event of this.eventsOf(update, turn)) {
      try { turn.onEvent(event); } catch (error) { this.log.warn?.(`${this.target}: activity handler: ${error.message}`); }
    }
  }

  eventsOf(update, turn) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = textOf(update.content);
        if (!text) return [];
        if (this.runtime === "hermes" && isHermesReasoningReplay(text, turn.text)) return [];
        turn.text += text;
        turn.textAfterTool += text;
        return [{ type: "message", text }];
      }
      case "agent_thought_chunk": {
        const text = textOf(update.content);
        return text ? [{ type: "thought", text }] : [];
      }
      case "tool_call":
        turn.hadTool = true;
        turn.textAfterTool = "";
        return [{ type: "tool_start", id: update.toolCallId, title: update.title ?? "tool", kind: update.kind ?? "other", status: update.status ?? "in_progress", ...toolExtras(update) }];
      case "tool_call_update":
        return [{ type: "tool_update", id: update.toolCallId, title: update.title, status: update.status, kind: update.kind, ...toolExtras(update) }];
      case "tool_call_result":
        return [{ type: "tool_result", id: update.toolCallId, is_error: update.status === "failed" || update.isError === true }];
      default:
        return [];
    }
  }

  get busy() { return Boolean(this.turn && !this.turn.settled); }

  /**
   * One turn. Resolves when the adapter answers `session/prompt` (or the
   * turn times out / the adapter dies); never rejects.
   */
  prompt(text, { onEvent = () => {}, compacting = false, timeoutMs, harnessLines } = {}) {
    if (this.closed) return Promise.resolve({ stopReason: "error", error: `${this.target} session is closed`, sessionId: this.sessionId });
    if (!this.process?.alive) return Promise.resolve({ stopReason: "error", error: `${this.target} is not running`, errorCode: EXIT_ERROR_CODE, sessionId: this.sessionId });
    if (this.busy) return Promise.resolve({ stopReason: "error", error: `${this.target} is already running a turn`, sessionId: this.sessionId });
    const process = this.process;
    return new Promise((resolve) => {
      const turn = {
        onEvent: typeof onEvent === "function" ? onEvent : () => {},
        compacting,
        text: "",
        textAfterTool: "",
        hadTool: false,
        stopping: false,
        settled: false,
        timedOut: false,
        harnessLines: harnessLines ?? [],
        lastActivity: this.clock(),
        timers: [],
      };
      this.turn = turn;
      if (compacting) this.compacting = true;
      const timer = (ms, fn) => { const handle = setTimeout(fn, ms); handle.unref?.(); turn.timers.push(handle); return handle; };
      const settle = (outcome) => {
        if (turn.settled) return;
        turn.settled = true;
        for (const handle of turn.timers) clearTimeout(handle);
        if (this.turn === turn) this.turn = null;
        if (compacting) this.compacting = false;
        resolve(this.turnResult(turn, outcome));
      };
      turn.settle = settle;
      const timeOut = (message) => {
        if (turn.settled) return;
        turn.timedOut = true;
        turn.error = message;
        this.log.warn?.(`${this.target} ${this.sessionId.slice(0, 8)}: ${message}`);
        process.notify("session/cancel", { sessionId: this.sessionId });
        timer(this.cancelGraceMs, () => settle({ error: message }));
      };
      const hard = timeoutMs ?? (compacting ? COMPACT_TIMEOUT_MS : this.hardTimeoutMs);
      if (hard > 0) timer(hard, () => timeOut(`${this.target} turn timed out (${Math.round(hard / 1000)}s limit)`));
      if (this.idleTimeoutMs > 0 && !compacting) {
        let idleHandle = null;
        turn.armIdle = () => {
          if (idleHandle) clearTimeout(idleHandle);
          idleHandle = timer(this.idleTimeoutMs, () => timeOut(`${this.target} turn timed out (idle ${Math.round(this.idleTimeoutMs / 1000)}s)`));
        };
        turn.armIdle();
      }
      process.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: String(text ?? "") }] }, { timeoutMs: 0 })
        .then((result) => settle({ result: result ?? {} }), (error) => settle({ rpcError: error }));
    });
  }

  turnResult(turn, { result = null, rpcError = null, error = "" } = {}) {
    let stopReason = result?.stopReason ?? (rpcError || error ? "error" : "end_turn");
    if (stopReason === "canceled") stopReason = "cancelled";
    if (turn.stopping && (rpcError || error)) stopReason = "cancelled";
    // agy prints a sign-in link (and waits) when it lost its sign-in: the turn failed for that reason.
    const auth = stopReason === "error" && Boolean(rpcError?.data?.authRequired || this.process?.authRequired);
    const errorMessage = rpcError ? errorText(rpcError) : (error || "");
    const reply = turn.textAfterTool;
    const limit = stopReason === "cancelled" || turn.compacting ? null : detectAcpLimit({
      runtime: this.runtime,
      stopReason,
      errorMessage,
      replyText: reply,
      hadTool: turn.hadTool,
      harnessLines: turn.harnessLines,
      now: this.clock(),
    });
    const usage = usageOfPromptResult(result?.usage) ?? (this.cumulativeUsage ? { ...this.cumulativeUsage } : null);
    const out = {
      stopReason: limit ? "error" : (["end_turn", "cancelled", "max_tokens", "refusal", "max_turn_requests"].includes(stopReason) ? (stopReason === "max_turn_requests" ? "max_tokens" : stopReason) : "error"),
      // The reply fallback posts only what came after the last tool call.
      text: limit || turn.compacting ? "" : reply,
      sessionId: this.sessionId,
      model: this.activeModel(),
      steers: 0,
      hadTool: turn.hadTool === true,
      ...(usage ? { usage } : {}),
      ...(turn.timedOut ? { timedOut: true } : {}),
    };
    if (limit) {
      return { ...out, error: limit.message || `${this.target} usage limit reached`, errorCode: LIMIT_ERROR_CODE, usageLimited: true, limit };
    }
    if (auth) {
      return { ...out, stopReason: "error", text: "", error: `${this.target} is not signed in on this server (${this.signInHint || "sign in with its own CLI, then retry"})`, errorCode: AUTH_ERROR_CODE, authFailed: true };
    }
    if (out.stopReason === "error") {
      const code = rpcError?.code ?? (turn.timedOut ? undefined : null);
      return {
        ...out,
        error: errorMessage || (stopReason !== "error" ? `turn stopped: ${stopReason}` : `${this.target} turn failed`),
        ...(code !== null && code !== undefined ? { errorCode: code } : {}),
        ...(isAuthFailureText(errorMessage) ? { authFailed: true, errorCode: AUTH_ERROR_CODE } : {}),
      };
    }
    return out;
  }

  /** Buzz Stop: `session/cancel`; the turn settles when the adapter answers (or after the grace period). */
  cancel() {
    const turn = this.turn;
    if (!turn || turn.settled) return false;
    turn.stopping = true;
    this.process?.notify("session/cancel", { sessionId: this.sessionId });
    const handle = setTimeout(() => turn.settle?.({ result: { stopReason: "cancelled" } }), this.cancelGraceMs);
    handle.unref?.();
    turn.timers.push(handle);
    return true;
  }

  /** The adapter died: settle the running turn with its exit error. */
  failTurn(error) {
    this.turn?.settle?.({ rpcError: error });
  }

  /**
   * The compact command: advertised `compact`/`compress`, else the runtime default; null when it advertises neither.
   * No default once a list arrives: hermes-acp always lists `compress` and agy `acp` (1.5.20) lists `compact`, so a
   * list without either means this build dropped it, and both pass an unknown `/word` to the model as a plain prompt
   * (a full turn whose hidden output would read as a successful compaction).
   */
  compactCommand(fallback = "") {
    if (Array.isArray(this.availableCommands) && this.availableCommands.length) {
      return COMPACT_COMMANDS.find((name) => this.availableCommands.includes(name)) ?? null;
    }
    return fallback || null;
  }

  async compact(fallback = "") {
    const name = this.compactCommand(fallback);
    if (!name) return { compacted: false, stopReason: "error", error: "This runtime can't compact a session." };
    const result = await this.prompt(`/${name}`, { compacting: true });
    if (result.stopReason === "cancelled") return { compacted: false, stopReason: "cancelled" };
    if (result.stopReason === "error") return { compacted: false, stopReason: "error", error: result.error ?? "Compaction failed" };
    return { compacted: true, stopReason: result.stopReason, command: name };
  }

  /** Set a config option (or Hermes' unstable model) to `value`; false when the session doesn't offer it. */
  async setOption(kind, value) {
    if (!this.process?.alive || !value) return false;
    const keys = kind === "model" ? MODEL_KEYS : EFFORT_KEYS;
    const option = optionBy(this.configOptions, keys);
    if (option) {
      if (String(option.currentValue ?? "") === value) return true;
      if (!choices(option).some(([offered]) => offered === value)) {
        this.log.warn?.(`${this.target}: ${kind} ${value} not offered; keeping ${option.currentValue ?? "default"}`);
        return false;
      }
      try {
        const result = await this.process.request("session/set_config_option", { sessionId: this.sessionId, configId: optionId(option), value }, { timeoutMs: CONFIG_TIMEOUT_MS });
        if (Array.isArray(result?.configOptions) && result.configOptions.length) this.configOptions = result.configOptions;
        else option.currentValue = value;
        return true;
      } catch (error) {
        this.log.warn?.(`${this.target}: setting ${kind} failed: ${error.message}`);
        return false;
      }
    }
    if (kind !== "model" || !this.models) return false;
    if (String(this.models.currentModelId ?? "") === value) return true;
    const offered = (this.models.availableModels ?? []).map((model) => String(model?.modelId ?? ""));
    if (offered.length && !offered.includes(value)) {
      this.log.warn?.(`${this.target}: model ${value} not offered; keeping ${this.models.currentModelId ?? "default"}`);
      return false;
    }
    try {
      await this.process.request("session/set_model", { sessionId: this.sessionId, modelId: value }, { timeoutMs: CONFIG_TIMEOUT_MS });
      this.models = { ...this.models, currentModelId: value };
      return true;
    } catch (error) {
      this.log.warn?.(`${this.target}: setting model failed: ${error.message}`);
      return false;
    }
  }

  /** Composer/catalog view of the session's options (Hermes' unstable models as a model option). */
  options() {
    if (optionBy(this.configOptions, MODEL_KEYS) || !this.models?.availableModels?.length) return this.configOptions;
    return [
      { id: "model", category: "model", currentValue: this.models.currentModelId ?? "", options: this.models.availableModels.map((model) => ({ value: model.modelId, name: model.name ?? model.modelId })) },
      ...this.configOptions,
    ];
  }
}
