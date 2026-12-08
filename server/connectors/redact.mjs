// Secret redaction for anything a connector says back: probe errors, stderr
// snippets, proxy logs. Every known secret value (4+ characters) and common
// token shapes become [REDACTED] before text leaves buzz-host.

/** Shorter values (a 1-3 character flag) would garble every message they occur in. */
const MIN_SECRET = 4;

const PATTERNS = [
  /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{8,}/g,
  /\bbh[gad]_[0-9a-f]{48}\b/g,
  /\bnsec1[0-9a-z]{20,}/g,
];

/** Collect redactable strings from a value map / list (secret values, materialized headers…). */
export function secretsOf(...sources) {
  const out = new Set();
  const add = (value) => {
    if (typeof value === "string" && value.length >= MIN_SECRET) out.add(value);
  };
  for (const source of sources) {
    if (!source) continue;
    if (typeof source === "string") add(source);
    else if (Array.isArray(source)) source.forEach(add);
    else if (typeof source === "object") Object.values(source).forEach(add);
  }
  return [...out];
}

export function redact(text, secrets = []) {
  let out = String(text ?? "");
  // Longest first, so a secret that contains another is replaced whole.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret && secret.length >= MIN_SECRET) out = out.split(secret).join("[REDACTED]");
  }
  for (const pattern of PATTERNS) out = out.replace(pattern, (match, scheme) => (scheme && /^(bearer|basic|token)$/i.test(scheme) ? `${scheme} [REDACTED]` : "[REDACTED]"));
  return out;
}

/** A bounded, redacted single-paragraph snippet for UI/log use. */
export function redactSnippet(text, secrets = [], max = 600) {
  const clean = redact(text, secrets).replace(/\s+\n/g, "\n").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
