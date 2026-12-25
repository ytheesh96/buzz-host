import fs from "node:fs/promises";
import path from "node:path";
import { escapeSemanticText, semanticSection } from "./framing.mjs";
import { PLUGIN_NOTES } from "../../plugin-tools-list.mjs";
import { schedulerPolicyLine } from "../../runtime-schedulers.mjs";

export const OWNER_REVIEW_DRAFTS_NOTE = `<owner-review-drafts>\nYour owner's Buzz desktop shows your agent drafts as review popups. Draft creation and edits are owner-reviewed and do not take effect until the owner saves them.\n</owner-review-drafts>`;

export const NO_SCHEDULER_ON = "Scheduled wakes always flow through Buzz Attention. Do not use runtime cron, schedule, or hidden timers.";
export const NO_SCHEDULER_OFF = "Attention is off. Do not create runtime cron jobs, schedules, or hidden timers; tell your owner when a timed wake is needed.";

export function workspaceNote(input = {}) {
  const normalized = Array.isArray(input) ? { folders: input } : (input ?? {});
  const { folders = [], startedIn = "", canvasText = "", missing = [], disappeared = false, home = process.env.HOME ?? "" } = normalized;
  if (!folders.length && !canvasText && !disappeared) return "";
  const mapped = folders.map((folder) => mapLaptopPath(folder, home));
  const lines = [];
  if (mapped.length) lines.push(`Folders: ${mapped.join(", ")}`);
  if (startedIn) lines.push(`Session started in: ${mapLaptopPath(startedIn, home)}`);
  if (missing.length) lines.push(`Missing folders: ${missing.map((x) => mapLaptopPath(x, home)).join(", ")}`);
  if (disappeared) lines.push("The previously configured workspace is no longer available. Disregard any earlier workspace instructions until the owner restores it.");
  if (canvasText) lines.push(canvasText);
  return semanticSection("workspace-canvas", lines.join("\n"));
}

export function mapLaptopPath(value, home = process.env.HOME ?? "") {
  if (typeof value !== "string" || !home) return value;
  const normalizedHome = home.replace(/\/$/, "");
  const match = value.match(/^\/(?:home|Users)\/[^/]+(\/.*)?$/);
  if (!match) return value;
  const suffix = match[1] ?? "";
  const candidate = path.join(normalizedHome, suffix);
  return candidate.startsWith(normalizedHome) ? `~${suffix}` : value;
}

/** `runtime`: the session's runtime. Claude may use its own (visible) timers; Hermes and Antigravity get the "do not use" line. */
export function attentionNote(text, enabled = true, { runtime = "" } = {}) {
  const extra = schedulerPolicyLine({ runtime, attentionEnabled: enabled, denyLine: enabled ? NO_SCHEDULER_ON : NO_SCHEDULER_OFF });
  const body = [String(text ?? "").trim(), extra].filter(Boolean).join("\n\n");
  return semanticSection("attention-note", escapeSemanticText(body));
}

/** Build a bounded <conversation-history> body after a /runtime switch (last 2 messages within 2,000 bytes). */
export function buildHandoffHistory(messages = [], { channelId = "", root = "", maxMessages = 2, maxBytes = 2_000, perMessageCap = 1_000 } = {}) {
  const skipNoise = (content) => {
    const trimmed = String(content ?? "").trim();
    if (!trimmed) return true;
    if (/^(?:@\S+\s+)*\/runtime\b/i.test(trimmed)) return true;
    if (/^Runtime (?:set to|reset to)\b/i.test(trimmed)) return true;
    return false;
  };
  const filtered = (messages ?? []).filter((m) => !skipNoise(m?.content)).slice(-maxMessages);
  const lines = [];
  let totalBytes = 0;
  for (const m of filtered) {
    const who = m.name || m.pubkey?.slice(0, 8) || "unknown";
    const text = String(m.content ?? "").slice(0, perMessageCap);
    const entry = `${who}: ${text}`;
    const bytes = Buffer.byteLength(entry, "utf8");
    if (lines.length && totalBytes + bytes > maxBytes) break;
    lines.push(entry);
    totalBytes += bytes;
  }
  const fetchHint = root
    ? `Fetch earlier messages with \`buzz messages thread --channel ${channelId} --event ${root}\`.`
    : channelId
      ? `Fetch earlier messages with \`buzz messages get --channel ${channelId}\`.`
      : "";
  if (fetchHint) lines.push(fetchHint);
  return lines.join("\n");
}

/** Build once-per-session memory notes plus per-turn workspace, plugin and Attention notes. */
export function createTurnNotes({ agentDir = "", memoryCore = async () => "", workspace = async () => ({}), attentionEnabled = true, ownerReviewDrafts = OWNER_REVIEW_DRAFTS_NOTE, pluginNotes = PLUGIN_NOTES } = {}) {
  const initialized = new Set();
  return async function turnNotes({ scope, sessionId, key, runtime = "" } = {}) {
    const id = sessionId || scope?.key || key || "default";
    const notes = [];
    if (!initialized.has(id)) {
      initialized.add(id);
      const core = await memoryCore({ scope, sessionId, key }).catch(() => "");
      if (core) notes.push(typeof core === "string" && core.startsWith("<core-memory>") ? core : semanticSection("core-memory", String(core)));
      if (ownerReviewDrafts) notes.push(ownerReviewDrafts);
    }
    const workspaceData = await workspace({ scope, sessionId, key }).catch(() => ({}));
    const note = workspaceNote(workspaceData);
    if (note) notes.push(note);
    // As in the app: every turn, so a session never keeps the note of a plugin that is gone.
    notes.push(...pluginNotes);
    let attentionText = "";
    if (agentDir) attentionText = await fs.readFile(path.join(agentDir, "attention-note.txt"), "utf8").catch(() => "");
    notes.push(attentionNote(attentionText, attentionEnabled, { runtime }));
    return notes;
  };
}

export { escapeSemanticText };
