// The owner's NIP-AP kind:30177 record of each agent says who it answers
// (`respond_to`). Buzz desktop writes that record with "owner-only" and keeps
// whatever is there afterwards; it never learns this plugin's respondTo
// setting, which buzz-host keeps on the server. Other members' Buzz lists an
// agent as shared with them only when this record admits them, so this
// plugin, running in the owner's Buzz (the only place the owner key signs),
// republishes the record whenever buzz-host's respondTo and it disagree.
//
// One reconcile pass: buzz-host's `list` (each machine) gives every agent's
// owner, community and the record fields it should have (`record`, null while
// unknown); the relay gives the owner's newest record of each. A record that
// differs is published again with every other field and tag kept. Only
// records the owner already has are updated (Buzz creates them), and only
// on the community this Buzz is connected to. Passes run at start (the
// backfill for agents saved before this existed), after a save, on reconnect,
// and every few minutes while the window is visible (catching edits made
// elsewhere, e.g. another Buzz).

import { whileVisible } from "./visible.js";

const HEX64 = /^[0-9a-f]{64}$/;
const KIND_AGENT = 30177;
export const RECORD_INTERVAL_MS = 3 * 60_000;
const SAVE_DELAY_MS = 2_000;
const LIST_TIMEOUT_MS = 30_000;
const DELIVERY_TIMEOUT_MS = 60_000;
/** buzz-host calls after which an agent's respondTo may have changed. */
const RECORD_METHODS = new Set(["settings.set", "activate"]);

/** A relay URL's comparable origin (`wss://host[:port]`), or "". */
export function communityOrigin(url) {
  try {
    const u = new URL(String(url ?? "").trim());
    const scheme = u.protocol === "https:" || u.protocol === "wss:" ? "wss:" : u.protocol === "http:" || u.protocol === "ws:" ? "ws:" : "";
    return scheme && u.host ? `${scheme}//${u.host.toLowerCase()}` : "";
  } catch {
    return "";
  }
}

/** The newest event per `d` tag (NIP-01: later created_at, then lower id). */
export function newestByD(events) {
  const heads = new Map();
  for (const event of events ?? []) {
    const d = event?.tags?.find?.((tag) => tag[0] === "d")?.[1];
    if (!d) continue;
    const prior = heads.get(d);
    if (!prior || event.created_at > prior.created_at || (event.created_at === prior.created_at && event.id < prior.id)) {
      heads.set(d, event);
    }
  }
  return heads;
}

const sameKeys = (a, b) => {
  const x = Array.isArray(a) ? [...a].map(String).sort() : [];
  const y = Array.isArray(b) ? [...b].map(String).sort() : [];
  return x.length === y.length && x.every((key, i) => key === y[i]);
};

/**
 * The record to publish so `head` (the owner's newest kind:30177 event of an
 * agent) carries `record` (`{ respond_to, respond_to_allowlist? }`), or null
 * when it already does or cannot be read. Every other content field and tag
 * is kept; the outbox adds a new client-id.
 */
export function nextAgentRecord(head, record) {
  if (!head || !record?.respond_to) return null;
  let content;
  try {
    content = JSON.parse(head.content);
  } catch {
    return null;
  }
  if (!content || typeof content !== "object" || Array.isArray(content)) return null;
  const allowlist = record.respond_to === "allowlist";
  if (
    content.respond_to === record.respond_to &&
    (allowlist ? sameKeys(content.respond_to_allowlist, record.respond_to_allowlist) : !("respond_to_allowlist" in content))
  ) {
    return null;
  }
  const { respond_to_allowlist: _dropped, ...rest } = content;
  const next = {
    ...rest,
    respond_to: record.respond_to,
    ...(allowlist ? { respond_to_allowlist: [...record.respond_to_allowlist] } : {}),
  };
  return {
    kind: KIND_AGENT,
    content: JSON.stringify(next),
    tags: (head.tags ?? []).filter((tag) => tag[0] !== "client-id").map((tag) => [...tag]),
    supersedes: head.created_at,
  };
}

/** Resolves once the outbox has the relay's answer for `id` (or gives up). */
function settled(outbox, id) {
  return new Promise((resolve) => {
    let stop = () => {};
    const timer = setTimeout(() => finish(false), DELIVERY_TIMEOUT_MS);
    const finish = (ok) => {
      clearTimeout(timer);
      stop();
      resolve(ok);
    };
    const inspect = () => {
      const item = outbox.snapshot?.().find?.((entry) => entry.event?.id === id);
      if (!item || item.delivery === "accepted" || item.delivery === "seen") finish(true);
      else if (item.delivery !== "sending") finish(false);
    };
    stop = outbox.subscribe?.(inspect) ?? (() => {});
    inspect();
  });
}

