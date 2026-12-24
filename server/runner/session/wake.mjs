import { mkdirSync, watch as watchDir } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { replaceFile } from "../../atomic-write.mjs";
import { inChannelScope } from "../intake/scope.mjs";

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOT_RE = /^[0-9a-f]{64}$/;
const ALLOWED_FIELDS = new Set(["id", "channel", "root", "prompt", "model", "effort", "observed"]);
const HEX64_RE = /^[0-9a-f]{64}$/;
const OBSERVED_FIELDS = new Set(["id", "pubkey", "kind", "target"]);
const MAX_OBSERVED = 64;
// A model id, optionally `runtime:model` (picks.mjs splits it), and an effort level.
const MODEL_RE = /^[A-Za-z0-9:._@/+[\]-]{1,200}$/;
const EFFORT_RE = /^[a-z]{1,32}$/;
const MAX_REQUEST_BYTES = 64 * 1024;
// A wake id is run once: whichever of the control socket and the wake file takes
// its `accepted/<id>` marker first runs it. Markers only need to outlive that race.
const ACCEPTED_TTL_MS = 10 * 60_000;
// The directory is watched, so a wake file starts right away. A watch can miss
// events, so it is also read every SCAN_INTERVAL_MS, and every
// UNWATCHED_INTERVAL_MS while it can't be watched (each read tries again).
// Both stay under the 15 s after which orch claims an unpicked file back.
const SCAN_INTERVAL_MS = 10_000;
const UNWATCHED_INTERVAL_MS = 2_000;
const WATCH_SETTLE_MS = 20;

/**
 * A claimed wake whose runner is gone (killed, crashed) was running or waiting then: the next
 * runner takes it over, once. A second runner that dies with it doesn't get a third try, so a
 * wake that crashes the agent can't do so in a loop. Older than this, it is recorded as lost,
 * which is when Attention gives up on one too (attention.mjs LOST_AFTER_S).
 */
export const TAKEOVER_MAX_AGE_MS = 6 * 60 * 60_000;
const CLAIM_RE = /^\.(.+\.json)\.(\d+)\.[0-9a-f-]{36}(\.again)?\.claimed$/;
/**
 * A wake refused at a usage limit waits in `.held-<id>.json` ({ request, until, firstAt, began })
 * and is tried again once that time has come, also by a later runner. `began`: it did something
 * before the limit came. Given up (and recorded as lost) after this long; at most MAX_HELD wait.
 */
export const HELD_MAX_AGE_MS = 8 * 24 * 60 * 60_000;
export const MAX_HELD = 100;
/** Delegated tasks that ended while their chat waited (a usage limit, a crash) are told in one turn: this many, and bytes, at most. */
export const MAX_JOINED = 25;
const MAX_JOINED_BYTES = 64 * 1024;
const heldName = (id) => `.held-${id}.json`;
/** A delegated task's own turns: the orchestrator notices that their worker is gone and says how (worker-watch.mjs). */
const isDelegatedTurn = (id) => id.startsWith("orch-") && !id.startsWith("orch-done-");
const isTaskResult = (id) => id.startsWith("orch-done-");

/** `items` ({ request, id, … }, in order) as groups that run as one turn each: only results of delegated tasks, of one conversation and with the same picks. */
export function joinResults(items) {
  const groups = [];
  const open = new Map();
  for (const item of items) {
    const { channel, root = "", model = "", effort = "", prompt } = item.request;
    const key = isTaskResult(item.id) && channel ? JSON.stringify([channel, root, model, effort, item.began === true]) : "";
    const bytes = Buffer.byteLength(prompt, "utf8");
    const group = key ? open.get(key) : null;
    if (group && group.items.length < MAX_JOINED && group.bytes + bytes <= MAX_JOINED_BYTES) { group.items.push(item); group.bytes += bytes; continue; }
    const next = { items: [item], bytes };
    if (key) open.set(key, next);
    groups.push(next);
  }
  return groups.map((group) => group.items);
}

