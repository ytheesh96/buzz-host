// Sockets of clients that are gone are closed: half-open peers (a FIN with no
// close frame, as tailscale's proxy sends), peers that ignore our close frame,
// and peers that vanish without a word. Helpers first, then buzz-host itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { connect as tcpConnect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTokenStore } from "./auth.mjs";
import { closeWebSocket, watchWebSocket, WS_MAX_UNANSWERED_PINGS, WS_PING_INTERVAL_MS } from "./ws-security.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PING = Buffer.from([0x89, 0]);
const CLOSE = Buffer.from([0x88, 0]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Resolves true if `promise` settles within `ms`. */
const within = (promise, ms) => Promise.race([promise.then(() => true), sleep(ms).then(() => false)]);

/** A connected TCP pair whose server side allows half-open, like an HTTP upgrade's socket. */
async function pair(t) {
  const listener = createServer({ allowHalfOpen: true });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const accepted = once(listener, "connection");
  const client = tcpConnect({ port: listener.address().port, host: "127.0.0.1", allowHalfOpen: true });
  const [server] = await accepted;
  for (const s of [client, server]) s.on("error", () => {});
  server.resume();
  t.after(() => {
    client.destroy();
    server.destroy();
    listener.close();
  });
  return { client, server };
}

test("watchWebSocket closes our side when the peer half-closes, after flushing what is queued", async (t) => {
  const { client, server } = await pair(t);
  watchWebSocket(server, { pingFrame: PING });
  const closed = once(server, "close");
  const got = [];
  client.on("data", (d) => got.push(d));
  server.write("last words");
  client.end();
  assert.equal(await within(closed, 2000), true, "the server side closed");
  await within(once(client, "end"), 1000);
  assert.equal(Buffer.concat(got).toString(), "last words");
});

test("watchWebSocket drops a peer that stops answering pings, and only then", async (t) => {
  const { client, server } = await pair(t);
  let pings = 0;
  let answer = true;
  client.on("data", () => {
    pings += 1;
    if (answer) client.write(Buffer.from([0x8a, 0x80, 0, 0, 0, 0]));
  });
  watchWebSocket(server, { pingFrame: PING, intervalMs: 15, maxUnanswered: 3 });
  const closed = once(server, "close");
  assert.equal(await within(closed, 300), false, "an answering peer stays");
  assert.ok(pings > 5);
  answer = false;
  assert.equal(await within(closed, 1000), true, "a silent one goes");
});

test("a host that was frozen past the whole ping window keeps its clients", async (t) => {
  const { client, server } = await pair(t);
  client.on("data", () => client.write(Buffer.from([0x8a, 0x80, 0, 0, 0, 0])));
  watchWebSocket(server, { pingFrame: PING, intervalMs: 30, maxUnanswered: 3 });
  const closed = once(server, "close");
  await sleep(50);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); // the event loop stops, as for a suspended host
  assert.equal(await within(closed, 200), false);
});

test("the default window tolerates about two minutes of silence", () => {
  assert.ok(WS_PING_INTERVAL_MS * WS_MAX_UNANSWERED_PINGS >= 120_000);
});

test("closeWebSocket sends the close frame, then cuts a peer that ignores it", async (t) => {
  const { client, server } = await pair(t);
  const closed = once(server, "close");
  const got = once(client, "data");
  closeWebSocket(server, CLOSE, { graceMs: 100 });
  assert.deepEqual((await got)[0], CLOSE);
  assert.equal(await within(closed, 1000), true);
});

