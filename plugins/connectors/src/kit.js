// Connectors plugin: the controls it draws with. The app's own components
// when the host offers them (`ctx.reflect.get("ui")`: Button, Input, Field,
// Switch, Dialog, Menu and the Plugins page's ListRow, SettingsGroup,
// SectionHeader, EmptyState, SearchField, Segmented; `agentUi`: Select,
// Textarea, PreferenceRow), stand-ins on the design system's own classes
// otherwise (older hosts and tests). Status badges and avatars need tones
// the plugin API doesn't offer, so they render the design system's markup.

const TABLER = {
  plus: ["M12 5l0 14", "M5 12l14 0"],
  x: ["M18 6l-12 12", "M6 6l12 12"],
  chevronRight: ["M9 6l6 6l-6 6"],
  chevronLeft: ["M15 6l-6 6l6 6"],
  chevronDown: ["M6 9l6 6l6 -6"],
  terminal: ["M5 7l5 5l-5 5", "M12 19l7 0"],
  world: ["M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0", "M3.6 9h16.8", "M3.6 15h16.8", "M11.5 3a17 17 0 0 0 0 18", "M12.5 3a17 17 0 0 1 0 18"],
  plug: ["M9 7v-4", "M15 7v-4", "M6 7h12v4a6 6 0 0 1 -12 0z", "M12 17v4"],
  lock: ["M5 13a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-6", "M11 16a1 1 0 1 0 2 0a1 1 0 0 0 -2 0", "M8 11v-4a4 4 0 1 1 8 0v4"],
  copy: ["M7 9.667a2.667 2.667 0 0 1 2.667 -2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667z", "M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c.75 0 1.158 .385 1.5 1"],
  tool: ["M7 10h3v-3l-3.5 -3.5a6 6 0 0 1 8 8l6 6a2 2 0 0 1 -3 3l-6 -6a6 6 0 0 1 -8 -8l3.5 3.5"],
  sparkles: ["M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2zm0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2zm-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6z"],
  alert: ["M12 9v4", "M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0z", "M12 16h.01"],
};

/** Categorical colours the app uses for agent cards, picked by a stable hash. */
const AVATAR_HUES = ["blue", "green", "purple", "amber", "orange"];

