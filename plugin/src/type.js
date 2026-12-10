// Self-hosted remote agent type: creation forms, Settings tab, and agent type registration.
import {
  CONCURRENCY_OPTIONS,
  CONCURRENCY_VALUES,
  DEFAULT_CONCURRENCY,
  EMPTY,
  HOST_SHARED_NOTE,
  RESPOND_TO_OPTIONS,
  sharedWithPeople,
  RUNNERS,
  RUNTIMES,
  accessOptions,
  accessPatch,
  applyGuestConstraints,
  applyRespondToChange,
  applyRunnerChange,
  asConfig,
  machineById,
  machineForAgent,
  machineWssUrl,
  parseAllowlistText,
} from "./config.js";
import {
  effortOptions,
  modelChoices,
  profileOptions,
  useModels,
  useProfiles,
  useServerInfo,
} from "./ui.js";
import {
  QuotaRecoveryRows,
  RecoveryStatusCard,
  harnessFor,
  normalizeRecoveryDraft,
  recoveryActions,
  recoveryChanged,
  useRecoveryStatus,
} from "./recovery.js";
import { RuntimeSchedulerRows, formatDenials, schedulersOffered } from "./schedulers.js";
import { createMcpSection } from "./mcp.js";

/** What Settings sends for allowRuntimeSchedulers: nothing for guests; off whenever the agent can't use it. */
const schedulersPatch = (draft, serverInfo) =>
  serverInfo?.role === "guest" ? {} : { allowRuntimeSchedulers: schedulersOffered(draft, serverInfo) && draft.allowRuntimeSchedulers === true };
const schedulersChanged = (draft, loaded) => (draft.allowRuntimeSchedulers === true) !== (loaded.allowRuntimeSchedulers === true);

