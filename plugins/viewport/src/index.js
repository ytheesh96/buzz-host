// Viewport: in-app remote desktop page, live preview, and takeover controls for self-hosted agents.
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { withBuzzHostClient } from "../../../plugin/src/service.js";
import { createBuzzPrimitives, ui } from "../../../plugin/src/ui.js";
import {
  VIEWPORT_PAGE_ICON,
  VIEWPORT_PAGE_ID,
  agentActivityPanelTarget,
  createDesktop,
  parseViewportRoute,
  previewKeys,
  validateViewportRoute,
  viewportPageTarget,
} from "../../../plugin/src/desktop.js";
import { isSelfHostedAgent } from "../../../plugin/src/config.js";

export {
  VIEWPORT_PAGE_ICON,
  VIEWPORT_PAGE_ID,
  agentActivityPanelTarget,
  parseViewportRoute,
  previewKeys,
  validateViewportRoute,
  viewportPageTarget,
};

export const inject = ["react", "agents", "conversation", "pages", "navigation", "panels"];

export function apply(ctx) {
  const React = ctx.react;
  const uiKit = ui(React);
  const { Btn, Icon } = createBuzzPrimitives(React);
  const agentUi = () => {
    try {
      const value = ctx.reflect?.get?.("agentUi");
      return value?.version === 1 ? value : undefined;
    } catch {
      return undefined;
    }
  };

  const pluginId = ctx.pluginOwner?.id ?? "local.buzz-host.viewport";

  withBuzzHostClient(ctx, (scope, client) => {
    const { ViewportPage, DesktopSettings, DesktopPreview } = createDesktop({
      React,
      client,
      // Viewer cleanup effects belong to this scope, so they run when the service goes away.
      ctx: scope,
      uiKit,
      Btn,
      Icon,
      navigation: scope.navigation,
      panels: scope.panels,
      pluginId,
    });

    function DesktopTab({ agent }) {
      const ui = agentUi();
      return React.createElement(
        "div",
        { className: "grid gap-4 [container-type:inline-size]" },
        React.createElement(DesktopSettings, { ui, agent }),
      );
    }

    // Register top-level Viewport page in Buzz's dock (alongside Agents and Shared notes)
    scope.pages.register({
      id: VIEWPORT_PAGE_ID,
      title: "Viewport",
      layout: "workspace",
      primary: true,
      placement: "dock",
      icon: VIEWPORT_PAGE_ICON,
      route: {
        version: 1,
        validate: validateViewportRoute,
      },
      component: ViewportPage,
    });

    // Register dedicated Desktop tab on self-hosted agents
    scope.agents.registerTab({
      id: "desktop",
      title: "Desktop",
      when: (agent) => isSelfHostedAgent(agent),
      component: DesktopTab,
    });

    // In-chat desktop preview accessory
    scope.conversation.registerAccessory({
      id: "desktop-preview",
      title: "Agent desktop preview",
      placement: "response",
      order: 10,
      component: DesktopPreview,
    });
  });
}
