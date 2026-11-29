// Sender side of 1:1 DM guest invites, owned by Host Sharing: format the
// `buzz-host-invite` fence (v1 payload) and deliver it in a Buzz DM. The
// recipient side (parsing, Accept & Connect) stays in Self-hosted Agents
// (invite.js) so invitees can accept while Host Sharing is off.
import { HEX64, INVITE_FENCE, TOKEN_RE, extractHost, normalizeWsUrl } from "./invite.js";

export function formatInviteMessage({ url, token, label, ownerPubkey }) {
  const cleanUrl = normalizeWsUrl(url);
  if (!cleanUrl) throw new Error("Guest invite requires a valid wss:// server URL.");
  const cleanToken = String(token ?? "").trim();
  if (!TOKEN_RE.test(cleanToken)) throw new Error("Guest invite requires a valid access token.");
  const host = extractHost(cleanUrl);
  const payload = { v: 1, url: cleanUrl, token: cleanToken, host };
  const cleanLabel = String(label ?? "").trim().slice(0, 80);
  if (cleanLabel) payload.label = cleanLabel;
  const cleanPubkey = String(ownerPubkey ?? "").trim().toLowerCase();
  if (cleanPubkey) {
    if (!HEX64.test(cleanPubkey)) throw new Error("ownerPubkey must be a 64-character hex pubkey.");
    payload.ownerPubkey = cleanPubkey;
  }
  return [
    `Self-hosted Agents invite — connect to hosted agents on \`${host}\``,
    "",
    `\`\`\`${INVITE_FENCE}`,
    JSON.stringify(payload),
    "```",
  ].join("\n");
}

export async function sendInviteDm(session, recipientPubkey, inviteMessage, signal) {
  const cleanKey = String(recipientPubkey ?? "").trim().toLowerCase();
  if (!HEX64.test(cleanKey)) throw new Error("Choose a valid community member.");
  if (!session?.directMessages?.open || !session?.messages?.send) {
    throw new Error("Direct messages are unavailable on this connection.");
  }
  const activeSignal = signal ?? new AbortController().signal;
  const channelId = await session.directMessages.open([cleanKey], activeSignal);
  const eventId = session.messages.send(channelId, inviteMessage);
  if (eventId && typeof session.directMessages.delivered === "function") {
    await session.directMessages.delivered(eventId, channelId, activeSignal);
  }
  return { channelId, eventId };
}
