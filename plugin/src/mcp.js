// MCP servers for a buzz-host agent, in Buzz's own AgentMcpServers (agentUi
// version 2). The list and its values live on the agent's machine (Connectors
// v2, plan D2/D3): this reads and saves them with the host's owner-only mcp.*
// RPCs (docs/mcp-contract.md), and a value typed in the form goes straight to
// the host, never to this device's storage.

const NONE = Object.freeze({});
const noSubscribe = () => () => {};

/** Whether `error` says the host has no mcp.* RPCs yet (a buzz-host before them). */
export const mcpUnsupported = (error) => /Unknown method mcp\./.test(String(error?.message ?? error ?? ""));

/**
 * The `backend` AgentMcpServers takes, over one agent's `mcp.get` view.
 * `call(method, params)` reaches the agent's own machine; `onView` gets the
 * view a save returns.
 */
export function hostedMcpBackend({ view, pubkey, call, where, onView }) {
  const failures = view.failures && Object.keys(view.failures).length ? view.failures : NONE;
  return {
    status: () => ({ ok: true, list: view.list }),
    failures: () => failures,
    subscribeFailures: noSubscribe,
    valueNames: async () => (await call("mcp.values.names", { pubkey })).names ?? [],
    // No `values`: the host never returns them. An edited server still moves
    // to a new slot, as upstream's does: `carry` names the moves and the host
    // copies the old slot's values itself (mcp.set `carry`), where its view
    // says it can.
    carriesValues: view.carriesValues === true,
    save: async (list, values, carry = []) => {
      // One transaction on the host: stage values and carried ones, write the
      // list, then drop values no server in it uses (the old slots').
      onView(await call("mcp.set", { pubkey, list, values: [...values], carry: carry.map(({ from, to }) => ({ from, to })), removeUnused: true }));
    },
    where,
    appliesNextSession: view.appliesTo === "next-session",
    // The Tools picker's names: the host starts the saved server and lists
    // its tools (mcp.test). A sandboxed agent's servers start only in its
    // sandbox, so its owner types names.
    ...(view.sandboxed
      ? {}
      : {
          toolNames: async (server) => {
            const probe = await call("mcp.test", { pubkey, name: server.name });
            if (probe.error && !probe.tools?.length) throw new Error(probe.error);
            return probe.tools ?? [];
          },
        }),
    ...(view.listError ? { notice: view.listError } : {}),
  };
}

/** `AgentType.mcpServers` for the view: transports, and the harness's own servers where the host offers them. */
export function hostedMcpCapability({ view, pubkey, call, label }) {
  return {
    transports: view.transports?.length ? view.transports : ["stdio", "http"],
    label,
    note: view.sandboxed
      ? "This agent runs in a sandbox: its stdio servers start inside it, and servers from the machine's own harness config aren't offered."
      : undefined,
    ...(view.inheritedAllowed
      ? {
          inherited: async () => {
            const found = await call("mcp.inherited", { pubkey });
            return { servers: (found.servers ?? []).map(({ name, source }) => ({ name, source: source || "From this machine's harness config" })) };
          },
        }
      : {}),
  };
}

export function createMcpSection({ React, client }) {
  const h = React.createElement;

  /**
   * The agent's MCP servers, or nothing on a Buzz without agentUi version 2
   * or a host without mcp.*. `machineId` routes every call to the agent's
   * machine; `where` names it in "Values stay on …".
   */
  function McpServersSection({ ui, agent, machineId, where, label }) {
    const pubkey = agent.pubkey;
    const [view, setView] = React.useState();
    const [error, setError] = React.useState("");
    const [unsupported, setUnsupported] = React.useState(false);
    const [revision, setRevision] = React.useState(0);
    const call = React.useCallback(
      (method, params) => client.call(method, params, machineId ? { machineId } : {}),
      [machineId],
    );
    React.useEffect(() => {
      let live = true;
      setError("");
      call("mcp.get", { pubkey }).then(
        (next) => live && setView(next),
        (e) => {
          if (!live) return;
          if (mcpUnsupported(e)) setUnsupported(true);
          else setError(String(e?.message ?? e));
        },
      );
      return () => {
        live = false;
      };
    }, [pubkey, call, revision]);
    const backend = React.useMemo(
      () => view && hostedMcpBackend({ view, pubkey, call, where: where || "the agent's machine", onView: setView }),
      [view, pubkey, call, where],
    );
    const capability = React.useMemo(() => view && hostedMcpCapability({ view, pubkey, call, label: label || "harness" }), [view, pubkey, call, label]);
    const restartAgent = React.useCallback(async () => {
      await call("restart", { pubkey });
      // Start failures are the new session's from here on.
      setRevision((r) => r + 1);
    }, [call, pubkey]);
    if (!ui?.AgentMcpServers || unsupported) return null;
    if (error)
      return h(
        "div",
        { className: "grid gap-2 justify-items-start" },
        h("h3", { className: "m-0 text-body-sm font-medium text-secondary" }, "MCP servers"),
        h("p", { role: "alert", className: "buzz-field-error" }, error),
        h(ui.Button, { size: "sm", onClick: () => setRevision((r) => r + 1) }, "Retry"),
      );
    if (!view) return h("p", { role: "status", className: "m-0 text-body-sm text-secondary" }, "Loading MCP servers…");
    // Buzz spaces this section from one above it; here it comes first.
    return h("div", { style: { marginTop: "calc(-1 * var(--space-section-gap))" } }, h(ui.AgentMcpServers, { agent, capability, backend, restartAgent }));
  }

  return { McpServersSection };
}
