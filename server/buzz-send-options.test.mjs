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

test("the host wrapper hands a send with --option to the helper, and others to the CLI", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bh-send-options-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, ".local", "lib", "buzz-host", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const capture = path.join(dir, "capture");
  fs.writeFileSync(path.join(bin, "buzz"), `#!/bin/bash\necho "$@" > "${capture}"\n`, { mode: 0o755 });
  const run = (args) =>
    spawnSync("bash", [HOST_WRAPPER, ...args], {
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir },
      encoding: "utf8",
    });
  // No agent key here, so the helper refuses before touching a relay.
  const offered = run(["messages", "send", "--channel", "c", "--content", "x", "--option", "a=A"]);
  assert.equal(offered.status, 1);
  assert.match(offered.stderr, /"error":"user_error".*private key/);
  assert.equal(fs.existsSync(capture), false);
  const plain = run(["messages", "send", "--channel", "c", "--content", "x"]);
  assert.equal(plain.status, 0);
  assert.equal(fs.readFileSync(capture, "utf8").trim(), "messages send --channel c --content x");
});
