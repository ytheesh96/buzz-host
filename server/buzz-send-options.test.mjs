// `buzz messages send --option`: agent-bin/buzz hands it to
// agent-bin/buzz-send-options.mjs, which publishes the message with the Buzz
// app's tap-to-choose option tags.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  UsageError,
  draftFallback,
  draftTags,
  namedMembers,
  optionTags,
  parseSendArgs,
  threadTags,
} from "./agent-bin/buzz-send-options.mjs";

const HOST_WRAPPER = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent-bin", "buzz");
const A = "a".repeat(64);
const B = "b".repeat(64);
const ROOT = "c".repeat(64);
const REPLY = "d".repeat(64);

test("reads the send flags agents use with options", () => {
  const args = parseSendArgs([
    "--channel", "chan",
    "--content=-",
    "--option", "ship=Ship it",
    "--option=hold=Hold = wait",
    "--option-style", "ship=primary",
    "--mention", A,
    "--reply-to", REPLY.toUpperCase(),
  ]);
  assert.equal(args.channel, "chan");
  assert.equal(args.content, "-");
  assert.equal(args.replyTo, REPLY);
  assert.deepEqual(args.mentions, [A]);
  assert.deepEqual(args.options, [
    { id: "ship", label: "Ship it" },
    { id: "hold", label: "Hold = wait" },
  ]);
  assert.deepEqual(optionTags(args.options, args.styles), [
    ["option", "ship", "Ship it"],
    ["option-style", "ship", "primary"],
    ["option", "hold", "Hold = wait"],
  ]);
});

test("refuses flags it can't honor rather than dropping them", () => {
  assert.throws(
    () => parseSendArgs(["--channel", "c", "--content", "x", "--option", "a=A", "--file", "f.png"]),
    (error) => error instanceof UsageError && /--file can't be combined/.test(error.message),
  );
  assert.throws(() => parseSendArgs(["--content", "x", "--option", "a=A"]), /--channel is required/);
  assert.throws(() => parseSendArgs(["--channel", "c", "--content", "x", "--option", "=A"]), /<id>=<label>/);
});

test("refuses option sets the app would not show", () => {
  const five = ["a", "b", "c", "d", "e"].map((id) => ({ id, label: id }));
  assert.throws(() => optionTags(five), /at most 4/);
  assert.throws(() => optionTags([{ id: "has space", label: "x" }]), /option id/);
  assert.throws(() => optionTags([{ id: "a", label: "x" }, { id: "a", label: "y" }]), /repeated/);
  assert.throws(() => optionTags([{ id: "a", label: "x".repeat(41) }]), /1-40 characters/);
  assert.throws(() => optionTags([{ id: "a", label: "x" }], new Map([["a", "loud"]])), /primary or danger/);
  assert.throws(() => optionTags([{ id: "a", label: "x" }], new Map([["b", "primary"]])), /names no option/);
});

test("a draft: its fields' tags, and the quote older clients show, as the Buzz app reads them", () => {
  const args = parseSendArgs([
    "--channel", "c", "--content", "Here's a reply:",
    "--draft-field", "subject=Re: Friday lunch",
    "--draft-file=body=/tmp/reply.txt",
    "--option", "send=Send",
  ]);
  assert.deepEqual(args.draft, [
    { name: "subject", text: "Re: Friday lunch" },
    { name: "body", path: "/tmp/reply.txt" },
  ]);
  const tags = draftTags([
    { name: "subject", text: "Re: Friday lunch" },
    { name: "body", text: "Hi Sam,\r\n\r\nFriday works.\r\n\r\nThanks\n\n" },
  ]);
  assert.deepEqual(tags, [
    ["draft", "subject", "Re: Friday lunch"],
    ["draft", "body", "Hi Sam,\n\nFriday works.\n\nThanks"],
  ]);
  // The app's draftFallback test pins this same text; both must change together.
  assert.equal(
    draftFallback(tags),
    "\n\n> **subject:** Re: Friday lunch\n>\n> Hi Sam,\n>\n> Friday works.\n>\n> Thanks",
  );
  assert.throws(() => draftTags([{ name: "has space", text: "x" }]), /draft field/);
  assert.throws(() => draftTags([{ name: "a", text: "x" }, { name: "a", text: "y" }]), /repeated/);
  assert.throws(() => draftTags([{ name: "a", text: "x".repeat(8001) }]), /longer than 8000/);
  // Prototype names would clash in a client that keeps fields in a plain object.
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"])
    assert.throws(() => draftTags([{ name, text: "x" }]), /reserved name/);
  // All fields together stay under 16 KB, so the message (which quotes them) fits the app's 32 KB.
  assert.doesNotThrow(() => draftTags([{ name: "a", text: "x".repeat(8000) }, { name: "b", text: "y".repeat(8000) }]));
  assert.throws(
    () => draftTags([{ name: "a", text: "é".repeat(5000) }, { name: "b", text: "é".repeat(5000) }]),
    /together are 20000 bytes/,
  );
  assert.throws(() => draftTags(["a", "b", "c", "d", "e"].map((name) => ({ name, text: "" }))), /at most 4/);
  assert.throws(() => parseSendArgs(["--channel", "c", "--content", "x", "--draft-field", "body"]), /<name>=<text>/);
});

