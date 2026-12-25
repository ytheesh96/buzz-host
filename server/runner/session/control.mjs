import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { inChannelScope, isValidConversation } from "../intake/scope.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOT_RE = /^[0-9a-f]{64}$/i;
const COMPACT_TIMEOUT_MS = 900_000;
/** A control request line may not exceed this; the connection is dropped instead of buffering forever. */
export const MAX_CONTROL_LINE_BYTES = 1024 * 1024;

// The asker may be gone by the time an answer is ready (it gave up waiting, or restarted).
function replyLine(socket, value) {
  if (!socket.writable) return;
  try { socket.write(`${JSON.stringify(value)}\n`); } catch {}
}

const HOLD_KEY_RE = /^[A-Za-z0-9:._@/+-]{1,200}$/;
const TIMER_SESSION_RE = /^[A-Za-z0-9._-]{1,80}$/;
const TIMER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Buzz names a conversation by channel + thread root (a top-level message is
// its own root), but Solo chats, DMs and channel-scoped agents keep one session
// per channel, keyed by the channel alone. Use the channel's session when the
// agent has no session for that thread and does have one for the channel.
// Thread-scoped sessions always carry a root, so a channel-keyed session is
// never one of a channel's threads.
export function conversationKey(pool, channel, root) {
  if (!root) return channel;
  const threadKey = `${channel}_${root}`;
  if (typeof pool?.has !== "function" || pool.has(threadKey) || !pool.has(channel)) return threadKey;
  return channel;
}

/** `stopClicked(key, stop, { inChannel })` runs a Stop and takes back what a start hasn't answered there yet (main.mjs). */
export function createControlHandler({ pool, recovery = null, stopClicked = (_key, stop) => stop(), drivers = {}, build = "native", pid = process.pid, freshDir = "", busy = null, wake = null } = {}) {
  /** One Stop: the turn, a move to the backup runtime, and an armed auto-resume. */
  async function stopTurn({ target, inChannel, turnId }) {
    let result = (await pool?.cancel?.(target, { inChannel, turnId })) ?? { cancelled: false };
    if (result.reason === "turn-changed") {
      // Hit a usage limit and is moving to the backup runtime under the same id: stop that. Otherwise
      // the named turn is over: stop nothing, an armed auto-resume included.
      if (!await recovery?.stopTurn?.(target, turnId)) return result;
      result = { cancelled: true };
    }
    const resumes = recovery ? (await recovery.onOwnerCancel(target).catch(() => ({ cancelled: 0 }))).cancelled : 0;
    return resumes ? { ...result, cancelled: true, cancelledResumes: resumes } : result;
  }

  return async function handle(request) {
    if (!request || typeof request !== "object" || Array.isArray(request)) return { error: "invalid request" };
    const op = request.op;
    if (op === "info") {
      return { drivers, slots: pool?.maxConcurrent ?? pool?.max ?? 1, build, pid };
    }
    // Is any turn running or about to run in this process? `buzz-host update`
    // restarts an agent only when every one of its workers says no.
    if (op === "busy") {
      const report = busy ? await busy() : { keys: pool?.busyKeys?.() ?? [] };
      const keys = [...new Set(report.keys ?? [])].sort();
      const wakes = Number(report.wakes ?? 0);
      return { busy: keys.length > 0 || wakes > 0, turns: keys.length, wakes };
    }
    // Is a turn running or waiting anywhere in this channel? buzz-host asks for a delegated task (worker-watch.mjs).
    if (op === "running") {
      if (!isValidConversation(request.channel)) return { error: "invalid conversation" };
      const report = busy ? await busy() : { keys: pool?.busyKeys?.() ?? [] };
      return { running: [...(report.keys ?? []), ...(report.wakeScopes ?? [])].some((key) => inChannelScope(key, request.channel)) };
    }
    // A delegated turn (orchestrator), handed over directly instead of as a wake
    // file. `accepted` is the ack: the wake is queued and the orchestrator writes no file.
    if (op === "wake") {
      if (!wake) return { error: "wakes are off" };
      return wake(request.request);
    }
    // Quota recovery: its live state, cancelling armed auto-resumes, and "Try primary now".
    if (op === "recovery_status") {
      return recovery ? { live: true, ...recovery.snapshot() } : { live: true, enabled: false, holds: [], pendingResumes: [], failovers: [] };
    }
    if (op === "recovery_cancel") {
      if (!recovery) return { cancelledCount: 0 };
      if (request.all === true) return { cancelledCount: (await recovery.onOwnerCancel("", { all: true })).cancelled };
      if (!isValidConversation(request.channel, request.root)) return { error: "invalid conversation" };
      const key = request.root ? `${request.channel}_${request.root}` : request.channel;
      return { cancelledCount: (await recovery.onOwnerCancel(key)).cancelled };
    }
    if (op === "recovery_release_hold") {
      if (!recovery) return { releasedKeys: [] };
      if (request.holdKey != null && (typeof request.holdKey !== "string" || !HOLD_KEY_RE.test(request.holdKey))) return { error: "invalid hold key" };
      if (request.runtime != null && (typeof request.runtime !== "string" || !/^[a-z]{1,32}$/.test(request.runtime))) return { error: "invalid runtime" };
      if (request.all !== true && !request.holdKey && !request.runtime) return { error: "name a holdKey, a runtime, or all" };
      return recovery.releaseHolds({ holdKey: request.holdKey ?? "", runtime: request.runtime ?? "", all: request.all === true });
    }
    // The owner cancelled one of Claude's own timers (buzz-host `timers.cancel`).
    if (op === "timer_cancel") {
      const { scopeKey, sessionId, id } = request;
      if (typeof scopeKey !== "string" || !HOLD_KEY_RE.test(scopeKey)) return { error: "invalid scope" };
      if (typeof sessionId !== "string" || !TIMER_SESSION_RE.test(sessionId)) return { error: "invalid session" };
      if (typeof id !== "string" || !TIMER_ID_RE.test(id)) return { error: "invalid timer id" };
      return pool?.cancelTimer?.(scopeKey, sessionId, id) ?? { cancelled: false };
    }
    // The owner turned Claude on or off, or changed its key or sign-in (buzz-host `claude.*`):
    // answered once no idle Claude process goes on with what it had.
    if (op === "claude_changed") {
      await pool?.checkClaude?.({ signIn: request.signIn === true });
      return { ok: true };
    }
    if (!["state", "cancel", "new", "compact"].includes(op)) return { error: "unknown op" };
    const channel = request.channel;
    const root = request.root;
    if (!isValidConversation(channel, root)) return { error: "invalid conversation" };
    const key = conversationKey(pool, channel, root);
    if (op === "state") {
      const state = await pool?.getState?.(key) ?? { state: "idle", hasSession: false, lastUsed: 0 };
      return request.detail === true ? { state: state.state ?? "idle", hasSession: state.hasSession === true, lastUsed: Number(state.lastUsed ?? 0) } : { state: state.state ?? "idle" };
    }
    if (op === "cancel") {
      // `all` means every conversation in `channel` (its own session plus its
      // `channel_<root>` scopes), matching acp-proxy. It is never agent-wide:
      // the orchestrator cancels one task's channel while the same worker runs
      // other tasks in other channels.
      const inChannel = request.all === true;
      const { turnId } = request;
      if (turnId !== undefined && (typeof turnId !== "string" || !turnId)) return { error: "invalid turn id" };
      // A turn's frames name no thread for a top-level message, whose session is `channel_<its id>`:
      // find the named turn anywhere in this channel, and never outside it.
      const named = turnId === undefined ? "" : pool?.keyOfTurn?.(channel, turnId) || recovery?.keyOfTurn?.(channel, turnId) || "";
      const target = named || (inChannel ? channel : key);
      return stopClicked(target, () => stopTurn({ target, inChannel: inChannel && !named, turnId }), { inChannel: inChannel && !named });
    }
    if (op === "new") {
      const state = await pool?.getState?.(key);
      if (["active", "compacting"].includes(state?.state)) return { error: "Wait for the turn to finish before starting a new session." };
      const result = await pool?.newSession?.(key);
      if (result?.error) return { error: result.error };
      await stopClicked(key, async () => ({ cancelled: false }));
      await recovery?.onOwnerNewSession?.(key).catch?.(() => {});
      if (freshDir) {
        await fs.mkdir(freshDir, { recursive: true, mode: 0o700 });
        const marker = path.join(freshDir, key);
        const handle = await fs.open(marker, "a", 0o600);
        await handle.close();
        await fs.chmod(marker, 0o600);
      }
      return { ok: true };
    }
    const compact = pool?.compact?.(key);
    if (!compact) return { compacted: false, stopReason: "error" };
    let timer;
    try {
      const result = await Promise.race([
        compact,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("compact timeout")), COMPACT_TIMEOUT_MS); }),
      ]);
      return { compacted: result?.compacted === true, stopReason: result?.stopReason ?? "end_turn", ...(result?.error ? { error: result.error } : {}) };
    } catch (error) {
      return { compacted: false, stopReason: "error", error: error.message };
    } finally { clearTimeout(timer); }
  };
}

