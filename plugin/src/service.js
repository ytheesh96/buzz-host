// Shared buzz-host client service.
//
// Self-hosted Agents (`local.buzz-host`) is the only plugin that constructs a
// client. It provides a facade of that client as the Cordis service
// `buzzHostClient` and alone closes it when its own scope is disposed.
// Companion plugins (Host Sharing, Orchestrator, Viewport) read the
// service through a deferred `ctx.inject(["buzzHostClient"], …)` so they stay
// loadable while Self-hosted Agents is disabled, and their contributions are
// removed when the service goes away.

export const CLIENT_SERVICE = "buzzHostClient";

/** Methods consumers may call. `close` is deliberately absent. */
export const CLIENT_FACADE_METHODS = Object.freeze([
  "call",
  "snapshot",
  "sessionFor",
  "machineFor",
  "urlForAgent",
  "resolveUrlsForAgent",
  "listMachines",
  "subscribe",
  "tryMachine",
  "reconnect",
]);

function disabledError() {
  return new Error("Self-hosted Agents is disabled.");
}

/**
 * Wrap a client so consumers can use it but never close it. Returns the frozen
 * `service` facade and a private `close()` for the owning plugin only. After
 * close, calls and reconnects reject instead of reopening sockets.
 */
export function createClientService(client) {
  let closed = false;
  const service = Object.freeze({
    call(method, params, options) {
      if (closed) return Promise.reject(disabledError());
      return client.call(method, params, options);
    },
    snapshot: () => client.snapshot(),
    sessionFor: (machineId) => client.sessionFor(machineId),
    machineFor: (pubkeyOrId) => client.machineFor(pubkeyOrId),
    urlForAgent: (pubkey) => client.urlForAgent(pubkey),
    resolveUrlsForAgent(pubkey, wsPath) {
      if (closed) return Promise.reject(disabledError());
      return client.resolveUrlsForAgent(pubkey, wsPath);
    },
    listMachines: () => client.listMachines(),
    subscribe: (listener) => client.subscribe(listener),
    tryMachine(machine) {
      if (closed) return Promise.reject(disabledError());
      return client.tryMachine(machine);
    },
    reconnect(machineId) {
      if (closed) return Promise.reject(disabledError());
      return client.reconnect(machineId);
    },
  });
  return {
    service,
    get closed() {
      return closed;
    },
    close() {
      if (closed) return;
      closed = true;
      client.close();
    },
  };
}

/**
 * Run `callback(scope, client)` once the shared client service is available.
 * Register every contribution on `scope` (not the plugin's own ctx) so it is
 * removed when Self-hosted Agents is disabled. Never constructs a client.
 */
export function withBuzzHostClient(ctx, callback) {
  if (typeof ctx?.inject !== "function") return;
  ctx.inject([CLIENT_SERVICE], (scope) => {
    const client = scope?.[CLIENT_SERVICE];
    if (!client) return;
    callback(scope, client);
  });
}
