import { eventChannelId, recordChannelLabels } from "../intake/scope.mjs";

const METADATA_FETCH_TIMEOUT_MS = 5_000;
/** After a failed kind:39000 query, messages in that channel skip re-querying for this long. */
export const METADATA_RETRY_MS = 30_000;

export class ChannelDirectory {
  constructor({ relay, agentPubkey, onMessage = () => {}, onChannel = () => {}, onMembership = () => {}, log = console, clock = Date.now } = {}) {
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
  }

  /**
   * Make sure kind:39000 metadata (name, type, `buzz.solo`) is known before a
   * channel's message is classified: channels joined after startup are not in
   * the startup metadata subscription.
   */
  async ensureChannelInfo(channelId) {
    if (!channelId || this.channels.has(channelId) || typeof this.relay?.query !== "function") return this.channelInfo(channelId);
    // Short negative cache: a relay that just failed is not asked again for every message.
    if ((this.metaFailures.get(channelId) ?? 0) > this.clock()) return this.channelInfo(channelId);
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
      const channelType = event.tags?.find((tag) => tag?.[0] === "type")?.[1];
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
      if (channelId && member) {
        this.memberships.add(channelId);
        this.watchMetadata(channelId);
        // Patch 0002: replay from 60s before membership notification so the first message is not missed.
        const since = Math.max(0, Number(event.created_at ?? Math.floor(Date.now() / 1000)) - 60);
        this.subscribe(channelId, since);
        this.onMembership(channelId, event);
      }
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

  subscribe(channelId, since) {
    if (this.subscriptions.has(channelId)) return this.subscriptions.get(channelId);
    const id = this.relay.subscribeChannel(channelId, since);
    this.subscriptions.set(channelId, id);
    return id;
  }

  unsubscribe(channelId) {
    const id = this.subscriptions.get(channelId);
    if (!id) return false;
    this.relay.closeSubscription(id);
    this.subscriptions.delete(channelId);
    this.memberships.delete(channelId);
    const metaId = this.metaSubs.get(channelId);
    if (metaId) {
      this.relay.closeSubscription?.(metaId);
      this.metaSubs.delete(channelId);
    }
    return true;
  }

  seedMemberships(channelIds, since) {
    for (const id of channelIds ?? []) {
      this.memberships.add(id);
      this.subscribe(id, since);
    }
  }

  async start({ channelIds = [], replayFloor = 0 } = {}) {
    await this.relay.connect();
    for (const id of channelIds ?? []) this.startupChannels.add(id);
    this.seedMemberships(channelIds, replayFloor || undefined);
    const dmSub = this.relay.subscribeDirectMessages?.(replayFloor || undefined);
    if (dmSub) this.controlSubIds.push(dmSub);
    const metaSub = this.relay.subscribeChannelMetadata?.(channelIds);
    if (metaSub) this.controlSubIds.push(metaSub);
    const memSub = this.relay.subscribeMemberships?.(replayFloor || undefined);
    if (memSub) this.controlSubIds.push(memSub);
    return this;
  }

  async stop() {
    for (const channelId of [...this.subscriptions.keys()]) this.unsubscribe(channelId);
    for (const subId of this.controlSubIds.splice(0)) this.relay.closeSubscription?.(subId);
  }
}

export function createChannelDirectory(options) { return new ChannelDirectory(options); }
