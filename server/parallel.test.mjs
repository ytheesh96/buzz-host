// node --test server/parallel.test.mjs
// Covers cross-process file locking (file-lock.mjs) and multi-worker control
// socket routing (control.mjs) used by parallel conversations (BUZZ_ACP_AGENTS > 1).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { listControlSockets, proxyControl } from "./control.mjs";
import { updateJsonLocked, withFileLock } from "./file-lock.mjs";

const PUBKEY = "a".repeat(64);
const CHANNEL = "123e4567-e89b-42d3-a456-426614174000";

function startFakeWorker(sockPath, handler) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((conn) => {
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          const reply = handler(req);
          conn.write(`${JSON.stringify(reply)}\n`);
        }
      });
    });
    srv.on("error", reject);
    srv.listen(sockPath, () =>
      resolve({
        sockPath,
        close: () =>
          new Promise((res) => {
            srv.close(() => res());
          }),
      }),
    );
  });
}

test("updateJsonLocked serializes concurrent updates without losing keys and preserves 0600 mode", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-lock-"));
  const file = path.join(tmp, "chat-settings.json");
  try {
    await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        updateJsonLocked(file, async (data) => {
          await new Promise((r) => setTimeout(r, (i % 4) * 5));
          data[`chat-${i}`] = { runtime: i % 2 === 0 ? "claude" : "hermes", idx: i };
          return data;
        }),
      ),
    );
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(Object.keys(saved).length, 16);
    for (let i = 0; i < 16; i++) {
      assert.equal(saved[`chat-${i}`].idx, i);
    }
    const st = await fs.stat(file);
    assert.equal(st.mode & 0o777, 0o600);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("withFileLock recovers a stale lock left by a dead PID", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-stale-lock-"));
  const file = path.join(tmp, "state.json");
  const lock = `${file}.lock`;
  try {
    // Pick an almost-certainly-dead PID.
    await fs.writeFile(lock, "99999999\n", { mode: 0o600 });
    let ran = false;
    await withFileLock(file, () => {
      ran = true;
    });
    assert.equal(ran, true);
    await assert.rejects(() => fs.access(lock));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("proxyControl fans out state/cancel/new/compact across multiple worker sockets", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-ctrl-"));
  const sockDir = path.join(tmp, `${PUBKEY}.d`);
  await fs.mkdir(sockDir, { recursive: true, mode: 0o700 });

  const calls = [];
  const stateByWorker = {
    w1: { state: "idle", hasSession: false, lastUsed: 0 },
    w2: { state: "idle", hasSession: true, lastUsed: 42 },
    w3: { state: "active", hasSession: true, lastUsed: 99 },
  };
  const workers = [];
  try {
    for (const [name, st] of Object.entries(stateByWorker)) {
      const w = await startFakeWorker(path.join(sockDir, `${name}.sock`), (req) => {
        calls.push({ name, req });
        if (req.op === "state") return { ...st };
        if (req.op === "cancel") return { cancelled: st.state === "active" };
        if (req.op === "new") return { ok: true, worker: name };
        if (req.op === "compact") return { compacted: true, worker: name };
        return { error: "unknown" };
      });
      workers.push(w);
    }

    const found = await listControlSockets(tmp, PUBKEY);
    assert.equal(found.length, 3);

    // State priority: active beats idle.
    const st1 = await proxyControl(tmp, PUBKEY, { op: "state", channel: CHANNEL });
    assert.equal(st1.state, "active");
    assert.equal(st1.hasSession, true);
    assert.equal(st1.lastUsed, 99);

    // New while any worker is active is refused without invoking `new`.
    const newWhileBusy = await proxyControl(tmp, PUBKEY, { op: "new", channel: CHANNEL });
    assert.match(newWhileBusy.error, /Wait for the turn to finish/);

    // Cancel reaches w3 and returns cancelled: true.
    const cancelled = await proxyControl(tmp, PUBKEY, { op: "cancel", channel: CHANNEL });
    assert.deepEqual(cancelled, { cancelled: true });

    // Once w3 goes idle, compact routes specifically to w3 (highest lastUsed with hasSession).
    stateByWorker.w3.state = "idle";
    const compacted = await proxyControl(tmp, PUBKEY, { op: "compact", channel: CHANNEL });
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.worker, "w3");

    // New succeeds once all workers are idle.
    const fresh = await proxyControl(tmp, PUBKEY, { op: "new", channel: CHANNEL });
    assert.equal(fresh.ok, true);
  } finally {
    await Promise.all(workers.map((w) => w.close()));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("updateJsonLocked never reads through a planted symlink or FIFO (sandbox-writable folders)", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = await fs.mkdtemp(path.join("/tmp", "buzz-lock-nofollow-"));
  try {
    const secret = path.join(dir, "secret.json");
    await fs.writeFile(secret, JSON.stringify({ token: "s3cret" }));
    const file = path.join(dir, "chat-settings.json");
    await fs.symlink(secret, file);
    await updateJsonLocked(file, (data) => ({ ...data, chat: { runtime: "claude" } }));
    assert.equal((await fs.lstat(file)).isSymbolicLink(), false, "the link is replaced, not followed");
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { chat: { runtime: "claude" } });
    assert.deepEqual(JSON.parse(await fs.readFile(secret, "utf8")), { token: "s3cret" });

    // A FIFO in place of the file (or of its lock) must not block the host.
    const fifoFile = path.join(dir, "turn-authors.json");
    execFileSync("mkfifo", [fifoFile]);
    execFileSync("mkfifo", [`${fifoFile}.lock`]);
    const next = await updateJsonLocked(fifoFile, (data) => ({ ...data, ok: true }), { timeoutMs: 2000, staleMs: 60_000 });
    assert.deepEqual(next, { ok: true });
    assert.equal((await fs.lstat(fifoFile)).isFile(), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("proxyControl timer_cancel: asks every worker; cancelled if one did, else the first error or not found", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "buzz-ctrl-timer-"));
  const sockDir = path.join(tmp, `${PUBKEY}.d`);
  await fs.mkdir(sockDir, { recursive: true, mode: 0o700 });
  const asked = [];
  const workers = [];
  try {
    const request = { op: "timer_cancel", scopeKey: CHANNEL, sessionId: "s1", id: "ab12cd34" };
    assert.deepEqual(await proxyControl(tmp, PUBKEY, request, 2_000, { notRunning: true }), { notRunning: true }, "no runner");
    for (const name of ["w1", "w2"]) {
      workers.push(await startFakeWorker(path.join(sockDir, `${name}.sock`), (req) => {
        asked.push({ name, req });
        return name === "w2" && req.id === "ab12cd34" ? { cancelled: true, live: true, timer: { id: req.id } } : { cancelled: false };
      }));
    }
    const done = await proxyControl(tmp, PUBKEY, request, 2_000);
    assert.deepEqual(done, { cancelled: true, live: true, timer: { id: "ab12cd34" } });
    assert.deepEqual(asked.map((a) => a.name).sort(), ["w1", "w2"], "both workers asked");
    assert.deepEqual(await proxyControl(tmp, PUBKEY, { ...request, id: "other" }, 2_000), { cancelled: false });
  } finally {
    for (const w of workers) await w.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
