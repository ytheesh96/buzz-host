// Hive Watch: Watches, triggers, and scheduled Attention for self-hosted agents on buzz-host.
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { createBuzzPrimitives } from "../../../plugin/src/ui.js";
import { createAttention, plain, schedule, titleOf, words } from "../../../plugin/src/attention.js";
import { isSelfHostedAgent } from "../../../plugin/src/config.js";
import { withBuzzHostClient } from "../../../plugin/src/service.js";

export { plain, schedule, titleOf, words };

export const inject = ["react", "agents"];

export function apply(ctx) {
  const React = ctx.react;
  const { Icon, Btn } = createBuzzPrimitives(React);
  const relay = ctx.reflect?.get?.("relay");

  withBuzzHostClient(ctx, (scope, client) => {
    const { AttentionTab } = createAttention({ React, client, ctx: scope, Btn, Icon, relay });
    scope.agents.registerTab({
      id: "attention",
      title: "Attention",
      when: (agent) => isSelfHostedAgent(agent),
      component: AttentionTab,
    });
  });
}
