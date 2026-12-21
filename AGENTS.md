# Instructions for agents

This repository is public.

## Guardrails

The `guardrails` CI job (`.github/guard/guard.mjs`) checks every PR:

- Author and committer are `ytheesh96 <220277619+ytheesh96@users.noreply.github.com>`.
  No `Co-authored-by` (or other `-by:`) trailer names an npub or `@buzz` address.
- Added lines, commit messages and PR text carry no real IP addresses (only
  loopback, private and RFC 5737 ranges), `*.ts.net` hostnames, `@gmail.com`
  addresses, tokens or private keys. Use example values (`example.org`,
  `example-host.ts.net`, `203.0.113.7`).
- No `obj[key] ?? fallback` or `key in obj` on a plain object with a variable
  key: `constructor` and `__proto__` are found on `Object.prototype`. Use a
  `Map`, `Object.hasOwn()` or `Object.create(null)`, or add
  `// proto-safe: <why>` when the key can't be untrusted.

Run it locally with `node .github/guard/guard.mjs --base origin/main --head HEAD`
and its self-test with `node --test .github/guard/guard.test.mjs`. `.github/guard/pre-push`
explains the optional hook, which also reads a private denylist from
`~/.config/buzz-guard/denylist`.

When a review finds a repeatable mistake, add a check for it here: a rule in
`.github/guard/guard.mjs` with a failing sample in `guard.test.mjs`, so the
same mistake can't land again.