export function createKit({ React, uiKit, hostUi = () => undefined, agentUi = () => undefined }) {
  const h = React.createElement;

  const Icon = ({ name, size = 16, style }) =>
    h(
      "svg",
      { xmlns: "http://www.w3.org/2000/svg", width: `${size / 16}rem`, height: `${size / 16}rem`, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", style: { flex: "none", ...style } },
      ...TABLER[name].map((d, i) => h("path", { key: i, d })),
    );

  // ---------- stand-ins (no host controls) ----------

  const FallbackButton = ({ children, variant = "subtle", size = "md", loading, disabled, type = "button", form, onClick, title, "aria-label": label }) =>
    h(
      "button",
      { type, form, title, "aria-label": label, disabled: disabled || loading, "data-buzz-ui": "", className: "buzz-button", "data-variant": variant, "data-size": size, "data-button-shape": "capsule", "data-disabled": disabled || loading ? "" : undefined, onClick: onClick && (() => onClick()) },
      h("span", { className: "buzz-button-label" }, children),
    );
  const FallbackSwitch = ({ checked, onCheckedChange, disabled, label, "aria-label": ariaLabel }) =>
    h(
      "button",
      { type: "button", role: "switch", "aria-checked": Boolean(checked), "aria-label": label ?? ariaLabel, disabled, "data-buzz-ui": "", className: "buzz-switch-control", "data-checked": checked ? "" : undefined, "data-unchecked": checked ? undefined : "", onClick: () => onCheckedChange?.(!checked) },
      h("span", { className: "buzz-switch-thumb", "data-checked": checked ? "" : undefined }),
    );
  const FallbackDialog = ({ open, title, description, children, actions }) =>
    open
      ? h(
          "div",
          { role: "dialog", "aria-modal": "true", "data-buzz-ui": "", className: "buzz-dialog-popup", style: { display: "grid", gap: "var(--space-3)", padding: "var(--space-4)", border: "1px solid var(--border-standard)", borderRadius: "var(--radius-panel)", background: "var(--surface-panel)" } },
          h("h2", { className: "text-heading", style: { margin: 0 } }, title),
          description ? h("p", { className: "text-body-sm text-secondary", style: { margin: 0 } }, description) : null,
          h("div", { className: "buzz-dialog-body", style: { display: "grid", gap: "var(--space-3)" } }, children),
          actions ? h("div", { className: "buzz-dialog-actions", style: { display: "flex", gap: "var(--space-2)", justifyContent: "flex-end" } }, actions) : null,
        )
      : null;
  const FallbackMenu = ({ items, label, "aria-label": ariaLabel }) =>
    h("span", { role: "group", "aria-label": ariaLabel ?? label, style: { display: "inline-flex", gap: "var(--space-1)" } }, ...items.map((item) => h(FallbackButton, { key: item.label, variant: item.tone === "destructive" ? "destructive" : "ghost", size: "sm", disabled: item.disabled, onClick: item.onSelect }, item.label)));
  const FallbackField = ({ label, description, error, optional, children }) =>
    h(
      "label",
      { style: { display: "grid", gap: "var(--space-1)" } },
      h("span", { className: "text-body-sm", style: { fontWeight: 600 } }, label, optional ? h("span", { className: "text-secondary", style: { fontWeight: 400 } }, " (optional)") : null),
      children,
      error ? h("span", { role: "alert", className: "text-body-sm text-danger" }, error) : description ? h("span", { className: "text-body-sm text-secondary" }, description) : null,
    );
  const FallbackInput = ({ value, onValueChange, type = "text", placeholder, disabled, readOnly, id, "aria-label": label }) =>
    h(uiKit.Text, { value, type, placeholder, disabled, readOnly, id, autoComplete: "off", "aria-label": label, onChange: (e) => onValueChange?.(e.target.value) });
  const FallbackTextarea = (props) => h(uiKit.Area, props);
  const FallbackGroup = ({ children }) => h("div", { "data-buzz-ui": "", className: "buzz-settings-group", "data-layout": "rows", style: { display: "grid" } }, children);
  const FallbackRow = ({ icon, title, subtitle, trailing, feedback, onClick, disabled, "aria-label": label }) => {
    const body = [
      icon ? h("span", { key: "i", className: "buzz-preference-row-icon", "aria-hidden": "true" }, icon) : null,
      h("span", { key: "c", className: "buzz-preference-row-content", style: { display: "grid", minWidth: 0, flex: 1 } }, h("span", { className: "buzz-preference-row-label" }, title), subtitle ? h("span", { className: "buzz-preference-row-description" }, subtitle) : null),
      trailing != null ? h("span", { key: "t", className: "buzz-preference-row-trailing" }, trailing) : null,
    ];
    const style = { display: "flex", gap: "var(--space-3)", alignItems: "center" };
    if (onClick) return h("button", { type: "button", "aria-label": label, disabled, className: "buzz-preference-row buzz-preference-row-action", style: { ...style, all: undefined }, onClick }, ...body);
    return h("div", { className: "buzz-preference-row" }, h("div", { style }, ...body), feedback ?? null);
  };

  /** A Plugins-page row on the design system's row classes. */
  const FallbackListRow = ({ icon, title, badges, description, meta, actions, onClick, muted, "aria-label": label }) => {
    const content = h(
      "span",
      { "data-buzz-ui": "", className: "buzz-choice-row", style: { display: "flex", alignItems: "center", gap: "var(--space-3)", minWidth: 0, flex: 1 } },
      icon ? h("span", { className: "buzz-choice-row-leading", "aria-hidden": "true" }, icon) : null,
      h(
        "span",
        { className: "buzz-choice-row-content", style: { display: "grid", minWidth: 0 } },
        h("span", { className: "buzz-choice-row-label", style: { display: "inline-flex", alignItems: "center", gap: "var(--space-1)", fontWeight: 700 } }, title, badges ?? null),
        description ? h("span", { className: "buzz-choice-row-description text-body-sm", style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, description) : null,
        meta ? h("span", { className: "text-caption", style: { color: "var(--text-subtle)" } }, meta) : null,
      ),
    );
    return h(
      "article",
      { "data-buzz-plugin-list-row": "", style: { display: "flex", alignItems: "center", gap: "var(--space-2)", padding: "var(--space-2) 0", opacity: muted ? 0.7 : 1 } },
      onClick ? h("button", { type: "button", "aria-label": label, onClick: () => onClick(), style: { all: "unset", display: "flex", flex: 1, minWidth: 0, cursor: "pointer" } }, content) : content,
      actions ? h("span", { style: { display: "inline-flex", alignItems: "center", gap: "var(--space-2)" } }, actions) : null,
    );
  };
  const FallbackSearch = ({ value, onValueChange, label = "Search", placeholder = "Search" }) =>
    h(FallbackInput, { value, onValueChange, placeholder, "aria-label": label });
  const FallbackHeader = ({ title, subtitle, actions }) =>
    h(
      "div",
      { style: { display: "flex", alignItems: "center", gap: "var(--space-2)", minHeight: 28 } },
      h("div", { style: { display: "grid", marginRight: "auto" } }, h("h3", { className: "text-label", style: { margin: 0, fontWeight: 600 } }, title), subtitle ? h("span", { className: "text-caption text-secondary" }, subtitle) : null),
      actions ?? null,
    );

  /** The controls for this render: host components when offered, stand-ins otherwise. */
  function kit() {
    const host = hostUi() ?? {};
    const agent = agentUi() ?? {};
    return {
      Button: host.Button ?? FallbackButton,
      Switch: host.Switch ?? FallbackSwitch,
      Dialog: host.Dialog ?? FallbackDialog,
      Menu: host.Menu ?? FallbackMenu,
      Field: host.Field ?? FallbackField,
      Input: host.Input ?? FallbackInput,
      Textarea: agent.Textarea ?? FallbackTextarea,
      SettingsGroup: host.SettingsGroup ?? agent.SettingsGroup ?? FallbackGroup,
      PreferenceRow: agent.PreferenceRow ?? FallbackRow,
      ListRow: host.ListRow ?? FallbackListRow,
      SectionHeader: host.SectionHeader ?? FallbackHeader,
      EmptyState: host.EmptyState ?? EmptyState,
      SearchField: host.SearchField ?? FallbackSearch,
      Segmented: host.Segmented ?? Segmented,
      hasHostDialog: Boolean(host.Dialog),
    };
  }

  // ---------- design-system markup the plugin API doesn't offer ----------

  const TONE_STYLE = {
    warning: { background: "var(--surface-categorical-amber)", color: "var(--text-categorical-amber)" },
    danger: { background: "color-mix(in srgb, var(--text-danger) 14%, transparent)", color: "var(--text-danger)" },
  };
  /** The app's Badge (`buzz-badge`); warning and danger tones on the status tokens. */
  const Badge = ({ tone = "neutral", children, title, dot = false, ...rest }) =>
    h(
      "span",
      { "data-buzz-ui": "", className: "buzz-badge", "data-size": "xs", "data-tone": tone === "success" ? "success" : "neutral", title, style: { gap: 5, ...TONE_STYLE[tone] }, ...rest },
      dot ? h("span", { "aria-hidden": "true", style: { width: 6, height: 6, borderRadius: 999, background: "currentColor", opacity: tone === "neutral" ? 0.6 : 1 } }) : null,
      children,
    );

  const hueOf = (key) => {
    let n = 0;
    for (const ch of String(key ?? "")) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
    return AVATAR_HUES[n % AVATAR_HUES.length];
  };
  const initials = (name) =>
    String(name || "?")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join("");
  /** The app's Avatar (`buzz-avatar`) with its initials fallback on a categorical surface. */
  const Avatar = ({ name, id, size = "small", ring = false }) => {
    const hue = hueOf(id || name);
    return h(
      "span",
      { "data-buzz-ui": "", className: "buzz-avatar", "data-size": size, title: name, style: { background: `var(--surface-categorical-${hue})`, color: `var(--text-categorical-${hue})`, fontWeight: 600, ...(ring ? { boxShadow: "0 0 0 2px var(--surface-panel, var(--background))" } : {}) } },
      h("span", { "data-avatar-fallback": "", "aria-hidden": "true" }, initials(name)),
    );
  };
  const AvatarStack = ({ agents, max = 3 }) => {
    if (!agents.length) return null;
    const shown = agents.slice(0, max);
    const more = agents.length - shown.length;
    return h(
      "span",
      { "data-connector-avatars": agents.length, "aria-label": agents.map((a) => a.name).join(", "), style: { display: "inline-flex", alignItems: "center" } },
      ...shown.map((a, i) => h("span", { key: a.pubkey, style: { marginLeft: i ? -6 : 0, display: "inline-flex" } }, h(Avatar, { name: a.name, id: a.pubkey, size: "small", ring: true }))),
      more > 0 ? h("span", { className: "text-caption text-secondary", style: { marginLeft: 4 } }, `+${more}`) : null,
    );
  };

  /** The app's EmptyState (`buzz-empty-state`). */
  const EmptyState = ({ icon, title, description, action, frame }) =>
    h(
      "div",
      { "data-buzz-ui": "", className: "buzz-empty-state", "data-frame": frame === "none" ? "none" : undefined },
      h(
        "div",
        { className: "buzz-empty-state-content" },
        h("span", { className: "buzz-empty-state-icon", "aria-hidden": "true" }, icon),
        h("div", { className: "buzz-empty-state-copy" }, h("h3", { className: "buzz-empty-state-title" }, title), description ? h("p", { className: "buzz-empty-state-description" }, description) : null),
        action ? h("div", { className: "buzz-empty-state-action" }, action) : null,
      ),
    );

  /** The app's segmented Tabs look (`buzz-tabs` segmented), as a radio group. */
  const Segmented = ({ label, value, items, onValueChange, disabled }) =>
    h(
      "div",
      { "data-buzz-ui": "", className: "buzz-tabs", "data-variant": "segmented", "data-size": "sm", style: { display: "inline-flex", padding: "var(--space-half, 2px)" } },
      h(
        "div",
        { role: "radiogroup", "aria-label": label, className: "buzz-tabs-list", style: { display: "flex", gap: "var(--space-half, 2px)" } },
        ...items.map((o) =>
          h(
            "button",
            {
              key: o.value,
              type: "button",
              role: "radio",
              "aria-checked": value === o.value,
              disabled: disabled || o.disabled,
              className: "buzz-tabs-tab text-body-sm",
              "data-selected": value === o.value ? "" : undefined,
              onClick: () => onValueChange(o.value),
              style: { display: "inline-flex", alignItems: "center", gap: 6, border: 0, cursor: "pointer", font: "inherit", paddingInline: "var(--space-3)", minHeight: 28, borderRadius: "var(--radius-pill)", ...(value === o.value ? { background: "var(--surface-control-selected)", color: "var(--text-control-selected)", boxShadow: "var(--shadow-xs)" } : { background: "transparent", color: "var(--text-subtle)" }) },
            },
            o.icon ? h(Icon, { name: o.icon, size: 14 }) : null,
            o.label,
          ),
        ),
      ),
    );

  /** A rounded tile for a server's icon (like the app's row icons). */
  const Tile = ({ icon, size = 32 }) =>
    h("span", { "aria-hidden": "true", style: { display: "grid", placeItems: "center", width: size, height: size, flex: "none", borderRadius: "var(--radius-control)", background: "var(--surface-inset)", color: "var(--text-subtle)" } }, h(Icon, { name: icon, size: Math.round(size / 2) }));

  const Mono = ({ children, title, style, ...rest }) => h("code", { ...rest, title, style: { fontFamily: "var(--font-mono)", fontSize: "0.92em", ...style } }, children);

  /** Section heading above a group, as Settings pages label theirs. */
  const SectionTitle = ({ children, trailing }) =>
    h("div", { style: { display: "flex", alignItems: "center", gap: "var(--space-2)", minHeight: 28 } }, h("h2", { className: "text-body-sm", style: { margin: 0, fontWeight: 600, color: "var(--text-subtle)", marginRight: "auto" } }, children), trailing ?? null);

  return { kit, Icon, Badge, Avatar, AvatarStack, EmptyState, Segmented, Tile, Mono, SectionTitle };
}
