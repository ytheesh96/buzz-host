// Orchestrator: an Orchestrator tab in each self-hosted agent's settings —
// the per-agent switch (off until you turn it on for that agent), its
// Solo-chat worker tasks, and cancel / stop-all.
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { ui } from "../../../plugin/src/ui.js";
import { isSelfHostedAgent } from "../../../plugin/src/config.js";
import { withBuzzHostClient } from "../../../plugin/src/service.js";
import { ORCH_LIVE_STATUSES, createOrchestrator } from "./orchestrator.js";

export { ORCH_LIVE_STATUSES };

export const inject = ["react", "agents"];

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

  withBuzzHostClient(ctx, (scope, client) => {
    const { OrchestratorTab } = createOrchestrator({ React, client, uiKit, agentUi });
    scope.agents.registerTab({
      id: "orchestrator",
      title: "Orchestrator",
      when: (agent) => isSelfHostedAgent(agent),
      component: OrchestratorTab,
    });
  });
}
