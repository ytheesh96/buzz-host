// Stands in for the driver of an agent whose runtime hosts no longer run
// (Codex). Its turns answer with why, so whoever asked sees it in the chat;
// the agent and its files stay as they are until someone picks another runtime.
import { randomUUID } from "node:crypto";

export function createUnsupportedDriver(target, reason) {
  return {
    id: target,
    capabilities: { systemPrompt: true, steer: false, interrupt: true, compact: false },
    async open() {
      return { id: randomUUID() };
    },
    async prompt(session) {
      return { stopReason: "end_turn", text: reason, sessionId: session.id };
    },
    async interrupt() {},
    async close() {},
  };
}
