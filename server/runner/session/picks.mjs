import { readModelRestore, setModelRestore, wantedFor } from "./chat-settings.mjs";

export function splitRuntimeModel(value) {
  const index = typeof value === "string" ? value.indexOf("::") : -1;
  return index < 0 ? { runtime: "", model: String(value ?? "") } : { runtime: value.slice(0, index), model: value.slice(index + 2) };
}

export function picksOf(events, agentPubkey, ownerPubkey = "") {
  // Fail closed: without a known owner nobody's tags may steer model/effort/runtime.
  if (!ownerPubkey) return {};
  const latestOwner = [...(events ?? [])].reverse().find((event) =>
    String(event?.pubkey ?? "").toLowerCase() === ownerPubkey.toLowerCase() &&
    String(event?.pubkey ?? "").toLowerCase() !== String(agentPubkey ?? "").toLowerCase());
  if (!latestOwner) return {};
  const picks = {};
  for (const tag of latestOwner.tags ?? []) {
    if (!Array.isArray(tag) || tag.length < 3) continue;
    const [kind, target, value] = tag;
    if (!["model", "effort", "runtime"].includes(kind) || String(target).toLowerCase() !== String(agentPubkey).toLowerCase()) continue;
    picks[kind] = String(value);
  }
  return picks;
}

/** Resolve one turn's picks before persisted chat settings and session restore values. */
export async function applyTurnPicks({ events, agentPubkey, ownerPubkey, settings = {}, key, channelKey, sessionId, agentDir, noOrchestrate = false }) {
  const pick = picksOf(events, agentPubkey, ownerPubkey);
  const chat = wantedFor(settings, key, channelKey ?? key?.split("_")[0]);
  const workerBlocked = noOrchestrate || chat.noOrchestrate === true;
  let model = pick.model || chat.model || "";
  let effort = pick.effort || chat.effort || "";
  let runtime = pick.runtime || chat.runtime || "";
  // A pick naming a runtime ("hermes:career-lead::go:flash", or a `runtime` tag) asks to move the chat there.
  let moveTo = "";
  if (model) {
    const split = splitRuntimeModel(model);
    if (split.runtime) {
      if (workerBlocked) return { accepted: false, reason: "worker chats cannot switch runtimes", runtime: chat.runtime || "", model: "", effort: "" };
      runtime = split.runtime;
      model = split.model;
      if (pick.model) moveTo = split.runtime;
    }
  }
  if (pick.runtime) {
    if (workerBlocked) return { accepted: false, reason: "worker chats cannot switch runtimes", runtime: chat.runtime || "", model, effort };
    runtime = pick.runtime;
    moveTo = pick.runtime;
  }
  let restore = {};
  if (agentDir && sessionId) restore = (await readModelRestore(agentDir))[sessionId] ?? {};
  if (!model) model = restore.model ?? "";
  if (!effort) effort = restore.effort ?? "";
  return { accepted: true, runtime, model, effort, picked: { ...pick }, settings: chat, restore, ...(moveTo ? { moveTo } : {}) };
}

/** Apply resolved model before effort on a driver session, persisting restore points when changed. */
/**
 * Returns what was applied: `model`/`effort` are the values actually sent
 * (including ones filled from the SID's restore point on a cold resume), so
 * the caller records those, not the turn's raw picks.
 */
export async function applyModelEffortToSession({ driver, session, sessionId, picks, currentModel = "", currentEffort = "", agentDir = "" }) {
  if (!picks || !picks.accepted) return { modelApplied: false, effortApplied: false, model: "", effort: "" };
  let modelApplied = false;
  let effortApplied = false;
  const existingRestore = agentDir && sessionId ? ((await readModelRestore(agentDir))[sessionId] ?? {}) : {};
  // Cold resumes discover the persisted SID only when the driver opens. Fill
  // any unpicked values from that SID's restore point here, before prompting;
  // a fresh SID has no entry, so /new never resurrects the old session's picks.
  const wanted = {
    ...picks,
    model: picks.model || existingRestore.model || "",
    effort: picks.effort || existingRestore.effort || "",
  };
  const restorePatch = {};
  if (wanted.model && typeof driver?.setModel === "function") {
    // The runner may not know the session's model until the driver reports it
    // (no BUZZ_ACP_MODEL): ask the session/driver so a one-message pick can
    // still be restored afterwards.
    const before = currentModel || await sessionModel(driver, session);
    modelApplied = Boolean(await driver.setModel(session, wanted.model));
    if (modelApplied && agentDir && sessionId && before && before !== wanted.model && !existingRestore.model) restorePatch.model = before;
  }
  if (wanted.effort && typeof driver?.setEffort === "function") {
    const before = currentEffort || await sessionEffort(driver, session);
    effortApplied = Boolean(await driver.setEffort(session, wanted.effort));
    if (effortApplied && agentDir && sessionId && before && before !== wanted.effort && !existingRestore.effort) restorePatch.effort = before;
  }
  if (agentDir && sessionId && Object.keys(restorePatch).length) {
    await setModelRestore(agentDir, sessionId, restorePatch).catch(() => {});
  }
  // A picked or configured value the session refused (not offered): the caller may tell the chat.
  const missed = [];
  if (wanted.model && !modelApplied && typeof driver?.setModel === "function") missed.push({ kind: "model", value: wanted.model, source: picks.picked?.model ? "pick" : (picks.model ? "setting" : "restore") });
  if (wanted.effort && !effortApplied && typeof driver?.setEffort === "function") missed.push({ kind: "effort", value: wanted.effort, source: picks.picked?.effort ? "pick" : (picks.effort ? "setting" : "restore") });
  return { modelApplied, effortApplied, model: wanted.model, effort: wanted.effort, missed };
}

async function sessionModel(driver, session) {
  const known = session?.currentModelId ?? session?.currentModel ?? session?.model ?? session?.options?.model;
  if (known) return String(known);
  try { return String((await driver?.currentModel?.(session)) ?? ""); } catch { return ""; }
}

async function sessionEffort(driver, session) {
  const known = session?.currentEffort ?? session?.effort ?? session?.options?.effort;
  if (known) return String(known);
  try { return String((await driver?.currentEffort?.(session)) ?? ""); } catch { return ""; }
}
