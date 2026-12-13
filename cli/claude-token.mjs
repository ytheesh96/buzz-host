// `buzz-host claude-token set|clear|status`: store the long-lived token from
// `claude setup-token` for every Claude agent on this host (host agents get it
// as CLAUDE_CODE_OAUTH_TOKEN; sandboxed agents through the credential proxy).
// The token is read from stdin, never argv (argv shows up in `ps` and shell
// history), and is never printed back.

import { parseArgs, printJson, UsageError } from "./host.mjs";
import {
  claudeTokenStatus,
  clearClaudeToken,
  looksLikeSetupToken,
  normalizeClaudeToken,
  writeClaudeToken,
} from "../server/runner/claude-token.mjs";

export const CLAUDE_TOKEN_USAGE = `Usage: buzz-host claude-token <set|clear|status> [--json]

Long-lived Claude sign-in for this host's Claude agents. The interactive
\`claude auth login\` expires; when it does every Claude agent fails with
"Failed to authenticate". \`claude setup-token\` prints a token that lasts
about a year instead.

Commands:
  set      Store a token read from stdin (paste it, or pipe it in):
             claude setup-token            # sign in, copy the sk-ant-oat… token
             buzz-host claude-token set    # paste it, then Enter
  clear    Remove the stored token (agents fall back to \`claude auth login\`)
  status   Whether a token is stored, where, and when (never the token)

The token is kept in ~/.config/buzz-host/claude-oauth-token (mode 0600).
Each new \`claude\` process buzz-host starts reads it, and the sandbox
credential proxy reads it per request, so no restart is needed for new
sessions; run \`buzz-host restart --agents\` to switch sessions already
running. A CLAUDE_CODE_OAUTH_TOKEN already in an agent's environment wins.`;

/** All of stdin (piped), or one line typed/pasted at a terminal without echo. */
export async function readSecretFromStdin({ stdin = process.stdin, stderr = process.stderr, prompt = "Paste the token from `claude setup-token`, then press Enter: " } = {}) {
  if (!stdin.isTTY) {
    let text = "";
    for await (const chunk of stdin) text += chunk;
    return text;
  }
  stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let text = "";
    const done = (error) => {
      stdin.setRawMode?.(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      stderr.write("\n");
      if (error) reject(error);
      else resolve(text);
    };
    const onData = (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new UsageError("cancelled"));
        if (ch === "\u007f" || ch === "\b") text = text.slice(0, -1);
        else text += ch;
      }
    };
    stdin.setRawMode?.(true);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.resume();
  });
}

export async function runClaudeToken(argv, host, io) {
  const { opts, positional } = parseArgs(argv, { flags: ["json"] });
  const [command, ...rest] = positional;
  if (opts.help || !command) {
    io.out(CLAUDE_TOKEN_USAGE);
    return command || opts.help ? 0 : 2;
  }
  if (rest.length) throw new UsageError(`unexpected argument "${rest[0]}" (the token is read from stdin, not argv)`);
  const env = { ...host.env, HOME: host.home };
  const fs = host.fs;

  if (command === "status") {
    const status = await claudeTokenStatus({ env, fs });
    if (opts.json) printJson(io, status);
    else if (status.set) io.out(`claude token: set (stored ${status.storedAt}, ${status.file}, mode ${status.mode})`);
    else if (status.invalid) io.out(`claude token: ${status.file} exists but holds no usable token; run \`buzz-host claude-token set\` again`);
    else io.out("claude token: not set (Claude agents use `claude auth login`)");
    return 0;
  }

  if (command === "clear") {
    const removed = await clearClaudeToken({ env, fs });
    if (opts.json) printJson(io, { cleared: removed });
    else io.out(removed ? "claude token: cleared. New Claude sessions use `claude auth login` again." : "claude token: none was stored");
    return 0;
  }

  if (command === "set") {
    const raw = await (io.readSecret ?? readSecretFromStdin)();
    let token;
    try {
      token = normalizeClaudeToken(raw);
    } catch (error) {
      throw new UsageError(`${error.message}; paste the token \`claude setup-token\` printed`);
    }
    const file = await writeClaudeToken(token, { env, fs });
    const shapeOk = looksLikeSetupToken(token);
    if (opts.json) printJson(io, { set: true, file, setupTokenShape: shapeOk });
    else {
      if (!shapeOk) io.err("warning: this doesn't look like a `claude setup-token` token (sk-ant-oat…); stored anyway");
      io.out(`claude token: stored in ${file} (mode 0600). New Claude sessions use it; \`buzz-host restart --agents\` switches running ones.`);
    }
    return 0;
  }

  throw new UsageError(`unknown claude-token command "${command}" (expected set, clear or status)`);
}
