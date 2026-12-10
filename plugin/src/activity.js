// Activity tab: turns rebuilt from the agent's observer frames.
// buzz-acp (BUZZ_ACP_RELAY_OBSERVER) publishes each turn's ACP traffic to the
// owner, encrypted; Buzz decrypts it into session.agentActivity records:
// { agent, createdAt, plaintext: {kind, channelId, sessionId, turnId, timestamp, payload} }.

export function parseFrame(record) {
  try {
    const f = JSON.parse(record.plaintext);
    return f && typeof f === "object" ? f : undefined;
  } catch {
    return undefined;
  }
}

export function promptRequest(text) {
  // The last <buzz-event>'s Content, as buzz-acp frames a turn's messages.
  const contents = [...text.matchAll(/^Content: ([\s\S]*?)\nTags: /gm)].map((m) => m[1]);
  if (contents.length) return contents[contents.length - 1].trim();
  return text.trim().split("\n").slice(-3).join("\n");
}

export function buildTurns(records, agent) {
  const turns = new Map();
  for (const record of records) {
    if (record.agent !== agent) continue;
    const f = parseFrame(record);
    if (!f?.turnId) continue;
    let t = turns.get(f.turnId);
    if (!t) {
      t = { id: f.turnId, channelId: f.channelId, at: Date.parse(f.startedAt || f.timestamp) || record.createdAt * 1000,
            request: "", reply: "", tools: new Map(), outcome: undefined, ended: false, promptIds: new Set() };
      turns.set(f.turnId, t);
    }
    t.channelId ||= f.channelId;
    const m = f.payload;
    if (f.kind === "turn_completed") t.ended = true;
    if (f.kind === "turn_error" || f.kind === "agent_panic") { t.ended = true; t.outcome = "error"; }
    if (!m || typeof m !== "object") continue;
    if (f.kind === "acp_write" && m.method === "session/prompt") {
      const text = (m.params?.prompt ?? []).map((b) => b?.text ?? "").join("\n");
      t.request = promptRequest(text) || t.request;
      if (m.id !== undefined) t.promptIds.add(m.id);
    } else if (f.kind === "acp_read" && m.method === "session/update") {
      const u = m.params?.update ?? {};
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") t.reply += u.content.text ?? "";
      else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
        const prev = t.tools.get(u.toolCallId) ?? { title: "", status: "pending", kind: "" };
        t.tools.set(u.toolCallId, {
          title: u.title || prev.title || u.kind || "tool",
          status: u.status || prev.status,
          kind: u.kind || prev.kind,
        });
      }
    } else if (f.kind === "acp_read" && m.id !== undefined && !m.method && t.promptIds.has(m.id)) {
      t.outcome = m.error ? "error" : m.result?.stopReason ?? t.outcome;
    }
  }
  return [...turns.values()].sort((a, b) => b.at - a.at);
}

export function createActivity({ React, ctx }) {
  // Buzz's own Activity panel (the one Builderlab's hosted agents get), from
  // the local Buzz patch 0002-published-activity.
  function ActivityTab(props) {
    const Published = ctx.reflect.get("publishedActivity")?.component;
    return Published ? React.createElement(Published, props) : null;
  }

  return { ActivityTab };
}
