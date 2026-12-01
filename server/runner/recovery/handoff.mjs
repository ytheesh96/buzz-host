// The `<conversation-history>` note a failover (primary → backup) or a
// switchback (backup → primary) turn gets: the same bounded transcript a
// `/runtime` move uses (session/runtimes.mjs historyLines: the newest 2 of
// the last 10 messages within 2,000 bytes, switch chatter stripped), with a
// header saying why the runtime changed.
import { fetchHistoryRows, historyLines } from "../session/runtimes.mjs";
import { runtimeTitle } from "../drivers/acp/targets.mjs";

/** The note body. `kind`: "failover" | "switchback". */
export function recoveryNoteBody({ kind, key, from, to, lines = [] }) {
  const [channel, root] = String(key ?? "").split("_");
  const fetch = root ? `buzz messages thread --channel ${channel} --event ${root}` : `buzz messages get --channel ${channel} --limit 20`;
  const head = kind === "switchback"
    ? `${runtimeTitle(to)}'s usage limit has reset, so this chat is back on ${runtimeTitle(to)}. While it was limited, ${runtimeTitle(from)} handled this chat.`
    : `${runtimeTitle(from)} hit its usage limit, so this chat is temporarily running on ${runtimeTitle(to)}. It moves back automatically once the limit resets.`;
  return [
    head,
    `${lines.length ? "Only the newest messages are included, for orientation. " : ""}The full conversation is not replayed; fetch it if you need it: \`${fetch}\`.`,
    "",
    ...(lines.length ? [...lines, ""] : []),
    "Continue from the current task state on disk and the latest messages.",
  ].join("\n");
}

/** Fetch recent messages and build the note. Never throws. */
export async function buildRecoveryNote({ relay, kind, key, from, to, ownerPubkey = "", agentPubkey = "", exclude = [] }) {
  const rows = await fetchHistoryRows(relay, key).catch(() => []);
  return recoveryNoteBody({ kind, key, from, to, lines: historyLines(rows, { ownerPubkey, agentPubkey, exclude }) });
}
