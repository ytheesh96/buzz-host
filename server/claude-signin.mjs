// Signs this computer's Claude in with a Claude subscription by starting
// Claude's own `claude auth login`, unmodified. Claude makes the address,
// takes the browser's answer on its own local port, and saves the login where
// it always does. buzz-host never reads, copies, stores or logs that login; it
// only passes on the address to open and whether it worked.
//
// What `claude auth login` does (2.1.354, started without a terminal):
//   - runs $BROWSER with an address that ends at http://localhost:<port>/callback;
//     that one works in a browser on this computer. Here $BROWSER is a script
//     that writes the address down, so nothing opens by itself;
//   - prints a second address, for a browser elsewhere, and reads the code that
//     one shows from stdin;
//   - exits 0 when signed in, 1 with "Couldn't log in: …" when not. An earlier
//     login stays as it was until a new one succeeds;
//   - stops at once on SIGTERM and closes its port. It has no time limit that
//     an app could wait for, so there is one here.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { NO_OTHER_SIGN_IN } from "./claude-status.mjs";
import { launchEnv } from "./runner/drivers/claude/spawn.mjs";

const TIME_LIMIT_MS = 10 * 60_000;
/** How long to wait for $BROWSER before using the printed address. */
const BROWSER_GRACE_MS = 5_000;
const ADDRESS_LIMIT_MS = 30_000;

/** SIGTERM to a detached child's process group, SIGKILL a little later. */
export function stopGroup(child, graceMs = 3_000) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const kill = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {}
  };
  kill("SIGTERM");
  const timer = setTimeout(() => kill("SIGKILL"), graceMs);
  timer.unref?.();
  child.once("exit", () => clearTimeout(timer));
}

/** Only an address of Anthropic's own sign-in is ever passed on to be opened. */
export function signInAddress(text) {
  let url;
  try {
    url = new URL(String(text).trim());
  } catch {
    return "";
  }
  const ours = ["claude.ai", "claude.com", "anthropic.com"].some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  return url.protocol === "https:" && ours && !url.username && !url.port ? url.href : "";
}

/** Claude's "Couldn't log in: …" without any address in it. */
function failure(output) {
  const line = /Couldn't log in: ([^\r\n]{1,300})/.exec(output)?.[1];
  return line ? line.replace(/\S*:\/\/\S*/g, "").trim() : "Claude couldn't sign in";
}

/**
 * @param {object} deps
 * @param {string} deps.dir                  private folder for one attempt (the $BROWSER script and the address)
 * @param {() => string} deps.command        the `claude` to start ("" when there is none)
 * @param {() => object} deps.env
 * @param {() => boolean} [deps.pasteCode]  whether a pasted code may be handed to Claude (config `claudePasteCode`, off by default)
 * @param {() => Promise<boolean>} deps.signedIn  asks `claude` afterwards; false only when it says the login isn't there
 * @param {(event: "progress"|"end") => void} [deps.onChange]
 */