export async function serveControl({ pool, controlDir = process.env.BUZZ_HOST_CONTROL_DIR, sockPath = process.env.BUZZ_HOST_CONTROL_SOCK, ...options } = {}) {
  const socketPaths = [];
  if (controlDir) socketPaths.push(path.join(controlDir, `${process.pid}.sock`));
  if (sockPath) socketPaths.push(sockPath);
  const paths = [...new Set(socketPaths)];
  if (!paths.length) throw new Error("control socket path is not configured");
  const handler = createControlHandler({ pool, ...options });
  const servers = [];
  for (const file of paths) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.chmod(path.dirname(file), 0o700).catch(() => {});
    await fs.rm(file, { force: true });
    const server = net.createServer((socket) => {
      // A write to a closed connection fails later, as an event (EPIPE, ECONNRESET): unhandled, it ends the agent.
      socket.on("error", () => socket.destroy());
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        if (!buffer.includes("\n") && Buffer.byteLength(buffer, "utf8") > MAX_CONTROL_LINE_BYTES) {
          buffer = "";
          replyLine(socket, { error: "request too large" });
          socket.end();
          socket.destroySoon?.();
          return;
        }
        while (buffer.includes("\n")) {
          const lineEnd = buffer.indexOf("\n");
          const line = buffer.slice(0, lineEnd);
          buffer = buffer.slice(lineEnd + 1);
          if (!line.trim()) { replyLine(socket, { error: "invalid request" }); continue; }
          let request;
          try { request = JSON.parse(line); }
          catch { replyLine(socket, { error: "invalid request" }); continue; }
          Promise.resolve(handler(request)).then((response) => replyLine(socket, response ?? {}), (error) => replyLine(socket, { error: error.message ?? String(error) }));
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(file, () => { server.off("error", reject); resolve(); });
    });
    await fs.chmod(file, 0o600).catch(() => {});
    servers.push({ server, file });
  }
  return {
    paths,
    async close() {
      await Promise.all(servers.map(({ server, file }) => new Promise((resolve) => server.close(() => { void fs.rm(file, { force: true }).finally(resolve); }))));
    },
  };
}

export const CONTROL_LIMITS = Object.freeze({ compactTimeoutMs: COMPACT_TIMEOUT_MS, maxLineBytes: MAX_CONTROL_LINE_BYTES });
