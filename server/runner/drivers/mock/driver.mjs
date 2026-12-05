import { randomUUID } from "node:crypto";

export function createMockDriver({ id = "mock", capabilities = {}, script = [] } = {}) {
  const calls = [];
  let sessionCounter = 0;
  let interrupted = false;
  let scriptIndex = 0;
  const driver = {
    id,
    startsInFolder: false,
    extraDirs: false,
    compactCommand: "compact",
    capabilities: { systemPrompt: true, steer: true, interrupt: true, compact: true, ...capabilities },
    calls,
    async open(options = {}) {
      const resumed = Boolean(options.resumeSessionId);
      const session = { id: options.resumeSessionId || options.sessionId || `mock-${++sessionCounter}-${randomUUID()}`, options, closed: false, resumed };
      calls.push({ method: "open", sessionId: session.id, options });
      return session;
    },
    async prompt(session, blocks, options = {}) {
      const next = script[scriptIndex++] ?? {};
      // `resumeMiss`: the resumed session turns out to be gone at the first message (Claude): rerun fresh.
      if (next.resumeMiss && session.resumed) {
        session.resumed = false;
        const rebuilt = await options.onResumeMiss?.();
        if (rebuilt) blocks = [rebuilt];
      }
      calls.push({ method: "prompt", sessionId: session.id, blocks, options });
      interrupted = false;
      const delayMs = next.delayMs ?? 0;
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      next.onStart?.(options);
      if (interrupted) return { stopReason: "cancelled", text: "", sessionId: session.id };
      const text = next.text ?? "mock reply";
      options.onEvent?.({ type: "message", text });
      return { stopReason: next.stopReason ?? "end_turn", text, usage: next.usage, sessionId: session.id, error: next.error };
    },
    async steer(session, text, options = {}) {
      calls.push({ method: "steer", sessionId: session.id, text, options });
      return capabilities.steer === false ? false : true;
    },
    async interrupt(session) {
      calls.push({ method: "interrupt", sessionId: session?.id });
      interrupted = true;
    },
    async compact(session) {
      calls.push({ method: "compact", sessionId: session.id });
      return { compacted: true, stopReason: "end_turn" };
    },
    async setModel(session, model) {
      calls.push({ method: "setModel", sessionId: session.id, model });
      return true;
    },
    async setEffort(session, effort) {
      calls.push({ method: "setEffort", sessionId: session.id, effort });
      return true;
    },
    async configOptions() { return []; },
    async close(session) {
      if (session) session.closed = true;
      calls.push({ method: "close", sessionId: session?.id });
    },
    onEvent(_session, event) { calls.push({ method: "event", event }); },
  };
  return driver;
}

export class MockDriver {
  constructor(options) { return createMockDriver(options); }
}
