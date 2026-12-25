import { eventChannelId, recordChannelLabels } from "../intake/scope.mjs";
import { MEMBERSHIP_NOTICE_KINDS } from "./client.mjs";

const METADATA_FETCH_TIMEOUT_MS = 5_000;
/** After a failed kind:39000 query, messages in that channel skip re-querying for this long. */
export const METADATA_RETRY_MS = 30_000;
const [KIND_MEMBER_ADDED, KIND_MEMBER_REMOVED] = MEMBERSHIP_NOTICE_KINDS;
/** Waits before re-reading kind:39002 after a failed read; the notice itself does not replay. */
export const MEMBERSHIP_RETRY_DELAYS_MS = Object.freeze([2_000, 5_000]);
/**
 * Waits before re-reading a kind:39002 that disagrees with a membership
 * notice and is not newer than it. The relay sends 44100/44101 before it rewrites the
 * channel's 39002, so a read right after the notice can return the old list.
 */
export const STALE_MEMBER_LIST_RETRY_DELAYS_MS = Object.freeze([250, 1_000, 3_000]);
/** The membership-notice subscription starts this far before startup's kind:39002 query, so a join in between is not lost. */
const NOTICE_LOOKBACK_SECS = 60;

export class ChannelDirectory {
  constructor({ relay, agentPubkey, onMessage = () => {}, onChannel = () => {}, onMembership = () => {}, log = console, clock = Date.now, membershipRetryDelaysMs = MEMBERSHIP_RETRY_DELAYS_MS, staleMemberListRetryDelaysMs = STALE_MEMBER_LIST_RETRY_DELAYS_MS } = {}) {
    this.relay = relay;
    this.agentPubkey = agentPubkey;
    this.onMessage = onMessage;
    this.onChannel = onChannel;
    this.onMembership = onMembership;
    this.log = log;
    this.channels = new Map();
    this.subscriptions = new Map();
    this.memberships = new Set();
    this.controlSubIds = [];
    this.metaSubs = new Map();
    this.metaFetches = new Map();
    this.metaFailures = new Map();
    this.clock = clock;
    this.startupChannels = new Set();
    this.noticeChecks = new Map();
    this.membershipRetryDelaysMs = [...membershipRetryDelaysMs];
    this.staleMemberListRetryDelaysMs = [...staleMemberListRetryDelaysMs];
    this.retryTimers = new Set();
    this.admitFloorSec = 0;
    this.stopped = false;
  }

  /**
   * Make sure kind:39000 metadata (name, type, `buzz.solo`) is known before a
   * channel's message is classified: channels joined after startup are not in
   * the startup metadata subscription.
   */
  async ensureChannelInfo(channelId, { again = false } = {}) {
    if (!channelId || this.channels.has(channelId) || typeof this.relay?.query !== "function") return this.channelInfo(channelId);
    // Short negative cache: a relay that just failed is not asked again for every message.
    if (!again && (this.metaFailures.get(channelId) ?? 0) > this.clock()) return this.channelInfo(channelId);
    let pending = this.metaFetches.get(channelId);
    if (!pending) {
      pending = this.relay.query({ kinds: [39000], "#d": [channelId], limit: 1 }, METADATA_FETCH_TIMEOUT_MS)
        .then(async (records) => {
          for (const record of records ?? []) await this.handleEvent(record, { type: "meta" });
          // Remember "no metadata" so every message does not re-query; a later
          // kind:39000 on a live subscription still fills it in.
          if (!this.channels.has(channelId)) this.channels.set(channelId, { id: channelId, labels: [], solo: false });
          this.metaFailures.delete(channelId);
        })
        .catch((error) => {
          this.metaFailures.set(channelId, this.clock() + METADATA_RETRY_MS);
          this.log.warn?.(`channel metadata ${channelId.slice(0, 8)}: ${error.message}`);
        })
        .finally(() => this.metaFetches.delete(channelId));
      this.metaFetches.set(channelId, pending);
    }
    await pending;
    return this.channelInfo(channelId);
  }

