// Connectors: MCP servers for your self-hosted agents, managed from Buzz.
// A Connectors section in each machine's Machines-page inspector (that
// machine's servers, add/edit with write-only secrets, Test, which agents get
// each one) and a Connectors tab on every self-hosted agent (switches,
// health, the tools it gets, its own tool list, apply to active chats). On an
// app without the Machines-page slot, a standalone page stands in.
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { ui } from "../../../plugin/src/ui.js";
import { isSelfHostedAgent } from "../../../plugin/src/config.js";
import { withBuzzHostClient } from "../../../plugin/src/service.js";
import { createConnectors } from "./connectors.js";
import { PAGE_ID, PLUGIN_ID, validateRoute } from "./model.js";

const SECTION_ID = `${PLUGIN_ID}.machine`;

export const inject = ["react", "agents", "navigation", "pages"];

// A plug, as a data: URL (external pages may not name a bundled icon).
export const ICON =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 7v-4"/><path d="M15 7v-4"/><path d="M6 7h12v4a6 6 0 0 1 -12 0z"/><path d="M12 17v4"/></svg>',
  );

export function apply(ctx) {
  const React = ctx.react;
  const uiKit = ui(React);
  const agentUi = () => {
    try {
      const value = ctx.reflect?.get?.("agentUi");
      return value?.version === 1 ? value : undefined;
    } catch {
      return undefined;
    }
  };
  // The app's own controls for plugins (Button, Input, Field, Switch, Dialog, Menu and the Plugins page's pieces); undefined on older hosts.
  const hostUi = () => {
    try {
      return ctx.reflect?.get?.("ui") ?? undefined;
    } catch {
      return undefined;
    }
  };
  const navigate = (target) => {
    if (typeof ctx.navigation?.open !== "function") return false;
    void Promise.resolve(ctx.navigation.open(target)).catch(() => {});
    return true;
  };

  // The Machines page's slot for plugin sections; undefined on hosts from before it.
  const machineSections = () => {
    try {
      const value = ctx.reflect?.get?.("machineSections");
      return value?.version === 1 && typeof value.register === "function" ? value : undefined;
    } catch {
      return undefined;
    }
  };

  withBuzzHostClient(ctx, (scope, client) => {
    const { ConnectorsPage, ConnectorsTab, MachineSection } = createConnectors({ React, client, uiKit, hostUi, agentUi, navigate, isEligible: isSelfHostedAgent });
    const slot = machineSections();
    if (slot) {
      // Each machine's servers live in its Machines-page inspector.
      const register = () => slot.register({ id: SECTION_ID, title: "Connectors", order: 10, component: MachineSection });
      if (typeof scope.effect === "function") scope.effect(register);
      else register();
    } else {
      // An app without the slot keeps the standalone page, so Connectors stays reachable.
      try {
        scope.pages?.register?.({
          id: PAGE_ID,
          title: "Connectors",
          layout: "workspace",
          primary: true,
          placement: "sidebar",
          icon: ICON,
          route: { version: 1, validate: validateRoute },
          component: ConnectorsPage,
        });
      } catch {}
    }
    scope.agents.registerTab({
      id: "connectors",
      title: "Connectors",
      when: (agent) => isSelfHostedAgent(agent),
      component: ConnectorsTab,
    });
  });
}
