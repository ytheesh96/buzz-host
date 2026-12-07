// Orchestrator: an Orchestrator tab in each self-hosted agent's settings —
// the per-agent switch (off until you turn it on for that agent), its
// Solo-chat worker tasks, and cancel / stop-all — and a live Workers strip
// above the composer in chats with an orchestrating agent.
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { createBuzzPrimitives, ui } from "../../../plugin/src/ui.js";
import { isSelfHostedAgent } from "../../../plugin/src/config.js";
import { withBuzzHostClient } from "../../../plugin/src/service.js";
import { ORCH_LIVE_STATUSES, createOrchestrator } from "./orchestrator.js";
import { createWorkers } from "./workers.js";

export { ORCH_LIVE_STATUSES };

// `conversation` is optional (the Workers strip waits for it), so the tab
// still loads in an app without conversation accessories.
export const inject = ["react", "agents"];

export function apply(ctx) {
  const React = ctx.react;
  const uiKit = ui(React);
  const { Btn } = createBuzzPrimitives(React);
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

    // Live Workers strip above the composer: the delegations of the
    // orchestrating agents in this chat, with links to their Solo chats.
    const { WorkersStrip } = createWorkers({ React, client, uiKit, Btn });
    const registerStrip = (s) =>
      s.conversation.registerAccessory({
        id: "orchestrator-workers",
        title: "Workers",
        placement: "composer",
        order: 20,
        component: WorkersStrip,
      });
    if (typeof scope.inject === "function") scope.inject(["conversation"], registerStrip);
    else if (scope.conversation) registerStrip(scope);
  });
}
