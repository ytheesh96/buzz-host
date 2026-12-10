// Self-hosted Agents: a Buzz self-hosted agent type backed by buzz-host.
//
// Buzz calls provision → activate (with the owner's NIP-OA attestation) and
// later profile / instructions / remove. buzz-host, on the server, keeps each
// agent's key and runs it with buzz-acp, so agents answer while this computer
// is closed. Transport is JSON over wss:// (tailscale serve) or Iroh.
//
// This plugin owns the one buzz-host client. It provides a facade of it as the
// `buzzHostClient` service for Host Sharing, Orchestrator and Viewport, and
// alone closes it when disabled.

import { createClient } from "./client.js";
import { createBuzzPrimitives, ui } from "./ui.js";
import { createComposer } from "./composer.js";
import { createActivity } from "./activity.js";
import { createAttention } from "./attention.js";
import { isSelfHostedAgent } from "./config.js";
import { createType } from "./type.js";
import { createInviteFeature } from "./invite.js";
import { CLIENT_SERVICE, createClientService } from "./service.js";
import { createAgentRecordSync } from "./agent-records.js";
import { createShareAccess } from "./share.js";
import { createMachineSharing } from "./machine-share.js";
import { createMcpMachineSection, registerMcpMachineSection } from "./mcp-machine.js";

export { catalogKey, catalogParams, chatPickParams, composerModels } from "./composer.js";

export const inject = ["react", "agents", "settingsCards", "navigation"];

export function apply(ctx) {
  const React = ctx.react;
  const uiKit = ui(React);
  const { Btn, Icon } = createBuzzPrimitives(React);
  const relay = ctx.reflect?.get?.("relay");
  // The owner's kind:30177 agent records follow buzz-host's respondTo
  // (agent-records.js); saves through any consumer of the client request a pass.
  // Its own reads go through the facade, which refuses calls once closed.
  const records = createAgentRecordSync({
    client: { call: (...args) => client.call(...args), listMachines: () => client.listMachines() },
    relay,
  });
  const owner = createClientService(records.observe(createClient()));
  const client = owner.service;
  // Disabling this plugin closes the client once and withdraws the service,
  // which disposes every consumer's deferred scope and its contributions.
  // After close the facade rejects calls instead of reopening sockets.
  ctx.effect(() => () => owner.close());
  ctx.provide(CLIENT_SERVICE, client);
  ctx.effect(() => {
    records.start();
    return () => records.stop();
  });

  const { invalidateCatalog, hostedModels, hostedSessions, savePick } = createComposer({ client, ctx });
  const { ActivityTab } = createActivity({ React, ctx, uiKit, relay });
  const { InviteOverlay, InviteMessageCard, matchesInviteMessage } = createInviteFeature({
    React,
    client,
    relay,
    uiKit,
    Btn,
  });

  const { shareAccess, onShared } = createShareAccess({ client });
  // Buzz's Machines page draws machine sharing; this reads and writes it.
  const machineSharing = createMachineSharing({ client, relay });

  createType({
    React,
    client,
    ctx,
    uiKit,
    invalidateCatalog,
    ActivityTab,
    shareAccess,
    onShared,
    machineSharing,
    hostedModels,
    hostedSessions,
    savePick,
  });

  // ----- Attention tab: Buzz's own Attention tab, fed from buzz-host -----
  // Shown only where Buzz's Attention plugin offers its tab to hosted types
  // (patch 0005); the agent's watches and timers run on the server either way.
  const attention = createAttention({ React, client, ctx, Icon });
  if (typeof ctx.agents.registerTab === "function") {
    ctx.agents.registerTab({
      id: "attention",
      title: "Attention",
      when: (agent) => isSelfHostedAgent(agent) && attention.available(),
      component: attention.AttentionTab,
    });
  }

  // Machines (connect, share, per-agent desktops) live on Buzz's Machines
  // page, so this plugin adds no Settings card of its own.

  // ----- Machines page: each machine's MCP servers, read only (plan D6) -----
  const { McpMachineSection } = createMcpMachineSection({ React, client, ctx });
  ctx.effect(() => registerMcpMachineSection(ctx, McpMachineSection));

  // ----- Passive 1:1 DM invites: inline card + automatic Accept overlay -----
  // Recipient side only, so invites can be accepted while Host Sharing is off.
  ctx.inject?.(["conversation"], (scope) => {
    scope.conversation?.registerMessage?.({
      id: "guest-invite",
      title: "Self-hosted Agents invite",
      matches: matchesInviteMessage,
      component: InviteMessageCard,
    });
  });

  // App overlays are available when bundled in Buzz; external installs fall back to the DM card.
  ctx.inject?.(["pages"], (scope) => {
    try {
      scope.pages?.registerOverlay?.({
        id: "guest-invite",
        component: InviteOverlay,
      });
    } catch {
      // External plugin installs cannot register app overlays; inline DM card still works.
    }
  });
}
