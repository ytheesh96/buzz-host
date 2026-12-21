import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { checkMount, checkMounts, MAX_MOUNTS, MountError, parseMountsFile, readMountsFile, within } from "./extra-mounts.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const PUBKEY = "a".repeat(64);

/** A temporary HOME (canonical, since tmpdir can itself be a symlink) with a few folders in it. */
async function makeHome(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bh-mounts-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  for (const d of ["Notes/sub", "bin", "Applications", ".cache", ".ssh", ".claude", ".config/buzz-host", ".local/share/buzz-host", ".gnupg", ".docker", "buzz-agents/x", "buzz-sandboxes", "Library"])
    await fs.mkdir(path.join(home, d), { recursive: true });
  await fs.writeFile(path.join(home, "file.txt"), "x");
  return home;
}

const refuse = (fn, re) => assert.throws(fn, (e) => e instanceof MountError && re.test(e.message), String(re));

test("extra mounts: within() compares whole path segments", () => {
  assert.ok(within("/a/b", "/a"));
  assert.ok(within("/a", "/a"));
  assert.ok(!within("/ab", "/a"));
  assert.ok(within("/a", "/"));
});

test("extra mounts: parseMountsFile drops blanks and comments", () => {
  assert.deepEqual(parseMountsFile("# mine\n/a/b\n\n  /c # wiki\n#/d\n"), ["/a/b", "/c"]);
});

test("extra mounts: a plain folder in HOME is accepted, canonicalized", async (t) => {
  const home = await makeHome(t);
  const env = {};
  assert.equal(checkMount(path.join(home, "Notes"), { home, env }), path.join(home, "Notes"));
  assert.equal(checkMount(path.join(home, "Notes/sub/.."), { home, env }), path.join(home, "Notes"));
  // A symlink that stays inside HOME resolves to its target.
  await fs.symlink(path.join(home, "Notes/sub"), path.join(home, "wiki"));
  assert.equal(checkMount(path.join(home, "wiki"), { home, env }), path.join(home, "Notes/sub"));
  // Duplicates (by canonical path) collapse.
  assert.deepEqual(checkMounts([path.join(home, "Notes"), `${home}/Notes/`], { home, env }), [path.join(home, "Notes")]);
});

test("extra mounts: refuses relative, missing, non-directory and odd paths", async (t) => {
  const home = await makeHome(t);
  const o = { home, env: {} };
  refuse(() => checkMount("Notes", o), /not an absolute path/);
  refuse(() => checkMount("~/Notes", o), /not an absolute path/);
  refuse(() => checkMount(path.join(home, "missing"), o), /does not exist/);
  refuse(() => checkMount(path.join(home, "file.txt"), o), /not a directory/);
  refuse(() => checkMount(`${home}/No:tes`, o), /contains ':'/);
  refuse(() => checkMount(`${home}/Notes\n/etc`, o), /control character/);
  await fs.mkdir(path.join(home, "a:b"));
  await fs.symlink(path.join(home, "a:b"), path.join(home, "colon-link"));
  refuse(() => checkMount(path.join(home, "colon-link"), o), /resolves to .*contains ':'/);
});

test("extra mounts: refuses HOME itself and anything outside it, also via .. and symlinks", async (t) => {
  const home = await makeHome(t);
  const o = { home, env: {} };
  refuse(() => checkMount(home, o), /HOME itself/);
  refuse(() => checkMount(`${home}/`, o), /HOME itself/);
  refuse(() => checkMount(`${home}/Notes/..`, o), /HOME itself/);
  refuse(() => checkMount("/", o), /outside HOME/);
  refuse(() => checkMount("/etc", o), /outside HOME/);
  refuse(() => checkMount(`${home}/..`, o), /outside HOME/);
  refuse(() => checkMount(`${home}/Notes/../../`, o), /outside HOME/);
  // Symlink escapes: out of HOME, back to HOME, into a protected folder.
  await fs.symlink("/etc", path.join(home, "etc-link"));
  refuse(() => checkMount(path.join(home, "etc-link"), o), /outside HOME/);
  await fs.symlink(home, path.join(home, "Notes/home-link"));
  refuse(() => checkMount(path.join(home, "Notes/home-link"), o), /HOME itself/);
  await fs.symlink(path.join(home, ".ssh"), path.join(home, "keys"));
  refuse(() => checkMount(path.join(home, "keys"), o), /hidden folder ~\/\.ssh/);
  await fs.symlink(path.join(home, ".local/share/buzz-host"), path.join(home, "Notes/state"));
  refuse(() => checkMount(path.join(home, "Notes/state"), o), /hidden folder ~\/\.local/);
  // A symlinked parent counts too.
  await fs.symlink(path.join(home, ".config"), path.join(home, "cfg"));
  refuse(() => checkMount(path.join(home, "cfg/buzz-host"), o), /hidden folder ~\/\.config/);
  // A HOME that is reached through a symlink still works.
  await fs.symlink(home, `${home}-alias`);
  t.after(() => fs.rm(`${home}-alias`, { force: true }));
  assert.equal(checkMount(`${home}-alias/Notes`, { home: `${home}-alias`, env: {} }), path.join(home, "Notes"));
});

