import { mkdirSync, watch as watchDir } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOT_RE = /^[0-9a-f]{64}$/;
const ALLOWED_FIELDS = new Set(["id", "channel", "root", "prompt"]);
const MAX_REQUEST_BYTES = 64 * 1024;
// The directory is watched, so a wake file starts right away. A watch can miss
// events, so it is also read every SCAN_INTERVAL_MS, and every
// UNWATCHED_INTERVAL_MS while it can't be watched (each read tries again).
// Both stay under the 15 s after which orch claims an unpicked file back.
const SCAN_INTERVAL_MS = 10_000;
const UNWATCHED_INTERVAL_MS = 2_000;
const WATCH_SETTLE_MS = 20;

/** Files are written as `.<name>.tmp`, renamed to `<name>.json`, then claimed as `.<name>.claimed`. */
const isWakeFile = (name) => !name.startsWith(".") && name.endsWith(".json") && name !== "wake-state.json";

function isSafeId(id) {
  return typeof id === "string" && ID_RE.test(id) && id !== "." && id !== ".." && !id.includes("..");
}

async function writePrivateJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(temp, 0o600);
  await fs.rename(temp, file);
}

function basenameId(name) {
  const stem = path.basename(name, ".json");
  const stripped = stem.replace(/^\d+-/, "");
  if (isSafeId(stripped)) return stripped;
  if (isSafeId(stem)) return stem;
  const cleaned = stem.replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.\.+/g, "-").slice(0, 128);
  return isSafeId(cleaned) ? cleaned : "invalid";
}

export function validateWakeRequest(request, filename = "") {
  const errors = [];
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return { valid: false, id: basenameId(filename || "invalid.json"), errors: ["wake request must be a JSON object"] };
  }
  for (const key of Object.keys(request)) {
    if (!ALLOWED_FIELDS.has(key)) errors.push(`unknown field: ${key}`);
  }
  const rawId = request.id;
  if (!isSafeId(rawId)) errors.push("id must match [A-Za-z0-9._-]{1,128}");
  if (typeof request.prompt !== "string") errors.push("prompt must be a string");
  else if (!request.prompt.trim()) errors.push("prompt is empty");
  else if (Buffer.byteLength(request.prompt, "utf8") > MAX_REQUEST_BYTES) errors.push("prompt exceeds 64 KB");
  if (request.channel != null && !UUID_RE.test(String(request.channel))) errors.push("channel must be a UUID");
  if (request.root != null && !ROOT_RE.test(String(request.root))) errors.push("root must be 64 lowercase hex characters");
  if (request.root != null && request.channel == null) errors.push("root requires channel");
  const safeId = isSafeId(rawId) ? rawId : basenameId(filename || "invalid.json");
  return { valid: errors.length === 0, id: safeId, errors };
}

export class WakeScanner {
  constructor({ wakeDir, runWake, intervalMs = SCAN_INTERVAL_MS, unwatchedMs = UNWATCHED_INTERVAL_MS, watch = watchDir, log = console } = {}) {
    this.wakeDir = wakeDir;
    this.resultsDir = path.join(wakeDir, "results");
    this.runWake = runWake;
    this.intervalMs = intervalMs;
    this.log = log;
    this.unwatchedMs = unwatchedMs;
    this.watch = watch;
    this.started = false;
    this.watcher = null;
    this.watchError = "";
    this.timer = null;
    this.scanning = null;
    this.rescan = false;
    this.settle = null;
    this.closed = false;
    this.scopes = new Map();
    this.independent = Promise.resolve();
    this.inFlight = new Set();
    this.activeScopes = new Set();
  }

  /** Wake files being handled right now (each becomes a turn). */
  busyCount() {
    return this.inFlight.size;
  }

  isWakeScope(scopeKey) {
    return this.activeScopes.has(scopeKey);
  }

  /** Claim every wake file there is. One asked for mid-scan reads the directory again after it. */
  scanOnce() {
    if (this.closed) return this.scanning ?? Promise.resolve();
    this.rescan = true;
    return (this.scanning ??= this.scanAll());
  }

  async scanAll() {
    try {
      while (this.rescan && !this.closed) {
        this.rescan = false;
        await this.scanDir();
      }
    } finally {
      this.scanning = null;
    }
  }

