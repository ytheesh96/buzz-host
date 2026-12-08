// Where an agent's MCP list and its values come from: the loader interface
// the runner reads through, so the store behind it can change (Connectors v2
// Phase 2 puts the list in buzz-host's agent record, behind owner-only RPCs)
// without touching the runner.
//
//   McpSource = {
//     // The agent's list in upstream's McpList shape, or null for none.
//     // Throws when the list can't be trusted or read (the runner then
//     // starts only `buzz` and reports why).
//     list({agentDir, pubkey}): Promise<McpList | null>,
//     // Values by envName (BUZZMCP_<slot>_<hex>) for `names`. A missing name
//     // is simply absent. Never returns names it wasn't asked for.
//     values({agentDir, pubkey}, names: string[]): Promise<Record<string, string>>,
//   }
//
// `fileMcpSource` reads two 0600 files in an agent's dir. Since Phase 2 a
// host-run agent's runner reads its record instead (agent-mcp.mjs
// `agentMcpSource`); this file pair is what buzz-host copies into a sandboxed
// agent's folder for the runner in its container.
import path from "node:path";
import { listOf, VALUE_NAME } from "./mcp-list.mjs";
import { readPrivateJson } from "./files.mjs";

export const LIST_FILE = "mcp-servers.json";
export const VALUES_FILE = "mcp-values.json";

/**
 * <agentDir>/mcp-servers.json  McpList (no values), not writable by others.
 * <agentDir>/mcp-values.json   {"version":1,"values":{"BUZZMCP_…":"…"}}, 0600.
 */
export function fileMcpSource({ listFile = LIST_FILE, valuesFile = VALUES_FILE, dir = "" } = {}) {
  return {
    async list({ agentDir: own }) {
      const agentDir = dir || own;
      if (!agentDir) return null;
      const raw = await readPrivateJson(path.join(agentDir, listFile), null);
      if (raw === null) return null;
      const list = listOf(raw);
      if (!list) throw new Error(`${listFile} isn't a valid MCP server list`);
      return list;
    },
    async values({ agentDir: own }, names) {
      const agentDir = dir || own;
      if (!agentDir || !names.length) return {};
      const raw = await readPrivateJson(path.join(agentDir, valuesFile), null, { secret: true });
      const all = raw?.values && typeof raw.values === "object" ? raw.values : {};
      const out = {};
      for (const name of names) {
        if (VALUE_NAME.test(name) && typeof all[name] === "string") out[name] = all[name];
      }
      return out;
    },
  };
}
