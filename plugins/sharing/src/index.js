// Host Sharing: admin-only Shared access for a buzz-host machine — guest
// invite tokens, quotas and permissions, and invites sent as Buzz DMs.
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { createBuzzPrimitives, ui } from "../../../plugin/src/ui.js";
import { withBuzzHostClient } from "../../../plugin/src/service.js";
import { createSharingCard, inviteAccessLabel, inviteState } from "./server-card.js";

export { inviteAccessLabel, inviteState };

export const inject = ["react", "settingsCards", "navigation"];

export function apply(ctx) {
  const React = ctx.react;
  const uiKit = ui(React);
  const { Btn } = createBuzzPrimitives(React);
  const relay = ctx.reflect?.get?.("relay");

  withBuzzHostClient(ctx, (scope, client) => {
    scope.settingsCards.register({
      id: "sharing",
      title: "Host Sharing",
      group: "Plugins",
      component: createSharingCard({ React, client, uiKit, Btn, relay, navigation: scope.navigation }),
    });
  });
}
