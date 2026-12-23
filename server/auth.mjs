// Multi-tenant authentication, guest token storage, and per-owner access control for buzz-host.
//
// Three caller roles:
//   - "admin": authenticated either via Tailscale-User-Login on the tailnet-only listener,
//              or via an admin access token (`bha_<48hex>`) sent in the `auth` RPC on the
//              token listener (works over server-only Tailscale Funnel, zrok, or any
//              wss:// proxy, so client devices need no Tailscale). Full access to host &
//              sandbox agents, desktops, orchestrator, links, and tokens.
//   - "guest": authenticated via a per-friend opaque token (`bhg_<48hex>`) sent in the
//              initial WebSocket `auth` RPC (never in URL query params). Strictly scoped
//              to their own Docker-sandboxed agents within per-token caps.
//   - "delegate": authenticated via a peer-host delegate token (`bhd_<48hex>`), minted by
//              the owner on B for host A. Uses an explicit allow-list (`auth` and
//              `delegate.*`), requires a pre-bound ownerPubkey and expiry, and can never
//              escalate to admin or guest methods.
//
// A token's role is fixed when it is minted and stored with its hash. The secret's
// prefix must match the stored role, so a guest token can never act as an admin one.
//
// Security properties:
//   - Plaintext tokens are NEVER stored on disk (only sha256 hashes with timing-safe lookup).
//   - Guest listener ignores Tailscale-User-Login completely so a proxy misconfiguration
//     can never escalate public Funnel traffic to admin.
//   - Supports pre-bound ownerPubkey OR bind-on-first-activate (TOFU) locked permanently
//     to the first cryptographically attested Buzz owner pubkey.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "./file-lock.mjs";
import { enforceGuestQuotaRecovery } from "./quota-recovery.mjs";
import { CODEX_UNSUPPORTED } from "./runner/drivers/registry.mjs";

const HEX64 = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const TOKEN_PREFIXES = { guest: "bhg_", admin: "bha_", delegate: "bhd_" };
const TOKEN_RE = /^(bhg|bha|bhd)_[0-9a-f]{48}$/;
const TOKEN_ID_RE = /^tok_[0-9a-f]{12}$/;

export const DEFAULT_GUEST_MAX_AGENTS = 2;
export const DEFAULT_GUEST_MAX_CONCURRENCY = 2;
export const DEFAULT_GUEST_RUNTIMES = ["hermes", "claude", "antigravity"];
export const DEFAULT_DELEGATE_RUNTIMES = ["claude", "hermes", "antigravity"];
export const DEFAULT_DELEGATE_MAX_CONCURRENCY = 2;
export const DEFAULT_DELEGATE_MAX_TASK_MS = 7_200_000;
export const DEFAULT_DELEGATE_EXPIRES_DAYS = 90;
export const MAX_DELEGATE_EXPIRES_DAYS = 365;
const VALID_RUNTIMES = new Set(["claude", "hermes", "antigravity"]);
const VALID_DELEGATE_ACCESS = new Set(["sandboxed", "host"]);

export const DELEGATE_ALLOWED_METHODS = new Set([
  "auth",
  "delegate.hello",
  "delegate.start",
  "delegate.followup",
  "delegate.cancel",
  "delegate.release",
  "delegate.sync",
]);

// Automatic same-owner pairing (pairing.mjs): callable before `auth`. They
// check the caller's owner-attested machine key themselves and only ever mint
// a delegate token.
export const PUBLIC_PAIRING_METHODS = new Set(["pair.challenge", "pair.request"]);

export const DESKTOP_METHODS = new Set([
  "desktop.status",
  "desktop.set",
  "desktop.start",
  "desktop.stop",
  "desktop.snapshot",
  "desktop.view",
  "desktop.lease",
]);

// orchestrator.* is not here: a guest may turn Orchestrator on for agents it
// owns (buzz-host.mjs checks ownership; orchestrator.mjs keeps a sandboxed
// orchestrator to its owner's other sandboxed agents).
export const ADMIN_ONLY_METHODS = new Set([
  "hermes.profiles",
  // Read-only: custom runtime definitions are written only by `buzz-host runtimes` at a shell.
  "runtimes.list",
  "tokens.create",
  "tokens.createDelegate",
  "tokens.list",
  "tokens.update",
  "tokens.revoke",
  "machine.attest",
  "links.add",
  "links.list",
  "links.update",
  "links.remove",
  "links.test",
  "links.pair",
  "pairing.status",
  "pairing.set",
  "host.update.status",
  "host.update.start",
  "workspaces.next",
  "workspaces.answer",
  // The iroh gateway's approved devices: who may reach this machine's relay.
  "gateway.devices.list",
  "gateway.devices.approve",
  "gateway.devices.remove",
  "gateway.devices.rename",
  // Pairing a new device with the gateway (gateway-pairing.mjs).
  "gateway.pair.start",
  "gateway.pair.status",
  "gateway.pair.confirm",
  "gateway.pair.cancel",
  "gateway.pair.list",
  // This computer's Claude (claude-rpc.mjs): its sign-in, API key and on/off are the owner's.
  "claude.status",
  "claude.progress",
  "claude.install.start",
  "claude.install.cancel",
  "claude.signin.start",
  "claude.signin.cancel",
  "claude.signin.code",
  "claude.key.set",
  "claude.key.remove",
  "claude.set",
]);

