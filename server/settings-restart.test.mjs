// Saving an agent's instructions or settings while it is mid-turn restarts it
// when the turn ends, not in the middle of it (it used to restart at once and
// cut the turn off).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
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

test("instructions.set and settings.set on a busy agent restart it after its turn; removing an agent that isn't here is an error", { timeout: 60_000 }, async (t) => {
  // Short: the runner's control socket lives under it (Unix socket paths are capped).
  // Runs last-added-first: close the socket, stop buzz-host, then delete its HOME.
  const defer = cleanup(t);
  const tmp = await fs.mkdtemp(path.join("/tmp", "bh-sr-"));
  defer(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(tmp, "home");
  const run = path.join(tmp, "run");
  const bin = path.join(tmp, "bin");
  await Promise.all([home, run, bin].map((d) => fs.mkdir(d, { mode: 0o700 })));
  const calls = path.join(tmp, "systemctl.log");
  for (const name of ["systemctl", "launchctl"])
    await fs.writeFile(
      path.join(bin, name),
      `#!/bin/sh\ncase "$*" in *is-active*) echo active ;; *restart*) echo "$*" >> '${calls}' ;; esac\n`,
      { mode: 0o755 },
    );
  const port = await freePort();
  await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".config/buzz-host/config.json"),
    JSON.stringify({ port, guestPort: 0, allowLogins: ["owner@example.com"], discovery: false, iroh: false }),
  );
  const pubkey = pk(1);
  const dir = path.join(home, ".local/share/buzz-host/agents", pubkey);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "key"), `${"1".repeat(64)}\n`);
  await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(["auth", pk(9), "", "b".repeat(128)]));
  await fs.writeFile(
    path.join(dir, "meta.json"),
    JSON.stringify({ pubkey, name: "Busy", owner: pk(9), community: "ws://127.0.0.1:9", runner: "host", runtime: "claude", activated: true }),
  );
  // The agent's runner, mid-turn until `busy` is cleared.
  let busy = true;
  const sockDir = path.join(run, "buzz-host", `${pubkey.slice(0, 16)}.d`);
  await fs.mkdir(sockDir, { recursive: true, mode: 0o700 });
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.once("data", () => socket.end(`${JSON.stringify({ busy, turns: busy ? 1 : 0, wakes: 0 })}\n`));
  });
  await new Promise((resolve) => server.listen(path.join(sockDir, "w0.sock"), resolve));
  defer(() => server.close());

  const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: tmp, BUZZHOST_IDLE_POLL_MS: "100" },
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
  await fs.writeFile(calls, "");
  const restarts = async () => (await fs.readFile(calls, "utf8")).split("\n").filter((l) => l.includes(pubkey)).length;

  const admin = await connect(port);
  defer(() => admin.close());
  assert.deepEqual(await admin.call("instructions.set", { pubkey, instructions: "Be brief." }), { restart: "when-idle" });
  const saved = await admin.call("settings.set", { pubkey, effort: "high" });
  assert.equal(saved.restart, "when-idle");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(await restarts(), 0, "not restarted mid-turn");
  assert.match(await fs.readFile(path.join(dir, "instructions.md"), "utf8"), /Be brief/);

  busy = false;
  for (let i = 0; i < 100 && (await restarts()) === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await restarts(), 1, "one restart after the turn, for both saves");

  // Idle: at once.
  assert.deepEqual(await admin.call("instructions.set", { pubkey, instructions: "Be kind." }), { restart: "now" });
  await assert.rejects(admin.call("remove", { pubkey: pk(2) }), /Agent not found on this host/);
  assert.deepEqual(await admin.call("remove", { pubkey }), {});
  await assert.rejects(fs.stat(dir), { code: "ENOENT" });
  await assert.rejects(admin.call("remove", { pubkey }), /Agent not found on this host/);
  assert.equal(await restarts(), 2);
});
