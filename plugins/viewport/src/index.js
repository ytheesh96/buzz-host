// Viewport: the agent desktop popup, live preview, and takeover controls for self-hosted agents.
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { withBuzzHostClient } from "../../../plugin/src/service.js";
import { createBuzzPrimitives, ui } from "../../../plugin/src/ui.js";
import {
  VIEWPORT_PAGE_ID,
  createDesktop,
  parseViewportRoute,
  previewKeys,
  validateViewportRoute,
} from "../../../plugin/src/desktop.js";
import { isSelfHostedAgent } from "../../../plugin/src/config.js";

export { VIEWPORT_PAGE_ID, parseViewportRoute, previewKeys, validateViewportRoute };

export const inject = ["react", "agents", "conversation", "pages", "navigation"];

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
    const {
      DesktopSettings,
      DesktopPreview,
      DesktopPopupHost,
      DesktopStatusDot,
      ForwardPage,
      hasDesktop,
      openDesktop,
      subscribeDesktopAgents,
      setOverlayHost,
    } = createDesktop({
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
    let overlay = false;
    try {
      scope.pages.registerOverlay({ id: "desktop-popup", component: DesktopPopupHost });
      setOverlayHost();
      overlay = true;
    } catch {}

    // Old links to the removed Viewport page open the popup for their agent.
    // Apps without hidden pages ignore `hidden` and list it in search only.
    try {
      scope.pages.register({
        id: VIEWPORT_PAGE_ID,
        title: "Agent desktop",
        hidden: true,
        route: { version: 1, validate: validateViewportRoute },
        component: ForwardPage,
      });
    } catch {}

    // "Open desktop" in agent cards' … menu, for agents with a desktop. Only
    // with the app overlay: a menu row has nowhere else to draw the popup.
    if (overlay && typeof scope.agents.registerAction === "function") {
      scope.agents.registerAction({
        id: "open-desktop",
        label: "Open desktop",
        appliesTo: hasDesktop,
        subscribe: subscribeDesktopAgents,
        run: (agent) => openDesktop(agent.pubkey),
      });
    }
    // A dot on agent cards while the agent's desktop is running.
    if (typeof scope.agents.registerCardStatus === "function") {
      scope.agents.registerCardStatus({ id: "desktop-live", component: DesktopStatusDot });
    }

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
