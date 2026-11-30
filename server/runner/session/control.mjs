import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { isValidConversation } from "../intake/scope.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOT_RE = /^[0-9a-f]{64}$/i;
const COMPACT_TIMEOUT_MS = 900_000;
/** A control request line may not exceed this; the connection is dropped instead of buffering forever. */
export const MAX_CONTROL_LINE_BYTES = 1024 * 1024;

function replyLine(socket, value) {
  try { socket.write(`${JSON.stringify(value)}\n`); } catch {}
}

export function createControlHandler({ pool, drivers = {}, build = "native", pid = process.pid, freshDir = "" } = {}) {
  return async function handle(request) {
    if (!request || typeof request !== "object" || Array.isArray(request)) return { error: "invalid request" };
    const op = request.op;
    if (op === "info") {
      return { drivers, slots: pool?.maxConcurrent ?? pool?.max ?? 1, build, pid };
    }
    if (!["state", "cancel", "new", "compact"].includes(op)) return { error: "unknown op" };
    const channel = request.channel;
    const root = request.root;
    if (!isValidConversation(channel, root)) return { error: "invalid conversation" };
    const key = root ? `${channel}_${root}` : channel;
    if (op === "state") {
      const state = await pool?.getState?.(key) ?? { state: "idle", hasSession: false, lastUsed: 0 };
      return request.detail === true ? { state: state.state ?? "idle", hasSession: state.hasSession === true, lastUsed: Number(state.lastUsed ?? 0) } : { state: state.state ?? "idle" };
    }
    if (op === "cancel") return pool?.cancel?.(key, { all: request.all === true }) ?? { cancelled: false };
    if (op === "new") {
      const state = await pool?.getState?.(key);
      if (["active", "compacting"].includes(state?.state)) return { error: "Wait for the turn to finish before starting a new session." };
      const result = await pool?.newSession?.(key);
      if (result?.error) return { error: result.error };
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