  /** Keep a live kind:39000 subscription for a channel joined after startup. */
  watchMetadata(channelId) {
    if (!channelId || this.startupChannels.has(channelId) || this.metaSubs.has(channelId)) return;
    const id = this.relay.subscribeChannelMetadata?.([channelId]);
    if (id) this.metaSubs.set(channelId, id);
  }

  channelInfo(id) { return this.channels.get(id) ?? null; }

  /** Has the relay said what kind of chat this is? */
  isKnown(id) { return Array.isArray(this.channels.get(id)?.tags); }

  recordLabels(channelId, tags, info = {}) {
    const labels = recordChannelLabels(channelId, tags).labels;
    const previous = this.channels.get(channelId) ?? {};
    const next = { ...previous, ...info, id: channelId, labels, solo: labels.includes("buzz.solo"), tags };
    this.channels.set(channelId, next);
    this.onChannel(next);
    return next;
  }

  async handleEvent(event, subscription = {}) {
    if (!event || typeof event !== "object") return;
    if (event.kind === 39000) {
      const channelId = event.tags?.find((tag) => tag?.[0] === "d")?.[1];
      // The relay marks the channel type with a `t` tag (`["t","dm"]`, `["t","stream"]`), not
      // a `type` tag; a DM read only from `type` was never a DM (#44).
      const channelType = event.tags?.find((tag) => tag?.[0] === "type")?.[1]
        || ((event.tags ?? []).some((tag) => tag?.[0] === "t" && tag[1] === "dm") ? "dm" : undefined);
      const name = event.tags?.find((tag) => tag?.[0] === "name")?.[1];
      if (channelId) {
        this.recordLabels(channelId, event.tags, {
          ...(name !== undefined ? { name } : {}),
          ...(channelType ? { type: channelType } : {}),
        });
      }
      return;
    }
    if (event.kind === 39002) {
      const member = (event.tags ?? []).some((tag) => tag?.[0] === "p" && tag[1] === this.agentPubkey);
      const channelId = event.tags?.find((tag) => tag?.[0] === "d")?.[1];
      if (channelId && member) this.admit(channelId, event);
      return;
    }
    if (event.kind === KIND_MEMBER_ADDED || event.kind === KIND_MEMBER_REMOVED) {
      await this.handleMembershipNotice(event);
      return;
    }
    // An `h`-tagged event belongs to that channel even when it arrived on the
    // p-tag (DM) subscription: its type comes from the channel's own metadata,
    // never assumed to be "dm".
    const tagged = eventChannelId(event) || event.tags?.find((tag) => tag?.[0] === "h")?.[1] || "";
    if (subscription.type === "dm" && !tagged) {
      if (!subscription.channelId) return;
      const existing = this.channelInfo(subscription.channelId);
      await this.onMessage(event, { ...subscription, type: "dm", channelId: subscription.channelId, channelInfo: { ...(existing ?? {}), type: existing?.type ?? "dm" } });
      return;
    }
    const channelId = tagged || subscription.channelId;
    if (!channelId) return;
    const channelInfo = await this.ensureChannelInfo(channelId);
    await this.onMessage(event, { ...subscription, type: subscription.type === "dm" ? "channel" : subscription.type, channelId, channelInfo });
  }

  /**
   * Subscribe to a channel the agent is a member of, replaying from 60s before `event` (patch 0002) so the first message is not missed.
   * Never from before startup's floor: a stored kind:39002 from weeks ago (startup's own membership
   * query failed, so the memberships subscription admits every channel) must not replay weeks of
   * already-answered history as new turns.
   */
  admit(channelId, event) {
    if (this.stopped) return;
    this.memberships.add(channelId);
    this.watchMetadata(channelId);
    const since = Math.max(0, this.admitFloorSec, Number(event?.created_at ?? Math.floor(this.clock() / 1000)) - 60);
    this.subscribe(channelId, since);
    this.onMembership(channelId, event);
  }

