import { recordChannelLabels } from "../intake/scope.mjs";

export class ChannelDirectory {
  constructor({ relay, agentPubkey, onMessage = () => {}, onChannel = () => {}, onMembership = () => {}, log = console } = {}) {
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
        // Patch 0002: replay from 60s before membership notification so the first message is not missed.
        const since = Math.max(0, Number(event.created_at ?? Math.floor(Date.now() / 1000)) - 60);
        this.subscribe(channelId, since);
        this.onMembership(channelId, event);
      }
      return;
    }
    if (subscription.type === "dm") {
      const channelId = event.tags?.find((tag) => tag?.[0] === "h")?.[1] ?? subscription.channelId;
      const existing = channelId ? this.channelInfo(channelId) : null;
      await this.onMessage(event, { ...subscription, type: "dm", channelId, channelInfo: { ...(existing ?? {}), type: existing?.type ?? "dm" } });
      return;
    }
    const channelId = event.tags?.find((tag) => tag?.[0] === "h")?.[1] ?? subscription.channelId;
    if (!channelId) return;
    await this.onMessage(event, { ...subscription, channelId, channelInfo: this.channelInfo(channelId) });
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
