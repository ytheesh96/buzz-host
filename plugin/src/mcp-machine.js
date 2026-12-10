// The Machines page's "MCP servers" section (Connectors v2 plan D6): a
// read-only view of one machine's MCP servers. It shows the servers its
// harness configs define, which agents switched each on, and each agent's own
// servers. Servers are defined in each agent's Settings, not here.

import { mcpUnsupported } from "./mcp.js";

export const MACHINE_SECTION_ID = "buzz-host.mcp-servers";

/** An agent's name, or the start of its key. */
export const agentName = (pubkey, agents) => (agents ?? []).find((a) => a.pubkey === pubkey)?.name || `${pubkey.slice(0, 8)}…`;

/** Buzz's Agents page with `pubkey` open on its Settings tab (an agent route's `revision` picks that tab). */
export const agentSettingsTarget = (pubkey) => ({
  version: 1,
  kind: "page",
  pluginId: "buzz.agents",
  pageId: "agents",
  route: { version: 1, params: { agent: pubkey, revision: "" } },
});

/** One agent's own servers as a line: "docs, files (only 2 tools), old (off)". */
export function serversLine(servers) {
  return (servers ?? [])
    .map((s) => {
      const notes = [];
      if (!s.enabled) notes.push("off");
      if (s.tools) notes.push(s.tools.mode === "allow" ? `only ${s.tools.count} ${s.tools.count === 1 ? "tool" : "tools"}` : `${s.tools.count} ${s.tools.count === 1 ? "tool" : "tools"} off`);
      return notes.length ? `${s.name} (${notes.join(", ")})` : s.name;
    })
    .join(", ");
}

const RUNTIME_LABEL = { claude: "Claude Code", hermes: "Hermes", antigravity: "Antigravity" };

export function createMcpMachineSection({ React, client, ctx }) {
  const h = React.createElement;
  const row = "flex items-start justify-between gap-3 py-1.5";
  const caption = "m-0 text-caption text-subtle";

  /** An agent's name, opening its settings. */
  function AgentLink({ pubkey, agents }) {
    const name = agentName(pubkey, agents);
    let Button;
    try {
      Button = ctx?.reflect?.get?.("agentUi")?.Button;
    } catch {}
    if (!Button || typeof ctx.navigation?.open !== "function") return name;
    const open = () => void Promise.resolve(ctx.navigation.open(agentSettingsTarget(pubkey))).catch(() => {});
    return h(Button, { variant: "link", size: "text", style: { font: "inherit", textDecoration: "underline" }, "aria-label": `Open ${name}'s settings`, onClick: open }, name);
  }

  function Row({ title, subtitle, trailing, mono = true }) {
    return h(
      "div",
      { className: row, role: "listitem" },
      h("span", { className: "flex min-w-0 flex-col" }, h("span", { className: `truncate text-body-sm${mono ? " font-mono" : ""}`, title: typeof title === "string" ? title : undefined }, title), subtitle ? h("span", { className: "text-caption text-subtle" }, subtitle) : null),
      trailing ? h("span", { className: "shrink-0 text-right text-caption text-subtle" }, trailing) : null,
    );
  }

  function McpMachineSection({ machine }) {
    const [state, setState] = React.useState({ loading: true });
    const [revision, setRevision] = React.useState(0);
    React.useEffect(() => {
      if (!machine?.online) {
        setState({ offline: true });
        return undefined;
      }
      let live = true;
      setState({ loading: true });
      client.call("mcp.machine", {}, machine.id ? { machineId: machine.id } : {}).then(
        (view) => live && setState({ view }),
        (error) => live && setState(mcpUnsupported(error) ? { unsupported: true } : { error: String(error?.message ?? error) }),
      );
      return () => {
        live = false;
      };
    }, [machine?.id, machine?.online, revision]);

    if (state.offline) return h("p", { className: caption }, "Offline. Its MCP servers show when it's back.");
    if (state.unsupported) return h("p", { className: caption }, "This machine's buzz-host doesn't list MCP servers yet. Update it to see them here.");
    if (state.error)
      return h(
        "div",
        { className: "flex items-center justify-between gap-3" },
        h("p", { role: "alert", className: "m-0 text-body-sm" }, `Couldn't read its MCP servers: ${state.error}`),
        h("button", { type: "button", className: "buzz-button", "data-size": "sm", onClick: () => setRevision((r) => r + 1) }, "Retry"),
      );
    if (!state.view) return h("p", { role: "status", className: caption }, "Loading MCP servers…");

    const { inherited = [], agents = [] } = state.view;
    const own = agents.filter((a) => a.servers?.length || a.listError);
    return h(
      "div",
      { className: "flex flex-col gap-3" },
      h(
        "div",
        { className: "flex flex-col" },
        h("h4", { className: "m-0 text-body-sm font-medium" }, "From this machine's harness configs"),
        inherited.length
          ? h(
              "div",
              { role: "list", "aria-label": "Harness config servers" },
              inherited.map((i) =>
                h(Row, {
                  key: `${i.runtime}:${i.name}:${i.source}`,
                  title: i.name,
                  subtitle: `${RUNTIME_LABEL[i.runtime] ?? i.runtime} · ${i.source}`,
                  trailing: i.usedBy.length
                    ? ["On for ", ...i.usedBy.flatMap((pubkey, at) => [at ? ", " : "", h(AgentLink, { key: pubkey, pubkey, agents })])]
                    : "Off for every agent",
                }),
              ),
            )
          : h("p", { className: caption }, "None. Servers in a harness's own config (like ~/.claude.json) show here."),
      ),
      h(
        "div",
        { className: "flex flex-col" },
        h("h4", { className: "m-0 text-body-sm font-medium" }, "Agents' own servers"),
        own.length
          ? h(
              "div",
              { role: "list", "aria-label": "Agents' own servers" },
              own.map((a) =>
                h(Row, {
                  key: a.pubkey,
                  mono: false,
                  title: h(AgentLink, { pubkey: a.pubkey, agents }),
                  subtitle: a.listError ? a.listError : serversLine(a.servers),
                  trailing: [RUNTIME_LABEL[a.runtime] ?? a.runtime, a.sandboxed ? "sandboxed" : ""].filter(Boolean).join(" · "),
                }),
              ),
            )
          : h("p", { className: caption }, "No agent here has MCP servers of its own."),
      ),
      h("p", { className: caption }, "Choose an agent to add or change its servers."),
    );
  }

  return { McpMachineSection };
}

/** Registers the section where Buzz offers machine sections; returns the remover. */
export function registerMcpMachineSection(ctx, component) {
  let sections;
  try {
    sections = ctx.reflect?.get?.("machineSections");
  } catch {
    return undefined;
  }
  if (sections?.version !== 1 || typeof sections.register !== "function") return undefined;
  return sections.register({ id: MACHINE_SECTION_ID, title: "MCP servers", component, order: 10 });
}