  /**
   * kind:44100 / 44101: the relay's live, p-tagged "member added / removed"
   * notice, naming the channel in its `h` tag. It is a hint, not authority:
   * the channel's kind:39002 member list is re-read and decides. Checks for
   * one channel run one at a time, so a repeated notice finds the channel
   * already handled and costs no query.
   */
  handleMembershipNotice(event) {
    const channelId = eventChannelId(event);
    if (!channelId || typeof this.relay?.query !== "function") return undefined;
    const previous = this.noticeChecks.get(channelId) ?? Promise.resolve();
    const check = previous.then(() => this.reconcileMembership(channelId, event));
    this.noticeChecks.set(channelId, check);
    return check.finally(() => {
      if (this.noticeChecks.get(channelId) === check) this.noticeChecks.delete(channelId);
    });
  }

  async reconcileMembership(channelId, event) {
    const added = event.kind === KIND_MEMBER_ADDED;
    if (this.stopped) return;
    if (added && this.subscriptions.has(channelId)) {
      // Already subscribed. The relay also sends 44100 to resubscribe agents
      // after an unarchive; if its CLOSED for the archive was missed (e.g. it
      // raced a reconnect), the local entry is stale, so re-send the REQ.
      // The relay gates that REQ on membership; no kind:39002 read needed.
      this.relay.refreshSubscription?.(this.subscriptions.get(channelId));
      return;
    }
    // Not subscribed: nothing to leave.
    if (!added && !this.subscriptions.has(channelId)) return;
    let member = false;
    for (let attempt = 0; ; attempt++) {
      const records = await this.readMemberList(channelId);
      if (!records || this.stopped) return;
      const list = records
        .filter((record) => record?.kind === 39002 && record.tags?.some((tag) => tag?.[0] === "d" && tag[1] === channelId))
        .sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0))[0];
      member = Boolean(list?.tags?.some((tag) => tag?.[0] === "p" && tag[1] === this.agentPubkey));
      // A list that agrees with the notice, or one written after it, decides. One
      // that disagrees and is not newer (created_at is in seconds, so the same
      // second counts as not newer) may predate the change: read it again.
      if (member === added || Number(list?.created_at ?? 0) > Number(event.created_at ?? 0)) break;
      const delay = this.staleMemberListRetryDelaysMs[attempt];
      if (delay === undefined) {
        this.log.warn?.(`channel ${channelId.slice(0, 8)}: kind:39002 (created_at ${list?.created_at ?? "none"}) still disagrees with the kind:${event.kind} notice (created_at ${event.created_at}); ignoring the notice`);
        return;
      }
      await this.sleep(delay);
      if (this.stopped) return;
    }
    if (added && member) {
      this.log.log?.(`channel ${channelId.slice(0, 8)}: joined (kind:${event.kind})`);
      this.admit(channelId, event);
    } else if (!added && !member && this.unsubscribe(channelId)) {
      this.log.log?.(`channel ${channelId.slice(0, 8)}: left (kind:${event.kind})`);
    }
  }

  /** kind:39002 for `channelId`, retried after MEMBERSHIP_RETRY_DELAYS_MS; null when every read failed. */
  async readMemberList(channelId) {
    for (let attempt = 0; ; attempt++) {
      try {
        return (await this.relay.query({ kinds: [39002], "#d": [channelId], limit: 1 }, METADATA_FETCH_TIMEOUT_MS)) ?? [];
      } catch (error) {
        const delay = this.membershipRetryDelaysMs[attempt];
        const retry = delay !== undefined && !this.stopped;
        this.log.warn?.(`channel membership ${channelId.slice(0, 8)}: ${error.message}${retry ? `; retrying in ${delay}ms` : ""}`);
        if (!retry) return null;
        await this.sleep(delay);
        if (this.stopped) return null;
      }
    }
  }

  sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.retryTimers.delete(entry); resolve(); }, ms);
      const entry = { timer, resolve };
      this.retryTimers.add(entry);
      timer.unref?.();
    });
  }

  /**
   * The relay closed this channel's subscription for lost access (archive
   * eviction, member removal). Drop the channel; a later 44100 (unarchive,
   * re-add) re-admits it with a fresh subscription. buzz-acp:
   * drop_channel_on_access_denied.
   */
  handleSubscriptionClosed(subId, reason = "") {
    const channelId = [...this.subscriptions].find(([, id]) => id === subId)?.[0];
    if (!channelId) return false;
    this.log.log?.(`channel ${channelId.slice(0, 8)}: subscription closed by relay (${reason || "no reason"}); dropped until re-added`);
    this.dropChannel(channelId, { closeRelaySub: false });
    return true;
  }

  subscribe(channelId, since) {
    if (this.subscriptions.has(channelId)) return this.subscriptions.get(channelId);
    const id = this.relay.subscribeChannel(channelId, since);
    this.subscriptions.set(channelId, id);
    return id;
  }

  unsubscribe(channelId) {
    return this.dropChannel(channelId, { closeRelaySub: true });
  }

  /** Forget a channel: its subscription, membership, metadata subscription and cached kind:39000 metadata. */
  dropChannel(channelId, { closeRelaySub = true } = {}) {
    const id = this.subscriptions.get(channelId);
    if (!id) return false;
    if (closeRelaySub) this.relay.closeSubscription(id);
    this.subscriptions.delete(channelId);
    this.memberships.delete(channelId);
    const metaId = this.metaSubs.get(channelId);
    if (metaId) {
      this.relay.closeSubscription?.(metaId);
      this.metaSubs.delete(channelId);
    }
    // Metadata may change while the agent is out (rename, solo flag); re-read it on return.
    this.channels.delete(channelId);
    this.metaFailures.delete(channelId);
    return true;
  }

  seedMemberships(channelIds, since) {
    for (const id of channelIds ?? []) {
      this.memberships.add(id);
      this.subscribe(id, since);
    }
  }

  async start({ channelIds = [], replayFloor = 0 } = {}) {
    this.stopped = false;
    await this.relay.connect();
    for (const id of channelIds ?? []) this.startupChannels.add(id);
    // Channels admitted from stored kind:39002 replay no further back than the startup channels do.
    this.admitFloorSec = replayFloor || Math.max(0, Math.floor(this.clock() / 1000) - NOTICE_LOOKBACK_SECS);
    // The relay may let in only a few at a time, in this order: the chats, which are many, come last.
    const dmSub = this.relay.subscribeDirectMessages?.(replayFloor || undefined);
    if (dmSub) this.controlSubIds.push(dmSub);
    const metaSub = this.relay.subscribeChannelMetadata?.(channelIds);
    if (metaSub) this.controlSubIds.push(metaSub);
    const memSub = this.relay.subscribeMemberships?.(replayFloor || undefined);
    if (memSub) this.controlSubIds.push(memSub);
    // The relay does not push kind:39002 live; 44100/44101 notices are the live signal for later joins/leaves.
    const noticeSub = this.relay.subscribeMembershipNotices?.(Math.max(0, Math.floor(this.clock() / 1000) - NOTICE_LOOKBACK_SECS));
    if (noticeSub) this.controlSubIds.push(noticeSub);
    this.seedMemberships(channelIds, replayFloor || undefined);
    return this;
  }

  async stop() {
    this.stopped = true;
    for (const { timer, resolve } of this.retryTimers) { clearTimeout(timer); resolve(); }
    this.retryTimers.clear();
    for (const channelId of [...this.subscriptions.keys()]) this.unsubscribe(channelId);
    for (const subId of this.controlSubIds.splice(0)) this.relay.closeSubscription?.(subId);
  }
}

export function createChannelDirectory(options) { return new ChannelDirectory(options); }