export function hashToken(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

function safeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function checkLabel(label) {
  const clean = String(label ?? "").trim();
  if (!clean || clean.length > 80) throw new Error("Token label must be 1-80 characters");
  return clean;
}

function checkOptionalPubkey(pubkey) {
  if (pubkey === undefined || pubkey === null || pubkey === "") return null;
  const clean = String(pubkey).trim().toLowerCase();
  if (!HEX64.test(clean)) throw new Error("ownerPubkey must be a 64-character hex pubkey");
  return clean;
}

function checkCap(value, fallback, min, max, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function checkAllowedRuntimes(value, fallback = DEFAULT_GUEST_RUNTIMES) {
  if (value === undefined || value === null) return [...fallback];
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("allowedRuntimes must be a non-empty list");
  }
  const out = [];
  for (const item of value) {
    const clean = String(item ?? "").trim().toLowerCase();
    if (clean === "codex") continue; // released apps still list it; hosts don't run it any more
    if (!VALID_RUNTIMES.has(clean)) throw new Error(`Unknown runtime in allowedRuntimes: "${clean}"`);
    if (!out.includes(clean)) out.push(clean);
  }
  if (!out.length) throw new Error(CODEX_UNSUPPORTED);
  return out;
}

/**
 * Parse a delegate token expiry: ISO timestamp, Unix ms, or shorthand duration
 * ("90d", "24h", "30m"). Defaults to 90 days; capped at 365 days from `now`.
 */
export function parseExpiresAt(
  value,
  { now = Date.now(), defaultDays = DEFAULT_DELEGATE_EXPIRES_DAYS, maxDays = MAX_DELEGATE_EXPIRES_DAYS } = {},
) {
  const maxMs = maxDays * 86_400_000;
  let ts;
  if (value === undefined || value === null || value === "") {
    ts = now + defaultDays * 86_400_000;
  } else if (typeof value === "number" && Number.isFinite(value)) {
    ts = value;
  } else {
    const raw = String(value).trim();
    const dur = /^(\d+)\s*([smhd])$/i.exec(raw);
    if (dur) {
      const amount = Number(dur[1]);
      const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[dur[2].toLowerCase()];
      if (!Number.isFinite(amount) || amount <= 0) throw new Error(`Invalid expires duration: "${raw}"`);
      ts = now + amount * unit;
    } else {
      ts = Date.parse(raw);
      if (!Number.isFinite(ts)) throw new Error(`Invalid expiresAt timestamp or duration: "${raw}"`);
    }
  }
  if (ts <= now) throw new Error("expiresAt must be in the future");
  if (ts - now > maxMs) throw new Error(`expiresAt cannot exceed ${maxDays} days from now`);
  return new Date(ts).toISOString();
}

export function isTokenExpired(record, now = Date.now()) {
  if (!record?.expiresAt) return false;
  const ts = Date.parse(record.expiresAt);
  return !Number.isFinite(ts) || ts <= now;
}

function checkDelegateAgents(agents) {
  if (agents === undefined || agents === null || agents === "" || agents === "all") return "all";
  if (typeof agents === "string") {
    const clean = agents.trim().toLowerCase();
    if (clean === "all") return "all";
    const items = clean.split(",").map((s) => s.trim()).filter(Boolean);
    return checkDelegateAgents(items);
  }
  if (!Array.isArray(agents) || agents.length === 0) {
    throw new Error('agents must be "all" or a non-empty list of 64-hex pubkeys');
  }
  const out = [];
  for (const item of agents) {
    const pk = String(item ?? "").trim().toLowerCase();
    if (!HEX64.test(pk)) throw new Error(`Invalid agent pubkey in delegate token: "${item}"`);
    if (!out.includes(pk)) out.push(pk);
  }
  return out;
}

function checkDelegateAccess(access) {
  const clean = access === undefined || access === null || access === "" ? "sandboxed" : String(access).trim().toLowerCase();
  if (!VALID_DELEGATE_ACCESS.has(clean)) {
    throw new Error(`access must be "sandboxed" or "host", not "${access}"`);
  }
  return clean;
}

function checkDelegateWorkspaces(workspaces) {
  if (workspaces === undefined || workspaces === null || workspaces === "") return [];
  const rawList =
    typeof workspaces === "string"
      ? workspaces.split(",").map((s) => s.trim()).filter(Boolean)
      : workspaces;
  if (!Array.isArray(rawList)) throw new Error("workspaces must be a list of paths");
  const out = [];
  for (const item of rawList) {
    const clean = String(item ?? "").trim();
    if (!clean || clean.includes("\0")) throw new Error(`Invalid workspace path: "${item}"`);
    if (!clean.startsWith("/") && clean !== "~" && !clean.startsWith("~/")) {
      throw new Error(`Workspace prefix must be an absolute or ~/ path: "${clean}"`);
    }
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

function checkOptionalMachineId(value) {
  if (value === undefined || value === null || value === "") return null;
  const clean = String(value).trim().toLowerCase();
  if (!UUID_RE.test(clean)) throw new Error("peerMachineId must be a valid UUID");
  return clean;
}

/**
 * The stored role: "admin", "guest", or "delegate".
 * Records written before the role field existed (undefined/null) count as "guest".
 * Unknown role strings return null and are refused.
 */
export function tokenRole(record) {
  if (!record || typeof record !== "object") return null;
  if (record.role === undefined || record.role === null) return "guest";
  if (record.role === "admin" || record.role === "guest" || record.role === "delegate") {
    return record.role;
  }
  return null;
}

/**
 * Runtimes a sandboxed agent's guest token allows, or null when no guest token
 * covers the agent (the host owner's own agents: no extra limit).
 * - Made with a guest token (`createdByTokenId`): that token's list; none once
 *   it is revoked or deleted.
 * - Otherwise (the admin made it or gave it to a guest): every guest token bound
 *   to the agent's owner. The live ones' lists combined; none if all are revoked.
 * `tokens` is the token store's list() output.
 */
export function guestRuntimeLimit(tokens, meta) {
  const guests = (Array.isArray(tokens) ? tokens : []).filter((t) => t && tokenRole(t) === "guest");
  const allowed = (t) => (Array.isArray(t.allowedRuntimes) ? t.allowedRuntimes : []);
  if (meta?.createdByTokenId) {
    const token = guests.find((t) => t.id === meta.createdByTokenId);
    return token && !token.revokedAt ? [...allowed(token)] : [];
  }
  const owner = String(meta?.owner ?? "").toLowerCase();
  if (!owner) return null;
  const bound = guests.filter((t) => String(t.ownerPubkey ?? "").toLowerCase() === owner);
  if (!bound.length) return null;
  return [...new Set(bound.filter((t) => !t.revokedAt).flatMap(allowed))];
}

/**
 * Whether an agent is a guest's: made with a guest token, or for or given to a
 * guest (its owner pubkey bound to a guest token). `tokens` is list() output,
 * or null when the tokens can't be read, which counts as yes. buzz-host's guest
 * caps and the `buzz-host mounts` CLI both use this.
 */
export function isGuestAgentFor(tokens, meta) {
  if (meta?.createdByTokenId) return true;
  return !tokens || guestRuntimeLimit(tokens, meta) !== null;
}

export function publicTokenView(record) {
  const role = tokenRole(record);
  if (role === "admin") {
    return {
      id: record.id,
      label: record.label,
      ownerPubkey: record.ownerPubkey || null,
      role: "admin",
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt || null,
      revokedAt: record.revokedAt || null,
    };
  }
  if (role === "delegate") {
    return {
      id: record.id,
      label: record.label,
      ownerPubkey: record.ownerPubkey,
      role: "delegate",
      peerMachineId: record.peerMachineId || null,
      // Automatic pairing (pairing.mjs): the peer's machine key, the token
      // that replaced this one on re-pair, and whether the owner cleared the
      // re-pair block a hand revoke sets.
      pairedMachinePubkey: record.pairedMachinePubkey || null,
      supersededBy: record.supersededBy || null,
      pairBlockCleared: record.pairBlockCleared === true,
      agents: record.agents === "all" ? "all" : [...(record.agents || [])],
      allowedRuntimes: [...(record.allowedRuntimes || [])],
      access: record.access || "sandboxed",
      workspaces: [...(record.workspaces || [])],
      maxConcurrency: record.maxConcurrency,
      maxTaskMs: record.maxTaskMs,
      expiresAt: record.expiresAt,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt || null,
      revokedAt: record.revokedAt || null,
    };
  }
  if (role !== "guest") return null;
  return {
    id: record.id,
    label: record.label,
    ownerPubkey: record.ownerPubkey || null,
    role: "guest",
    maxAgents: record.maxAgents,
    maxConcurrency: record.maxConcurrency,
    allowedRuntimes: [...record.allowedRuntimes],
    allowHostDesktop: record.allowHostDesktop === true,
    allowSandboxDesktop: sandboxDesktopAllowed(record),
    // The admin's Buzz pubkey that sent the invite (shown to the guest as "Shared by").
    invitedBy: record.invitedBy || null,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt || null,
    revokedAt: record.revokedAt || null,
  };
}

/**
 * What Buzz (the `tokens.create` / `tokens.update` RPCs) may ask for when it
 * shares this machine: sandboxed guests only. A host-runner ("trusted") guest
 * or an admin token is made with the `buzz-host tokens` CLI on the machine
 * itself, never from an app connection.
 */
export function assertSandboxedShare(params) {
  if (params?.allowHostDesktop === true) {
    throw new Error("Sharing from Buzz is sandboxed only: host access can't be granted here (use `buzz-host tokens` on the machine)");
  }
  if (params?.role !== undefined && params.role !== "guest") {
    throw new Error("Sharing from Buzz makes guest accounts only (admin tokens come from `buzz-host tokens create-admin`)");
  }
}

/** Guest tokens get a sandboxed desktop unless it was turned off (`false`);
 *  tokens made before the flag existed count as on. */
export function sandboxDesktopAllowed(record) {
  return record?.allowSandboxDesktop !== false;
}

export function buildInviteUrl(publicUrl, token) {
  if (!publicUrl) return "";
  const clean = String(publicUrl).replace(/#.*$/, "").trim();
  return `${clean}#token=${token}`;
}

export function createTokenStore({ filePath }) {
  async function readAll() {
    try {
      const parsed = JSON.parse(await fs.readFile(filePath, "utf8"));
      return Array.isArray(parsed?.tokens) ? parsed.tokens : [];
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  async function writeAll(tokens) {
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify({ version: 1, tokens }, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, filePath);
  }

  async function mutate(fn) {
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    return withFileLock(filePath, async () => {
      const tokens = await readAll();
      const result = await fn(tokens);
      await writeAll(tokens);
      return result;
    });
  }

  async function create({
    label,
    ownerPubkey,
    maxAgents,
    maxConcurrency,
    allowedRuntimes,
    allowHostDesktop = false,
    allowSandboxDesktop = true,
    invitedBy,
  } = {}) {
    const cleanLabel = checkLabel(label);
    const cleanOwner = checkOptionalPubkey(ownerPubkey);
    const cleanInvitedBy = checkOptionalPubkey(invitedBy);
    const cleanMaxAgents = checkCap(maxAgents, DEFAULT_GUEST_MAX_AGENTS, 1, 20, "maxAgents");
    const cleanMaxConc = checkCap(maxConcurrency, DEFAULT_GUEST_MAX_CONCURRENCY, 1, 8, "maxConcurrency");
    const cleanRuntimes = checkAllowedRuntimes(allowedRuntimes, DEFAULT_GUEST_RUNTIMES);
    const cleanAllowHostDesktop = allowHostDesktop === true;
    const cleanAllowSandboxDesktop = allowSandboxDesktop !== false;

    const token = `${TOKEN_PREFIXES.guest}${randomBytes(24).toString("hex")}`;
    const record = {
      id: `tok_${randomBytes(6).toString("hex")}`,
      label: cleanLabel,
      tokenHash: hashToken(token),
      ownerPubkey: cleanOwner,
      role: "guest",
      maxAgents: cleanMaxAgents,
      maxConcurrency: cleanMaxConc,
      allowedRuntimes: cleanRuntimes,
      allowHostDesktop: cleanAllowHostDesktop,
      // A desktop in the agent's own sidecar container (sandbox/desktop-sidecar.mjs):
      // a guest agent's desktop without running anything on the host as the owner.
      allowSandboxDesktop: cleanAllowSandboxDesktop,
      ...(cleanInvitedBy ? { invitedBy: cleanInvitedBy } : {}),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };

    await mutate((tokens) => {
      tokens.push(record);
    });

    return { token, record: publicTokenView(record) };
  }

  /** An admin access token: full host access over the token listener. Shown once. */
  async function createAdmin({ label, ownerPubkey } = {}) {
    const cleanLabel = checkLabel(label);
    const cleanOwner = checkOptionalPubkey(ownerPubkey);
    const token = `${TOKEN_PREFIXES.admin}${randomBytes(24).toString("hex")}`;
    const record = {
      id: `tok_${randomBytes(6).toString("hex")}`,
      label: cleanLabel,
      tokenHash: hashToken(token),
      ownerPubkey: cleanOwner,
      role: "admin",
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
    await mutate((tokens) => {
      tokens.push(record);
    });
    return { token, record: publicTokenView(record) };
  }

  /** A delegate token (`bhd_`): scoped cross-machine worker execution for one owner. Shown once. */
  async function createDelegate({
    label,
    ownerPubkey,
    peerMachineId,
    pairedMachinePubkey,
    agents = "all",
    allowedRuntimes,
    access = "sandboxed",
    workspaces = [],
    maxConcurrency,
    maxTaskMs,
    expiresAt,
    now = Date.now(),
  } = {}) {
    const cleanLabel = checkLabel(label);
    const cleanOwner = checkOptionalPubkey(ownerPubkey);
    if (!cleanOwner) throw new Error("ownerPubkey is required for delegate tokens");
    const cleanPeer = checkOptionalMachineId(peerMachineId);
    const cleanPairedKey = checkOptionalPubkey(pairedMachinePubkey);
    const cleanAgents = checkDelegateAgents(agents);
    const cleanRuntimes = checkAllowedRuntimes(allowedRuntimes, DEFAULT_DELEGATE_RUNTIMES);
    const cleanAccess = checkDelegateAccess(access);
    const cleanWorkspaces = checkDelegateWorkspaces(workspaces);
    const cleanMaxConc = checkCap(maxConcurrency, DEFAULT_DELEGATE_MAX_CONCURRENCY, 1, 8, "maxConcurrency");
    const cleanMaxTaskMs = checkCap(maxTaskMs, DEFAULT_DELEGATE_MAX_TASK_MS, 10_000, DEFAULT_DELEGATE_MAX_TASK_MS, "maxTaskMs");
    const cleanExpiresAt = parseExpiresAt(expiresAt, { now });

    const token = `${TOKEN_PREFIXES.delegate}${randomBytes(24).toString("hex")}`;
    const record = {
      id: `tok_${randomBytes(6).toString("hex")}`,
      label: cleanLabel,
      tokenHash: hashToken(token),
      ownerPubkey: cleanOwner,
      role: "delegate",
      peerMachineId: cleanPeer,
      ...(cleanPairedKey ? { pairedMachinePubkey: cleanPairedKey } : {}),
      agents: cleanAgents,
      allowedRuntimes: cleanRuntimes,
      access: cleanAccess,
      workspaces: cleanWorkspaces,
      maxConcurrency: cleanMaxConc,
      maxTaskMs: cleanMaxTaskMs,
      expiresAt: cleanExpiresAt,
      createdAt: new Date(now).toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };

    await mutate((tokens) => {
      tokens.push(record);
    });

    return { token, record: publicTokenView(record) };
  }

  async function verify(rawToken, { now = Date.now() } = {}) {
    if (typeof rawToken !== "string" || !TOKEN_RE.test(rawToken.trim())) return null;
    const clean = rawToken.trim();
    const candidateHash = hashToken(clean);
    const tokens = await readAll();
    let matched = null;
    for (const t of tokens) {
      if (safeHexEqual(t.tokenHash, candidateHash)) {
        matched = t;
      }
    }
    if (!matched || matched.revokedAt) return null;
    const role = tokenRole(matched);
    // The secret's prefix must agree with the role stored at mint time, and unknown
    // roles are refused: an edited or mixed-up record can never escalate privilege.
    if (!role || !clean.startsWith(TOKEN_PREFIXES[role])) return null;
    if (isTokenExpired(matched, now)) return null;

    // Best-effort lastUsedAt update.
    await mutate((list) => {
      const hit = list.find((t) => t.id === matched.id);
      if (hit && !hit.revokedAt) hit.lastUsedAt = new Date(now).toISOString();
    }).catch(() => {});

    return publicTokenView(matched);
  }

  async function getById(id) {
    if (typeof id !== "string" || !TOKEN_ID_RE.test(id)) return null;
    const tokens = await readAll();
    const hit = tokens.find((t) => t.id === id);
    return hit ? publicTokenView(hit) : null;
  }

  /** Permanently bind an unbound guest token to its first attested Buzz owner pubkey. */
  async function bindOwner(id, pubkey) {
    if (typeof id !== "string" || !TOKEN_ID_RE.test(id)) throw new Error("Invalid token id");
    const cleanOwner = checkOptionalPubkey(pubkey);
    if (!cleanOwner) throw new Error("ownerPubkey is required");

    return mutate((tokens) => {
      const hit = tokens.find((t) => t.id === id);
      if (!hit || hit.revokedAt) throw new Error("Access token has been revoked");
      if (tokenRole(hit) !== "guest") throw new Error("Only guest tokens bind to an owner");
      if (hit.ownerPubkey && hit.ownerPubkey !== cleanOwner) {
        throw new Error("This access token is already bound to another user");
      }
      hit.ownerPubkey = cleanOwner;
      hit.lastUsedAt = new Date().toISOString();
      return publicTokenView(hit);
    });
  }

  async function list() {
    const tokens = await readAll();
    return tokens.map(publicTokenView).filter(Boolean);
  }

  /**
   * Change a live guest token's limits. Only the fields given change; host
   * access (`allowHostDesktop`) and the role are never changed here.
   */
  async function update(id, { label, maxAgents, maxConcurrency, allowedRuntimes, allowSandboxDesktop } = {}) {
    if (typeof id !== "string" || !TOKEN_ID_RE.test(id)) throw new Error("Invalid token id");
    const next = {};
    if (label !== undefined) next.label = checkLabel(label);
    if (maxAgents !== undefined) next.maxAgents = checkCap(maxAgents, DEFAULT_GUEST_MAX_AGENTS, 1, 20, "maxAgents");
    if (maxConcurrency !== undefined)
      next.maxConcurrency = checkCap(maxConcurrency, DEFAULT_GUEST_MAX_CONCURRENCY, 1, 8, "maxConcurrency");
    if (allowedRuntimes !== undefined) next.allowedRuntimes = checkAllowedRuntimes(allowedRuntimes);
    if (allowSandboxDesktop !== undefined) next.allowSandboxDesktop = allowSandboxDesktop !== false;
    return mutate((tokens) => {
      const hit = tokens.find((t) => t.id === id);
      if (!hit) throw new Error(`Token ${id} not found`);
      if (hit.revokedAt) throw new Error("Access token has been revoked");
      if (tokenRole(hit) !== "guest") throw new Error("Only guest tokens have limits to change");
      Object.assign(hit, next);
      return publicTokenView(hit);
    });
  }

  async function revoke(id) {
    if (typeof id !== "string" || !TOKEN_ID_RE.test(id)) throw new Error("Invalid token id");
    return mutate((tokens) => {
      const hit = tokens.find((t) => t.id === id);
      if (!hit) throw new Error(`Token ${id} not found`);
      if (!hit.revokedAt) hit.revokedAt = new Date().toISOString();
      return publicTokenView(hit);
    });
  }

  /** Re-pair: revoke `machinePubkey`'s other live auto-pair tokens, marked as
   * replaced by `keepId` (so they don't block pairing). Returns them. */
  async function supersedePaired(machinePubkey, keepId) {
    const pk = checkOptionalPubkey(machinePubkey);
    if (!pk) throw new Error("machine pubkey is required");
    return mutate((tokens) => {
      const at = new Date().toISOString();
      const hits = tokens.filter(
        (t) => tokenRole(t) === "delegate" && t.pairedMachinePubkey === pk && t.id !== keepId && !t.revokedAt,
      );
      for (const t of hits) {
        t.revokedAt = at;
        t.supersededBy = keepId;
      }
      return hits.map(publicTokenView);
    });
  }

  /** Let a machine whose auto-pair token the owner revoked pair again. Returns how many records changed. */
  async function clearPairBlock(machinePubkey) {
    const pk = checkOptionalPubkey(machinePubkey);
    if (!pk) throw new Error("machine pubkey is required");
    return mutate((tokens) => {
      let n = 0;
      for (const t of tokens) {
        if (tokenRole(t) === "delegate" && t.pairedMachinePubkey === pk && t.revokedAt && !t.supersededBy && !t.pairBlockCleared) {
          t.pairBlockCleared = true;
          n++;
        }
      }
      return n;
    });
  }

  return {
    create,
    createAdmin,
    createDelegate,
    verify,
    getById,
    bindOwner,
    list,
    update,
    revoke,
    supersedePaired,
    clearPairBlock,
  };
}

/**
 * Which listeners a config asks for. `allowLogins` is optional: a token-only
 * host (client devices not on a tailnet) leaves it out or empty, which turns
 * the Tailscale-User-Login listener off; every caller then authenticates with
 * an access token on the token listener, so `guestPort` must be set.
 */
export function parseListenerConfig(raw, file = "config.json") {
  const list = raw?.allowLogins;
  if (list !== undefined && list !== null && !Array.isArray(list))
    throw new Error(`${file}: allowLogins must list Tailscale logins`);
  // Entries are kept exactly as written (the same Set as before this was optional).
  const allowLogins = new Set(list ?? []);
  const guestPort = raw?.guestPort ?? 8467;
  if (!allowLogins.size && !(Number.isInteger(guestPort) && guestPort > 0))
    throw new Error(`${file}: with no allowLogins, guestPort must be set so access tokens can connect`);
  return { allowLogins, guestPort };
}

/** Whether `session` owns or may access agent metadata `m`. */
export function canAccessAgent(session, m) {
  if (!session?.authenticated || !m) return false;
  if (session.role === "admin") return true;
  if (session.role !== "guest") return false;
  if (session.ownerPubkey && m.owner === session.ownerPubkey) return true;
  if (!m.activated && session.tokenId && m.createdByTokenId === session.tokenId) return true;
  return false;
}

export function assertAgentAccess(session, m) {
  if (!canAccessAgent(session, m)) {
    throw new Error("Agent not found on this host");
  }
}

export function assertMethodAllowed(session, methodName) {
  if (PUBLIC_PAIRING_METHODS.has(methodName)) return;
  if (!session?.authenticated) {
    throw new Error("Authentication required");
  }
  if (session.role === "delegate") {
    if (!DELEGATE_ALLOWED_METHODS.has(methodName)) {
      throw new Error(`Method "${methodName}" is not permitted for delegate accounts`);
    }
    return;
  }
  if (typeof methodName === "string" && methodName.startsWith("delegate.")) {
    throw new Error(`Method "${methodName}" requires a delegate token`);
  }
  if (session.role === "guest") {
    if (DESKTOP_METHODS.has(methodName)) {
      if (session.limits?.allowHostDesktop === true || session.limits?.allowSandboxDesktop === true) return;
      throw new Error(`Method "${methodName}" is not permitted for guest accounts`);
    }
    if (ADMIN_ONLY_METHODS.has(methodName)) {
      throw new Error(`Method "${methodName}" is not permitted for guest accounts`);
    }
    return;
  }
  if (session.role !== "admin") {
    throw new Error(`Unknown session role "${session.role}"`);
  }
}

/**
 * For methods only the owner may call even if the method gates above change:
 * an authenticated admin session (the owner's app, or an admin token).
 */
export function assertOwnerSession(session, methodName) {
  if (session?.authenticated !== true || session.role !== "admin")
    throw new Error(`Method "${methodName}" is only for this machine's owner`);
}

/** Enforce guest policy caps on runtime, runner, profile, and concurrency. */
export function enforceGuestSettings(session, settings) {
  if (session?.role !== "guest") return settings;
  const limits = session.limits ?? {
    maxAgents: DEFAULT_GUEST_MAX_AGENTS,
    maxConcurrency: DEFAULT_GUEST_MAX_CONCURRENCY,
    allowedRuntimes: DEFAULT_GUEST_RUNTIMES,
    allowHostDesktop: false,
  };
  if (!limits.allowedRuntimes.includes(settings.runtime)) {
    throw new Error(`Runtime "${settings.runtime}" is not enabled for this guest token`);
  }
  const allowHostDesktop = limits.allowHostDesktop === true;
  let runner;
  if (allowHostDesktop) {
    // A trusted token may run on the host; who the agent answers is separate.
    runner = settings.runner || "host";
  } else {
    if (settings.runner === "host") {
      throw new Error("Guest agents must run in a sandboxed runner (docker)");
    }
    runner = "docker";
  }
  const concurrency = Math.min(settings.concurrency, limits.maxConcurrency);
  return {
    ...settings,
    runner,
    profile: "",
    concurrency,
    // Quota recovery: a backup only among the token's runtimes, never a host Hermes profile.
    ...(settings.quotaRecovery !== undefined ? { quotaRecovery: enforceGuestQuotaRecovery(settings.quotaRecovery, limits) } : {}),
  };
}

/**
 * Whether a desktop ticket is valid for the given listener ("admin" = the
 * tailnet listener, "guest" = the public token listener). On the token listener
 * a ticket must have been minted by a token session (guest or admin token);
 * a ticket minted on the tailnet listener has no token and is refused there,
 * and the tailnet listener refuses token-minted tickets in turn.
 */
export function isValidDesktopTicket(view, listenerRole, now = Date.now()) {
  if (!view || typeof view !== "object") return false;
  if (!Number.isFinite(view.expires) || view.expires < now) return false;
  // Tailnet listener: only tickets minted there (no token behind them).
  if (listenerRole === "admin") return view.role === "admin" && !view.tokenId;
  if (listenerRole === "guest") {
    return (
      (view.role === "guest" || view.role === "admin") &&
      typeof view.tokenId === "string" &&
      view.tokenId.length > 0
    );
  }
  return false;
}

/**
 * Whether the token behind a token-listener desktop ticket still allows the
 * view: it must exist, be unrevoked and have the ticket's role. Admin tokens
 * always may; guest tokens only with `allowHostDesktop` or `allowSandboxDesktop`
 * (assertGuestDesktop keeps the latter to sandboxed agents).
 */
export function desktopTicketTokenAllowed(view, tokenRecord, now = Date.now()) {
  if (!view || !tokenRecord || tokenRecord.revokedAt || isTokenExpired(tokenRecord, now)) return false;
  if (tokenRecord.id !== view.tokenId) return false;
  const role = tokenRole(tokenRecord);
  if (!role || role === "delegate" || role !== view.role) return false;
  if (role === "admin") return true;
  return tokenRecord.allowHostDesktop === true || sandboxDesktopAllowed(tokenRecord);
}

/**
 * A guest may use an agent's desktop only as its token allows: a host-runner
 * desktop needs `allowHostDesktop`; a sandboxed agent's sidecar desktop needs
 * either flag. Admin sessions always may.
 */
export function assertGuestDesktop(session, m) {
  if (session?.role !== "guest") return;
  const limits = session.limits ?? {};
  if (limits.allowHostDesktop === true) return;
  const sandboxed = Boolean(m?.runner && m.runner !== "host");
  if (sandboxed && limits.allowSandboxDesktop === true) return;
  throw new Error("Desktops are not enabled for this guest token");
}

/** Select running guest desktops that have exceeded `idleMs` with no active viewers. */
export function findIdleGuestDesktops({ metas, isRunning, activeViewers, lastActivityAt, now = Date.now(), idleMs }) {
  return findIdleDesktops({ metas, isRunning, activeViewers, lastActivityAt, now, guestIdleMs: idleMs, ownerIdleMs: 0 });
}

/**
 * Running desktops to stop for being idle: no live viewer and no activity
 * (computer tool use, a view, a start) for the agent's idle period.
 * `guestIdleMs` applies to guest-created agents (`createdByTokenId`),
 * `ownerIdleMs` to the rest; 0 turns either off. An owner's desktop is also
 * kept while a human holds its take-over lease (`humanHolds`). A stopped
 * desktop starts again on its next use.
 */
export function findIdleDesktops({
  metas,
  isRunning,
  activeViewers,
  lastActivityAt,
  humanHolds = () => false,
  now = Date.now(),
  guestIdleMs = 0,
  ownerIdleMs = 0,
}) {
  const idle = [];
  for (const m of metas) {
    if (!m?.pubkey) continue;
    const guest = Boolean(m.createdByTokenId);
    const idleMs = guest ? guestIdleMs : ownerIdleMs;
    if (!Number.isFinite(idleMs) || idleMs <= 0) continue;
    if (!isRunning(m.pubkey)) continue;
    if ((activeViewers(m.pubkey) || 0) > 0) continue;
    if (!guest && humanHolds(m.pubkey)) continue;
    const lastAt = lastActivityAt(m.pubkey);
    if (Number.isFinite(lastAt) && now - lastAt >= idleMs) {
      idle.push(m.pubkey);
    }
  }
  return idle;
}

/**
 * Simple sliding-window auth failure rate limiter (per remote address).
 *
 * Buckets are capped at `maxKeys` so rotating/spoofed addresses cannot grow the
 * map without bound: expired buckets are swept periodically and, once over the
 * cap, the least-recently-touched buckets are evicted (they start empty again,
 * so an evicted attacker simply gets a fresh window).
 */
export function createAuthRateLimiter({
  maxFailures = 10,
  windowMs = 60_000,
  maxKeys = 10_000,
  now = () => Date.now(),
  sweepEvery = 256,
} = {}) {
  const buckets = new Map();
  const limit = Math.max(1, Number(maxKeys) || 10_000);
  const sweepInterval = Math.max(1, Number(sweepEvery) || 256);
  let opsSinceSweep = 0;

  function prune(key, at) {
    const list = buckets.get(key);
    if (!list) return [];
    const cutoff = at - windowMs;
    while (list.length && list[0] <= cutoff) list.shift();
    if (!list.length) buckets.delete(key);
    return list;
  }

  /** Drop expired buckets, then the oldest ones while over the cap. */
  function sweep(at = now()) {
    for (const key of [...buckets.keys()]) prune(key, at);
    while (buckets.size > limit) buckets.delete(buckets.keys().next().value);
    opsSinceSweep = 0;
  }

  function maybeSweep(at) {
    if (++opsSinceSweep >= sweepInterval || buckets.size > limit) sweep(at);
  }

  return {
    isLimited(key) {
      const at = now();
      return prune(key, at).length >= maxFailures;
    },
    recordFailure(key) {
      const at = now();
      const list = prune(key, at);
      list.push(at);
      // Re-insert so the map's insertion order tracks recency for eviction.
      buckets.delete(key);
      buckets.set(key, list);
      maybeSweep(at);
    },
    clear(key) {
      buckets.delete(key);
    },
    /** Current bucket count (tests/ops). */
    size() {
      return buckets.size;
    },
    sweep,
  };
}
