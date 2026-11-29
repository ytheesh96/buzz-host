// Settings → Plugins → Self-hosted Agents: a link to Agent setup only.
// Machine status and management live in Settings → Agent setup → Self-hosted
// (the app's machine manager); this card does not poll or duplicate them.

export const SELF_HOSTED_SETUP_TARGET = Object.freeze({
  version: 1,
  kind: "settings",
  section: "agents",
  provider: "local.buzz-host/omarchy",
});

export function createSelfHostedCard({ React, uiKit, Btn, navigation }) {
  const { h, Note } = uiKit;
  const Button = ({ variant, ...props }) =>
    Btn ? h(Btn, { variant, ...props }) : h("button", { type: "button", ...props });

  return function SelfHostedCard() {
    return h(
      "div",
      { style: { display: "grid", gap: "var(--space-2)", justifyItems: "start" } },
      h(
        Note,
        null,
        "Connect and manage the machines that run your self-hosted agents in Agent setup.",
      ),
      h(
        Button,
        { variant: "primary", onClick: () => void navigation?.open?.(SELF_HOSTED_SETUP_TARGET) },
        "Manage machines",
      ),
    );
  };
}
