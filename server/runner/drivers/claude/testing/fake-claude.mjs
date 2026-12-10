#!/usr/bin/env node
// A scripted stand-in for the `claude` CLI's stream-json mode (tests only).
// Message shapes copy what `claude` 2.1.332 really emits (see protocol.mjs).
// Behaviour is picked by markers in the user message text:
//   [tool] [slow] [thinking] [limit] [weekly] [rate] [error] [auth] [auth-expired] [crash]
//   [crash-early] [host-request] [big] [junk] [hang] [max] [limit-chat]
//   [silent] (with [tool]: no text after the tool) ; "/compact" compacts.
//   [bg-agent]: a background agent that runs FAKE_CLAUDE_BG_MS; `idle` is withheld until it ends.
// Env: FAKE_CLAUDE_LOG (JSON-lines log of argv + stdin), FAKE_CLAUDE_SESSIONS
// (dir of known session ids), FAKE_CLAUDE_TOOL_MS, FAKE_CLAUDE_IGNORE_TERM=1,
// FAKE_CLAUDE_COMPACT_FAIL=1, FAKE_CLAUDE_NO_STATE=1 (old CLI: no state events),
// FAKE_CLAUDE_INTERRUPT_ERROR=1.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const argv = process.argv.slice(2);
if (argv[0] === "--version") { process.stdout.write("2.1.332 (Claude Code)\n"); process.exit(0); }
const env = process.env;
const logFile = env.FAKE_CLAUDE_LOG || "";
const log = (entry) => { if (logFile) fs.appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...entry })}\n`); };
log({ argv, cwd: process.cwd(), env: Object.fromEntries(Object.entries(env).filter(([k]) => /^(CLAUDE|BUZZ|GIT_CONFIG|DISABLE_AUTOUPDATER|FAKE_MARK)/.test(k))) });

// Same refusal as the real CLI: stream-json input only works in print mode.
if (argv.includes("--input-format") && argv[argv.indexOf("--input-format") + 1] === "stream-json" && !argv.includes("--print") && !argv.includes("-p")) {
  process.stderr.write("Error: --input-format=stream-json requires --print.\n");
  process.exit(1);
}
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const sessionsDir = env.FAKE_CLAUDE_SESSIONS || "";
const resume = flag("--resume");
const sessionId = resume || flag("--session-id") || randomUUID();
const known = (id) => sessionsDir && fs.existsSync(path.join(sessionsDir, id));
const resumeMiss = Boolean(resume) && !known(resume);
let model = flag("--model") || "default";
let effort = flag("--effort") || "medium";
const resolved = (value) => ({ default: "claude-opus-5-5", opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" }[value] ?? value);
const toolMs = Number(env.FAKE_CLAUDE_TOOL_MS || 300);
const noState = env.FAKE_CLAUDE_NO_STATE === "1";
let cost = 0;
let state = "idle";
const queue = [];
let running = null;
let bgAgent = false;
let interruptRequested = false;
let settingsFailures = Number(env.FAKE_CLAUDE_SETTINGS_FAILURES || 0);
const pendingHost = new Map();

if (env.FAKE_CLAUDE_IGNORE_TERM === "1") process.on("SIGTERM", () => log({ signal: "SIGTERM-ignored" }));

const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const base = () => ({ session_id: sessionId, uuid: randomUUID() });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const setState = (next) => { if (state === next) return; state = next; if (!noState) out({ type: "system", subtype: "session_state_changed", state: next, ...base() }); };
const assistant = (content) => out({ type: "assistant", message: { model: resolved(model), id: `msg_${randomUUID()}`, role: "assistant", content, usage: { input_tokens: 3, output_tokens: 5 } }, parent_tool_use_id: null, ...base() });
const result = (fields = {}) => {
  cost += 0.01;
  out({ type: "result", subtype: "success", is_error: false, result: "", stop_reason: "end_turn", terminal_reason: "completed", total_cost_usd: Number(cost.toFixed(4)), usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 7 }, ...base(), ...fields });
};

async function interruptible(ms) {
  const step = 20;
  for (let waited = 0; waited < ms; waited += step) {
    if (interruptRequested) return false;
    await sleep(step);
  }
  return !interruptRequested;
}

function hostRequest(request) {
  const id = `cli-${randomUUID()}`;
  out({ type: "control_request", request_id: id, request });
  return new Promise((resolve) => pendingHost.set(id, resolve));
}

async function runTurn(item) {
  const text = String(item.message?.message?.content ?? "");
  out({ type: "command_lifecycle", command_uuid: item.message.uuid, state: "started", ...base() });
  if (resumeMiss) {
    process.stderr.write(`No conversation found with session ID: ${resume}\n`);
    result({ subtype: "error_during_execution", is_error: true, stop_reason: null, total_cost_usd: 0, usage: {} });
    process.exit(1);
  }
  // Dies before Claude saved any transcript for the session.
  if (text.includes("[crash-early]")) { process.stderr.write("boom: died before saving\n"); process.exit(3); }
  if (sessionsDir) fs.writeFileSync(path.join(sessionsDir, sessionId), "");
  out({ type: "system", subtype: "init", cwd: process.cwd(), session_id: sessionId, model: resolved(model), tools: ["Bash", "Read"].filter((t) => !(flag("--disallowed-tools") ?? "").split(",").includes(t)), mcp_servers: [] });
  out({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, isReplay: true, ...base(), uuid: item.message.uuid });
  // A wedged CLI: never answers, and stays alive (a pending timer keeps the loop running).
  if (text.includes("[hang]")) { await new Promise(() => setInterval(() => {}, 60_000)); }
  if (text.includes("[crash]")) { process.stderr.write("boom: fake claude crashed\n"); process.exit(3); }
  if (text === "/compact") {
    out({ type: "system", subtype: "status", status: "compacting", ...base() });
    if (env.FAKE_CLAUDE_COMPACT_FAIL === "1") out({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "Not enough messages to compact.", ...base() });
    result({ result: "" });
    return;
  }
  if (text.includes("[junk]")) { process.stdout.write("this is not json\n"); process.stdout.write('{"type":"assistant","message":{"model":"x","content":[{"type":"text","te'); await sleep(30); process.stdout.write('xt":"split line ok"}]},"parent_tool_use_id":null}\n'); }
  if (text.includes("[bg-agent]")) {
    // As 2.1.341 does: the turn's own `result` comes at once, `idle` only when the agent has ended.
    bgAgent = true;
    out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "agent-1", task_type: "local_agent" }], ...base() });
    assistant([{ type: "text", text: "agent started" }]);
    result({ result: "agent started" });
    setTimeout(() => {
      bgAgent = false;
      out({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed", ...base() });
      out({ type: "system", subtype: "background_tasks_changed", tasks: [], ...base() });
      queue.push({ notification: true });
      void pump();
    }, Number(env.FAKE_CLAUDE_BG_MS || 2_000));
    return;
  }
  if (text.includes("[background]")) {
    out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg-1" }, { task_id: "ambient-1", ambient: true }], ...base() });
    out({ type: "system", subtype: "task_notification", task_id: "bg-1", ...base() });
    assistant([{ type: "text", text: "background work started" }]);
    result({ result: "background work started" });
    return;
  }
  if (text.includes("[background-clear]")) {
    out({ type: "system", subtype: "background_tasks_changed", tasks: [], ...base() });
    assistant([{ type: "text", text: "background work drained" }]);
    result({ result: "background work drained" });
    return;
  }
  if (text.includes("[thinking]")) assistant([{ type: "thinking", thinking: "considering the request", signature: "sig" }]);
  if (text.includes("[host-request]")) {
    const answer = await hostRequest({ subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } });
    log({ hostAnswer: answer });
  }
  if (text.includes("[limit-text]")) {
    const refusal = "Claude AI usage limit reached|1796025000";
    assistant([{ type: "text", text: refusal }]);
    result({ result: refusal });
    return;
  }
  if (text.includes("[limit-chat]")) {
    // A normal answer that only talks about limits.
    const answer = "HTTP 429 means you hit a rate limit. When the usage limit is reached, Claude AI shows when it resets.";
    assistant([{ type: "text", text: answer }]);
    result({ result: answer });
    return;
  }
  if (text.includes("[limit-event-success]")) {
    out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1796025000, rateLimitType: "five_hour", utilization: 1 }, ...base() });
    result({ result: "" });
    return;
  }
  if (text.includes("[limit]")) {
    out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1796025000, rateLimitType: "five_hour", utilization: 1 }, ...base() });
    result({ subtype: "success", is_error: true, result: "You've hit your limit · resets 3pm (UTC)", stop_reason: "stop_sequence", terminal_reason: "completed" });
    return;
  }
  if (text.includes("[weekly]")) { result({ is_error: true, result: "Claude AI usage limit reached|1796094000" }); return; }
  if (text.includes("[rate]")) { result({ is_error: true, result: "API Error: 429 Too Many Requests", api_error_status: 429 }); return; }
  if (text.includes("[auth-expired]")) {
    // Claude Code 2.1.x on an expired OAuth login: a `<synthetic>` notice, then an error result with no HTTP status.
    const said = "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs";
    out({ type: "assistant", message: { model: "<synthetic>", id: randomUUID(), role: "assistant", content: [{ type: "text", text: said }], usage: { input_tokens: 0, output_tokens: 0 } }, error: "authentication_failed", parent_tool_use_id: null, ...base() });
    result({ is_error: true, result: said, stop_reason: "stop_sequence", terminal_reason: "api_error" });
    return;
  }
  if (text.includes("[auth]")) { result({ is_error: true, result: "Invalid API key · Please run /login" }); return; }
  if (text.includes("[error]")) { result({ is_error: true, subtype: "error_during_execution", result: "API Error: 500 internal" }); return; }
  if (text.includes("[tool]") || text.includes("[slow]") || text.includes("[big]")) {
    const toolId = `toolu_${randomUUID().slice(0, 8)}`;
    assistant([{ type: "text", text: "Let me check." }, { type: "tool_use", id: toolId, name: "Bash", input: { command: "git status\nsecond line" } }]);
    const finished = await interruptible(text.includes("[slow]") ? toolMs * 5 : toolMs);
    if (!finished) {
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, is_error: true, content: "The user doesn't want to proceed with this tool use." }] }, parent_tool_use_id: null, ...base() });
      result({ subtype: "error_during_execution", is_error: true, stop_reason: "tool_use", terminal_reason: "aborted_tools" });
      return;
    }
    const content = text.includes("[big]") ? "x".repeat(10 * 1024 * 1024) : "On branch main";
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, is_error: false, content }] }, parent_tool_use_id: null, ...base() });
    // Messages that arrived during the tool fold into this turn at the tool boundary.
    const folded = queue.splice(0);
    for (const steer of folded) {
      if (env.FAKE_CLAUDE_NO_STEER_ACK === "1") continue;
      out({ type: "user", message: { role: "user", content: steer.message.message.content }, parent_tool_use_id: null, isReplay: true, ...base(), uuid: steer.message.uuid });
      out({ type: "command_lifecycle", command_uuid: steer.message.uuid, state: "completed", ...base() });
    }
    // The agent posted its reply with a tool and ends with no text: `result` repeats the pre-tool narration.
    if (text.includes("[silent]")) { result({ result: "Let me check." }); return; }
    assistant([{ type: "text", text: folded.length ? `done; folded: ${folded.map((s) => s.message.message.content).join(" | ")}` : "done" }]);
    result({ result: "done", stop_reason: text.includes("[max]") ? "max_tokens" : "end_turn" });
    return;
  }
  assistant([{ type: "text", text: `echo: ${text.slice(0, 60)}` }]);
  result({ result: `echo: ${text.slice(0, 60)}`, stop_reason: text.includes("[max]") ? "max_tokens" : "end_turn" });
}

async function pump() {
  if (running) return;
  while (queue.length) {
    const item = queue.shift();
    setState("running");
    interruptRequested = false;
    if (item.notification) {
      assistant([{ type: "text", text: "agent finished" }]);
      result({ result: "agent finished", origin: { kind: "task-notification" } });
      continue;
    }
    running = runTurn(item);
    await running;
    running = null;
    out({ type: "command_lifecycle", command_uuid: item.message.uuid, state: "completed", ...base() });
  }
  interruptRequested = false;
  if (!bgAgent) setState("idle");
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    log({ in: message });
    if (message.type === "control_response") {
      const resolve = pendingHost.get(message.response?.request_id);
      pendingHost.delete(message.response?.request_id);
      resolve?.(message.response);
      continue;
    }
    if (message.type === "control_request") {
      const { subtype } = message.request ?? {};
      const reply = (response, ok = true) => out({ type: "control_response", response: ok ? { subtype: "success", request_id: message.request_id, response } : { subtype: "error", request_id: message.request_id, error: response } });
      if (resumeMiss) continue; // a missing --resume never answers (verified on 2.1.332)
      if (subtype === "initialize") {
        reply({ commands: [{ name: "compact" }], models: [
          { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus 5.5 · Best for everyday, complex tasks", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
          { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "Most efficient", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
          { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "Fastest", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
        ], account: { apiProvider: "firstParty" } });
      } else if (subtype === "interrupt") {
        if (env.FAKE_CLAUDE_INTERRUPT_ERROR === "1") { reply("cannot interrupt now", false); continue; }
        interruptRequested = Boolean(running);
        reply({ still_queued: queue.map((item) => item.message.uuid) });
      } else if (subtype === "set_model") {
        model = message.request.model ?? "default";
        reply({});
      } else if (subtype === "apply_flag_settings") {
        if (message.request.settings?.effortLevel) effort = message.request.settings.effortLevel;
        reply({});
      } else if (subtype === "get_settings") {
        if (settingsFailures > 0) {
          settingsFailures--;
          reply("settings temporarily unavailable", false);
        } else reply({ applied: { model: resolved(model), effort } });
      } else {
        reply(`unknown subtype ${subtype}`, false);
      }
      continue;
    }
    if (message.type === "user") {
      const isSteer = Boolean(running);
      if (!isSteer || env.FAKE_CLAUDE_NO_STEER_ACK !== "1") out({ type: "command_lifecycle", command_uuid: message.uuid, state: "queued", ...base() });
      queue.push({ message });
      void pump();
    }
  }
});
process.stdin.on("end", async () => {
  log({ stdin: "end" });
  if (running) await running.catch(() => {});
  process.exit(0);
});
