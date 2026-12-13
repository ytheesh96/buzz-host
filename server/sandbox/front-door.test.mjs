// The relay front door (install-relay-front-door.sh, front-door/): generated
// Caddy config, unit hardening, installer argument checks, and, when a caddy
// binary is available (CADDY=/path/to/caddy or caddy on PATH), the real
// routing and header stripping through Caddy with a stand-in certificate.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const here = path.dirname(new URL(import.meta.url).pathname);
const installer = path.join(here, "install-relay-front-door.sh");
const checker = path.join(here, "check-relay-front-door.sh");
const unitPath = path.join(here, "front-door", "buzz-relay-front-door.service");
const NAME = "relay.example.ts.net";

const run = (file, args, opts = {}) =>
  promisify(execFile)(file, args, opts).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (err) => ({ code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" }),
  );
const printConfig = (...args) => run("bash", [installer, "--print-config", ...args]);

// Caddyfile directives outside comments.
const directives = (caddyfile) =>
  caddyfile
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

test("front door config: loopback only, tailscaled certificate, relay only, Tailscale-*/Tailscale_* stripped", async () => {
  const { code, stdout } = await printConfig(NAME);
  assert.equal(code, 0);
  assert.doesNotMatch(stdout, /@[A-Z_]+@/, "every placeholder is filled");
  const lines = directives(stdout);
  // One site, the relay's name on the default port, bound to 127.0.0.1 only.
  assert.deepEqual(lines.filter((l) => /^https?:\/\//.test(l)), [`https://${NAME}:18449 {`]);
  assert.deepEqual(lines.filter((l) => l.startsWith("bind ")), ["bind 127.0.0.1"]);
  // No admin API, no :80 redirect listener, no HTTP/3 (UDP) listener.
  for (const want of ["admin off", "persist_config off", "auto_https disable_redirects", "protocols h1 h2"]) {
    assert.ok(lines.includes(want), want);
  }
  assert.ok(lines.includes("get_certificate tailscale"));
  assert.ok(lines.includes("storage file_system /var/lib/buzz-relay-front-door/caddy"));
  // Exactly one upstream: the relay. Nothing else is proxied.
  assert.deepEqual(lines.filter((l) => l.startsWith("reverse_proxy")), ["reverse_proxy 127.0.0.1:3000 {"]);
  assert.equal(lines.filter((l) => /^(file_server|php_fastcgi|redir|rewrite|import|handle_path)\b/.test(l)).length, 0);
  // buzz-host's paths answer 404 before the proxy.
  const matcher = lines.indexOf("@buzzHost path /pair /pair/* /_buzz-host /_buzz-host/*");
  const respond = lines.indexOf("respond @buzzHost 404");
  assert.ok(matcher >= 0 && respond > matcher && respond < lines.indexOf("reverse_proxy 127.0.0.1:3000 {"));
  // Incoming Tailscale-* and Tailscale_* headers are deleted, twice over; no header is ever added or set.
  for (const sep of ["-", "_"]) {
    assert.ok(lines.includes(`request_header -Tailscale${sep}*`), sep);
    assert.ok(lines.includes(`header_up -Tailscale${sep}*`), sep);
  }
  // The header check (for check-relay-front-door.sh) is answered by Caddy itself, before the proxy.
  const check = lines.indexOf("@headerCheck path /_relay-front-door/header-check");
  const checkRespond = lines.findIndex((l) => l.startsWith("respond @headerCheck "));
  assert.ok(check >= 0 && checkRespond > check && checkRespond < lines.indexOf("reverse_proxy 127.0.0.1:3000 {"));
  assert.equal(
    lines[checkRespond],
    'respond @headerCheck "forged identity headers left: [{http.request.header.Tailscale-User-Login}{http.request.header.Tailscale_User_Login}]" 200',
  );
  for (const l of lines.filter((l) => /^(request_header|header_up|header)\b/.test(l))) {
    assert.match(l, /^(request_header|header_up) -/, `only deletions: ${l}`);
  }
});

test("front door config: --port and --relay are normalised and filled in", async () => {
  let { code, stdout } = await printConfig("Relay.Example.TS.net", "--port", "09443", "--relay", "127.000.0.1:03000");
  assert.equal(code, 0);
  let lines = directives(stdout);
  assert.ok(lines.includes(`https://${NAME}:9443 {`), "name lowercased, port base 10");
  assert.ok(lines.includes("reverse_proxy 127.0.0.1:3000 {"));
  ({ code, stdout } = await printConfig(NAME, "--relay", "[::1]:7777"));
  assert.equal(code, 0);
  assert.ok(directives(stdout).includes("reverse_proxy [::1]:7777 {"));
});

test("install-relay-front-door.sh refuses bad arguments before touching the system", async () => {
  const bad = [
    [],
    ["--port", "8449"],
    ["relay.example.com"], // not a tailnet name: tailscaled can't certify it
    ["wss://relay.example.ts.net"],
    ["relay.example.ts.net:443"],
    ["*.example.ts.net"],
    ["-relay.example.ts.net"],
    ["relay..example.ts.net"],
    ["relay.example.ts.net;id"],
    ["relay.example.ts.net\nevil"],
    [NAME, "--port"],
    [NAME, "--port", "443"], // privileged
    [NAME, "--port", "0"],
    [NAME, "--port", "70000"],
    [NAME, "--port", "84x9"],
    [NAME, "--relay", "100.64.0.5:3000"], // tailnet (Serve) address
    [NAME, "--relay", "192.168.1.10:3000"],
    [NAME, "--relay", "0.0.0.0:3000"],
    [NAME, "--relay", "[::]:3000"],
    [NAME, "--relay", "[fd7a:115c:a1e0::1]:3000"],
    [NAME, "--relay", "localhost:3000"],
    [NAME, "--relay", "127.0.0.256:3000"],
    [NAME, "--relay", "127.0.0.1:0"],
    [NAME, "--relay", "127.0.0.1:3000/path"],
    [NAME, "--port", "9443", "--relay", "127.0.0.1:9443"], // same as the front door's port
    [NAME, "--extra"],
  ];
  for (const args of bad) {
    const { code, stdout } = await printConfig(...args);
    assert.notEqual(code, 0, JSON.stringify(args));
    assert.equal(stdout, "", JSON.stringify(args));
  }
  // --remove takes no other arguments. Install and --remove need root.
  assert.notEqual((await run("bash", [installer, "--remove", "x"])).code, 0);
  if (process.getuid?.() !== 0) {
    const install = await run("bash", [installer, NAME]);
    assert.notEqual(install.code, 0);
    assert.match(install.stderr, /run with sudo/);
    assert.match((await run("bash", [installer, "--remove"])).stderr, /run with sudo/);
  }
});

test("installer: only one TS_PERMIT_CERT_UID holder, the port must be free, tailscaled restarts last", async () => {
  const script = await fs.readFile(installer, "utf8");
  assert.match(script, /unit=buzz-relay-front-door\.service/);
  assert.match(script, /user=buzz-relay-front-door/);
  assert.match(script, /Environment=TS_PERMIT_CERT_UID=\$user/);
  assert.match(script, /won't replace it/);
  assert.match(script, /ss -Hltn "\( sport = :\$port \)"/);
  assert.match(script, /"CertDomains"/);
  assert.match(script, /caddy_bin" validate --adapter caddyfile/);
  // The tailscaled restart is the last system change, and doesn't wait.
  const restart = script.indexOf("systemctl restart --no-block tailscaled.service");
  assert.ok(restart > script.indexOf('systemctl restart "$unit"'));
  assert.equal(script.slice(restart).match(/systemctl (restart|enable|disable|stop)|install -|useradd|userdel|rm -/g).length, 1);
  // Nothing touches Tailscale Serve/Funnel, the firewall or the forwarder.
  assert.doesNotMatch(script, /tailscale (serve|funnel)/);
  for (const line of script.split("\n").filter((l) => /\bnft\b|install-relay-forwarder\.sh|install-firewall\.sh/.test(l))) {
    assert.match(line, /^\s*(#|echo )/, `only mentioned, never run: ${line}`);
  }
});

test("installer re-runs: finds its own port in the installed config, restarts Caddy only on a change", async () => {
  const script = await fs.readFile(installer, "utf8");
  const line = script.split("\n").find((l) => l.trim().startsWith("own_port="));
  assert.ok(line);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "front-door-port-"));
  try {
    for (const relay of ["127.0.0.1:3000", "[::1]:7777"]) {
      const { stdout } = await printConfig(NAME, "--port", "9443", "--relay", relay);
      await fs.writeFile(path.join(tmp, "Caddyfile"), stdout);
      const { stdout: got } = await run("bash", ["-c", `set -euo pipefail; conf_dir=${tmp}\n${line}\necho "$own_port"`]);
      assert.equal(got.trim(), "9443", relay);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
  // A re-run with nothing changed doesn't restart Caddy (that would drop every agent connection).
  assert.match(script, /if \(\( restart \)\) \|\| ! systemctl is-active --quiet "\$unit"; then\n\s+systemctl restart "\$unit"/);
  // The current TS_PERMIT_CERT_UID is also read from the running tailscaled.
  assert.match(script, /\{ tr '\\0' '\\n' < "\/proc\/\$ts_pid\/environ"; \} 2>\/dev\/null \| grep '\^TS_PERMIT_CERT_UID='/);
  // No unquoted $(...) is word-split into a loop any more.
  assert.doesNotMatch(script, /\bfor \w+ in \$\(/);
});

test("installer: an existing TS_PERMIT_CERT_UID holder is refused with the exact way to clear it", async (t) => {
  const script = await fs.readFile(installer, "utf8");
  const start = script.indexOf("# TS_PERMIT_CERT_UID holds one user.");
  const end = script.indexOf("# The port must be free");
  assert.ok(start > 0 && end > start);
  const block = script.slice(start, end);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "front-door-permit-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  // A stand-in systemctl: tailscaled's MainPID, Environment= and unit files come from the test.
  await fs.writeFile(
    path.join(tmp, "systemctl"),
    `#!/bin/bash
case "$*" in
  "show tailscaled.service -p MainPID --value") echo "$STUB_PID" ;;
  "show tailscaled.service -p Environment --value") echo "$STUB_ENV" ;;
  "show tailscaled.service -p FragmentPath -p DropInPaths --value") printf '%s\\n%s\\n' "$STUB_FRAGMENT" "$STUB_DROPINS" ;;
  *) echo "unexpected systemctl $*" >&2; exit 9 ;;
esac
`,
    { mode: 0o755 },
  );
  const fragment = path.join(tmp, "tailscaled.service");
  const dropin = path.join(tmp, "override.conf");
  const defaults = path.join(tmp, "default-tailscaled");
  await fs.writeFile(fragment, "[Service]\nExecStart=/usr/bin/tailscaled\n");
  await fs.writeFile(defaults, "PORT=41641\nFLAGS=\n");
  const detect = (env) =>
    run("bash", ["-c", `set -euo pipefail\nuser=buzz-relay-front-door\nts_default=${defaults}\n${block}\necho clear`], {
      env: { ...process.env, PATH: `${tmp}:${process.env.PATH}`, STUB_PID: "0", STUB_ENV: "", STUB_FRAGMENT: fragment, STUB_DROPINS: "", ...env },
    });

  // Nothing set: carries on, and a missing /proc entry (MainPID 0) prints nothing.
  let r = await detect({});
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "clear\n");
  assert.equal(r.stderr, "");
  // Already this front door's user: carries on.
  r = await detect({ STUB_ENV: "FOO=1 TS_PERMIT_CERT_UID=buzz-relay-front-door" });
  assert.equal(r.code, 0, r.stderr);

  // Set to caddy in a drop-in (the older README's setup): refused, naming the file and the commands.
  await fs.writeFile(dropin, "[Service]\nEnvironment=TS_PERMIT_CERT_UID=caddy\n");
  r = await detect({ STUB_ENV: "FOO=1 TS_PERMIT_CERT_UID=caddy", STUB_DROPINS: dropin });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /already lets 'caddy' fetch certificates \(TS_PERMIT_CERT_UID=caddy\)/);
  assert.match(r.stderr, /won't replace it\. Nothing was changed\./);
  assert.ok(r.stderr.includes(`It is set in: ${dropin}\n`), r.stderr);
  assert.match(r.stderr, /delete the TS_PERMIT_CERT_UID line there/);
  assert.match(r.stderr, /^  sudo systemctl daemon-reload && sudo systemctl restart tailscaled$/m);
  assert.match(r.stderr, /run this installer again/);
  assert.match(r.stderr, /If something still needs 'caddy', leave it/);

  // Set (quoted) in /etc/default/tailscaled: that file is named.
  await fs.writeFile(defaults, 'PORT=41641\nTS_PERMIT_CERT_UID="caddy"\n');
  r = await detect({});
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes(`It is set in: ${defaults}\n`), r.stderr);
  await fs.writeFile(defaults, "PORT=41641\n");

  // Only the running tailscaled still has it (its config was already cleaned up): just restart it.
  const child = spawn("sleep", ["30"], { env: { ...process.env, TS_PERMIT_CERT_UID: "caddy" }, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve) => child.once("spawn", resolve));
  r = await detect({ STUB_PID: String(child.pid) });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /already lets 'caddy'/);
  assert.match(r.stderr, /only the running tailscaled still has it/);
  assert.doesNotMatch(r.stderr, /It is set in/);
  assert.match(r.stderr, /sudo systemctl daemon-reload && sudo systemctl restart tailscaled/);
});

test("front door unit: its own user, no capabilities, loopback-only networking, hardened", async () => {
  const unit = await fs.readFile(unitPath, "utf8");
  const has = (line) => assert.ok(unit.split("\n").includes(line), line);
  has("User=buzz-relay-front-door");
  has("Group=buzz-relay-front-door");
  has("ExecStart=/usr/bin/caddy run --adapter caddyfile --config /etc/buzz-relay-front-door/Caddyfile");
  has("StateDirectory=buzz-relay-front-door");
  has("CapabilityBoundingSet=");
  has("AmbientCapabilities=");
  has("NoNewPrivileges=yes");
  has("ProtectSystem=strict");
  has("ProtectHome=yes");
  has("PrivateTmp=yes");
  has("PrivateDevices=yes");
  has("RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX");
  has("SystemCallFilter=@system-service");
  has("MemoryDenyWriteExecute=yes");
  has("IPAddressDeny=any");
  has("IPAddressAllow=localhost");
  assert.doesNotMatch(unit, /DynamicUser|CAP_NET_BIND_SERVICE|ReadWritePaths|^User=root/m);
  // Separate from buzz-host's own units: not referenced by them.
  const serverDir = path.join(here, "..");
  for (const f of ["buzz-host.service", "buzz-host-update.service", "buzz-host-deploy.service", "auto-deploy.sh", "deploy.sh"]) {
    const text = await fs.readFile(path.join(serverDir, f), "utf8").catch(() => fs.readFile(path.join(serverDir, "..", f), "utf8").catch(() => ""));
    assert.doesNotMatch(text, /relay-front-door/, f);
  }
  const verify = await run("systemd-analyze", ["verify", "--man=no", unitPath]).catch(() => null);
  if (verify && !/not found|No such file/i.test(verify.stderr)) {
    // Only complaints about the missing caddy binary or user are acceptable here.
    const other = verify.stderr.split("\n").filter((l) => l.trim() && !/caddy|buzz-relay-front-door|Command .* is not executable|not found|Failed to resolve/i.test(l));
    assert.deepEqual(other, [], verify.stderr);
  }
});

test("check-relay-front-door.sh refuses bad arguments", async () => {
  for (const args of [[], ["--port", "1"], [NAME, "--port"], [NAME, "--port", "x"], ["wss://" + NAME], [NAME, "--bogus"]]) {
    assert.notEqual((await run("bash", [checker, ...args])).code, 0, JSON.stringify(args));
  }
});

// Like the multi-tenant relay: the community is picked by the Host header, so
// "<name>:<port>" finds nothing. Agents send the bare name; so must the check.
function multiTenantMiss(req, res) {
  if (req.headers.host === NAME) return false;
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("relay: no community is configured for this host");
  return true;
}

async function findCaddy() {
  for (const cand of [process.env.CADDY, "caddy"].filter(Boolean)) {
    const r = await run(cand, ["version"]);
    if (r.code === 0) return cand;
  }
  return null;
}

const freePort = () =>
  new Promise((resolve) => {
    const s = http.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// Runs the generated config in Caddy with a stand-in CA and certificate for the
// relay name (no tailscaled here), waits for it to answer, and returns its
// temp dir (ca.crt is the CA to trust) and a GET helper.
async function standInCaddy(t, caddy, config, port) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "front-door-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const openssl = (args) => promisify(execFile)("openssl", args, { cwd: tmp });
  await openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
    "-subj", "/CN=stand-in CA", "-keyout", "ca.key", "-out", "ca.crt"]);
  await openssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", `/CN=${NAME}`,
    "-keyout", "relay.key", "-out", "relay.csr"]);
  await fs.writeFile(path.join(tmp, "ext"), `subjectAltName=DNS:${NAME}\n`);
  await openssl(["x509", "-req", "-in", "relay.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1",
    "-extfile", "ext", "-out", "relay.crt"]);
  // Swap only the certificate source and the storage dir. auto_https off: this
  // Caddy never manages certificates, so it can't try ACME from a test run.
  const swapped = config
    .replace(/tls \{[^}]*get_certificate tailscale\s*\}/, `tls ${tmp}/relay.crt ${tmp}/relay.key`)
    .replace("auto_https disable_redirects", "auto_https off")
    .replace("storage file_system /var/lib/buzz-relay-front-door/caddy", `storage file_system ${tmp}/caddy`);
  assert.doesNotMatch(swapped, /get_certificate|auto_https disable_redirects|\/var\/lib/);
  const caddyfile = path.join(tmp, "Caddyfile");
  await fs.writeFile(caddyfile, swapped);
  const proc = spawn(caddy, ["run", "--adapter", "caddyfile", "--config", caddyfile], {
    env: { ...process.env, HOME: tmp, XDG_DATA_HOME: tmp, XDG_CONFIG_HOME: tmp },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  proc.stderr.on("data", (d) => (log += d));
  t.after(() => proc.kill("SIGKILL"));

  const get = (p, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = https.request(
        // A bare Host, as agent traffic through the forwarder sends it (port 443 on the agent's side).
        { host: "127.0.0.1", port, path: p, servername: NAME, headers: { host: NAME, ...headers }, rejectUnauthorized: false },
        (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  // Wait for Caddy to listen and serve its stand-in certificate.
  let first;
  for (let i = 0; i < 100 && !first; i++) {
    first = await get("/").catch(() => null);
    if (!first) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(first, `caddy did not come up:\n${log}`);
  return { tmp, get };
}


test("through Caddy: relay paths reach the relay with Tailscale-*/Tailscale_* removed; buzz-host paths are 404", async (t) => {
  const caddy = await findCaddy();
  if (!caddy) {
    t.skip("no caddy binary (set CADDY=/path/to/caddy to run this)");
    return;
  }
  // A stand-in relay that records what reaches it.
  const seen = [];
  const relay = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (multiTenantMiss(req, res)) return;
    if (req.headers.accept === "application/nostr+json") {
      res.writeHead(200, { "content-type": "application/nostr+json" });
      res.end('{"name":"stand-in relay"}');
    } else res.end("relay");
  });
  await new Promise((r) => relay.listen(0, "127.0.0.1", r));
  t.after(() => relay.close());
  const relayPort = relay.address().port;
  const port = await freePort();

  const { stdout } = await printConfig(NAME, "--port", String(port), "--relay", `127.0.0.1:${relayPort}`);
  const { tmp, get } = await standInCaddy(t, caddy, stdout, port);

  seen.length = 0;
  const forged = {
    "Tailscale-User-Login": "owner@example.com",
    "Tailscale-User-Name": "Owner",
    "Tailscale-User-Profile-Pic": "https://example.com/p.png",
    "Tailscale-Headers-Info": "x",
    "tailscale-app-capabilities": "{}",
    Tailscale_User_Login: "owner@example.com",
    tailscale_user_name: "Owner",
  };
  const nip11 = await get("/", { accept: "application/nostr+json", ...forged });
  assert.equal(nip11.status, 200);
  assert.equal(nip11.body, '{"name":"stand-in relay"}');
  assert.equal(seen.length, 1);
  for (const h of Object.keys(seen[0].headers)) assert.doesNotMatch(h, /^tailscale[-_]/i, `${h} reached the relay`);
  assert.equal(seen[0].headers.host, NAME, "the relay sees the bare relay name as Host");

  // Names that only look like the blocked prefixes still reach the relay.
  for (const p of ["/pairing", "/_buzz-hostx", "/x/pair", "/.well-known/nostr.json"]) {
    assert.equal((await get(p)).status, 200, p);
  }
  seen.length = 0;
  for (const p of ["/pair", "/pair/", "/pair/abc", "/_buzz-host", "/_buzz-host/", "/_buzz-host/ws", "/PAIR", "/_Buzz-Host/x"]) {
    assert.equal((await get(p)).status, 404, p);
  }
  assert.equal(seen.length, 0, `buzz-host paths reached the relay: ${JSON.stringify(seen.map((s) => s.url))}`);

  // The header check answers itself, after the deletions, and never reaches the relay.
  seen.length = 0;
  const headerCheck = await get("/_relay-front-door/header-check", forged);
  assert.equal(headerCheck.status, 200);
  assert.equal(headerCheck.body, "forged identity headers left: []");
  assert.equal(seen.length, 0, "the header check reached the relay");

  // The one-shot check passes against it, given the stand-in CA.
  const ca = path.join(tmp, "ca.crt");
  const check = await run("bash", [checker, NAME, "--port", String(port)], { env: { ...process.env, CURL_CA_BUNDLE: ca } });
  assert.equal(check.code, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /front door check passed/);
  // ...and fails without it (the certificate is not trusted).
  const untrusted = await run("bash", [checker, NAME, "--port", String(port)], { env: { ...process.env, CURL_CA_BUNDLE: path.join(tmp, "none.pem") } });
  assert.notEqual(untrusted.code, 0);
});

test("through Caddy: the check script notices forged headers that are not deleted", async (t) => {
  const caddy = await findCaddy();
  if (!caddy) {
    t.skip("no caddy binary (set CADDY=/path/to/caddy to run this)");
    return;
  }
  // The same front door with the request_header deletions taken out: the check
  // must fail, so a pass above means the headers really were deleted.
  const relay = http.createServer((req, res) => {
    if (multiTenantMiss(req, res)) return;
    if (req.headers.accept === "application/nostr+json") {
      res.writeHead(200, { "content-type": "application/nostr+json" });
      res.end('{"name":"stand-in relay"}');
    } else res.end("relay");
  });
  await new Promise((r) => relay.listen(0, "127.0.0.1", r));
  t.after(() => relay.close());
  const port = await freePort();
  const { stdout } = await printConfig(NAME, "--port", String(port), "--relay", `127.0.0.1:${relay.address().port}`);
  const { tmp } = await standInCaddy(t, caddy, stdout.replace(/^\s*request_header -Tailscale[-_]\*\n/gm, ""), port);
  const check = await run("bash", [checker, NAME, "--port", String(port)], { env: { ...process.env, CURL_CA_BUNDLE: path.join(tmp, "ca.crt") } });
  assert.notEqual(check.code, 0, check.stdout);
  // (Caddy 2.11.5 and later also drop every header with an underscore before
  // any handler runs, so only the dash spelling may come back here.)
  assert.match(check.stdout, /FAIL  forged identity headers get through: forged identity headers left: \[(forged@example\.com){1,2}\]/);
  // Everything else still passes; only the header check fails.
  assert.equal(check.stdout.split("\n").filter((l) => l.startsWith("FAIL")).length, 1, check.stdout);
});

test("installer without --port: keeps the installed port on a re-run while it is running or free, else the first free one from 18449", async (t) => {
  const script = await fs.readFile(installer, "utf8");
  const start = script.indexOf("# The port must be free on any address");
  const end = script.indexOf('listeners="$(ss -Hltn "( sport = :$port )"');
  assert.ok(start > 0 && end > start);
  const block = script.slice(start, end);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "front-door-autoport-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  // Stand-ins: ss lists a listener for each port in $BUSY; the unit is active if $ACTIVE.
  await fs.writeFile(
    path.join(tmp, "ss"),
    `#!/bin/bash\np="\${@: -1}"; p="\${p#*:}"; p="\${p% )}"\nfor b in $BUSY; do [[ "$b" == "$p" ]] && echo "LISTEN 0 4096 100.64.0.5:$p 0.0.0.0:*"; done; exit 0\n`,
    { mode: 0o755 },
  );
  await fs.writeFile(path.join(tmp, "systemctl"), `#!/bin/bash\n[[ -n "$ACTIVE" ]]\n`, { mode: 0o755 });
  const confDir = path.join(tmp, "conf");
  await fs.mkdir(confDir);
  const pick = (env, { portArg = "", relayPort = 3000 } = {}) =>
    run(
      "bash",
      [
        "-c",
        `set -euo pipefail\nhere=/opt/buzz-host/server/sandbox\nunit=buzz-relay-front-door.service\nconf_dir=${confDir}\ndefault_port=18449\nrelay_port=${relayPort}\n` +
          `port="${portArg}" port_auto=${portArg ? 0 : 1}\n${block}\necho "port=$port"`,
      ],
      { env: { ...process.env, PATH: `${tmp}:${process.env.PATH}`, BUSY: "", ACTIVE: "", ...env } },
    );
  let r = await pick({});
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /using port 18449 for the front door/);
  assert.match(r.stdout, /^port=18449$/m);
  // Taken on any address (here the tailnet IP), or the relay's own port: skipped.
  r = await pick({ BUSY: "18449 18450" });
  assert.match(r.stdout, /^port=18451$/m);
  r = await pick({}, { relayPort: 18449 });
  assert.match(r.stdout, /^port=18450$/m);
  r = await pick({ BUSY: Array.from({ length: 20 }, (_, i) => 18449 + i).join(" ") });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /ports 18449-18468 are all in use; pick one with --port/);
  // A running front door keeps its port (the forwarder points at it), even if it's outside the range.
  const { stdout: cfg } = await printConfig(NAME, "--port", "8450");
  await fs.writeFile(path.join(confDir, "Caddyfile"), cfg);
  r = await pick({ ACTIVE: "1", BUSY: "8450" });
  assert.match(r.stdout, /^port=8450$/m);
  assert.equal(r.stderr, "");
  // Installed but failed (not running) with its port free: still keeps it, silently.
  r = await pick({});
  assert.match(r.stdout, /^port=8450$/m);
  assert.equal(r.stderr, "");
  // Installed, not running, and something else took its port: a fresh pick, with
  // the exact forwarder re-run to point it at the new port.
  const moved = /warning: the front door moves from port 8450 to (\d+)\. The sandbox relay forwarder still points at 127\.0\.0\.1:8450[^\n]*\n  sudo \/opt\/buzz-host\/server\/sandbox\/install-relay-forwarder\.sh 127\.0\.0\.1:\1\n/;
  r = await pick({ BUSY: "8450" });
  assert.match(r.stdout, /^port=18449$/m);
  assert.match(r.stderr, moved);
  // An explicit --port is left alone here (the free check after this block decides),
  // but moving off the installed port gets the same reminder.
  r = await pick({}, { portArg: "9443" });
  assert.equal(r.stdout, "port=9443\n");
  assert.match(r.stderr, moved);
  r = await pick({}, { portArg: "8450" });
  assert.equal(r.stdout, "port=8450\n");
  assert.equal(r.stderr, "");
  // Without an installed front door there is nothing to move.
  await fs.rm(path.join(confDir, "Caddyfile"));
  r = await pick({}, { portArg: "9443" });
  assert.equal(r.stderr, "");
});

test("installer: warns before the tailscaled restart that an SSH session over Tailscale drops", async () => {
  const script = await fs.readFile(installer, "utf8");
  const warn = script.indexOf("an SSH session over Tailscale drops with it");
  assert.ok(warn > 0 && warn < script.indexOf("systemctl restart --no-block tailscaled.service"));
});
