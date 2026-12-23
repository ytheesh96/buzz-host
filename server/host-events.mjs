// Server push for the app (README "Server push"): instead of polling, a client
// sends `events.subscribe` once per connection and buzz-host then tells it
// when something it shows has changed. Events say only *what* changed (a
// topic and, for an agent's data, its pubkey); the client re-reads that with
// the call it already uses, so access checks stay where they are.
//
//   → {id, method: "events.subscribe", params: {topics?: [topic]}}
//   ← {id, result: {version, topics, heartbeatMs}}
//   ← {event: "host.changed", data: {topic, pubkey?}}       (no id)
//   ← {event: "host.ping", data: {at}}                        every heartbeatMs
//
// Changes come from two places: the code that makes them calls emit() (RPC
// writes, Attention saves, runner reports, orchestrator saves), and a watch
// that runs only while someone is subscribed compares cheap local fingerprints
// (agent metas, service state, desktop state, recovery files) for changes no
// call announces, such as a crash or an idle restart.

export const EVENTS_VERSION = 1;
export const HOST_EVENT_TOPICS = Object.freeze(["agents", "attention", "timers", "recovery", "orchestrator", "claude"]);
export const HEARTBEAT_MS = 30_000;
/** Changes to one (topic, pubkey) within this window go out as one event. */
export const COALESCE_MS = 100;

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * deps:
 *   canSee(session, pubkey) → boolean | Promise<boolean>: may this session see that agent's data?
 *   sources: [{ topic, everyMs, read() → Map<pubkey, string> }]: fingerprints the watch compares.
 *   log, timers ({setTimeout, clearTimeout, setInterval, clearInterval}), clock.
 */
