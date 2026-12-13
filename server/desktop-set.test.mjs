// `desktop.set` turning an agent's desktop off restarts the agent's runner
// first and stops the desktop after, so the computer tools are gone before the
// desktop is: in the other order a tool call in between started it again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

test("desktop.set off: the runner restarts before the desktop stops", { skip: process.platform !== "linux", timeout: 60_000 }, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-set-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const run = path.join(tmp, "run");
  const bin = path.join(tmp, "bin");
  await Promise.all([home, run, bin].map((d) => fs.mkdir(d, { mode: 0o700 })));
  // One log for both: the fake systemctl's restarts and the fake desktop's SIGTERM.
  const order = path.join(tmp, "order.log");
  for (const name of ["systemctl", "launchctl"])
    await fs.writeFile(
      path.join(bin, name),
      `#!/bin/sh\ncase "$*" in *is-active*) echo active ;; *restart*) echo "restart $*" >> '${order}' ;; esac\n`,
      { mode: 0o755 },
    );
  const port = await freePort();
  await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".config/buzz-host/config.json"),
    JSON.stringify({ port, guestPort: 0, allowLogins: ["owner@example.com"], discovery: false, iroh: false }),
  );
  const agents = path.join(home, ".local/share/buzz-host/agents");
  const pubkey = pk(1);
  const dir = path.join(agents, pubkey);
  await fs.mkdir(path.join(dir, "desktop"), { recursive: true });
  await fs.writeFile(path.join(dir, "key"), `${"1".repeat(64)}\n`);
  await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(["auth", pk(9), "", "b".repeat(128)]));
  await fs.writeFile(
    path.join(dir, "meta.json"),
    JSON.stringify({ pubkey, name: "Desk", owner: pk(9), community: "ws://127.0.0.1:9", runner: "host", runtime: "claude", activated: true, desktop: true }),
  );
  // A stand-in desktop: its launcher logs the SIGTERM stop() sends it.
  const launcher = spawn("bash", ["-c", `trap 'echo desktop-stopped >> "${order}"; exit 0' TERM; sleep 1000 & wait $!`], {
    detached: true,
    stdio: "ignore",
  });
  launcher.unref();
  t.after(() => {
    try {
      process.kill(-launcher.pid, "SIGKILL");
    } catch {}
  });
  await fs.writeFile(path.join(dir, "desktop", "launcher.pid"), String(launcher.pid));

  const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: tmp },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((resolve) => child.on("exit", resolve));
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  });
  const deadline = Date.now() + 20_000;
  while (!output.includes(`admin listening on 127.0.0.1:${port}`) && child.exitCode === null && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(child.exitCode, null, `buzz-host exited early:\n${output}`);
  await fs.writeFile(order, ""); // whatever start-up restarted is not this test's

  const admin = await connect(port);
  t.after(() => admin.close());
  const result = await admin.call("desktop.set", { pubkey, enabled: false });
  assert.equal(result.enabled, false);
  const lines = (await fs.readFile(order, "utf8")).trim().split("\n");
  const restart = lines.findIndex((l) => l.startsWith("restart") && l.includes(pubkey));
  const stopped = lines.indexOf("desktop-stopped");
  assert.ok(restart >= 0, `runner restarted: ${lines}`);
  assert.ok(stopped >= 0, `desktop stopped: ${lines}`);
  assert.ok(restart < stopped, `restart before stop: ${lines}`);
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8")).desktop, false);
});
