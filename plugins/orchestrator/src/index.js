// Orchestrator: an Orchestrator tab in each self-hosted agent's settings —
// the per-agent switch (off until you turn it on for that agent), its
// Solo-chat worker tasks with their live step and elapsed time, an Open
// action for each worker's Solo chat, and cancel / stop-all; plus delegation
// lines in each chat's timeline ("Giraffe started Po on …", "Po finished …"),
// mirrored in each worker's Solo chat ("Giraffe delegated … from <chat>").
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { ui } from "../../../plugin/src/ui.js";
import { isSelfHostedAgent } from "../../../plugin/src/config.js";
import { withBuzzHostClient } from "../../../plugin/src/service.js";
import { ORCH_LIVE_STATUSES, chatTarget, createOrchestrator, workerChatTarget } from "./orchestrator.js";
import { createDelegationLines } from "./timeline.js";

export { ORCH_LIVE_STATUSES };

export const inject = ["react", "agents", "navigation"];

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

  // Open a worker's Solo chat through the app's navigation service, in the
  // viewer's current community (read from the relay service at click time).
  const relaySnapshot = () => {
    try {
      return ctx.reflect?.get?.("relay")?.snapshot?.();
    } catch {
      return undefined;
    }
  };
  const canOpenChat = (task) => typeof ctx.navigation?.open === "function" && workerChatTarget(task, relaySnapshot()) !== null;
  const navigate = (target) => {
    if (!target || typeof ctx.navigation?.open !== "function") return false;
    void Promise.resolve(ctx.navigation.open(target)).catch(() => {});
    return true;
  };
  const openChat = (task) => navigate(workerChatTarget(task, relaySnapshot()));
  // The chat that delegated a task (from its worker's chat).
  const canOpenParentChat = (task) => typeof ctx.navigation?.open === "function" && chatTarget(task?.channelId, relaySnapshot()) !== null;
  const openParentChat = (task) => navigate(chatTarget(task?.channelId, relaySnapshot()));

  withBuzzHostClient(ctx, (scope, client) => {
    const { OrchestratorTab } = createOrchestrator({
      React,
      client,
      uiKit,
      agentUi,
      openChat,
      canOpenChat,
      isEligible: isSelfHostedAgent,
    });
    scope.agents.registerTab({
      id: "orchestrator",
      title: "Orchestrator",
      when: (agent) => isSelfHostedAgent(agent),
      component: OrchestratorTab,
    });

    // Delegation lines in chat timelines. `conversation` is optional so the
    // plugin still loads where it is absent, and hosts without timeline
    // items (registerTimelineItems) just don't get the lines.
    const registerLines = (s) => {
      if (typeof s.conversation?.registerTimelineItems !== "function") return;
      const lines = createDelegationLines({
        React,
        client,
        openChat,
        canOpenChat,
        openParentChat,
        canOpenParentChat,
        notice: () => s.conversation.ui?.TimelineNotice,
      });
      s.conversation.registerTimelineItems(lines.source);
      s.effect?.(() => () => lines.stopAll());
    };
    if (typeof scope.inject === "function") scope.inject(["conversation"], registerLines);
    else if (scope.conversation) registerLines(scope);
  });
}
