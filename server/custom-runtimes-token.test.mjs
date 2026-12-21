// Binding an owner pubkey to a guest token (tokens.create with ownerPubkey)
// makes that owner's agents a guest's: their runners lose custom runtimes and
// get the guest timer caps at once (runtime.env rewritten, running agent restarted), not at buzz-host's
// next start, so the guest can't `/runtime custom:…` in a chat meanwhile.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, stopChild } from "./testing/child-cleanup.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pk = (n) => n.toString(16).padStart(64, "0");

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function frame(payload) {
  const mask = randomBytes(4);
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x81, 0x80 | len]) : Buffer.from([0x81, 0x80 | 126, len >> 8, len & 255]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([head, mask, masked]);
}

/** One admin WebSocket to buzz-host: `call(method, params)` resolves its result or rejects its error. */
async function connect(port) {
  const { socket, head } = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "Tailscale-User-Login": "owner@example.com",
      },
    });
    req.on("upgrade", (_res, s, h) => resolve({ socket: s, head: h }));
    req.on("response", (res) => reject(new Error(`upgrade refused (${res.statusCode})`)));
    req.on("error", reject);
    req.end();
  });
  const waiting = new Map();
  let buffer = Buffer.from(head ?? []);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + len) return;
      const opcode = buffer[0] & 0x0f;
      const payload = buffer.subarray(offset, offset + len);
      buffer = buffer.subarray(offset + len);
      if (opcode !== 1) continue;
      const message = JSON.parse(payload.toString("utf8"));
      const pending = waiting.get(message.id);
      if (!pending) continue;
      waiting.delete(message.id);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.result);
    }
  });
  let next = 1;
  return {
    call(method, params = {}) {
      const id = next++;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        socket.write(frame(Buffer.from(JSON.stringify({ id, method, params }))));
      });
    },
    close: () => socket.destroy(),
  };
}

test("tokens.create bound to an owner turns custom runtimes off for that owner's agents at once", { timeout: 60_000 }, async (t) => {
  // Runs last-added-first: close the socket, stop buzz-host, then delete its HOME.
  const defer = cleanup(t);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "custom-rt-token-"));
  defer(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(tmp, "home");
  const run = path.join(tmp, "run");
  const bin = path.join(tmp, "bin");
  await Promise.all([home, run, bin].map((d) => fs.mkdir(d, { mode: 0o700 })));
  const calls = path.join(tmp, "systemctl.log");
  for (const name of ["systemctl", "launchctl"])
    // The sandboxed agent (pk(3)) is still starting ("activating"): it may have read the old runtime.env, so it restarts too.
    await fs.writeFile(
      path.join(bin, name),
      `#!/bin/sh\necho "$@" >> '${calls}'\ncase "$*" in *is-active*${pk(3)}*) echo activating ;; *is-active*) echo active ;; esac\n`,
      { mode: 0o755 },
    );
  const port = await freePort();
  await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".config/buzz-host/config.json"),
    JSON.stringify({ port, guestPort: 0, allowLogins: ["owner@example.com"], discovery: false, iroh: false }),
  );
  const agents = path.join(home, ".local/share/buzz-host/agents");
  const add = async (n, owner, runner = "host") => {
    const pubkey = pk(n);
    await fs.mkdir(path.join(agents, pubkey), { recursive: true });
    await fs.writeFile(path.join(agents, pubkey, "key"), `${"1".repeat(64)}\n`);
    await fs.writeFile(path.join(agents, pubkey, "auth.json"), JSON.stringify(["auth", owner, "", "b".repeat(128)]));
    await fs.writeFile(
      path.join(agents, pubkey, "meta.json"),
      JSON.stringify({ pubkey, name: `A${n}`, owner, community: "ws://127.0.0.1:9", runner, runtime: "claude", activated: true }),
    );
    await fs.writeFile(path.join(agents, pubkey, "runtime.env"), `export BUZZ_HOST_RUNNER='${runner}'\n`);
    return pubkey;
  };
  const forFriend = await add(1, pk(8)); // the admin made it for a friend
  const mine = await add(2, pk(9));
  // A sandboxed agent for the same friend: it loses the owner's extra folders (BUZZ_SANDBOX_OWNER_MOUNTS) too.
  const boxed = await add(3, pk(8), "docker");

  const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: tmp },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  defer(() => stopChild(child));
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const deadline = Date.now() + 20_000;
  while (!output.includes(`admin listening on 127.0.0.1:${port}`) && child.exitCode === null && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(child.exitCode, null, `buzz-host exited early:\n${output}`);
  const env = (pubkey) => fs.readFile(path.join(agents, pubkey, "runtime.env"), "utf8");
  // Start-up: both are the owner's, so both get the opt-in.
  for (const p of [forFriend, mine]) assert.match(await env(p), /^export BUZZ_HOST_CUSTOM_RUNTIMES='1'$/m);
  assert.match(await env(boxed), /^export BUZZ_SANDBOX_OWNER_MOUNTS='1'$/m);
  assert.doesNotMatch(await env(boxed), /CUSTOM_RUNTIMES/);
  for (const p of [forFriend, mine]) assert.doesNotMatch(await env(p), /OWNER_MOUNTS/);
  await fs.writeFile(calls, "");

  const admin = await connect(port);
  defer(() => admin.close());
  const created = await admin.call("tokens.create", { label: "friend", ownerPubkey: pk(8), allowedRuntimes: ["claude"] });
  // Without iroh-addr.json the invite carries no routes, as before.
  assert.equal("routes" in created, false);
  assert.doesNotMatch(await env(forFriend), /CUSTOM_RUNTIMES='1'/);
  // …and it is a guest's agent for the timer caps too.
  assert.match(await env(forFriend), /^export BUZZ_HOST_GUEST_TIMER_CAPS='1'$/m);
  assert.match(await env(mine), /^export BUZZ_HOST_CUSTOM_RUNTIMES='1'$/m);
  assert.doesNotMatch(await env(mine), /GUEST_TIMER_CAPS/);
  const restarted = (await fs.readFile(calls, "utf8")).split("\n").filter((l) => /restart/.test(l));
  assert.equal(restarted.filter((l) => l.includes(forFriend)).length, 1, `restarted: ${restarted}`);
  assert.equal(restarted.filter((l) => l.includes(mine)).length, 0);
  assert.doesNotMatch(await env(boxed), /OWNER_MOUNTS/);
  assert.equal(restarted.filter((l) => l.includes(boxed)).length, 1, `restarted: ${restarted}`);

  // With it, the invite carries the machine's iroh route (placeholder
  // address): node id + home relay only, the IPs only with withDirect.
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const nodeId = "cd".repeat(32);
  const relay = { Relay: "https://iroh-relay.example./" };
  const iroh = { nodeId, endpointAddr: encode({ id: nodeId, addrs: [relay, { Ip: "192.0.2.1:4433" }, { Ip: "[2001:db8::1]:4433" }] }) };
  await fs.mkdir(path.join(run, "buzz-host"), { recursive: true });
  await fs.writeFile(path.join(run, "buzz-host", "iroh-addr.json"), JSON.stringify({ ...iroh, updatedAt: 1 }));
  const routed = await admin.call("tokens.create", { label: "friend 2", allowedRuntimes: ["claude"] });
  assert.deepEqual(routed.routes?.[0], { type: "iroh", nodeId, endpointAddr: encode({ id: nodeId, addrs: [relay] }) });
  const direct = await admin.call("tokens.create", { label: "friend 3", allowedRuntimes: ["claude"], withDirect: true });
  assert.deepEqual(direct.routes?.[0], { type: "iroh", ...iroh });
});