test("extra mounts: refuses the protected folders, inside them, and folders that contain them", async (t) => {
  const home = await makeHome(t);
  const o = { home, env: {} };
  for (const d of [".ssh", ".claude", ".config", ".config/buzz-host", ".local", ".local/share/buzz-host", ".gnupg", ".docker", ".cache"])
    refuse(() => checkMount(path.join(home, d), o), /hidden folder/);
  for (const d of ["Library", "bin", "Applications", "buzz-agents", "buzz-agents/x", "buzz-sandboxes"]) refuse(() => checkMount(path.join(home, d), o), /protected/);
  // XDG homes moved into a plain folder are protected too, and so is a folder that holds one.
  await fs.mkdir(path.join(home, "Notes/xdg-config"), { recursive: true });
  refuse(() => checkMount(path.join(home, "Notes"), { home, env: { XDG_CONFIG_HOME: path.join(home, "Notes/xdg-config") } }), /contains the protected/);
  refuse(() => checkMount(path.join(home, "Notes/xdg-config"), { home, env: { XDG_DATA_HOME: path.join(home, "Notes/xdg-config") } }), /inside the protected/);
  // A Docker socket (DOCKER_HOST, or the runtime dir's) inside the folder.
  await fs.writeFile(path.join(home, "Notes/sub/docker.sock"), "");
  refuse(() => checkMount(path.join(home, "Notes"), { home, env: { DOCKER_HOST: `unix://${home}/Notes/sub/docker.sock` } }), /contains the protected .*docker\.sock/);
  refuse(() => checkMount(path.join(home, "Notes"), { home, env: { XDG_RUNTIME_DIR: path.join(home, "Notes/sub") } }), /contains the protected/);
  // buzz-host's lib, wherever BUZZ_HOST_LIB points.
  refuse(() => checkMount(path.join(home, "Notes/sub"), { home, env: { BUZZ_HOST_LIB: path.join(home, "Notes/sub") } }), /protected/);
});

test("extra mounts: refuses a folder that would cover a path the container uses", async (t) => {
  // HOME=/home/agent would put every mount on the container's own home.
  const home = await makeHome(t);
  refuse(() => checkMount("/home/agent/Notes", { home: "/home/agent", env: {}, fs: fakeFsAt(home, "/home/agent") }), /overlaps \/home\/agent/);
});

/** node:fs, but the canonical HOME is reported as `fakeHome` (to test container-path overlaps without root). */
function fakeFsAt(home, fakeHome) {
  const map = (p) => (p.startsWith(fakeHome) ? home + p.slice(fakeHome.length) : p);
  const unmap = (p) => (p.startsWith(home) ? fakeHome + p.slice(home.length) : p);
  return {
    ...fsSync,
    realpathSync: { native: (p) => unmap(fsSync.realpathSync.native(map(p))) },
    statSync: (p) => fsSync.statSync(map(p)),
  };
}

test("extra mounts: at most MAX_MOUNTS folders; a missing file means none", async (t) => {
  const home = await makeHome(t);
  refuse(() => checkMounts(Array(MAX_MOUNTS + 1).fill(path.join(home, "Notes")), { home, env: {} }), /at most/);
  assert.deepEqual(readMountsFile(path.join(home, "nope"), { home, env: {} }), []);
});

