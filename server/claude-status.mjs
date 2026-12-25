// What this computer's Claude is: installed, its version, and how it is signed
// in, as `claude` itself reports it (`claude auth status`). The answer is
// built field by field: no token, key, email or organisation gets through.
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { claudeCredentials, claudeKeyStatus } from "./runner/claude-key.mjs";
import { launchEnv } from "./runner/drivers/claude/spawn.mjs";

const CACHE_MS = 5_000;
/** What signs `claude` in from the environment, or sends it to a cloud provider: taken out to ask for the login alone. */
export const NO_OTHER_SIGN_IN = Object.freeze(
  Object.fromEntries(
    [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      ...["BEDROCK", "VERTEX", "FOUNDRY", "MANTLE", "GATEWAY", "ANTHROPIC_AWS", "ANTHROPIC_GOOGLE_CLOUD"].map((name) => `CLAUDE_CODE_USE_${name}`),
    ].map((name) => [name, null]),
  ),
);
/** Leaves out the owner's own settings files, which can do the same (`apiKeyHelper`, `env`). */
const NO_SETTINGS = ["--setting-sources", ""];

/** stdout of a command that may exit non-zero (`auth status` exits 1 when signed out). */
function output(command, args, { env, timeoutMs = 15_000 }) {
  return new Promise((resolve) => {
    try {
      const child = execFile(command, args, { env, timeout: timeoutMs, maxBuffer: 1 << 20 }, (_error, stdout) => resolve(String(stdout ?? "")));
      child.stdin?.end();
    } catch {
      resolve("");
    }
  });
}

function parseStatus(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && typeof value.loggedIn === "boolean" ? value : null;
  } catch {
    return null;
  }
}

const word = (value) => (typeof value === "string" && /^[a-z0-9_-]{1,40}$/i.test(value) ? value : undefined);

/**
 * `auth status` JSON → `{ signedIn, method, source?, provider? }`:
 *   subscription        the login of `claude auth login`
 *   api-key             source: "buzz" (claude.key.set) | "environment" | "claude-settings"
 *   setup-token         `buzz-host claude-token set`, or CLAUDE_CODE_OAUTH_TOKEN
 *   other               provider: "bedrock" | "vertex" | "foundry" | …, or something newer than this list
 */
export function describeSignIn(status, { keyStored = false } = {}) {
  if (!status) return { signedIn: null, method: null };
  if (!status.loggedIn) return { signedIn: false, method: null };
  switch (status.authMethod) {
    case "claude.ai":
      return { signedIn: true, method: "subscription" };
    case "api_key":
      return { signedIn: true, method: "api-key", source: "environment" };
    case "api_key_helper":
      return { signedIn: true, method: "api-key", source: keyStored ? "buzz" : "claude-settings" };
    case "oauth_token":
      return { signedIn: true, method: "setup-token" };
    default: {
      const provider = status.authMethod === "third_party" ? word(status.apiProvider) : undefined;
      return { signedIn: true, method: "other", ...(provider ? { provider } : {}) };
    }
  }
}

/**
 * @param {object} deps
 * @param {() => string} deps.command   the `claude` the agents would start ("" when there is none)
 * @param {() => object} deps.env       the env they would start it with
 */
export function createClaudeStatus({ command, env, now = Date.now, cacheMs = CACHE_MS, run = output } = {}) {
  let version = { key: "", value: "" };
  let signIn = null; // { at, promise }

  /** `{ installed, version?, broken? }`; `broken`: there is a file, but it doesn't run. */
  async function installed() {
    const file = command();
    const info = file ? await stat(file).catch(() => null) : null;
    if (!info) return { installed: false };
    const key = `${file}:${info.ino}:${info.size}:${info.mtimeMs}`;
    if (version.key !== key) {
      const text = await run(file, ["--version"], { env: launchEnv(env()) });
      const value = /^\d+\.\d+\.\d+\S*/.exec(text.trim())?.[0] ?? "";
      if (!value) return { installed: false, broken: true };
      version = { key, value };
    }
    return { installed: true, version: version.value };
  }

  async function readSignIn() {
    const file = command();
    const base = env();
    const key = await claudeKeyStatus({ env: base });
    const nothing = { signedIn: null, method: null, subscription: null, key };
    if (!file) return nothing;
    const ask = async (extraEnv, args = []) => parseStatus(await run(file, [...args, "auth", "status"], { env: launchEnv(base, extraEnv) }));
    const handed = await claudeCredentials(base);
    const used = await ask(handed.env, handed.args);
    if (!used) return nothing;
    // Two facts: what Claude uses, and whether the subscription login is there. When something else wins,
    // Claude doesn't mention the login, so ask again without all that. Null: it still says something else.
    const login = used.authMethod === "claude.ai" ? used : await ask(NO_OTHER_SIGN_IN, NO_SETTINGS);
    const subscription = !login ? null : login.authMethod === "claude.ai" || login.storedClaudeAiLogin === true ? true : login.loggedIn ? null : false;
    const plan = subscription ? word(login.subscriptionType) : undefined;
    return { ...describeSignIn(used, { keyStored: key.set }), subscription, ...(plan ? { plan } : {}), key };
  }

  return {
    installed,
    /** Cached for a few seconds: each answer starts `claude` once or twice. */
    signIn({ refresh = false } = {}) {
      if (refresh || !signIn || now() - signIn.at > cacheMs) signIn = { at: now(), promise: readSignIn() };
      return signIn.promise;
    },
    /** Something here changed it. */
    changed() {
      signIn = null;
    },
  };
}
