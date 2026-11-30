export function semanticSection(tag, content) {
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(tag)) throw new TypeError("invalid semantic section tag");
  return `<${tag}>\n${content}\n</${tag}>`;
}

export function semanticSectionWithAttributes(tag, attributes, content) {
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(tag)) throw new TypeError("invalid semantic section tag");
  const attrs = Object.entries(attributes ?? {})
    .map(([name, value]) => ` ${name}="${escapeAttribute(String(value))}"`)
    .join("");
  return `<${tag}${attrs}>\n${content}\n</${tag}>`;
}

export function escapeSemanticText(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function escapeAttribute(value) {
  return escapeSemanticText(value).replaceAll('"', "&quot;");
}

export function normalizeSemanticSection(tag, legacyLabel, content) {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  if (content.startsWith(open) && content.endsWith(close)) return content;
  const legacy = `[${legacyLabel}]\n`;
  return semanticSection(tag, content.startsWith(legacy) ? content.slice(legacy.length) : content);
}