// buzz-host's own clients (links.mjs, the CLIs) use this WebSocket, and a
// browser's answers pings the same way: below the page, in the network stack.
test("a standard WebSocket client answers the pings", async (t) => {
  const http = createHttpServer();
  http.on("upgrade", (req, socket) => {
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("error", () => {});
    socket.resume();
    watchWebSocket(socket, { pingFrame: PING, intervalMs: 15, maxUnanswered: 2 });
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  let accepted;
  http.once("upgrade", (_req, socket) => (accepted = socket));
  t.after(() => {
    accepted?.destroy();
    http.close();
    http.closeAllConnections();
  });
  const ws = new WebSocket(`ws://127.0.0.1:${http.address().port}`);
  await once(ws, "open");
  assert.equal(await within(once(ws, "close"), 300), false);
  assert.equal(ws.readyState, WebSocket.OPEN);
});

// ---------- buzz-host ----------

async function freePort() {
  const s = createServer();
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

/** A raw upgraded connection that never closes by itself when the server does. */
async function upgrade(t, port, headers = {}) {
  const socket = tcpConnect({ port, host: "127.0.0.1", allowHalfOpen: true });
  // Left open by a failed check, it would keep this process running forever.
  t.after(() => socket.destroy());
  await once(socket, "connect");
  socket.on("error", () => {});
  socket.write(
    ["GET / HTTP/1.1", "Host: localhost", "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), "", ""].join("\r\n"),
  );
  const [head] = await once(socket, "data", { signal: t.signal });
  socket.resume();
  return { socket, status: Number(head.toString().split(" ")[1]) };
}

/** Whether the server has closed fully: writing to it resets us (after a write or two). */
async function isCut(socket) {
  const closed = new Promise((resolve) => socket.once("close", resolve));
  for (let i = 0; i < 20 && !socket.destroyed; i++) {
    socket.write(maskedFrame(1, "{}"));
    if (await within(closed, 100)) return true;
  }
  return socket.destroyed;
}

const maskedFrame = (opcode, text = "") => {
  const body = Buffer.from(text);
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 126, body.length >> 8, body.length & 255, 0, 0, 0, 0]), body]);
};

test("buzz-host closes half-open clients and frees what they held", { timeout: 60_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ws-close-home-"));
  const run = await fs.mkdtemp(path.join(os.tmpdir(), "ws-close-run-"));
  await fs.chmod(run, 0o700);
  const port = await freePort();
  const guestPort = await freePort();
  await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".config/buzz-host/config.json"),
    // Two guest connections at most: a leaked one shows as a refused upgrade.
    JSON.stringify({ port, guestPort, guestMaxSockets: 2, allowLogins: ["owner@example.com"], discovery: false }),
  );
  const tokens = createTokenStore({ filePath: path.join(home, ".local/share/buzz-host/tokens.json") });
  const { token } = await tokens.create({ label: "friend", ownerPubkey: "a".repeat(64) });
  const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
    env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: process.env.TMPDIR ?? "/tmp" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(run, { recursive: true, force: true });
  });
  for (let i = 0; i < 500 && !output.includes(`guest listening on 127.0.0.1:${guestPort}`); i++) await sleep(20);
  const admin = () => upgrade(t, port, { "Tailscale-User-Login": "owner@example.com" });

  // A FIN with no close frame, as a proxy sends when its own client drops.
  const halfOpen = await admin();
  assert.equal(halfOpen.status, 101, output);
  const ended = once(halfOpen.socket, "end");
  halfOpen.socket.end();
  assert.equal(await within(ended, 3000), true, "half-open admin connection: buzz-host closed its side");

  // A close frame from a client that then keeps its side open.
  const lingering = await admin();
  const cut = once(lingering.socket, "end");
  lingering.socket.write(maskedFrame(8));
  assert.equal(await within(cut, 3000), true, "buzz-host answered the close frame");
  await sleep(1300);
  assert.equal(await isCut(lingering.socket), true, "and cut the connection after the grace period");

  // Token listener: each closed connection gives back its place under the cap.
  for (let round = 0; round < 4; round++) {
    const guest = await upgrade(t, guestPort);
    assert.equal(guest.status, 101, `round ${round}: a closed connection still counts\n${output}`);
    const reply = once(guest.socket, "data", { signal: t.signal });
    guest.socket.write(maskedFrame(1, JSON.stringify({ id: 1, method: "auth", params: { token } })));
    assert.match((await reply)[0].toString(), /"role":"guest"/);
    const gone = once(guest.socket, "end");
    guest.socket.end();
    assert.equal(await within(gone, 3000), true, `round ${round}: half-open guest connection closed`);
    await sleep(50);
  }

  // A refused upgrade is closed too, though the client never closes its side.
  const refused = await upgrade(t, port);
  assert.equal(refused.status, 403);
  await sleep(100);
  assert.equal(await isCut(refused.socket), true, "refused connection closed");
  assert.equal(child.exitCode, null, output);
});