  async scanDir() {
    const files = (await fs.readdir(this.wakeDir, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile() && isWakeFile(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const name of files) {
      if (this.closed) break;
      const source = path.join(this.wakeDir, name);
      const claim = path.join(this.wakeDir, `.${name}.${process.pid}.${randomUUID()}.claimed`);
      try { await fs.rename(source, claim); }
      catch (error) { if (error?.code === "ENOENT") continue; throw error; }
      const parsed = await this.readClaim(claim, name);
      if (!parsed) continue;
      const work = this.enqueueClaim(claim, parsed);
      this.inFlight.add(work);
      work.finally(() => this.inFlight.delete(work)).catch((error) => this.log.error?.(`wake scanner: ${error.message}`));
    }
  }

  async readClaim(claim, filename) {
    let request;
    let validation;
    try {
      const stat = await fs.stat(claim);
      if (stat.size > MAX_REQUEST_BYTES) throw new Error("wake request exceeds 64 KB");
      request = JSON.parse(await fs.readFile(claim, "utf8"));
      validation = validateWakeRequest(request, filename);
      if (!validation.valid) throw new Error(validation.errors.join("; "));
      return { request, id: validation.id };
    } catch (error) {
      validation ??= validateWakeRequest(request ?? {}, filename);
      const id = isSafeId(validation.id) ? validation.id : basenameId(filename);
      await this.writeResult({ id, turn_id: null, outcome: "invalid", detail: error.message, finished_at: Math.floor(Date.now() / 1000) });
      await fs.rm(claim, { force: true });
      return null;
    }
  }

  enqueueClaim(claim, { request, id }) {
    const scope = request.channel ? `${request.channel}${request.root ? `_${request.root}` : ""}` : "";
    const run = async () => {
      if (scope) this.activeScopes.add(scope);
      try {
        const result = await this.runWake?.(request, { id, scope, wake: true, independent: !scope });
        await this.writeResult({
          id,
          turn_id: result?.turnId ?? result?.turn_id ?? null,
          outcome: ["ok", "cancelled", "timeout", "error", "invalid"].includes(result?.outcome) ? result.outcome : "ok",
          detail: result?.detail ? String(result.detail).slice(0, 2_000) : "",
          finished_at: Math.floor(Date.now() / 1000),
        });
      } catch (error) {
        await this.writeResult({ id, turn_id: null, outcome: "error", detail: String(error?.message ?? error).slice(0, 2_000), finished_at: Math.floor(Date.now() / 1000) });
      } finally {
        if (scope) this.activeScopes.delete(scope);
        await fs.rm(claim, { force: true });
      }
    };
    if (!scope) {
      const task = this.independent.then(run, run);
      this.independent = task.catch(() => {});
      return task;
    }
    const previous = this.scopes.get(scope) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.scopes.set(scope, task.catch(() => {}));
    return task;
  }

  async writeResult(result) {
    const safeId = isSafeId(result.id) ? result.id : "invalid";
    await writePrivateJson(path.join(this.resultsDir, `${safeId}.json`), { ...result, id: safeId });
  }

  start() {
    if (this.started || this.closed) return;
    this.started = true;
    this.poll();
  }

  scan() {
    void this.scanOnce().catch((error) => this.log.error?.(`wake scan: ${error.message}`));
  }

  /** Watch first, then read: a file written in between is seen by one or both. */
  poll() {
    this.watchDirectory();
    this.scan();
    this.timer = setTimeout(() => this.poll(), this.watcher ? this.intervalMs : this.unwatchedMs);
    this.timer.unref?.();
  }

  watchDirectory() {
    if (this.watcher) return;
    try {
      mkdirSync(this.wakeDir, { recursive: true, mode: 0o700 });
      const watcher = this.watch(this.wakeDir, { persistent: false }, (_event, name) => {
        if (name && !isWakeFile(String(name))) return;
        this.settle ??= setTimeout(() => {
          this.settle = null;
          this.scan();
        }, WATCH_SETTLE_MS);
      });
      watcher.on("error", (error) => {
        this.log.error?.(`wake watch: ${error.message}`);
        watcher.close();
        if (this.watcher === watcher) this.watcher = null;
      });
      this.watcher = watcher;
      this.watchError = "";
    } catch (error) {
      // Tried again at every read; say so once.
      if (error.message !== this.watchError) this.log.error?.(`wake watch: ${error.message}`);
      this.watchError = error.message;
    }
  }

  async stop() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.settle);
    this.watcher?.close();
    await this.scanning?.catch(() => {});
    await Promise.allSettled([...this.inFlight]);
    await this.independent.catch(() => {});
    await Promise.allSettled([...this.scopes.values()]);
  }
}

export function createWakeScanner(options) { return new WakeScanner(options); }
export { MAX_REQUEST_BYTES, SCAN_INTERVAL_MS };
