// One-time move of Claude, Hermes and Antigravity agents from the legacy
// "acp" harness (patched buzz-acp + acp-proxy + the claude-agent-acp /
// hermes-acp / agy shims) to the native runner, and its rollback.
//
// buzz-host runs migrateAgents() at start. An agent moves when its runtime
// has a native driver, its meta.json harness is unset or "acp", and it has
// no `harnessMigration` record yet. The record
//   { from: "acp" | "unset", to: "native", at: <ISO> }
// marks it as done, so an agent the owner rolls back afterwards
// (`buzz-host harness set <agent> acp`, `buzz-host harness rollback`) stays
// on acp. Rollback adds `rolledBackAt`.
//
// Codex (and Pi / Goose, which buzz-host doesn't wire yet) have no native
// driver: they are never touched and keep the legacy harness.
//
// Opt out of the automatic move with BUZZ_HOST_HARNESS_MIGRATION=off in
// buzz-host's environment, or "harnessMigration": false in config.json. The
// agents then keep the legacy harness: one with no harness in meta.json (which
// would now default to native) is pinned to "acp" explicitly (pinLegacyAgents),
// and still moves once the opt-out is lifted.
//
// Rollback window: the legacy harness for these three runtimes is kept only
// until the next release, which removes it together with this module's
// rollback path.
import { randomBytes } from "node:crypto";
import path from "node:path";
import { NATIVE_DRIVER_RUNTIMES } from "./runner/drivers/registry.mjs";

const HEX64 = /^[0-9a-f]{64}$/;
const OFF = new Set(["off", "0", "false", "no"]);

/** True when the owner turned the automatic move off (env or config.json). */
export function migrationDisabled(env = process.env, rawConfig = {}) {
  const flag = String(env?.BUZZ_HOST_HARNESS_MIGRATION ?? "").trim().toLowerCase();
  return OFF.has(flag) || rawConfig?.harnessMigration === false;
}

/** Whether `meta` is due for the move: a native-driver runtime still on (or defaulting to) acp, never migrated. */
export function needsMigration(meta) {
  if (!meta || typeof meta !== "object") return false;
  if (!NATIVE_DRIVER_RUNTIMES.has(String(meta.runtime ?? ""))) return false;
  if (meta.harness === "native") return false;
  return !meta.harnessMigration;
}

/** `meta` moved to native, with the migration record. */
export function migratedMeta(meta, now = new Date()) {
  const from = meta.harness === "acp" ? "acp" : "unset";
  return { ...meta, harness: "native", harnessMigration: { from, to: "native", at: now.toISOString() } };
}

/** `meta` rolled back to the legacy harness; the record stays so the next start doesn't move it again. */
export function rolledBackMeta(meta, now = new Date()) {
  const record = meta.harnessMigration && typeof meta.harnessMigration === "object"
    ? meta.harnessMigration
    : { from: "unset", to: "native", at: now.toISOString() };
  return { ...meta, harness: "acp", harnessMigration: { ...record, rolledBackAt: now.toISOString() } };
}

/**
 * Record an explicit harness choice so the start-up move leaves it alone:
 * picking acp on a native-driver runtime counts as a rollback, picking
 * native clears a previous rollback mark.
 */
export function withHarnessChoice(meta, harness, now = new Date()) {
  if (harness === "acp" && NATIVE_DRIVER_RUNTIMES.has(String(meta.runtime ?? ""))) return rolledBackMeta(meta, now);
  if (harness === "native" && meta.harnessMigration?.rolledBackAt) {
    const { rolledBackAt: _dropped, ...record } = meta.harnessMigration;
    return { ...meta, harness, harnessMigration: record };
  }
  return { ...meta, harness };
}

async function writePrivateAtomic(fs, file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, text, { mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => {});
  await fs.rename(tmp, file);
}

async function readMetas(fs, dataDir) {
  const names = (await fs.readdir(dataDir).catch(() => [])).filter((name) => HEX64.test(name));
  const out = [];
  for (const name of names.sort()) {
    const file = path.join(dataDir, name, "meta.json");
    try {
      out.push({ file, meta: JSON.parse(await fs.readFile(file, "utf8")) });
    } catch {}
  }
  return out;
}

const row = (meta, from) => ({
  pubkey: meta.pubkey,
  name: meta.name ?? "",
  runtime: meta.runtime ?? "",
  from,
  activated: meta.activated === true,
  sandboxed: (meta.runner || "host") !== "host",
});

