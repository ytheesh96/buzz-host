// Small UI kit on host tokens, Buzz button/icon primitives, and shared model/profile lists.

export function ui(React) {
  const h = React.createElement;
  const Note = ({ tone, children }) =>
    h(
      "p",
      {
        role: tone === "error" ? "alert" : undefined,
        className: "m-0 text-body-sm " + (tone === "error" ? "text-danger" : "text-secondary"),
        style: { margin: 0, whiteSpace: "pre-wrap" },
      },
      children,
    );
  return { h, Note };
}

export const ICONS = {
  chat: ["M3 20l1.3 -3.9c-2.324 -3.437 -1.426 -7.872 2.1 -10.374c3.526 -2.501 8.59 -2.296 11.845 .48c3.255 2.777 3.695 7.266 1.029 10.501c-2.666 3.235 -7.615 4.215 -11.574 2.293l-4.7 1"],
  clock: ["M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0", "M12 12l3 2", "M12 7v5"],
  caret: ["M9 6l6 6l-6 6"],
};

export function createBuzzPrimitives(React) {
  const h = React.createElement;
  /** A Tabler outline icon, as Buzz's icon set renders it (size in px → rem). */
  const Icon = ({ name, size = 16, filled = false, style, className }) =>
    h(
      "svg",
      {
        xmlns: "http://www.w3.org/2000/svg",
        width: `${size / 16}rem`,
        height: `${size / 16}rem`,
        viewBox: "0 0 24 24",
        fill: filled ? "currentColor" : "none",
        stroke: filled ? "none" : "currentColor",
        strokeWidth: filled ? 0 : 2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
        style,
        className,
      },
      ...ICONS[name].map((d, i) => h("path", { key: i, d })),
    );
  /** Buzz's Button: Base UI button with the design system's data attributes. */
  const Btn = ({ variant = "subtle", size = "md", children, style, ...props }) =>
    h(
      "button",
      {
        type: "button",
        "data-buzz-ui": "",
        className: "buzz-button",
        "data-variant": variant,
        "data-size": size,
        "data-button-shape": "capsule",
        "data-disabled": props.disabled ? "" : undefined,
        style,
        ...props,
      },
      h("span", { className: "buzz-button-label" }, children),
    );
  return { Icon, Btn };
}

// Model choices for a runtime (for Hermes, its profile's): loaded from
// buzz-host, free text as fallback.
export function useModels(React, client, runtime, profile = "", machineId = "") {
  const key = `${machineId}\n${runtime}\n${runtime === "hermes" ? profile : ""}`;
  const [state, setState] = React.useState({ key, models: undefined, efforts: undefined, error: "" });
  React.useEffect(() => {
    const controller = new AbortController();
    setState({ key, models: undefined, efforts: undefined, error: "" });
    client
      .call(
        "models",
        { runtime, profile: runtime === "hermes" ? profile : "" },
        { signal: controller.signal, timeoutMs: 60000, ...(machineId ? { machineId } : {}) },
      )
      .then(
        (r) => !controller.signal.aborted && setState({ key, models: r.models, efforts: r.efforts ?? [], error: "" }),
        (e) =>
          !controller.signal.aborted &&
          setState({ key, models: [], efforts: [], error: String(e.message ?? e) }),
      );
    return () => controller.abort();
  }, [client, key]);
  return state.key === key ? state : { key, models: undefined, efforts: undefined, error: "" };
}