/**
 * Keeps the owner's kind:30177 records in step with buzz-host. `client` is
 * this plugin's buzz-host client, `relay` Buzz's relay service
 * (`ctx.reflect.get("relay")`).
 */
export function createAgentRecordSync({ client, relay, intervalMs = RECORD_INTERVAL_MS, log = console }) {
  let stopped = false;
  let running = null;
  let again = false;
  let timer = null;
  let stopInterval = null;
  let unsubscribe = () => {};
  let lastReady = "";

  async function pass() {
    const snap = relay?.snapshot?.();
    const session = snap?.session;
    const outbox = session?.outbox;
    const viewer = String(snap?.viewer ?? "").toLowerCase();
    const origin = communityOrigin(snap?.origin);
    if (snap?.status !== "ready" || snap.cached || !HEX64.test(viewer) || !origin) return;
    if (!outbox?.supports?.(KIND_AGENT) || typeof session.read !== "function") return;
    if (!client.listMachines?.().length) return;
    const { agents = [] } = await client.call("list", {}, { allMachines: true, timeoutMs: LIST_TIMEOUT_MS });
    const wanted = new Map();
    for (const agent of agents) {
      const pubkey = String(agent?.pubkey ?? "").toLowerCase();
      if (!HEX64.test(pubkey) || !agent.record) continue;
      if (String(agent.owner ?? "").toLowerCase() !== viewer) continue;
      if (communityOrigin(agent.community) !== origin) continue;
      wanted.set(pubkey, agent.record);
    }
    if (!wanted.size || stopped) return;
    const events = await session.read(
      [{ kinds: [KIND_AGENT], authors: [viewer], "#d": [...wanted.keys()], limit: wanted.size * 4 }],
      { priority: "background", fresh: true },
    );
    if (stopped || relay.snapshot?.()?.session !== session) return;
    const heads = newestByD((events ?? []).filter((e) => e?.kind === KIND_AGENT && e.pubkey === viewer));
    await outbox.ready?.();
    for (const [pubkey, record] of wanted) {
      const next = nextAgentRecord(heads.get(pubkey), record);
      if (!next || stopped) continue;
      const id = outbox.send(next, undefined, () => !stopped);
      if (await settled(outbox, id)) {
        log.info?.(`Self-hosted Agents: agent ${pubkey.slice(0, 8)} record now says respond_to ${record.respond_to}`);
        await outbox.dismiss?.(id)?.catch?.(() => {});
      } else {
        log.warn?.(`Self-hosted Agents: agent ${pubkey.slice(0, 8)} record was not updated`);
      }
    }
  }

  /** Run a pass now (or right after the one running). */
  function run() {
    if (stopped) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = pass()
      .catch((error) => log.warn?.(`Self-hosted Agents: agent records not synced (${error?.message ?? error})`))
      .finally(() => {
        running = null;
        if (again && !stopped) {
          again = false;
          void run();
        }
      });
    return running;
  }

  /** Run a pass after `delayMs`, coalescing requests made meanwhile. */
  function request(delayMs = SAVE_DELAY_MS) {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, delayMs);
  }

  return {
    run,
    request,
    /** Wrap a buzz-host client so saves that can change respondTo request a pass. */
    observe(target) {
      return {
        ...target,
        async call(method, params, options) {
          const result = await target.call(method, params, options);
          if (RECORD_METHODS.has(method)) request();
          return result;
        },
      };
    },
    start() {
      if (stopped || stopInterval) return;
      // A pass whenever this Buzz becomes ready on a community (start, reconnect,
      // community switch): the one-time backfill and catch-up after being offline.
      const onRelay = () => {
        const snap = relay?.snapshot?.();
        const key = snap?.status === "ready" && !snap.cached ? `${snap.origin}|${snap.viewer}|${snap.generation}` : "";
        if (key && key !== lastReady) request(SAVE_DELAY_MS);
        lastReady = key;
      };
      unsubscribe = relay?.subscribe?.(onRelay) ?? (() => {});
      onRelay();
      stopInterval = whileVisible(() => void run(), intervalMs);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      stopInterval?.();
      unsubscribe();
    },
  };
}