/** One request for a group: the results one after the other. */
function joinedRequest(items) {
  if (items.length === 1) return items[0].request;
  const prompt = [`${items.length} delegated tasks ended while this chat waited. Read all of them before you go on.`,
    ...items.map(({ request }, i) => `--- Task ${i + 1} of ${items.length} ---\n${request.prompt}`)].join("\n\n");
  return { ...items[0].request, prompt };
}

/** Claims held by this process, whichever scanner took them. */
const heldClaims = new Set();

/** Is `pid` still this agent's runner? (In a container every runner can have the same pid, so its own says nothing.) */
async function runnerAlive(pid, agent) {
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); } catch (error) { if (error?.code !== "EPERM") return false; }
  // The number may be another program's by now; a runner is started with its agent's key. Without /proc (macOS), assume it isn't.
  const command = await fs.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => null);
  return command === null || command.includes(agent);
}

/** Files are written as `.<name>.tmp`, renamed to `<name>.json`, then claimed as `.<name>.<pid>.<uuid>.claimed`. */
const isWakeFile = (name) => !name.startsWith(".") && name.endsWith(".json") && name !== "wake-state.json";

function isSafeId(id) {
  return typeof id === "string" && ID_RE.test(id) && id !== "." && id !== ".." && !id.includes("..");
}

async function writePrivateJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await replaceFile(file, `${JSON.stringify(value, null, 2)}\n`);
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
  if (request.model != null && (typeof request.model !== "string" || !MODEL_RE.test(request.model))) errors.push("model must be a model id");
  if (request.effort != null && (typeof request.effort !== "string" || !EFFORT_RE.test(request.effort))) errors.push("effort must be a lowercase word");
  if ((request.model != null || request.effort != null) && request.channel == null) errors.push("model and effort need a channel");
  // The events an Attention watch observed (attention.mjs observedOf): who started the turn.
  if (request.observed != null) {
    const observed = request.observed;
    const validEvent = (event) => event && typeof event === "object" && !Array.isArray(event)
      && Object.keys(event).every((key) => OBSERVED_FIELDS.has(key))
      && HEX64_RE.test(String(event.id ?? "")) && HEX64_RE.test(String(event.pubkey ?? ""))
      && Number.isInteger(event.kind) && event.kind >= 0
      && (event.target == null || HEX64_RE.test(String(event.target)));
    if (!Array.isArray(observed) || !observed.length || observed.length > MAX_OBSERVED || !observed.every(validEvent)) {
      errors.push(`observed must be 1-${MAX_OBSERVED} { id, pubkey, kind, target? } with 64-hex ids`);
    }
    if (request.channel == null) errors.push("observed needs a channel");
  }
  const safeId = isSafeId(rawId) ? rawId : basenameId(filename || "invalid.json");
  return { valid: errors.length === 0, id: safeId, errors };
}

