// Viewport: the agent desktop popup, live preview, and takeover controls for self-hosted agents.
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { withBuzzHostClient } from "../../../plugin/src/service.js";
import { createBuzzPrimitives, ui } from "../../../plugin/src/ui.js";
import { createDesktop, previewKeys } from "../../../plugin/src/desktop.js";
import { isSelfHostedAgent } from "../../../plugin/src/config.js";

export { previewKeys };

export const inject = ["react", "agents", "conversation", "pages"];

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

  withBuzzHostClient(ctx, (scope, client) => {
    const { DesktopSettings, DesktopPreview, DesktopPopupHost, setOverlayHost } = createDesktop({
      React,
      client,
      // Viewer cleanup effects belong to this scope, so they run when the service goes away.
      ctx: scope,
      uiKit,
      Btn,
      Icon,
    });

    // One popup host for the whole app. App overlays are for bundled plugins;
    // elsewhere the component that opens the popup draws it.
    try {
      scope.pages.registerOverlay({ id: "desktop-popup", component: DesktopPopupHost });
      setOverlayHost();
    } catch {}

    function DesktopTab({ agent }) {
      const ui = agentUi();
      return React.createElement(
        "div",
        { className: "grid gap-4 [container-type:inline-size]" },
        React.createElement(DesktopSettings, { ui, agent }),
      );
    }

    // Desktop tab on self-hosted agents: turn the desktop on or off and open it.
    scope.agents.registerTab({
      id: "desktop",
      title: "Desktop",
      when: (agent) => isSelfHostedAgent(agent),
      component: DesktopTab,
    });

    // In-chat desktop preview accessory; clicking it opens the popup.
    scope.conversation.registerAccessory({
      id: "desktop-preview",
      title: "Agent desktop preview",
      placement: "response",
      order: 10,
      component: DesktopPreview,
    });
  });
}
