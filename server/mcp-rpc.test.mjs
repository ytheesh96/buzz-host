// mcp.* end to end through a real buzz-host (temp HOME): the auth matrix
// (tailnet admin, admin token, a guest's sandboxed agent, a guest's host-run
// agent, a stranger, a delegate), the transaction's effects on disk, and that
// no response ever carries a value.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { schnorr, sha256, bytesToHex, hexToBytes } from "./noble.mjs";
import { createTokenStore, DELEGATE_ALLOWED_METHODS, ADMIN_ONLY_METHODS } from "./auth.mjs";
import { envName } from "./connectors/mcp-list.mjs";
import { MCP_METHODS } from "./connectors/mcp-rpc.mjs";
import { cleanup, stopChild } from "./testing/child-cleanup.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmpdir = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));
const SECRET = "ghp_e2emcpsecretvalue0123456789ab";
const SLOT_A = "aaaaaaaaaaaaaaaa";
const SLOT_B = "bbbbbbbbbbbbbbbb";


function keypair() {
  const secret = bytesToHex(randomBytes(32));
  return { secret, pubkey: bytesToHex(schnorr.getPublicKey(hexToBytes(secret))) };
}

function attest(owner, agentPubkey) {
  const digest = sha256(new TextEncoder().encode(`nostr:agent-auth:${agentPubkey}:`));
  return ["auth", owner.pubkey, "", bytesToHex(schnorr.sign(digest, hexToBytes(owner.secret)))];
}

