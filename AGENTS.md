# Instructions for agents

This repository is public.

## Guardrails

The `guardrails` CI job (`.github/guard/guard.mjs`) checks every PR and every push to `main`:

- Author and committer are `ytheesh96 <220277619+ytheesh96@users.noreply.github.com>`,
  name included. Only GitHub's own commits (web edits, squash merges) and the
  Actions bot are exempt, and in CI only when GitHub reports them verified.
  No `Co-authored-by` (or other `-by:`) trailer names an npub or `@buzz` address.
- Commit identities, file paths, added lines (binary files included), commit
  messages, the PR title, body and branch name carry no real IPv4 or IPv6
  addresses (only loopback, private, RFC 5737 / RFC 3849 ranges), tailnet
  (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) addresses, `*.ts.net` hostnames,
  Gmail addresses, tokens (GitHub, Anthropic, OpenAI, `tskey-`), Nostr secret
  keys (`nsec1…`, or 64-hex next to a secret/private-key name) or private keys.
  Use example values (`example.org`, `example-host.ts.net`, `203.0.113.7`,
  `2001:db8::1`). A known-fake address or hostname on an added file line can
  carry `guard-allow: <why>` (CI warns about each one; it never covers secrets,
  the denylist, messages or PR text). A private denylist (names, private
  hostnames) comes from the `BUZZ_GUARD_DENYLIST` secret in CI and `~/.config/buzz-guard/denylist` locally;
  it never appears in the repo or the logs. It skips the author and committer
  names of GitHub's web-flow commits (`--web-flow-names`), since squash merges
  carry the account's display name.
- New `obj[key] ?? fallback` or `key in obj` on a plain object with a variable
  key gets a warning: `constructor` and `__proto__` are found on
  `Object.prototype`. Use a `Map`, `Object.hasOwn()` or `Object.create(null)`,
  or add `// proto-safe: <why>` when the key can't be untrusted. Generated
  files, merge commits and moved lines are skipped.

Run it locally with `node .github/guard/guard.mjs --base origin/main --head HEAD`
and its self-test with `node --test .github/guard/guard.test.mjs`. `.github/guard/pre-push`
explains the optional hook, which also reads a private denylist from
`~/.config/buzz-guard/denylist`.

Known limits (the checks catch mistakes, not a determined author): a value
split across strings or lines, encoded (base64, hex, escapes) or hidden in an
image is not seen; a dotted number after "RFC", "section", "version" or a
browser token (`Chrome/`), or with all four parts below 10, counts as a version, not
an IP (never one in `100.64.0.0/10`); a file with a NUL byte is binary and
skips the IP and hex-key rules; `guard-allow:` and
`proto-safe:` markers are honour-system (reviewers should read them); annotated
tag messages and PR comments are not scanned; and a leak that reaches GitHub is
public even if CI then fails, so run the pre-push hook. CI runs the base
branch's `guard.mjs`, so a PR can't weaken the check it is judged by, though it
can still edit the workflow file: review changes under `.github/guard/` and
`guardrails.yml` by hand (the job warns about them).

When a review finds a repeatable mistake, add a check for it here: a rule in
`.github/guard/guard.mjs` with a failing sample in `guard.test.mjs`, so the
same mistake can't land again.
