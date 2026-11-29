// Self-hosted Agents: a Buzz self-hosted agent type backed by buzz-host.
//
// Buzz calls provision → activate (with the owner's NIP-OA attestation) and
// later profile / instructions / remove. buzz-host, on the server, keeps each
// agent's key and runs it with buzz-acp, so agents answer while this computer
// is closed. Transport is JSON over wss:// (tailscale serve) or Iroh.
//
// This plugin owns the one buzz-host client. It provides a facade of it as the
// `buzzHostClient` service for Host Sharing, Orchestrator, Viewport and Hive
// Watch, and alone closes it when disabled.

import { createClient } from "./client.js";
import { createBuzzPrimitives, ui } from "./ui.js";
import { createComposer } from "./composer.js";
import { createActivity } from "./activity.js";
import { createType } from "./type.js";
import { createSelfHostedCard } from "./self-hosted-card.js";
import { createInviteFeature } from "./invite.js";
import { CLIENT_SERVICE, createClientService } from "./service.js";

export { catalogKey, catalogParams, composerModels } from "./composer.js";

export const inject = ["react", "agents", "settingsCards", "navigation"];

export function apply(ctx) {
  const React = ctx.react;
  const uiKit = ui(React);
  const { Btn } = createBuzzPrimitives(React);
  const owner = createClientService(createClient());
  const client = owner.service;
  // Disabling this plugin closes the client once and withdraws the service,
  // which disposes every consumer's deferred scope and its contributions.
  // After close the facade rejects calls instead of reopening sockets.
  ctx.effect(() => () => owner.close());
  ctx.provide(CLIENT_SERVICE, client);

  const relay = ctx.reflect?.get?.("relay");
  const { invalidateCatalog, hostedModels, hostedSessions } = createComposer({ client, ctx });
  const { ActivityTab } = createActivity({ React, ctx, uiKit, relay });
  const { InviteOverlay, InviteMessageCard, matchesInviteMessage } = createInviteFeature({
    React,
    client,
    relay,
    uiKit,
    Btn,
  });

  createType({
    React,
    client,
    ctx,
    uiKit,
    invalidateCatalog,
    ActivityTab,
    hostedModels,
    hostedSessions,
  });

  // ----- Settings → Plugins → Self-hosted Agents: link to Agent setup only -----
  ctx.settingsCards.register({
    id: "server",
    title: "Self-hosted Agents",
    group: "Plugins",
    component: createSelfHostedCard({ React, uiKit, Btn, navigation: ctx.navigation }),
  });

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