async function writeAgent(dataDir, owner, meta) {
  const agent = keypair();
  const dir = path.join(dataDir, agent.pubkey);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "key"), `${agent.secret}\n`);
  await fs.writeFile(
    path.join(dir, "meta.json"),
    JSON.stringify({ pubkey: agent.pubkey, name: "Pick", community: "ws://127.0.0.1:9", owner: owner.pubkey, ...meta }),
  );
  await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(attest(owner, agent.pubkey)));
  return agent;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function until(check, { timeoutMs = 20_000, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function frame(payload) {
  const mask = randomBytes(4);
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x81, 0x80 | len]) : Buffer.from([0x81, 0x80 | 126, len >> 8, len & 255]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([head, mask, masked]);
}

/** One WebSocket to buzz-host: `call(method, params)` resolves its result or rejects its error. */
async function connect(port, headers = {}) {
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
        ...headers,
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

const docs = { name: "docs", enabled: true, slot: SLOT_A, transport: "stdio", command: "docs-mcp", args: ["--quiet"], env: ["TOKEN"] };
const web = { name: "web", enabled: true, slot: SLOT_B, transport: "http", url: "https://mcp.example.com/mcp", headers: ["Authorization"] };

test("mcp.* RPCs are never delegate-allowed, and guests reach them only through the handler's own checks", () => {
  for (const method of MCP_METHODS) {
    assert.equal(DELEGATE_ALLOWED_METHODS.has(method), false, method);
    assert.equal(ADMIN_ONLY_METHODS.has(method), false, `${method}: guests are checked per agent (plan D4)`);
  }
});

test("buzz-host mcp.*: owner-only per agent; guests only for their sandboxed agents and never inherited; values never returned", { timeout: 90_000 }, async (t) => {
  // Runs last-added-first: close the sockets, stop buzz-host, then delete its HOME.
  const defer = cleanup(t);
  const home = await tmpdir("mcp-rpc-home-");
  defer(() => fs.rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const run = await tmpdir("mcp-rpc-run-");
  defer(() => fs.rm(run, { recursive: true, force: true, maxRetries: 3 }));
  await fs.chmod(run, 0o700);
  const port = await freePort();
  const guestPort = await freePort();
  await fs.mkdir(path.join(home, ".config/buzz-host"), { recursive: true });
  await fs.writeFile(path.join(home, ".config/buzz-host/config.json"), JSON.stringify({ port, guestPort, allowLogins: ["owner@example.com"], discovery: false }));
  // The machine's Claude Code config: one user-scope server the owner may switch on.
  await fs.writeFile(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { github: { type: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer ghp_hostconfigsecret123456" } } } }));
  const data = path.join(home, ".local/share/buzz-host/agents");
  const owner = keypair();
  const friend = keypair();
  const trusted = keypair();
  const stranger = keypair();
  const mine = await writeAgent(data, owner, { activated: false, runtime: "claude", runner: "host" });
  const friends = await writeAgent(data, friend, { activated: false, runtime: "claude", runner: "docker" });
  const trustedHostAgent = await writeAgent(data, trusted, { activated: false, runtime: "claude", runner: "host" });
  for (const a of [mine, friends, trustedHostAgent]) await fs.chmod(path.join(data, a.pubkey), 0o700);
  const tokens = createTokenStore({ filePath: path.join(home, ".local/share/buzz-host/tokens.json") });
  const friendToken = (await tokens.create({ label: "friend", ownerPubkey: friend.pubkey, allowedRuntimes: ["claude"] })).token;
  const trustedToken = (await tokens.create({ label: "trusted", ownerPubkey: trusted.pubkey, allowedRuntimes: ["claude"], allowHostDesktop: true })).token;
  const strangerToken = (await tokens.create({ label: "stranger", ownerPubkey: stranger.pubkey })).token;
  const adminToken = (await tokens.createAdmin({ label: "owner laptop", ownerPubkey: owner.pubkey })).token;
  const delegateToken = (await tokens.createDelegate({ label: "m1", ownerPubkey: owner.pubkey })).token;
  const child = spawn(process.execPath, [path.join(HERE, "buzz-host.mjs")], {
    env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: process.env.TMPDIR ?? "/tmp" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  defer(() => stopChild(child));
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  await until(() => output.includes(`guest listening on 127.0.0.1:${guestPort}`) || child.exitCode !== null, { what: "buzz-host to listen" });
  assert.equal(child.exitCode, null, output);

  const admin = await connect(port, { "Tailscale-User-Login": "owner@example.com" });
  const asAdminToken = await connect(guestPort);
  const asFriend = await connect(guestPort);
  const asTrusted = await connect(guestPort);
  const asStranger = await connect(guestPort);
  const asDelegate = await connect(guestPort);
  defer(() => [admin, asAdminToken, asFriend, asTrusted, asStranger, asDelegate].forEach((c) => c.close()));
  await asAdminToken.call("auth", { token: adminToken });
  await asFriend.call("auth", { token: friendToken });
  await asTrusted.call("auth", { token: trustedToken });
  await asStranger.call("auth", { token: strangerToken });
  await asDelegate.call("auth", { token: delegateToken });
  const replies = [];
  const keep = (value) => (replies.push(value), value);

  // --- the owner (tailnet admin) on a host-run agent ---
  const empty = keep(await admin.call("mcp.get", { pubkey: mine.pubkey }));
  assert.deepEqual(empty.list, { servers: [], enabledInherited: [] });
  assert.deepEqual(empty.transports, ["stdio", "http"]);
  assert.equal(empty.carriesValues, true, "mcp.set takes carry");
  assert.equal(empty.inheritedAllowed, true);
  const inherited = keep(await admin.call("mcp.inherited", { pubkey: mine.pubkey }));
  assert.deepEqual(inherited.servers, [{ name: "github", source: "From your Claude Code config" }]);

  const token = envName(SLOT_A, "TOKEN");
  const auth = envName(SLOT_B, "Authorization");
  const saved = keep(
    await admin.call("mcp.set", {
      pubkey: mine.pubkey,
      list: { servers: [docs, web], enabledInherited: ["github"] },
      values: [{ name: token, value: SECRET }, { name: auth, value: "Bearer webheadervalue99" }],
      removeUnused: true,
    }),
  );
  assert.deepEqual(saved.list.servers.map((s) => s.name), ["docs", "web"]);
  assert.deepEqual(saved.valueNames, [token, auth].sort());
  const metaFile = JSON.parse(await fs.readFile(path.join(data, mine.pubkey, "meta.json"), "utf8"));
  assert.deepEqual(metaFile.mcpServers.enabledInherited, ["github"], "the list is in the agent's record");
  assert.equal(metaFile.name, "Pick", "the rest of the record is kept");
  const valuesStat = await fs.stat(path.join(data, mine.pubkey, "mcp-values.json"));
  assert.equal(valuesStat.mode & 0o777, 0o600);

  // Values: names only, ever.
  assert.deepEqual(keep(await admin.call("mcp.values.names", { pubkey: mine.pubkey })).names, [token, auth].sort());
  // The same through an admin token (the owner's desktop without Tailscale).
  keep(await asAdminToken.call("mcp.values.set", { pubkey: mine.pubkey, rows: [{ name: token, value: `${SECRET}-2` }] }));
  await assert.rejects(asAdminToken.call("mcp.values.set", { pubkey: mine.pubkey, rows: [{ name: "TOKEN", value: "x" }] }), /BUZZMCP_/);
  // Dropping `web` with removeUnused deletes its value only after the list is written.
  const dropped = keep(await asAdminToken.call("mcp.set", { pubkey: mine.pubkey, list: { servers: [docs], enabledInherited: [] }, removeUnused: true }));
  assert.deepEqual(dropped.valueNames, [token]);
  // An edit moves `docs` to a new slot; `carry` brings its saved TOKEN along on the host.
  const SLOT_E = "eeeeeeeeeeeeeeee";
  const carried = keep(await admin.call("mcp.set", { pubkey: mine.pubkey, list: { servers: [{ ...docs, slot: SLOT_E, command: "docs-mcp-v2" }], enabledInherited: [] }, carry: [{ from: SLOT_A, to: SLOT_E }], removeUnused: true }));
  assert.deepEqual(carried.valueNames, [envName(SLOT_E, "TOKEN")]);
  await assert.rejects(admin.call("mcp.set", { pubkey: mine.pubkey, list: { servers: [docs], enabledInherited: [] }, carry: [{ from: "ffffffffffffffff", to: SLOT_A }] }), /No saved MCP server has slot/);
  await admin.call("mcp.set", { pubkey: mine.pubkey, list: { servers: [docs], enabledInherited: [] }, carry: [{ from: SLOT_E, to: SLOT_A }], removeUnused: true });
  await assert.rejects(admin.call("mcp.set", { pubkey: mine.pubkey, list: { servers: [{ ...docs, name: "buzz" }], enabledInherited: [] } }), /Buzz's own/);
  await assert.rejects(admin.call("mcp.set", { pubkey: mine.pubkey, list: { servers: [{ ...docs, slot: "nope" }], enabledInherited: [] } }), /isn't valid/);

  // --- a guest on its own sandboxed agent (D4) ---
  const own = keep(await asFriend.call("mcp.set", { pubkey: friends.pubkey, list: { servers: [docs], enabledInherited: [] }, values: [{ name: token, value: SECRET }] }));
  assert.equal(own.sandboxed, true);
  assert.equal(own.inheritedAllowed, false);
  await assert.rejects(asFriend.call("mcp.set", { pubkey: friends.pubkey, list: { servers: [docs], enabledInherited: ["github"] } }), /sandboxed agent can't use servers from this machine/);
  assert.deepEqual(keep(await asFriend.call("mcp.inherited", { pubkey: friends.pubkey })).servers, [], "a guest never sees the host's config");
  await assert.rejects(asFriend.call("mcp.test", { pubkey: friends.pubkey, name: "docs" }), /only inside its sandbox/);
  // …and not on anyone else's.
  await assert.rejects(asFriend.call("mcp.machine", {}), /Only the machine's owner/);
  for (const method of MCP_METHODS.filter((m) => m !== "mcp.machine")) {
    await assert.rejects(asFriend.call(method, { pubkey: mine.pubkey, list: { servers: [], enabledInherited: [] }, name: "docs" }), /Agent not found/, `friend ${method}`);
    await assert.rejects(asStranger.call(method, { pubkey: friends.pubkey, list: { servers: [], enabledInherited: [] }, name: "docs" }), /Agent not found/, `stranger ${method}`);
  }
  // A trusted guest's host-run agent: refused (its stdio servers would run on the host).
  await assert.rejects(asTrusted.call("mcp.set", { pubkey: trustedHostAgent.pubkey, list: { servers: [docs], enabledInherited: [] } }), /only in a sandbox/);
  await assert.rejects(asTrusted.call("mcp.get", { pubkey: trustedHostAgent.pubkey }), /only in a sandbox/);
  // The owner still manages a guest's agent.
  assert.deepEqual(keep(await admin.call("mcp.get", { pubkey: friends.pubkey })).list.servers.map((s) => s.name), ["docs"]);

  // --- a delegate (another machine's orchestrator): never ---
  for (const method of MCP_METHODS) {
    await assert.rejects(asDelegate.call(method, { pubkey: mine.pubkey }), /not permitted for delegate accounts/, method);
  }

  // Not one reply carried a value (the host config's token included).
  const all = JSON.stringify(replies);
  for (const value of [SECRET, "webheadervalue99", "ghp_hostconfigsecret123456"]) assert.ok(!all.includes(value), `no reply carries ${value.slice(0, 8)}…`);
  assert.ok(!output.includes(SECRET) && !output.includes("webheadervalue99"), "nor does the host's log");
});