/**
 * Move every due agent under `dataDir` to native. Returns one row per agent
 * moved (`{pubkey, name, runtime, from, activated, sandboxed, meta}`), and
 * logs each move. `dryRun` reports without writing.
 */
export async function migrateAgents({ fs, dataDir, now = new Date(), log = () => {}, dryRun = false }) {
  const moved = [];
  for (const { file, meta } of await readMetas(fs, dataDir)) {
    if (!needsMigration(meta)) continue;
    const next = migratedMeta(meta, now);
    if (!dryRun) await writePrivateAtomic(fs, file, `${JSON.stringify(next, null, 2)}\n`);
    const entry = { ...row(meta, next.harnessMigration.from), meta: next };
    moved.push(entry);
    log(
      `harness migration: agent ${String(meta.pubkey ?? "").slice(0, 8)} (${meta.name ?? "?"}, ${meta.runtime}) ` +
        `${entry.from} -> native${dryRun ? " (dry run)" : ""}; roll back with \`buzz-host harness set ${String(meta.pubkey ?? "").slice(0, 12)} acp\``,
    );
  }
  return moved;
}

/**
 * The opt-out: pin due agents with no harness in meta.json to "acp", so the
 * new native default doesn't move them. No migration record, so they move
 * once the opt-out is lifted. Returns the rows pinned.
 */
export async function pinLegacyAgents({ fs, dataDir, log = () => {} }) {
  const pinned = [];
  for (const { file, meta } of await readMetas(fs, dataDir)) {
    if (!needsMigration(meta) || meta.harness === "acp") continue;
    const next = { ...meta, harness: "acp" };
    await writePrivateAtomic(fs, file, `${JSON.stringify(next, null, 2)}\n`);
    pinned.push({ ...row(meta, "unset"), meta: next });
    log(`harness migration off: agent ${String(meta.pubkey ?? "").slice(0, 8)} (${meta.name ?? "?"}, ${meta.runtime}) kept on acp`);
  }
  return pinned;
}

/**
 * Roll migrated agents back to acp: those in `pubkeys`, else every agent the
 * migration moved that is still native. Returns the rows rolled back.
 */
export async function rollbackAgents({ fs, dataDir, pubkeys = null, now = new Date(), log = () => {}, dryRun = false }) {
  const wanted = pubkeys ? new Set(pubkeys) : null;
  const rolled = [];
  for (const { file, meta } of await readMetas(fs, dataDir)) {
    if (wanted ? !wanted.has(meta.pubkey) : !meta.harnessMigration || meta.harnessMigration.rolledBackAt) continue;
    if (!NATIVE_DRIVER_RUNTIMES.has(String(meta.runtime ?? "")) || meta.harness !== "native") continue;
    const next = rolledBackMeta(meta, now);
    if (!dryRun) await writePrivateAtomic(fs, file, `${JSON.stringify(next, null, 2)}\n`);
    rolled.push({ ...row(meta, "native"), meta: next });
    log(`harness rollback: agent ${String(meta.pubkey ?? "").slice(0, 8)} (${meta.name ?? "?"}, ${meta.runtime}) native -> acp${dryRun ? " (dry run)" : ""}`);
  }
  return rolled;
}

/** Legacy shim per runtime (server/shims/), as RUNTIMES in buzz-host.mjs names them. */
const LEGACY_SHIMS = Object.freeze({ claude: "claude-agent-acp", codex: "codex-acp", hermes: "hermes-acp", antigravity: "antigravity-acp" });

/**
 * What a host-run agent on `runtime` would miss under the legacy harness:
 * bin/buzz-acp, bin/acp-proxy, its shim and, for Claude and Codex, the npm
 * ACP adapter. Fresh installs no longer get claude-agent-acp, so a Claude
 * rollback there has nothing to run. `[]` when everything is in place.
 */
export async function legacyHarnessMissing({ fs, lib, runtime }) {
  const wanted = [path.join(lib, "bin", "buzz-acp"), path.join(lib, "bin", "acp-proxy")];
  if (LEGACY_SHIMS[runtime]) wanted.push(path.join(lib, "shims", LEGACY_SHIMS[runtime]));
  if (runtime === "claude") wanted.push(path.join(lib, "npm", "node_modules", ".bin", "claude-agent-acp"));
  if (runtime === "codex") wanted.push(path.join(lib, "npm", "node_modules", ".bin", "codex-acp"));
  const missing = [];
  for (const file of wanted) {
    try {
      await fs.access(file);
    } catch {
      missing.push(file);
    }
  }
  return missing;
}
