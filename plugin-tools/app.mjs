// A stand-in for the Buzz app, general enough to start any of its bundled plugins
// from their own unchanged code: the app's own plugin runtime, with services that
// accept every call and give nothing. Only what agents' tools use is more than that:
// `agents`, `host.spawn` and the calling agent's connection (process.mjs).
// `buzz/` is buzz-app's src/ (see bundle.mjs).
import { AsyncLocalStorage } from "node:async_hooks";
import { Context } from "@deepseek-ai/cordis";
import * as React from "react";
import { bundledAttention } from "buzz/features/agents/attention-command.ts";
import { PluginRuntime } from "buzz/plugins/runtime.ts";
import PLUGINS from "buzz-plugins"; // [{manifest, load}], filled in by bundle.mjs

/** The running call: { connection }. */
export const calls = new AsyncLocalStorage();

const START_MS = 20_000;
const nothing = () => {};
const passes = (key) => typeof key === "symbol" || key === "then";

/** A part of the app that isn't here. Looking at it is free, calling it fails. */
const missing = (path) =>
  new Proxy(nothing, {
    get: (_, key) => (passes(key) ? undefined : missing(`${path}.${key}`)),
    apply() {
      throw new Error(`This needs your owner's open Buzz app (${path}).`);
    },
  });

/** What a call to a screen gives: can be waited for, called to undo it, or left. */
const given = () => {
  const done = Promise.resolve();
  return Object.assign(() => {}, { then: done.then.bind(done), catch: done.catch.bind(done), finally: done.finally.bind(done) });
};
/** A service of the app's screens. A running tool must not take nothing for an answer, so there it is missing. */
const screen = (path) =>
  new Proxy(nothing, {
    get: (_, key) => (passes(key) ? undefined : screen(`${path}.${key}`)),
    apply: () => (calls.getStore() ? missing(path)() : /\.(snapshot|status|settings)$/.test(path) ? Object.freeze({}) : given()),
  });
const orScreen = (known, path) =>
  new Proxy(known, { get: (_, key) => (key in known ? known[key] : passes(key) ? undefined : screen(`${path}.${key}`)) }); // proto-safe: keys are written in the plugin code

// ---------- the services that are more than a screen ----------

/** What the running plugins gave agents: { plugin, kind: "addTool", value }. */
let contributions = [];
/** The agents a plugin sees running: the one whose watches this process is for, with its Attention. */
let agents = [];
export const setAgents = (running) => void (agents = running);
/** The name saved watches have for a plugin's source. */
const providerOf = (plugin, id) =>
  bundledAttention.providers.find((one) => one.plugin === plugin && one.id === id)?.provider ?? `${plugin}/${id}`;
function agentsFor(ctx) {
  const plugin = ctx.pluginOwner?.id;
  const contribute = (kind) => (value) =>
    ctx.effect(() => {
      const entry = { plugin, kind, value };
      contributions.push(entry);
      return () => void (contributions = contributions.filter((one) => one !== entry));
    });
  const known = {
    /** The connection of the agent that is calling; there is no other. */
    relay() {
      const connection = calls.getStore()?.connection;
      return connection && { snapshot: () => connection, subscribe: () => nothing };
    },
    snapshot: () => ({ running: agents, agents, types: [] }),
    subscribe: () => nothing,
    tools: () => of("addTool").map((one) => ({ ...one.value, pluginId: one.plugin })),
    attentionProviders: () =>
      sources().map(({ provider, value }) => ({ provider, description: value.description, configExample: value.configExample })),
    types: () => [],
    addedTabs: () => [],
    avatarSources: () => [],
  };
  return new Proxy(known, {
    get(_, key) {
      if (key in known) return known[key]; // proto-safe: keys are written in the plugin code
      if (passes(key)) return undefined;
      return /^add[A-Z]/.test(key) ? contribute(key) : screen(`agents.${key}`);
    },
  });
}
const of = (kind) => contributions.filter((one) => one.kind === kind);
/** What watches can follow, of the running plugins: { plugin, provider, value }. */
export const sources = () => of("addAttentionSource").map((one) => ({ ...one, provider: providerOf(one.plugin, one.value.id) }));