export class WakeScanner {
  constructor({ wakeDir, runWake, isStopping = null, intervalMs = SCAN_INTERVAL_MS, unwatchedMs = UNWATCHED_INTERVAL_MS, watch = watchDir, clock = Date.now, log = console } = {}) {
    this.wakeDir = wakeDir;
    this.resultsDir = path.join(wakeDir, "results");
    this.acceptedDir = path.join(wakeDir, "accepted");
    this.lastPrune = 0;
    this.tookOver = false;
    this.runWake = runWake;
    this.isStopping = isStopping;
    this.intervalMs = intervalMs;
    this.log = log;
    this.unwatchedMs = unwatchedMs;
    this.watch = watch;
    this.clock = clock;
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
    /** id → { request, until, firstAt, began }: wakes that wait for a usage limit. */
    this.held = new Map();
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

  /**
   * Take wake `id` for this agent, once across the control socket, wake files
   * and every runner process sharing this wake dir. False: it already ran here.
   */
  async markAccepted(id) {
    try {
      await fs.mkdir(this.acceptedDir, { recursive: true, mode: 0o700 });
      const handle = await fs.open(path.join(this.acceptedDir, id), "wx", 0o600);
      await handle.close();
      return true;
    } catch (error) {
      if (error?.code === "EEXIST") return false;
      // Can't record it: run it anyway rather than lose it.
      this.log.error?.(`wake ${id}: couldn't record it as taken: ${error.message}`);
      return true;
    }
  }

  async pruneAccepted(now = Date.now()) {
    if (now - this.lastPrune < ACCEPTED_TTL_MS / 2) return;
    this.lastPrune = now;
    const names = await fs.readdir(this.acceptedDir).catch(() => []);
    for (const name of names) {
      const file = path.join(this.acceptedDir, name);
      const stat = await fs.stat(file).catch(() => null);
      if (stat && now - stat.mtimeMs > ACCEPTED_TTL_MS) await fs.rm(file, { force: true }).catch(() => {});
    }
  }

  /**
   * A wake handed over the control socket (`{op: "wake"}`). Resolves once it is
   * queued, which is the orchestrator's ack: it then writes no wake file.
   */
  async submit(request) {
    // Refused while stopping: orch writes the file, and the next runner reads it.
    if (this.closed || this.isStopping?.()) return { error: "wakes are stopping" };
    const validation = validateWakeRequest(request);
    if (!validation.valid) return { error: validation.errors.join("; ") };
    const id = validation.id;
    if (!(await this.markAccepted(id))) return { accepted: true, id, duplicate: true };
    // On disk before the ack, as a claimed wake file: a crash must not lose it.
    let claim = path.join(this.wakeDir, `.${Date.now()}-${id}.json.${process.pid}.${randomUUID()}.claimed`);
    heldClaims.add(claim);
    try {
      await writePrivateJson(claim, request);
    } catch (error) {
      this.log.error?.(`wake ${id}: couldn't save it: ${error.message}`);
      heldClaims.delete(claim);
      claim = null;
    }
    this.track(this.enqueueClaim(claim, { request, id }));
    return { accepted: true, id };
  }

  track(work) {
    this.inFlight.add(work);
    work.finally(() => this.inFlight.delete(work)).catch((error) => this.log.error?.(`wake scanner: ${error.message}`));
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

  /** Once, at the first read: the wakes a runner that is gone left behind (TAKEOVER_MAX_AGE_MS). */
  async takeOver() {
    const items = [];
    for (const name of (await fs.readdir(this.wakeDir).catch(() => [])).sort()) {
      const match = CLAIM_RE.exec(name);
      const left = path.join(this.wakeDir, name);
      if (!match || heldClaims.has(left) || await runnerAlive(Number(match[2]), path.basename(path.dirname(path.resolve(this.wakeDir))))) continue;
      const [, file, , again] = match;
      const stat = await fs.stat(left).catch(() => null);
      if (!stat) continue;
      const claim = path.join(this.wakeDir, `.${file}.${process.pid}.${randomUUID()}.again.claimed`);
      heldClaims.add(claim);
      // The rename decides: whoever does it has the wake.
      if (!(await fs.rename(left, claim).then(() => true, () => false))) { heldClaims.delete(claim); continue; }
      const parsed = await this.readClaim(claim, file);
      if (!parsed) { heldClaims.delete(claim); continue; }
      const { id } = parsed;
      // It ended after all; only the file was left.
      const ended = await fs.stat(path.join(this.resultsDir, `${id}.json`)).then(() => true, () => false);
      const lost = again ? "the agent stopped twice while this was running"
        : Date.now() - stat.mtimeMs > TAKEOVER_MAX_AGE_MS ? "the agent stopped while this was running, too long ago to run it again"
          : "";
      if (ended || lost || isDelegatedTurn(id) || this.held.has(id)) {
        if (!ended && !this.held.has(id) && !isDelegatedTurn(id)) {
          this.log.warn?.(`wake ${id}: ${lost}; not run again`);
          await this.writeResult({ id, turn_id: null, outcome: "lost", detail: lost, finished_at: Math.floor(Date.now() / 1000) });
        }
        await fs.rm(claim, { force: true });
        heldClaims.delete(claim);
        continue;
      }
      this.log.warn?.(`wake ${id}: the agent stopped while this was running; running it once more`);
      await fs.rm(path.join(this.acceptedDir, id), { force: true }).catch(() => {});
      await this.markAccepted(id);
      items.push({ claim, ...parsed, began: true });
    }
    for (const group of joinResults(items)) this.track(this.enqueueGroup(group));
  }

  // ---------- wakes that wait for a usage limit ----------

  async loadHeld() {
    for (const name of await fs.readdir(this.wakeDir).catch(() => [])) {
      if (!name.startsWith(".held-") || !name.endsWith(".json")) continue;
      const file = path.join(this.wakeDir, name);
      try {
        const { request, until, firstAt, began } = JSON.parse(await fs.readFile(file, "utf8"));
        const { valid, id, errors } = validateWakeRequest(request);
        if (!valid || name !== heldName(id)) throw new Error(errors.join("; ") || "another id");
        this.held.set(id, { request, until: Number(until) || 0, firstAt: Number(firstAt) || this.clock(), began: began === true });
      } catch (error) {
        this.log.error?.(`wake scanner: ${name}: ${error.message}; removed`);
        await fs.rm(file, { force: true }).catch(() => {});
      }
    }
  }

  /** Keep `request` until `until` (ms). An older one that says the same there gives way to it. */
  async hold(request, { until, firstAt = this.clock(), began = false }) {
    const id = String(request.id);
    for (const [other, entry] of this.held) {
      if (other !== id && entry.request.prompt === request.prompt && entry.request.channel === request.channel && entry.request.root === request.root) {
        await this.endHeld(other, "cancelled", "a newer one with the same prompt waits for the usage limit");
      }
    }
    const entry = { request, until, firstAt, began };
    await writePrivateJson(path.join(this.wakeDir, heldName(id)), entry);
    this.held.set(id, entry);
    if (this.held.size > MAX_HELD) await this.endHeld(this.held.keys().next().value, "lost", "too many wakes wait for the usage limit");
  }

  async endHeld(id, outcome, detail) {
    this.held.delete(id);
    if (outcome === "lost") this.log.warn?.(`wake ${id}: ${detail}; not run`);
    await this.writeResult({ id, turn_id: null, outcome, detail, finished_at: Math.floor(Date.now() / 1000) }).catch(() => {});
    await fs.rm(path.join(this.wakeDir, heldName(id)), { force: true }).catch(() => {});
  }

  /** /stop in chat (or thread) `key`; "" = everywhere; `before` (ms): only those that wait since then. How many were dropped. */
  async dropHeld(key, before = Infinity) {
    const over = [...this.held].filter(([, { request, firstAt }]) => {
      if (firstAt > before) return false;
      const scope = `${request.channel ?? ""}${request.root ? `_${request.root}` : ""}`;
      return !key || scope === key || inChannelScope(scope, key);
    });
    for (const [id] of over) await this.endHeld(id, "cancelled", "stopped while it waited for the usage limit");
    return over.length;
  }

  /** The limit may be over: try them all at the next look. Still limited, each is refused without a call. */
  retryHeld() {
    if (!this.held.size || this.closed) return;
    for (const entry of this.held.values()) entry.until = 0;
    this.scan();
  }

  async runHeld(now = this.clock()) {
    const due = [...this.held].filter(([, entry]) => entry.until <= now).sort(([, a], [, b]) => a.firstAt - b.firstAt);
    const items = [];
    for (const [id, { request, firstAt, began }] of due) {
      if (this.closed) break;
      if (now - firstAt > HELD_MAX_AGE_MS) { await this.endHeld(id, "lost", "the usage limit lasted too long"); continue; }
      const claim = path.join(this.wakeDir, `.${Date.now()}-${id}.json.${process.pid}.${randomUUID()}.claimed`);
      heldClaims.add(claim);
      this.held.delete(id);
      if (!(await fs.rename(path.join(this.wakeDir, heldName(id)), claim).then(() => true, () => false))) { heldClaims.delete(claim); continue; }
      await fs.utimes(claim, new Date(), new Date()).catch(() => {}); // its age counts from this try (takeOver)
      items.push({ claim, request, id, firstAt, began });
    }
    for (const group of joinResults(items)) this.track(this.enqueueGroup(group));
  }

  async scanDir() {
    if (!this.tookOver) {
      this.tookOver = true;
      await this.loadHeld();
      await this.takeOver();
    }
    await this.runHeld();
    const files = (await fs.readdir(this.wakeDir, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile() && isWakeFile(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const name of files) {
      if (this.closed) break;
      const source = path.join(this.wakeDir, name);
      const claim = path.join(this.wakeDir, `.${name}.${process.pid}.${randomUUID()}.claimed`);
      heldClaims.add(claim);
      try { await fs.rename(source, claim); }
      catch (error) { heldClaims.delete(claim); if (error?.code === "ENOENT") continue; throw error; }
      const parsed = await this.readClaim(claim, name);
      if (!parsed) { heldClaims.delete(claim); continue; }
      if (!(await this.markAccepted(parsed.id))) {
        // Already delivered over the control socket (the orchestrator wrote the
        // file after an ack it didn't get): drop the copy.
        await fs.rm(claim, { force: true });
        heldClaims.delete(claim);
        continue;
      }
      this.track(this.enqueueClaim(claim, parsed));
    }
    await this.pruneAccepted().catch(() => {});
  }

  async readClaim(claim, filename) {
    let request;
    let validation;
    try {
      const stat = await fs.stat(claim);
      if (stat.size > MAX_REQUEST_BYTES) throw new Error("wake request exceeds 64 KB");
      request = JSON.parse(await fs.readFile(claim, "utf8"));
      // One that waited for a usage limit (hold) when its runner stopped.
      if (request?.request && Number.isFinite(request.firstAt)) request = request.request;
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

  enqueueClaim(claim, item) { return this.enqueueGroup([{ claim, ...item }]); }

  /** Run `items` ({ claim, request, id, firstAt, began }; joinResults) as one turn. Each keeps its own claim and gets its own result. */
  enqueueGroup(items) {
    const request = joinedRequest(items);
    const { id } = items[0];
    const began = items.some((item) => item.began);
    const scope = request.channel ? `${request.channel}${request.root ? `_${request.root}` : ""}` : "";
    const finished = async (result) => {
      for (const item of items) await this.writeResult({ ...result, id: item.id, finished_at: Math.floor(Date.now() / 1000) });
    };
    const run = async () => {
      if (scope) this.activeScopes.add(scope);
      try {
        const result = await this.runWake?.(request, { id, scope, wake: true, independent: !scope, ...(began ? { began } : {}) });
        if (result?.outcome === "held") {
          for (const item of items) await this.hold(item.request, { until: result.until, ...(item.firstAt ? { firstAt: item.firstAt } : {}), began: began || result.began === true });
          return;
        }
        // This runner is stopping: the claims stay for the next one, which starts them afresh.
        if (result?.restarted && scope && items.every((item) => item.claim && !isDelegatedTurn(item.id))) {
          for (const item of items) {
            const left = path.join(this.wakeDir, `.${Date.now()}-${item.id}.json.${process.pid}.${randomUUID()}.claimed`);
            // Where that fails, the claim itself stays, and counts as one a crash left.
            if (await fs.rename(item.claim, left).then(() => true, () => false)) heldClaims.delete(item.claim);
            item.claim = null;
          }
          return;
        }
        await finished({
          turn_id: result?.turnId ?? result?.turn_id ?? null,
          outcome: ["ok", "cancelled", "timeout", "error", "invalid"].includes(result?.outcome) ? result.outcome : "ok",
          detail: result?.detail ? String(result.detail).slice(0, 2_000) : "",
        });
      } catch (error) {
        await finished({ turn_id: null, outcome: "error", detail: String(error?.message ?? error).slice(0, 2_000) });
      } finally {
        if (scope) this.activeScopes.delete(scope);
        for (const { claim } of items) {
          if (!claim) continue;
          await fs.rm(claim, { force: true });
          heldClaims.delete(claim);
        }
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
export { ACCEPTED_TTL_MS, MAX_REQUEST_BYTES, SCAN_INTERVAL_MS };
