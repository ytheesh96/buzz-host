// A chat's workspace for native agents (acp-proxy `chat_workspace`, ported):
// a `/workspace` chat setting wins (`/workspace off` saves []); otherwise the
// folders in the chat's Canvas, read as the agent and used only when the
// owner or one of their attested agents wrote it (`server/workspace.mjs`).
// Folders resolve to directories on this server; a laptop path under
// /home/<user>/ or /Users/<user>/ that is missing here maps to the same path
// under this server's home.
import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readWorkspace } from "../../workspace.mjs";
import { wantedFor } from "./chat-settings.mjs";

/** Seconds' worth of reuse for one chat's Canvas read. */
export const CANVAS_TTL_MS = 15_000;

function isDir(candidate) {
  try { return existsSync(candidate) && statSync(candidate).isDirectory(); } catch { return false; }
}

/** The directory on this server a chat's folder names, or "". */
export function localPath(given, home = os.homedir()) {
  const value = String(given ?? "").trim();
  let candidate;
  if (value === "~" || value.startsWith("~/")) candidate = path.join(home, value.slice(1));
  else if (path.isAbsolute(value)) candidate = value;
  else return "";
  candidate = path.normalize(candidate);
  if (isDir(candidate)) return candidate;
  const laptop = value.match(/^\/(?:home|Users)\/[^/]+\/(.+)$/);
  if (laptop) {
    const mapped = path.normalize(path.join(home, laptop[1]));
    if ((mapped === home || mapped.startsWith(home + path.sep)) && isDir(mapped)) return mapped;
  }
  return "";
}

/**
 * `workspaceProvider({scope, key})` → `{source, folders, missing, canvasText,
 * disappeared}`: `folders` are this server's directories (the first is where a
 * session starts), `missing` the chat's folders not found here.
 */
export function createWorkspaceProvider({
  settingsProvider = async () => ({}),
  ownerPubkey = "",
  readCanvas = (channelId) => readWorkspace(channelId, ownerPubkey),
  home = os.homedir(),
  clock = Date.now,
  log = console,
} = {}) {
  const cache = new Map();
  const had = new Map();

  async function canvasOf(channelId) {
    const hit = cache.get(channelId);
    if (hit && clock() - hit.at < CANVAS_TTL_MS) return hit.value;
    let value;
    try {
      value = await readCanvas(channelId);
    } catch (error) {
      log.warn?.(`${channelId}: reading the Canvas failed: ${error.message}`);
      // Keep what was known, and don't re-ask the relay for every call within the TTL.
      value = hit?.value ?? {};
      cache.set(channelId, { at: clock(), value });
      return value;
    }
    if (value?.reason && value?.author) log.warn?.(`${channelId}: Canvas not used: ${value.reason}`);
    cache.set(channelId, { at: clock(), value });
    return value ?? {};
  }

  /**
   * `peek: true` reads without consuming the one-turn `disappeared` signal
   * (session setup peeks; the per-turn workspace note reports it).
   */
  return async function workspaceProvider({ scope, key, peek = false } = {}) {
    const chatKey = key || scope?.key || "";
    const channelId = scope?.channelId || chatKey.split("_")[0];
    if (!chatKey) return {};
    const chosen = wantedFor(await settingsProvider(scope), chatKey, channelId).workspace;
    let source = null;
    let given = [];
    let canvasText = "";
    let worktree = null;
    if (Array.isArray(chosen)) {
      source = chosen.length ? "command" : null;
      given = chosen.map(String);
    } else if (channelId) {
      const found = await canvasOf(channelId);
      if (Array.isArray(found.folders) && found.folders.length) {
        source = "canvas";
        given = found.folders.map(String);
        canvasText = String(found.canvas ?? "").trim();
        worktree = found.worktree ?? null;
      }
    }
    const resolved = given.map((folder) => [folder, localPath(folder, home)]);
    // Worktree mode: the folder new worktrees go in, when it exists here.
    const worktreeDir = worktree?.location ? localPath(worktree.location, home) : "";
    const folders = [...new Set([...resolved.map(([, dir]) => dir), worktreeDir].filter(Boolean))];
    const missing = resolved.filter(([, dir]) => !dir).map(([folder]) => folder);
    const disappeared = !given.length && had.get(chatKey) === true;
    if (!peek) had.set(chatKey, given.length > 0);
    return { source, folders, missing, canvasText, disappeared };
  };
}