test("notifies the members the text tags by name, longest name first, never itself", () => {
  const profiles = [
    { pubkey: A, display_name: "Alice Smith" },
    { pubkey: B, display_name: "Alice" },
    { pubkey: ROOT, display_name: "Me" },
  ];
  assert.deepEqual(namedMembers("@Alice Smith ship it?", profiles, ROOT), [A]);
  assert.deepEqual(namedMembers("@alice, @Me: ok? @Alice Smith", profiles, ROOT).sort(), [A, B].sort());
  assert.deepEqual(namedMembers("email@alicesmith.example", profiles, ROOT), []);
});

test("a reply joins its target's thread at the root", () => {
  assert.deepEqual(threadTags(undefined), []);
  assert.deepEqual(threadTags({ id: ROOT, tags: [] }), [["e", ROOT, "", "reply"]]);
  assert.deepEqual(threadTags({ id: REPLY, tags: [["e", ROOT, "", "reply"]] }), [["e", ROOT, "", "reply"]]);
  assert.deepEqual(
    threadTags({ id: REPLY, tags: [["e", ROOT, "", "root"], ["e", A, "", "reply"]] }),
    [["e", ROOT, "", "reply"]],
  );
});

const CONTAINER_WRAPPER = path.join(path.dirname(HOST_WRAPPER), "..", "sandbox", "container-bin", "buzz");
const HELPER = path.join(path.dirname(HOST_WRAPPER), "buzz-send-options.mjs");

// Each wrapper, set up in a throwaway directory with a fake real CLI that
// records its arguments. `creds` is the container's agent-creds.env.
function hostSetup(dir, capture) {
  const bin = path.join(dir, ".local", "lib", "buzz-host", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "buzz"), `#!/bin/bash\necho "$@" > "${capture}"\necho real-help\n`, { mode: 0o755 });
  return HOST_WRAPPER;
}

function containerSetup(dir, capture, creds = "") {
  fs.writeFileSync(path.join(dir, "real-buzz"), `#!/bin/bash\necho "$@" > "${capture}"\necho real-help\n`, {
    mode: 0o755,
  });
  fs.writeFileSync(path.join(dir, "agent-creds.env"), creds);
  const src = fs
    .readFileSync(CONTAINER_WRAPPER, "utf8")
    .replace("/opt/buzz-host/bin/buzz", path.join(dir, "real-buzz"))
    .replace("/opt/buzz-host/agent-bin/buzz-send-options.mjs", HELPER)
    .replaceAll("/run/buzz-sandbox/agent-creds.env", path.join(dir, "agent-creds.env"));
  const wrapper = path.join(dir, "container-buzz");
  fs.writeFileSync(wrapper, src, { mode: 0o755 });
  return wrapper;
}

function wrapperRun(t, setup, creds) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bh-send-options-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capture = path.join(dir, "capture");
  const wrapper = setup(dir, capture, creds);
  const run = (args) =>
    spawnSync("bash", [wrapper, ...args], {
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir },
      encoding: "utf8",
    });
  const called = () => (fs.existsSync(capture) ? fs.readFileSync(capture, "utf8").trim() : null);
  return { run, called };
}

test("the container wrapper points at the lib's helper and real CLI", () => {
  const src = fs.readFileSync(CONTAINER_WRAPPER, "utf8");
  // The sandbox mounts the buzz-host lib (this repo's server/) at /opt/buzz-host.
  assert.match(src, /^real=\/opt\/buzz-host\/bin\/buzz$/m);
  assert.match(src, /exec "\$node_bin" \/opt\/buzz-host\/agent-bin\/buzz-send-options\.mjs /);
  assert.ok(fs.existsSync(HELPER));
});

test("both wrappers print the same --option docs", () => {
  const docs = (file) => fs.readFileSync(file, "utf8").match(/<<'HELP'\n([\s\S]*?)\nHELP\n/)[1];
  assert.equal(docs(CONTAINER_WRAPPER), docs(HOST_WRAPPER));
});

for (const [name, setup] of [
  ["agent-bin", hostSetup],
  ["container-bin", containerSetup],
]) {
  test(`${name}/buzz hands a send with --option to the helper, and others to the CLI`, (t) => {
    const { run, called } = wrapperRun(t, setup);
    // No agent key here, so the helper refuses before touching a relay.
    for (const option of [["--option", "a=A"], ["--option=a=A"], ["--draft-field", "body=x"]]) {
      const offered = run(["messages", "send", "--channel", "c", "--content", "x", ...option]);
      assert.equal(offered.status, 1);
      assert.match(offered.stderr, /"error":"user_error".*private key/);
      assert.equal(called(), null);
    }
    const plain = run(["messages", "send", "--channel", "c", "--content", "x"]);
    assert.equal(plain.status, 0);
    assert.equal(called(), "messages send --channel c --content x");
  });

  test(`${name}/buzz send --help adds the --option docs to the CLI's`, (t) => {
    const { run, called } = wrapperRun(t, setup);
    const help = run(["messages", "send", "--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^real-help\n[\s\S]*Tap-to-choose options[\s\S]*--option-style <ID=STYLE>/);
    assert.equal(called(), "messages send --help");
    // Other commands' help is the CLI's alone.
    assert.equal(run(["messages", "edit", "--help"]).stdout, "real-help\n");
  });
}

test("container-bin/buzz gives the helper the agent's key from agent-creds.env", (t) => {
  // Hermes' terminal strips BUZZ_*, so the key only reaches the helper
  // through the creds file the wrapper sources.
  const { run, called } = wrapperRun(t, containerSetup, `export BUZZ_PRIVATE_KEY='${A}'\n`);
  const r = run(["messages", "send", "--channel", "c", "--content", "x", "--option", "a=A", "--file", "f.png"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /"error":"user_error".*--file can't be combined/);
  assert.equal(called(), null);
});