// The server's role, limits, and capabilities from `hello`.
export function useServerInfo(React, client, machineId = "") {
  const snap = React.useSyncExternalStore(client.subscribe, client.snapshot);
  const key = `${machineId || snap.url}#${snap.epoch ?? 0}`;
  const initialSession = (machineId ? client.sessionFor?.(machineId) : snap.session) ?? null;
  const [state, setState] = React.useState(() => ({
    key,
    info: initialSession ? { ...initialSession } : undefined,
    error: "",
  }));
  React.useEffect(() => {
    const controller = new AbortController();
    client
      .call("hello", {}, { signal: controller.signal, timeoutMs: 20000, ...(machineId ? { machineId } : {}) })
      .then(
        (info) => !controller.signal.aborted && setState({ key, info, error: "" }),
        (e) => !controller.signal.aborted && setState({ key, info: undefined, error: String(e.message ?? e) }),
      );
    return () => controller.abort();
  }, [client, key]);
  return state.key === key
    ? state
    : { key, info: initialSession ? { ...initialSession } : undefined, error: "" };
}

// The server's Hermes profiles, from `hermes profile list`.
export function useProfiles(React, client, enabled, machineId = "") {
  const [state, setState] = React.useState({ profiles: undefined, error: "" });
  React.useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    client
      .call(
        "hermes.profiles",
        {},
        { signal: controller.signal, timeoutMs: 60000, ...(machineId ? { machineId } : {}) },
      )
      .then(
        (r) => !controller.signal.aborted && setState({ profiles: r.profiles, error: "" }),
        (e) => !controller.signal.aborted && setState({ profiles: [], error: String(e.message ?? e) }),
      );
    return () => controller.abort();
  }, [client, enabled, machineId]);
  return state;
}

// Hermes ids name their provider: "nous:anthropic/claude-opus-5.5",
// "opencode-go:deepseek-v4.1-flash", "custom:<name>:<model>".
export function providerOf(id) {
  const parts = id.split(":");
  if (parts.length < 2) return undefined;
  return parts[0] === "custom" && parts.length > 2 ? `${parts[0]}:${parts[1]}` : parts[0];
}

export function groupByProvider(models) {
  if (!models?.length || models.filter((m) => providerOf(m.id)).length < models.length * 0.8) return undefined;
  const groups = new Map();
  for (const m of models) {
    const key = providerOf(m.id) ?? "other";
    const [label, rest] = m.name && m.name.includes(" · ") ? m.name.split(" · ", 2) : [key, undefined];
    if (!groups.has(key)) groups.set(key, { key, label, models: [] });
    groups.get(key).models.push({ id: m.id, label: rest ?? m.id.slice(key.length + 1) });
  }
  return [...groups.values()].sort((x, y) => x.label.localeCompare(y.label));
}

/** buzz-host's models as ModelPicker choices: Hermes ids grouped by provider. */
export function modelChoices(models) {
  const groups = groupByProvider(models);
  if (groups)
    return {
      byFamily: true,
      models: groups.flatMap((g) => g.models.map((m) => ({ id: m.id, label: m.label, family: g.label }))),
    };
  // The runtime's own "default" entry is the picker's Harness default.
  return {
    byFamily: false,
    models: (models ?? []).filter((m) => m.id !== "default").map((m) => ({ id: m.id, label: m.name || m.id })),
  };
}

/** Effort choices: the runtime's default, its levels, and a saved level it no longer lists. */
export function effortOptions(efforts, value) {
  const options = [{ value: "", label: "Default", description: "The level this harness uses on the server" }];
  for (const e of efforts ?? []) options.push({ value: e.value, label: e.name || e.value });
  if (value && !options.some((o) => o.value === value))
    options.push({ value, label: value, ...(efforts ? { description: "Not offered by this harness" } : {}) });
  return options;
}

export function profileOptions(profiles, value) {
  const rows = (profiles ?? []).filter((row) => row.name !== "default");
  const main = profiles?.find((row) => row.name === "default");
  const options = [
    { value: "", label: "Default profile", ...(main?.model ? { description: main.model } : {}) },
    ...rows.map((row) => ({ value: row.name, label: row.name, ...(row.model ? { description: row.model } : {}) })),
  ];
  if (value && !rows.some((row) => row.name === value))
    options.push({ value, label: value, description: profiles ? "Not on the server" : undefined });
  return options;
}