export function createHostEvents({
  canSee = () => false,
  sources = [],
  heartbeatMs = HEARTBEAT_MS,
  coalesceMs = COALESCE_MS,
  log = console,
  timers = globalThis,
  clock = Date.now,
} = {}) {
  /** session → { send(text), topics: Set } */
  const subscribers = new Map();
  /** `${topic}\0${pubkey}` → pending flush timer */
  const pending = new Map();
  let heartbeat = null;
  /** One entry per source: { timer, last: Map | null, reading } */
  const watches = sources.map((source) => ({ source, timer: null, last: null, reading: false }));
  let closed = false;

  const unref = (t) => (t?.unref?.(), t);

  function send(entry, payload) {
    try {
      entry.send(JSON.stringify(payload));
    } catch {
      // The socket is going away; its close handler unsubscribes it.
    }
  }

  async function deliver(topic, pubkey) {
    for (const [session, entry] of [...subscribers]) {
      if (!entry.topics.has(topic)) continue;
      if (pubkey) {
        let allowed = false;
        try {
          allowed = (await canSee(session, pubkey)) === true;
        } catch {
          allowed = false;
        }
        if (!allowed || !subscribers.has(session)) continue;
      } else if (session.role !== "admin") {
        // Host-wide changes are the owner's.
        continue;
      }
      send(entry, { event: "host.changed", data: pubkey ? { topic, pubkey } : { topic } });
    }
  }

  /** Something about `topic` (for agent `pubkey`, when given) changed. */
  function emit(topic, pubkey) {
    if (closed || !subscribers.size || !HOST_EVENT_TOPICS.includes(topic)) return;
    const who = typeof pubkey === "string" && HEX64.test(pubkey) ? pubkey : "";
    const key = `${topic}\0${who}`;
    if (pending.has(key)) return;
    pending.set(
      key,
      unref(
        timers.setTimeout(() => {
          pending.delete(key);
          void deliver(topic, who).catch((error) => log.warn?.(`host events: ${topic} not sent: ${error.message}`));
        }, coalesceMs),
      ),
    );
  }

  async function check(watch) {
    if (watch.reading || closed) return;
    watch.reading = true;
    try {
      const next = await watch.source.read();
      if (closed || !(next instanceof Map)) return;
      const last = watch.last;
      watch.last = next;
      // The first read is the baseline: subscribers re-read everything when they subscribe.
      if (!last) return;
      for (const [pubkey, print] of next) if (last.get(pubkey) !== print) emit(watch.source.topic, pubkey);
      for (const pubkey of last.keys()) if (!next.has(pubkey)) emit(watch.source.topic, pubkey);
    } catch (error) {
      log.warn?.(`host events: ${watch.source.topic} watch failed: ${error.message}`);
    } finally {
      watch.reading = false;
    }
  }

  function startTimers() {
    if (closed) return;
    heartbeat ??= unref(
      timers.setInterval(() => {
        for (const entry of subscribers.values()) send(entry, { event: "host.ping", data: { at: clock() } });
      }, heartbeatMs),
    );
    for (const watch of watches) {
      if (watch.timer) continue;
      void check(watch);
      watch.timer = unref(timers.setInterval(() => void check(watch), watch.source.everyMs));
    }
  }

  function stopTimers() {
    if (heartbeat) timers.clearInterval(heartbeat);
    heartbeat = null;
    for (const watch of watches) {
      if (watch.timer) timers.clearInterval(watch.timer);
      watch.timer = null;
      // Nobody watched in between: the next subscriber starts a new baseline.
      watch.last = null;
    }
  }

  return {
    emit,

    /** `events.subscribe`: this session's socket gets `topics` (all by default) from now on. */
    subscribe(session, sendText, { topics } = {}) {
      if (closed) throw new Error("buzz-host is shutting down");
      if (typeof sendText !== "function") throw new Error("This connection cannot receive events");
      const wanted = topics === undefined ? HOST_EVENT_TOPICS : topics;
      if (!Array.isArray(wanted) || wanted.some((t) => typeof t !== "string"))
        throw new Error("topics must be a list of topic names");
      const known = wanted.filter((t) => HOST_EVENT_TOPICS.includes(t));
      subscribers.set(session, { send: sendText, topics: new Set(known) });
      startTimers();
      return { version: EVENTS_VERSION, topics: known, heartbeatMs };
    },

    /** The socket closed, or the client asked to stop. */
    unsubscribe(session) {
      const had = subscribers.delete(session);
      if (!subscribers.size) stopTimers();
      return { unsubscribed: had };
    },

    subscriberCount: () => subscribers.size,

    close() {
      closed = true;
      for (const t of pending.values()) timers.clearTimeout(t);
      pending.clear();
      subscribers.clear();
      stopTimers();
    },
  };
}

/** Methods whose success changes what a topic shows, for the RPC hook. */
export const METHOD_TOPICS = Object.freeze({
  provision: ["agents"],
  activate: ["agents"],
  profile: ["agents"],
  remove: ["agents"],
  restart: ["agents"],
  "settings.set": ["agents"],
  "orchestrator.set": ["agents", "orchestrator"],
  "orchestrator.cancel": ["orchestrator"],
  "orchestrator.retry": ["orchestrator"],
  "desktop.set": ["agents"],
  "desktop.start": ["agents"],
  "desktop.stop": ["agents"],
  "desktop.lease": ["agents"],
  "attention.set": ["agents", "attention"],
  "attention.change": ["attention"],
  "attention.edit": ["attention"],
  "timers.cancel": ["timers"],
  "claude.key.set": ["claude"],
  "claude.key.remove": ["claude"],
  "claude.set": ["agents", "claude"],
  "recovery.cancel": ["recovery"],
  "recovery.releaseHold": ["recovery"],
  "chat.settings.set": ["recovery"],
});

/** After a successful call: tell subscribers what it changed. */
export function emitForMethod(events, methodName, params, result) {
  const topics = METHOD_TOPICS[methodName];
  if (!topics) return;
  const pubkey =
    typeof params?.pubkey === "string" && HEX64.test(params.pubkey)
      ? params.pubkey
      : typeof result?.pubkey === "string" && HEX64.test(result.pubkey)
        ? result.pubkey
        : undefined;
  for (const topic of topics) events.emit(topic, pubkey);
}