test("extra mounts: the CLI prints canonical paths, or fails with exit 78", async (t) => {
  const home = await makeHome(t);
  const file = path.join(home, "list");
  const run = () =>
    promisify(execFile)(process.execPath, [path.join(here, "extra-mounts.mjs"), "check", file], { env: { PATH: process.env.PATH, HOME: home } }).then(
      (r) => ({ code: 0, ...r }),
      (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }),
    );
  await fs.writeFile(file, `# wiki\n${home}/Notes/sub/..\n`);
  assert.deepEqual(await run(), { code: 0, stdout: `${home}/Notes\n# checked\n`, stderr: "" });
  await fs.writeFile(file, `${home}/Notes\n${home}/.ssh\n`);
  const bad = await run();
  assert.equal(bad.code, 78);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /hidden folder ~\/\.ssh/);
});

/** docker-run against a temp HOME with stub docker/systemctl; returns its exit code, stderr and the docker run args. */
async function dockerRun(t, { mounts, runtimeEnv = { BUZZ_SANDBOX_OWNER_MOUNTS: "1" }, lib: makeLib }) {
  const home = await makeHome(t);
  const stubs = path.join(home, "stubs");
  await fs.mkdir(stubs);
  const argsLog = path.join(home, "docker-args");
  await fs.writeFile(path.join(stubs, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fs.writeFile(
    path.join(stubs, "docker"),
    `#!/bin/sh\ncase "$1" in\n  network) [ "$2" = inspect ] && [ "$3" = -f ] && echo buzzsbx0; exit 0 ;;\n  run) printf '%s\\n' "$@" > '${argsLog}' ;;\nesac\nexit 0\n`,
    { mode: 0o755 },
  );
  // The lib dir docker-run reads extra-mounts.mjs from: this checkout's sandbox/.
  const lib = path.join(home, "lib");
  await fs.mkdir(lib);
  if (makeLib) await makeLib(lib);
  else await fs.symlink(here, path.join(lib, "sandbox"));
  const agentDir = path.join(home, ".local/share/buzz-host/agents", PUBKEY);
  const run = path.join(home, "run");
  const sockDir = path.join(run, "buzz-host/sandbox", PUBKEY.slice(0, 16));
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(sockDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "sandbox.env"), "X=1\n");
  if (mounts !== undefined) await fs.writeFile(path.join(agentDir, "sandbox-mounts"), mounts(home));
  const sock = (await import("node:net")).createServer();
  await new Promise((resolve) => sock.listen(path.join(sockDir, "proxy.sock"), resolve));
  t.after(() => sock.close());
  const extra = typeof runtimeEnv === "function" ? runtimeEnv(home) : runtimeEnv;
  const env = { PATH: `${stubs}:${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: run, BUZZ_HOST_LIB: lib, ...extra };
  const r = await promisify(execFile)("bash", [path.join(here, "docker-run"), PUBKEY], { env }).then(
    (x) => ({ code: 0, stderr: x.stderr }),
    (e) => ({ code: e.code, stderr: e.stderr }),
  );
  const args = await fs.readFile(argsLog, "utf8").then((s) => s.trim().split("\n"), () => null);
  return { ...r, args, home };
}

const volumes = (args) => args.flatMap((a, i) => (a === "-v" ? [args[i + 1]] : []));

test("docker-run mounts the owner's extra folders read-write at the same path", async (t) => {
  const { code, args, home } = await dockerRun(t, { mounts: (h) => `# wiki\n${h}/Notes\n${h}/Notes/sub\n` });
  assert.equal(code, 0);
  const v = volumes(args);
  assert.ok(v.includes(`${home}/Notes:${home}/Notes:rw`));
  assert.ok(v.includes(`${home}/Notes/sub:${home}/Notes/sub:rw`));
  assert.ok(args.includes(`BUZZ_SANDBOX_EXTRA_MOUNTS=${home}/Notes:${home}/Notes/sub`));
  assert.ok(args.indexOf(`${home}/Notes:${home}/Notes:rw`) < args.indexOf("buzz-host-sandbox:latest"));
});

test("docker-run without sandbox-mounts (or with an empty one) adds nothing", async (t) => {
  for (const mounts of [undefined, () => "# nothing yet\n", (h) => `# ${h}/Notes\n`]) {
    const { code, args } = await dockerRun(t, { mounts });
    assert.equal(code, 0);
    assert.ok(!volumes(args).some((v) => v.includes("/Notes")));
    assert.ok(!args.some((a) => a.startsWith("BUZZ_SANDBOX_EXTRA_MOUNTS=")));
  }
});

test("docker-run fails closed on a refused extra folder", async (t) => {
  for (const bad of [(h) => `${h}/.ssh\n`, (h) => `${h}\n`, (h) => `${h}/Notes/../.claude\n`, () => "/etc\n", () => "relative\n"]) {
    const { code, stderr, args } = await dockerRun(t, { mounts: (h) => `${h}/Notes\n${bad(h)}` });
    assert.equal(code, 78);
    assert.match(stderr, /refusing to start: fix or remove/);
    assert.equal(args, null, "docker run never ran");
  }
});

test("docker-run refuses extra folders for an agent not marked the owner's own (a guest's)", async (t) => {
  for (const runtimeEnv of [{}, { BUZZ_SANDBOX_OWNER_MOUNTS: "0" }]) {
    const { code, stderr, args } = await dockerRun(t, { mounts: (h) => `${h}/Notes\n`, runtimeEnv });
    assert.equal(code, 78);
    assert.match(stderr, /not the owner's own/);
    assert.equal(args, null);
  }
  // A guest's shared workspace, even with the flag set.
  const { code, stderr, args } = await dockerRun(t, {
    mounts: (h) => `${h}/Notes\n`,
    runtimeEnv: (h) => ({ BUZZ_SANDBOX_OWNER_MOUNTS: "1", BUZZ_SANDBOX_WORKSPACE_DIR: `${h}/buzz-sandboxes/tok_0123456789ab` }),
  });
  assert.equal(code, 78);
  assert.match(stderr, /not the owner's own/);
  assert.equal(args, null);
});

test("docker-run fails closed when the check gives no verdict", async (t) => {
  // A lib whose extra-mounts.mjs exits 0 without its "# checked" line (e.g. it never ran its check).
  const { code, stderr, args } = await dockerRun(t, {
    mounts: (h) => `${h}/.ssh\n`,
    lib: async (lib) => {
      await fs.mkdir(path.join(lib, "sandbox"));
      await fs.writeFile(path.join(lib, "sandbox/extra-mounts.mjs"), "");
    },
  });
  assert.equal(code, 78);
  assert.match(stderr, /gave no verdict/);
  assert.equal(args, null);
});

test("extra mounts: a folder nested in (or around) another agent's is refused; the same folder is fine", async (t) => {
  const home = await makeHome(t);
  const agents = path.join(home, ".local/share/buzz-host/agents");
  const mine = path.join(agents, "a".repeat(64), "sandbox-mounts");
  const theirs = path.join(agents, "b".repeat(64), "sandbox-mounts");
  await fs.mkdir(path.dirname(mine), { recursive: true });
  await fs.mkdir(path.dirname(theirs), { recursive: true });
  const o = { home, env: {} };
  await fs.writeFile(theirs, `${home}/Notes\n`);
  await fs.writeFile(mine, `${home}/Notes\n`);
  assert.deepEqual(readMountsFile(mine, o), [`${home}/Notes`]);
  await fs.writeFile(mine, `${home}/Notes/sub\n`);
  refuse(() => readMountsFile(mine, o), /inside another agent's extra folder/);
  await fs.writeFile(theirs, `# old\n${home}/Notes/sub\n`);
  await fs.writeFile(mine, `${home}/Notes\n`);
  refuse(() => readMountsFile(mine, o), /around another agent's extra folder/);
  // Through a symlink in the other agent's list too.
  await fs.symlink(path.join(home, "Notes"), path.join(home, "n"));
  await fs.writeFile(theirs, `${home}/n\n`);
  await fs.writeFile(mine, `${home}/Notes/sub\n`);
  refuse(() => readMountsFile(mine, o), /inside another agent's/);
});

test("agent-run drops an inherited BUZZ_SANDBOX_OWNER_MOUNTS before sourcing runtime.env", async () => {
  const text = await fs.readFile(path.join(here, "..", "agent-run"), "utf8");
  const unset = text.indexOf("unset BUZZ_SANDBOX_OWNER_MOUNTS");
  assert.ok(unset > 0 && unset < text.indexOf('source "$d/runtime.env"'));
});