export function createType({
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
}) {
  const { h } = uiKit;
  const runtimeOptions = RUNTIMES.map((r) => ({ value: r.id, label: r.title }));

  // ----- Buzz's own controls -----
  // Our Buzz build provides its setting components as "agentUi"; the Agents
  // plugin that draws these fields and tabs is what provides it.
  const agentUi = () => ctx.reflect.get("agentUi");
  const one = (options) => [{ label: "", options }];
  const { McpServersSection } = createMcpSection({ React, client });

  function runtimeOptionsFor(serverInfo) {
    if (serverInfo?.role !== "guest") return runtimeOptions;
    const allowed = new Set(serverInfo.limits?.allowedRuntimes ?? []);
    const filtered = RUNTIMES.filter((r) => allowed.size === 0 || allowed.has(r.id));
    return filtered.map((r) => ({ value: r.id, label: r.title }));
  }

  function concurrencyOptionsFor(serverInfo) {
    if (serverInfo?.role !== "guest") return CONCURRENCY_OPTIONS;
    const max = Number(serverInfo.limits?.maxConcurrency) || 2;
    return CONCURRENCY_VALUES.filter((n) => n <= max).map((n) => ({
      value: String(n),
      label: n === 1 ? "1 (sequential)" : n === max ? `${n} (max)` : `${n} parallel`,
    }));
  }

  /** One line naming the "More options" choices, for the collapsed row. */
  function moreSummary(effective, { hermes, canUseHost }) {
    const respondTo = effective.respondTo || "owner-only";
    const runner = effective.runner || (canUseHost ? "host" : "docker");
    const concurrency = Number(effective.concurrency) || DEFAULT_CONCURRENCY;
    return [
      hermes && `Profile ${effective.profile || "default"}`,
      RESPOND_TO_OPTIONS.find((o) => o.value === respondTo)?.label ?? respondTo,
      runner === "host" ? "Runs on host" : (RUNNERS.find((r) => r.id === runner)?.title ?? runner),
      `${concurrency} parallel`,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  /** One line naming the Advanced settings, for their collapsed row. */
  function advancedSummary(draft, { serverInfo, denials }) {
    const offered = schedulersOffered(draft, serverInfo);
    return [
      (draft.runner || "host") === "host" ? "Runs on host" : "Runs in a Docker sandbox",
      offered && `Runtime schedulers ${draft.allowRuntimeSchedulers === true ? "allowed" : "blocked"}`,
      formatDenials(denials).replace(/\.$/, ""),
    ]
      .filter(Boolean)
      .join(" · ");
  }

  /**
   * Harness, Hermes profile, Model, Concurrency, Access and Runner rows, for a
   * SettingsGroup. With `collapsible` (the Create popup), only Harness and
   * Model show; the rest sit behind a "More options" row whose subtitle names
   * their current values, so the defaults stay visible without crowding.
   * An existing agent splits them: `part: "identity"` is Harness, Hermes
   * profile and Model (the Identity tab); on the Settings tab,
   * `part: "operations"` is Concurrency and Access, and `part: "advanced"` is
   * Runner.
   *
   * Share access (the agent's profile) picks people, so "Specific people" is
   * a choice here only for an agent that has some: `people` is its saved list.
   */
  function RuntimeRows({ ui, draft, onChange, disabled, serverInfo, machineId = "", collapsible = false, part = "all", people = [] }) {
    const [expanded, setExpanded] = React.useState(false);
    const showIdentity = part === "all" || part === "identity";
    const isGuest = serverInfo?.role === "guest";
    const canUseHost = !isGuest || serverInfo?.limits?.allowHostDesktop === true;
    const effective = isGuest ? applyGuestConstraints(draft, serverInfo) : draft;
    const sandboxed = (effective.runner || (canUseHost ? "host" : "docker")) !== "host";
    const { models, efforts, error } = useModels(
      React,
      client,
      effective.runtime,
      !isGuest && !sandboxed ? effective.profile : "",
      machineId,
    );
    const hermes = !isGuest && effective.runtime === "hermes" && !sandboxed;
    const { profiles, error: profileError } = useProfiles(React, client, hermes && showIdentity, machineId);
    const choice = modelChoices(models);
    const respondTo = effective.respondTo || "owner-only";
    const showMore = part !== "identity" && (!collapsible || expanded);
    const showOperations = showMore && part !== "advanced";
    const accessHint = [
      shareAccess && (part === "all" ? "Once it's created, add people with Share access on its profile." : "Add or remove people with Share access on its profile."),
      sharedWithPeople(respondTo) && (effective.runner || "host") === "host" && HOST_SHARED_NOTE,
    ]
      .filter(Boolean)
      .join(" ");
    const runnerChoices = canUseHost
      ? RUNNERS.map((r) => ({ value: r.id, label: r.title }))
      : RUNNERS.filter((r) => r.id !== "host").map((r) => ({ value: r.id, label: r.title }));
    const profileRow =
      hermes &&
      h(ui.Select, {
        label: "Hermes profile",
        variant: "preference",
        value: effective.profile || "",
        disabled: disabled || profiles === undefined,
        ...(profileError ? { description: `Profile list unavailable: ${profileError}` } : {}),
        groups: one(profileOptions(profiles, effective.profile)),
        onValueChange: (profile) => onChange({ ...effective, profile }),
      });
    return h(
      React.Fragment,
      null,
      showIdentity &&
        h(ui.Select, {
          label: "Harness",
          variant: "preference",
          value: effective.runtime,
          disabled,
          groups: one(runtimeOptionsFor(serverInfo)),
          onValueChange: (runtime) => onChange({ ...effective, runtime, model: "", effort: "", profile: "" }),
        }),
      showIdentity && !collapsible && profileRow,
      showIdentity &&
        h(ui.ModelPicker, {
          label: "Model",
          models: choice.models,
          groupByFamily: choice.byFamily,
          value: effective.model,
          allowCustomModel: true,
          defaultLabel: "Harness default",
          defaultDescription: "The model this harness uses on the server",
          loading: models === undefined,
          disabled,
          ...(error ? { description: `Model list unavailable: ${error}` } : {}),
          onChange: (model) => onChange({ ...effective, model }),
        }),
      // Only for a harness that lists effort levels (or an agent that already has one saved).
      showIdentity &&
        (efforts?.length > 0 || Boolean(effective.effort)) &&
        h(ui.Select, {
          label: "Effort",
          variant: "preference",
          value: effective.effort || "",
          disabled,
          groups: one(effortOptions(efforts, effective.effort)),
          onValueChange: (effort) => onChange({ ...effective, effort }),
        }),
      collapsible &&
        h(ui.PreferenceRow, {
          title: "More options",
          subtitle: moreSummary(effective, { hermes, canUseHost }),
          trailing: h(
            ui.Button,
            { size: "sm", disabled, "aria-expanded": showMore, onClick: () => setExpanded((v) => !v) },
            showMore ? "Hide" : "Change",
          ),
        }),
      collapsible && showMore && profileRow,
      showOperations &&
        h(ui.Select, {
          label: "Parallel conversations",
          variant: "preference",
          value: String(effective.concurrency ?? (isGuest ? (serverInfo?.limits?.maxConcurrency ?? 2) : DEFAULT_CONCURRENCY)),
          disabled,
          groups: one(concurrencyOptionsFor(serverInfo)),
          onValueChange: (v) => onChange({ ...effective, concurrency: Number(v) || DEFAULT_CONCURRENCY }),
        }),
      showOperations &&
        h(ui.Select, {
          label: "Who can talk to this agent",
          variant: "preference",
          value: respondTo,
          disabled,
          ...(accessHint ? { description: accessHint } : {}),
          groups: one(accessOptions(people, respondTo)),
          onValueChange: (nextMode) =>
            onChange({
              ...applyRespondToChange(effective, nextMode),
              ...(nextMode === "allowlist" ? { respondToAllowlist: people } : {}),
              ...(!canUseHost ? { runner: "docker", profile: "" } : isGuest ? { profile: "" } : {}),
            }),
        }),
      showMore &&
        part !== "operations" &&
        h(ui.Select, {
          label: "Sandbox runner",
          variant: "preference",
          value: effective.runner || (canUseHost ? "host" : "docker"),
          disabled: disabled || !canUseHost,
          ...(!canUseHost
            ? { description: "Guest accounts always run agents in an isolated Docker sandbox." }
            : {}),
          groups: one(runnerChoices),
          onValueChange: (nextRunner) => onChange(applyRunnerChange(effective, nextRunner)),
        }),
    );
  }

  /** What an agent runs with, read from buzz-host. */
  function useRunsWith(pubkey) {
    const [state, setState] = React.useState({ text: "Reading…" });
    React.useEffect(() => {
      const controller = new AbortController();
      client.call("settings.get", { pubkey }, { signal: controller.signal }).then(
        (s) => {
          if (controller.signal.aborted) return;
          const runtime = RUNTIMES.find((r) => r.id === s.runtime)?.title ?? s.runtime;
          const text = [
            runtime,
            s.runner && s.runner !== "host" && s.runner,
            s.respondTo === "anyone"
              ? "shared with everyone"
              : s.respondTo === "allowlist" && `shared with ${(s.respondToAllowlist ?? []).length} ${(s.respondToAllowlist ?? []).length === 1 ? "person" : "people"}`,
            s.profile && `profile ${s.profile}`,
            s.model || "harness default",
          ]
            .filter(Boolean)
            .join(" · ");
          setState({ text });
        },
        (e) => !controller.signal.aborted && setState({ text: String(e.message ?? e) }),
      );
      return () => controller.abort();
    }, [pubkey]);
    return state.text;
  }

  // ----- creation fields -----
  // New agent: Harness (this server's harness; Buzz's own Harness row is
  // hidden once Run on picks a machine), Hermes profile and Model rows
  // (CreateConfiguration), then Instructions (Create), as Buzz's hosted types
  // lay them out. In Buzz's review of an agent's proposed edit (local Buzz
  // patch 0003), only the name and, when proposed, the instructions change,
  // so the rest shows as it is.
  function CreateConfiguration({ agent, config, onChange, disabled, harnessControl, onReadyChange }) {
    React.useEffect(() => onReadyChange?.(true), [onReadyChange]);
    const ui = agentUi();
    const machineId = typeof config?.machineId === "string" ? config.machineId : "";
    const { info: serverInfo } = useServerInfo(React, client, machineId);
    const isGuest = serverInfo?.role === "guest";
    const draft = isGuest ? applyGuestConstraints(asConfig(config), serverInfo) : asConfig(config);
    React.useEffect(() => {
      if (agent || !isGuest) return;
      const raw = asConfig(config);
      const constrained = applyGuestConstraints(raw, serverInfo);
      if (
        constrained.runner !== raw.runner ||
        constrained.runtime !== raw.runtime ||
        constrained.concurrency !== raw.concurrency ||
        constrained.profile !== raw.profile
      ) {
        onChange(constrained);
      }
    }, [agent, isGuest, serverInfo]);
    if (agent) return h(RunsWith, { ui, agent, harnessControl });
    return h(
      ui.SettingsGroup,
      null,
      harnessControl,
      h(RuntimeRows, { ui, draft, onChange, disabled, serverInfo, machineId, collapsible: true }),
    );
  }

  function RunsWith({ ui, agent, harnessControl }) {
    const text = useRunsWith(agent.pubkey);
    const hint = "Unchanged by this review; change it in the agent's Settings tab.";
    return h(
      ui.SettingsGroup,
      null,
      harnessControl,
      h(ui.PreferenceRow, {
        title: "Runs with",
        subtitle: hint,
        trailing: h("span", { className: "text-body-sm text-secondary" }, text),
      }),
    );
  }

  function Create({ agent, proposal, config, onChange, disabled }) {
    const ui = agentUi();
    const draft = asConfig(config);
    const set = (instructions) => onChange({ ...draft, instructions });
    if (agent && proposal) {
      if (proposal.instructions === undefined)
        return h(ui.SettingsGroup, null, h(ui.PreferenceRow, { title: "Instructions", subtitle: "Unchanged by this proposal." }));
      return h(ui.AgentInstructions, {
        value: draft.instructions,
        disabled,
        description: "Proposed; edit before saving if you like.",
        onChange: set,
      });
    }
    if (agent) return null;
    return h(ui.AgentInstructions, { creation: true, value: draft.instructions, disabled, onChange: set });
  }

  // ----- settings tab for an existing agent -----
  // Buzz splits a type's settings tab (splitSettings) into Identity (runtime,
  // model and instructions, as Buzz's harnesses show them) and Settings (the
  // server, restart, logs and the agent's details).
  function SettingsTab(props) {
    const ui = agentUi();
    return ui ? h(AgentSettings, { ...props, ui }) : null;
  }

  /** The agent's saved settings and instructions on buzz-host. */
  function useHosted(pubkey) {
    const [loaded, setLoaded] = React.useState();
    const [error, setError] = React.useState("");
    const [revision, setRevision] = React.useState(0);
    React.useEffect(() => {
      const controller = new AbortController();
      const { signal } = controller;
      setError("");
      Promise.all([
        client.call("settings.get", { pubkey }, { signal }),
        client.call("instructions.get", { pubkey }, { signal }),
      ]).then(
        ([s, i]) =>
          !signal.aborted &&
          setLoaded({
            runtime: s.runtime,
            model: s.model ?? "",
            effort: s.effort ?? "",
            profile: s.profile ?? "",
            concurrency: Number(s.concurrency) || 4,
            runner: s.runner || "host",
            respondTo: s.respondTo || "owner-only",
            respondToAllowlist: parseAllowlistText(s.respondToAllowlist),
            harness: harnessFor(s),
            quotaRecovery: normalizeRecoveryDraft(s.quotaRecovery, s.runtime),
            allowRuntimeSchedulers: s.allowRuntimeSchedulers === true,
            schedulerDenials: s.schedulerDenials ?? null,
            instructions: i.instructions,
            status: s.status,
          }),
        (e) => !signal.aborted && setError(String(e.message ?? e)),
      );
      return () => controller.abort();
    }, [pubkey, revision]);
    return { loaded, setLoaded, error, retry: () => setRevision((r) => r + 1) };
  }

  // Identity holds what makes the agent who it is (Harness, Hermes profile,
  // Model, Instructions); Settings holds what it can use and how it runs (MCP
  // servers, Server, Restart, Logs, Access, Sessions, Usage limits,
  // Advanced). Each tab saves only its own fields, so a stale copy on one tab
  // never overwrites the other's.
  function AgentSettings({ ui, agent, settingsSection, settingsContent, settingsHost }) {
    const pubkey = agent.pubkey;
    const form = React.useId();
    const machineId = agentMachineId(agent);
    const { info: serverInfo } = useServerInfo(React, client, machineId);
    const { loaded, setLoaded, error: loadError, retry } = useHosted(pubkey);
    const [draft, setDraft] = React.useState();
    const [busy, setBusy] = React.useState("");
    const [error, setError] = React.useState("");
    const [notice, setNotice] = React.useState("");
    const [logs, setLogs] = React.useState();
    const recovery = useRecoveryStatus(React, client, pubkey, true);
    const [recoveryBusy, setRecoveryBusy] = React.useState("");
    const [recoveryError, setRecoveryError] = React.useState("");
    const [advanced, setAdvanced] = React.useState(false);
    const keepDraft = React.useRef(false);
    React.useEffect(() => {
      if (keepDraft.current) keepDraft.current = false;
      else setDraft(loaded);
    }, [loaded]);
    // Share access saved over this tab: show the new access, keep other edits.
    React.useEffect(() => {
      if (!loaded) return undefined;
      return onShared?.((shared) => {
        if (shared.pubkey !== pubkey) return;
        const access = { respondTo: shared.respondTo, respondToAllowlist: shared.respondToAllowlist };
        keepDraft.current = true;
        setLoaded((value) => ({ ...value, ...access }));
        setDraft((value) => value && { ...value, ...access });
      });
    }, [pubkey, loaded]);
    const runtimeSide = settingsSection === "runtime";
    const recoveryCard = (compact) =>
      h(RecoveryStatusCard, {
        React,
        ui,
        status: recovery.status,
        error: recoveryError || recovery.error,
        busy: recoveryBusy,
        compact,
        ...recoveryActions({ client, pubkey, recovery, setBusy: setRecoveryBusy, setError: setRecoveryError }),
      });
    const act = async (label, task) => {
      setBusy(label);
      setError("");
      setNotice("");
      try {
        await task();
      } catch (e) {
        setError(String(e.message ?? e));
      } finally {
        setBusy("");
      }
    };
    const messages = h(
      React.Fragment,
      null,
      (error || loadError) && h("p", { role: "alert", className: "buzz-field-error" }, error || loadError),
      notice && h("p", { role: "status", className: "m-0 text-body-sm text-secondary" }, notice),
    );
    const heading = (text) => h("h3", { className: "m-0 text-body-sm font-medium text-secondary" }, text);
    if (!draft || !loaded)
      return h(
        "div",
        { className: "grid gap-4" },
        loadError
          ? h("div", { className: "grid gap-2 justify-items-start" }, messages, h(ui.Button, { onClick: retry }, "Retry"))
          : h("p", { role: "status", className: "m-0 text-body-sm text-secondary" }, "Loading from buzz-host…"),
        runtimeSide && settingsContent,
      );
    const submit = (dirty, save) => (event) => {
      event.preventDefault();
      if (dirty && !busy) void save();
    };
    const saved = (patch, status) => {
      setLoaded({ ...loaded, ...patch, status });
      recovery.refresh();
      setNotice("Saved. The agent restarted with the new settings.");
    };
    if (runtimeSide) {
      const host = machinePlace(machineById(machineId) ?? client.machineFor?.(pubkey));
      // Sent only when changed here: the people are Share access's to change.
      const access = accessPatch(draft, loaded);
      const dirty =
        (draft.concurrency ?? DEFAULT_CONCURRENCY) !== loaded.concurrency ||
        (draft.runner || "host") !== (loaded.runner || "host") ||
        Boolean(access.respondTo) ||
        recoveryChanged(draft.quotaRecovery, loaded.quotaRecovery) ||
        schedulersChanged(draft, loaded);
      const qr = normalizeRecoveryDraft(draft.quotaRecovery, loaded.runtime);
      const savedRecovery = { ...qr, backupModel: qr.backupModel.trim(), backupProfile: (draft.runner || "host") === "host" ? qr.backupProfile : "" };
      const save = () =>
        act("save", async () => {
          const { status } = await client.call("settings.set", {
            pubkey,
            concurrency: draft.concurrency ?? DEFAULT_CONCURRENCY,
            runner: draft.runner || "host",
            ...access,
            quotaRecovery: savedRecovery,
            ...schedulersPatch(draft, serverInfo),
          });
          invalidateCatalog(pubkey);
          // Sandboxing drops a host Hermes profile on the server too.
          saved(
            {
              concurrency: draft.concurrency ?? DEFAULT_CONCURRENCY,
              runner: draft.runner || "host",
              ...access,
              quotaRecovery: savedRecovery,
              allowRuntimeSchedulers: schedulersPatch(draft, serverInfo).allowRuntimeSchedulers ?? loaded.allowRuntimeSchedulers,
              ...((draft.runner || "host") !== "host" ? { profile: "" } : {}),
            },
            status,
          );
        });
      return h(
        "div",
        { className: "grid gap-4" },
        messages,
        // Buzz's own MCP servers section (agentUi version 2), kept on the agent's machine.
        h(McpServersSection, {
          ui,
          agent,
          machineId,
          where: machineLabel(agent) || host,
          label: RUNTIMES.find((r) => r.id === loaded.runtime)?.title ?? loaded.runtime,
        }),
        h(
          ui.SettingsGroup,
          null,
          h(ui.PreferenceRow, {
            title: "Server",
            subtitle: `buzz-host on ${host}`,
            trailing: h("span", { className: "text-body-sm text-secondary" }, `Service ${loaded.status}`),
          }),
          h(ui.PreferenceRow, {
            title: "Restart",
            subtitle: "A turn in progress is cut short.",
            trailing: h(
              ui.Button,
              {
                size: "sm",
                disabled: !!busy,
                onClick: () =>
                  act("restart", async () => {
                    const r = await client.call("restart", { pubkey });
                    setLoaded({ ...loaded, status: r.status });
                    setNotice("Restarted.");
                  }),
              },
              busy === "restart" ? "Restarting…" : "Restart",
            ),
          }),
          h(ui.PreferenceRow, {
            title: "Logs",
            subtitle: "The agent's recent service log on the server.",
            trailing: h(
              ui.Button,
              {
                size: "sm",
                disabled: !!busy,
                onClick: () =>
                  logs !== undefined
                    ? setLogs(undefined)
                    : act("logs", async () => setLogs((await client.call("logs", { pubkey, lines: 120 })).text)),
              },
              logs !== undefined ? "Hide logs" : busy === "logs" ? "Loading…" : "Show logs",
            ),
          }),
        ),
        logs !== undefined &&
          h(
            "pre",
            {
              className: "m-0 text-caption",
              style: {
                maxHeight: 360,
                overflow: "auto",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                padding: "var(--space-3)",
                borderRadius: "var(--radius-control)",
                background: "var(--surface-inset)",
                border: "1px solid var(--border-standard)",
              },
            },
            logs || "(no log lines)",
          ),
        h(
          "form",
          { id: form, className: "grid gap-4 [container-type:inline-size]", onSubmit: submit(dirty, save) },
          heading("Access and sessions"),
          h(
            ui.SettingsGroup,
            null,
            h(RuntimeRows, { ui, draft, part: "operations", disabled: !!busy, onChange: setDraft, serverInfo, machineId, people: loaded.respondToAllowlist }),
          ),
          heading("Usage limits"),
          recoveryCard(false),
          h(
            ui.SettingsGroup,
            null,
            h(QuotaRecoveryRows, {
              React,
              ui,
              client,
              draft,
              disabled: !!busy,
              serverInfo,
              machineId,
              harness: loaded.harness,
              onChange: (quotaRecovery) => setDraft({ ...draft, quotaRecovery }),
            }),
          ),
          h(
            ui.SettingsGroup,
            null,
            h(ui.PreferenceRow, {
              title: "Advanced",
              ...(advanced ? {} : { subtitle: advancedSummary(draft, { serverInfo, denials: loaded.schedulerDenials }) }),
              trailing: h(ui.Button, { size: "sm", "aria-expanded": advanced, onClick: () => setAdvanced((v) => !v) }, advanced ? "Hide" : "Show"),
            }),
            advanced && h(RuntimeRows, { ui, draft, part: "advanced", disabled: !!busy, onChange: setDraft, serverInfo, machineId }),
            advanced &&
              h(RuntimeSchedulerRows, {
                React,
                ui,
                draft,
                disabled: !!busy,
                serverInfo,
                denials: loaded.schedulerDenials,
                onChange: (allowRuntimeSchedulers) => setDraft({ ...draft, allowRuntimeSchedulers }),
              }),
          ),
          h(ui.AgentSaveButton, { form, saving: busy === "save", dirty, disabled: !dirty || !!busy }),
        ),
        settingsContent,
      );
    }
    const runtimeChanged =
      draft.runtime !== loaded.runtime ||
      draft.model.trim() !== loaded.model ||
      (draft.effort || "") !== (loaded.effort || "") ||
      draft.profile !== loaded.profile;
    const instructionsChanged = draft.instructions !== loaded.instructions;
    const dirty = runtimeChanged || instructionsChanged;
    const hostRunner = (loaded.runner || "host") === "host";
    const save = () =>
      act("save", async () => {
        if (instructionsChanged)
          await client.call("instructions.set", { pubkey, instructions: draft.instructions, base: loaded.instructions });
        let status = loaded.status;
        let quotaRecovery = loaded.quotaRecovery;
        if (runtimeChanged) {
          status = (
            await client.call("settings.set", {
              pubkey,
              runtime: draft.runtime,
              model: draft.model.trim(),
              effort: draft.effort || "",
              profile: hostRunner ? draft.profile : "",
            })
          ).status;
          // The server drops a backup runtime that is now the primary.
          quotaRecovery = normalizeRecoveryDraft(loaded.quotaRecovery, draft.runtime);
          invalidateCatalog(pubkey);
        }
        saved(
          {
            runtime: draft.runtime,
            model: draft.model.trim(),
            effort: draft.effort || "",
            profile: hostRunner ? draft.profile : "",
            instructions: draft.instructions,
            quotaRecovery,
          },
          status,
        );
      });
    return h(
      "form",
      { id: form, className: "grid gap-4 [container-type:inline-size]", onSubmit: submit(dirty, save) },
      messages,
      recoveryCard(true),
      h(
        ui.SettingsGroup,
        null,
        settingsHost?.typeControl?.(dirty),
        h(RuntimeRows, { ui, draft, part: "identity", disabled: !!busy, onChange: setDraft, serverInfo, machineId }),
      ),
      h(ui.AgentInstructions, {
        value: draft.instructions,
        disabled: !!busy,
        description: "Saving restarts the agent; a turn in progress is cut short.",
        onChange: (instructions) => setDraft({ ...draft, instructions }),
      }),
      h(ui.AgentSaveButton, { form, saving: busy === "save", dirty, disabled: !dirty || !!busy }),
    );
  }

  // The machine an existing agent runs on: the one it was created on
  // (config.machineId), else the one whose list returned it. Calls that name
  // no agent (models, Hermes profiles, hello) must go there, not to the
  // active machine, or another machine's runtimes show up in its settings.
  function agentMachineId(agent) {
    return (machineById(agent?.config?.machineId) ?? machineForAgent(agent?.pubkey))?.id ?? "";
  }

  // Where a machine is, for "buzz-host on …": its host name, or its own name
  // when it is reached some other way (an SSH forward, Iroh).
  function machinePlace(machine) {
    const url = machine ? machineWssUrl(machine) : "";
    return /^wss:/.test(url) ? url.replace(/^wss:\/\//, "").replace(/[:/].*$/, "") : machine?.name || "your server";
  }

  // "Runs on <machine>" for the agent card: the machine the agent was created on
  // (config.machineId) or, failing that, the one whose list returned it. A
  // name that is still a bare host ("omarchy.tail…ts.net:8446") shows its first
  // label; an unnamed legacy machine keeps the generic wording.
  function machineLabel(agent) {
    const machine = machineById(agent?.config?.machineId) ?? machineForAgent(agent?.pubkey);
    const name = typeof machine?.name === "string" ? machine.name.trim() : "";
    if (!name || name === "Remote machine") return "";
    if (/^[\w-]+(\.[\w-]+)+(:\d+)?$|^[\w-]+:\d+$/.test(name)) return name.split(/[.:]/)[0];
    return name;
  }

  const omarchyType = {
    id: "omarchy",
    title: "Self-hosted",
    description: "Hosted on your own server with buzz-host; keeps answering while this computer is off.",
    defaults: () => ({ config: { ...EMPTY } }),
    adopt: (carry, saved) => ({ ...asConfig(saved), instructions: carry.instructions ?? asConfig(saved).instructions }),
    carry: (config) => ({ instructions: asConfig(config).instructions }),
    summary: (agent) => {
      const name = machineLabel(agent);
      return name ? `Runs on ${name}` : "Runs on your server";
    },
    Create,
    CreateConfiguration,
    tabs: [
      { id: "activity", title: "Activity", role: "activity", component: ActivityTab },
      { id: "settings", title: "Settings", role: "settings", splitSettings: true, component: SettingsTab },
    ],
    // Buzz's Share access dialog (share button on the agent's profile) reads and writes this.
    ...(shareAccess ? { shareAccess } : {}),
    // Buzz's Machines page (Share on a machine card) reads and changes who a machine is shared with.
    ...(machineSharing ? { machineSharing } : {}),
    remote: {
      async provision({ name, picture, community, config, signal }) {
        const machineId = typeof config?.machineId === "string" ? config.machineId : "";
        const session = (machineId ? client.sessionFor?.(machineId) : client.snapshot().session) ?? null;
        const c = applyGuestConstraints(asConfig(config), session);
        return client.call(
          "provision",
          {
            name,
            picture,
            community,
            config: {
              runtime: c.runtime,
              model: c.model.trim(),
              effort: c.effort || "",
              profile: c.runtime === "hermes" && c.runner === "host" ? c.profile : "",
              concurrency: Number(c.concurrency) || DEFAULT_CONCURRENCY,
              runner: c.runner,
              respondTo: c.respondTo,
              respondToAllowlist: c.respondToAllowlist,
              instructions: c.instructions,
            },
          },
          { signal, ...(machineId ? { machineId } : {}) },
        );
      },
      async activate({ pubkey, name, community, auth, config, signal }) {
        const machineId = typeof config?.machineId === "string" ? config.machineId : "";
        const session = (machineId ? client.sessionFor?.(machineId) : client.snapshot().session) ?? null;
        const c = config === undefined ? undefined : applyGuestConstraints(asConfig(config), session);
        await client.call(
          "activate",
          {
            pubkey,
            name,
            community,
            auth,
            ...(c
              ? {
                  config: {
                    runtime: c.runtime,
                    model: c.model.trim(),
                    effort: c.effort || "",
                    profile: c.runtime === "hermes" && c.runner === "host" ? c.profile : "",
                    // Left out when the agent's own config names none: the host keeps what it saved.
                    concurrency: Number(config?.concurrency) ? Number(c.concurrency) : undefined,
                    runner: c.runner,
                    respondTo: c.respondTo,
                    respondToAllowlist: c.respondToAllowlist,
                    instructions: c.instructions,
                  },
                }
              : {}),
          },
          { signal, timeoutMs: 180000, ...(machineId ? { machineId } : {}) },
        );
      },
      async profile({ pubkey, community, name, picture, signal }) {
        await client.call("profile", { pubkey, community, name, picture }, { signal });
      },
      // Buzz's Stop for a turn in one conversation (channel + thread root).
      async interrupt({ pubkey, channelId, threadRootId, signal }) {
        const r = await client.call("interrupt", { pubkey, channelId, threadRootId }, { signal, timeoutMs: 20000 });
        return !!r.cancelled;
      },
      instructions: {
        async get({ pubkey, signal }) {
          return (await client.call("instructions.get", { pubkey }, { signal })).instructions;
        },
        async set({ pubkey, instructions, signal }) {
          await client.call("instructions.set", { pubkey, instructions }, { signal });
        },
      },
      // Its Interests, watches and timers, as the app's Bestie check-ins
      // read and save them: Buzz's record shape, through the same RPCs as
      // Buzz's Attention tab. `expected` (slug → object as read, or null for
      // absent) makes a change apply only over what the app showed.
      attention: {
        async get({ pubkey, signal }) {
          const view = await client.call("attention.view", { pubkey }, { signal, timeoutMs: 30000 });
          return { attention: view?.record?.attention ?? {}, enabled: view?.enabled === true };
        },
        async set({ pubkey, attention, expected, signal }) {
          await client.call(
            "attention.change",
            { pubkey, change: { attention, attentionExpected: expected } },
            { signal, timeoutMs: 60000 },
          );
        },
      },
      async remove({ pubkey, signal }) {
        await client.call("remove", { pubkey }, { signal });
      },
    },
  };

  ctx.agents.register({ ...omarchyType, models: hostedModels, sessionControls: hostedSessions, savePick });

  return { omarchyType, SettingsTab, Create, CreateConfiguration };
}