let spawn;
/** Programs run in buzz-host, which holds each plugin to its manifest. */
const hostFor = (ctx) =>
  orScreen({ spawn: (id, options) => spawn(ctx.pluginOwner?.id, id, options), platform: async () => "linux" }, "host");
/** The owner's own connection is only in their app. */
const relayFor = () => {
  const closed = { status: "closed", session: screen("relay.session") };
  return orScreen({ snapshot: () => closed, subscribe: () => nothing }, "relay");
};
const SERVICES = { agents: agentsFor, host: hostFor, relay: relayFor, react: () => React };

// ---------- plugins ----------

const root = new Context();
const offered = new Set(["pluginStatus"]);
/** Makes the services a plugin waits for exist, or it would wait forever. */
function offer(wanted) {
  for (const name of Array.isArray(wanted) ? wanted : Object.keys(wanted ?? {})) {
    if (offered.has(name)) continue;
    offered.add(name);
    root.provide(name, {});
  }
}
/** Cordis' ctx as a plugin sees it, with the services above. */
function scoped(ctx) {
  const made = new Map();
  const wrapped = {
    // One plugin's service for others: the place is taken by the stand-in.
    provide: (name, value) => (offered.has(name) ? undefined : (offered.add(name), ctx.provide(name, value))),
    extend: (extra) => scoped(ctx.extend(extra)),
    inject: (wanted, run) => (offer(wanted), ctx.inject(wanted, (inner) => run(scoped(inner)))),
    plugin: (plugin, config) => {
      offer(plugin.inject);
      const apply = (inner) => (typeof plugin === "function" ? plugin : plugin.apply)(scoped(inner), config);
      return ctx.plugin(typeof plugin === "function" ? apply : { ...plugin, apply }, config);
    },
  };
  return new Proxy(ctx, {
    get(_, key) {
      if (Object.hasOwn(wrapped, key)) return wrapped[key]; // proto-safe: an own key
      if (made.has(key)) return made.get(key);
      if (Object.hasOwn(SERVICES, key)) made.set(key, SERVICES[key](ctx)); // proto-safe: an own key
      else if (typeof key === "string" && offered.has(key) && key !== "pluginStatus") made.set(key, screen(key));
      if (made.has(key)) return made.get(key);
      const value = Reflect.get(ctx, key, ctx);
      return typeof value === "function" ? value.bind(ctx) : value;
    },
  });
}

const runtime = new PluginRuntime(
  root,
  async ({ manifest }) => {
    const module = await PLUGINS.find((plugin) => plugin.manifest.id === manifest.id).load();
    offer(module.inject);
    return { inject: module.inject ?? [], apply: (ctx) => module.apply(scoped(ctx)) };
  },
  START_MS,
);
const wanted = new Set();
const reconcile = (retry) =>
  runtime.reconcile(
    PLUGINS.filter(({ manifest }) => wanted.has(manifest.id)).map(({ manifest }) => ({ manifest, source: "bundled", enabled: true, revision: "bundled" })),
    retry,
  );

export const known = () => PLUGINS.map(({ manifest }) => manifest);
/** Starts a plugin unless it runs. Rejects when it can't; the others go on, and the next call tries again. */
export async function start(id) {
  if (!PLUGINS.some(({ manifest }) => manifest.id === id)) throw new Error(`No plugin ${id}`);
  const state = () => runtime.snapshot()[id];
  if (state()?.status === "active") return;
  wanted.add(id);
  reconcile(id);
  await new Promise((resolve) => {
    const look = () => {
      if (state()?.status === "starting") return;
      stop();
      resolve();
    };
    const stop = runtime.subscribe(look);
    queueMicrotask(look);
  });
  if (state()?.status !== "active") throw new Error(state()?.error ?? "It was switched off.");
}
export function stop(id) {
  wanted.delete(id);
  reconcile();
}
/** What a running plugin gives agents, by kind. */
export const givenBy = (id) => contributions.filter((one) => one.plugin === id);
export const toolNamed = (name) => of("addTool").find((one) => one.value.name === name);
export const onSpawn = (run) => void (spawn = run);