export function createClaudeSignIn({ dir, command, env, signedIn, pasteCode = () => false, onChange = () => {}, timeLimitMs = TIME_LIMIT_MS, graceMs = BROWSER_GRACE_MS, addressLimitMs = ADDRESS_LIMIT_MS, log = console } = {}) {
  let state = { state: "idle" };
  let attempt = null; // { child, outcome, done, timers }
  const pidFile = path.join(dir, "pid");

  const set = (next, event = "progress") => {
    state = next;
    onChange(event);
  };

  /** End `running` for `outcome` ("cancelled", "timed-out"); its exit handler does the rest. */
  function end(running, outcome) {
    running.outcome ??= outcome;
    stopGroup(running.child);
  }

  async function begin(running) {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const script = path.join(dir, "browser");
    const addressFile = path.join(dir, "address");
    await fs.writeFile(script, `#!/bin/sh\numask 077\nprintf '%s' "$1" > "$0.tmp" && mv "$0.tmp" "\${0%/*}/address"\n`, { mode: 0o700 });
    if (running.outcome) return finish(running, 1, "");

    const child = spawn(command(), ["auth", "login", "--claudeai"], {
      cwd: dir,
      env: launchEnv(env(), { ...NO_OTHER_SIGN_IN, BROWSER: script }),
      stdio: [running.pasteCode ? "pipe" : "ignore", "pipe", "pipe"],
      detached: true,
    });
    running.child = child;
    child.stdin?.on("error", () => {});
    let output = "";
    const read = (chunk) => {
      output = (output + chunk).slice(-16_384);
      // Claude asks again after a code that was cut off when copying.
      if (running.checking && /doesn't look like the full code/.test(output.slice(running.checking.from))) {
        running.checking = null;
        set({ ...running.waiting, codeError: "That isn't the whole code. Copy all of it, including the # in the middle." });
      }
    };
    child.stdout.setEncoding("utf8").on("data", read);
    child.stderr.setEncoding("utf8").on("data", read);
    child.once("error", () => finish(running, 1, ""));
    child.once("close", (code) => finish(running, code ?? 1, output));
    if (child.pid) await fs.writeFile(pidFile, String(child.pid), { mode: 0o600 }).catch(() => {});

    const startedAt = Date.now();
    running.timers.push(setTimeout(() => end(running, "timed-out"), timeLimitMs));
    running.timers.push(
      setInterval(async () => {
        if (running.waiting || running.outcome || attempt !== running) return;
        const waited = Date.now() - startedAt;
        let url = signInAddress(await fs.readFile(addressFile, "utf8").catch(() => ""));
        if (!url && waited > graceMs) url = signInAddress(/https:\/\/\S+(?=\s)/.exec(output)?.[0] ?? "");
        if (running.waiting || running.outcome || attempt !== running) return;
        if (url) {
          const codeUrl = running.pasteCode ? signInAddress(/https:\/\/\S+(?=\s)/.exec(output)?.[0] ?? "") : "";
          running.waiting = { state: "waiting", url, ...(codeUrl ? { codeUrl } : {}), expiresAt: new Date(startedAt + timeLimitMs).toISOString() };
          running.outputLength = () => output.length;
          set(running.waiting);
        }
        else if (waited > addressLimitMs) end(running, "no-address");
      }, 100),
    );
  }

  async function finish(running, code, output) {
    if (running.finished) return;
    running.finished = true;
    for (const timer of running.timers) clearInterval(timer);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    let next;
    if (running.outcome === "cancelled") next = { state: "cancelled" };
    else if (running.outcome === "timed-out") next = { state: "timed-out", error: "Nobody finished the sign-in in time. Start it again." };
    else if (running.outcome === "no-address") next = { state: "failed", error: "Claude didn't give an address to sign in at" };
    else if (code !== 0) next = { state: "failed", error: failure(output) };
    // Exit 0 is Claude's word for it; ask it again, as the agents will.
    else if (await signedIn().catch(() => false)) next = { state: "done" };
    else next = { state: "failed", error: "Claude finished, but isn't signed in" };
    log.log?.(`claude sign-in: ${next.state}`);
    if (attempt === running) attempt = null;
    set(next, "end");
    running.resolve();
  }

  return {
    status: () => ({ ...state }),

    async start() {
      if (attempt) throw new Error("A sign-in is already waiting. Cancel it first.");
      if (!command()) throw new Error("Claude isn't installed on this computer");
      let resolve;
      const done = new Promise((r) => (resolve = r));
      const running = { child: null, outcome: null, finished: false, pasteCode: pasteCode() === true, timers: [], done, resolve };
      attempt = running;
      set({ state: "starting" });
      log.log?.("claude sign-in: started");
      await begin(running).catch(async (error) => {
        stopGroup(running.child);
        await finish(running, 1, "");
        throw new Error(`Can't start Claude's sign-in (${error.code ?? "error"})`);
      });
      return { ...state };
    },

    /** Hand the code `codeUrl`'s page showed to the waiting `claude`, on its stdin. Never kept or logged. */
    async code(value) {
      if (!pasteCode()) throw new Error("Pasting a sign-in code is turned off on this computer");
      const running = attempt;
      if (!running?.pasteCode || !running.waiting || running.outcome) throw new Error("No sign-in is waiting for a code");
      if (running.checking) throw new Error("Claude is still checking the last code");
      const code = typeof value === "string" ? value.trim() : "";
      if (!/^[\x21-\x7e]{1,4096}$/.test(code)) throw new Error("A sign-in code is a single line without spaces");
      running.checking = { from: running.outputLength() };
      set({ state: "checking", expiresAt: running.waiting.expiresAt });
      running.child.stdin.write(`${code}\n`);
      return { ...state };
    },

    async cancel() {
      const running = attempt;
      if (!running) return { ...state };
      end(running, "cancelled");
      await running.done;
      return { ...state };
    },

    /** At start-up: a sign-in that outlived a killed buzz-host (systemd ends it with the service, launchd may not). */
    async sweep() {
      const pid = Number(await fs.readFile(pidFile, "utf8").catch(() => ""));
      if (Number.isInteger(pid) && pid > 1) {
        const line = await new Promise((resolve) => execFile("ps", ["-o", "command=", "-p", String(pid)], { timeout: 5_000 }, (_e, out) => resolve(String(out ?? ""))));
        if (/claude\S* auth login --claudeai\s*$/.test(line.trim())) {
          try {
            process.kill(-pid, "SIGTERM");
          } catch {}
        }
      }
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
