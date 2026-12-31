// Does a GraphQL request only read? For what plugins send GitHub through `gh`
// (plugin-tools.mjs). It reads the whole request, as GraphQL's grammar has it, and
// takes what it can't follow for one that doesn't.

const TOKEN = /[\t\n\r ,\uFEFF]+|#[^\n\r]*|("""(?:\\"""|(?!\\?""")[^])*"""|"(?!"")(?:\\.|[^"\\\n\r])*"|\.\.\.|[A-Za-z_][0-9A-Za-z_]*|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.])|[!$&():=@[\]{|}])/y;
const NAME = /^[A-Za-z_]/;
const LITERAL = /^["\d-]/;
const KEYS = new Set(["query", "variables"]);

/** The operations of a document, by type. Fails on anything but operations and fragments. */
function operationsOf(text) {
  if (typeof text !== "string") throw new Error("no text");
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const found = TOKEN.exec(text);
    if (!found) throw new Error("unknown text");
    if (found[1]) tokens.push(found[1]);
  }
  let at = 0;
  const is = (token) => tokens[at] === token;
  const skip = (token) => is(token) && Boolean(++at);
  const need = (token) => { if (!skip(token)) throw new Error(`no ${token}`); };
  const nameNext = () => NAME.test(tokens[at] ?? ""); // proto-safe: a number
  const name = () => { if (!nameNext()) throw new Error("no name"); return tokens[at++]; };
  /** `one` at least `least` times, up to `end`. */
  const until = (end, one, least = 1) => { for (let n = 0; n < least || !is(end); n += 1) one(); need(end); };
  const field = () => { name(); need(":"); value(); };
  function value() {
    if (skip("$")) name();
    else if (skip("[")) until("]", value, 0);
    else if (skip("{")) until("}", field, 0);
    else if (nameNext() || LITERAL.test(tokens[at] ?? "")) at += 1; // proto-safe: a number
    else throw new Error("no value");
  }
  const args = () => { if (skip("(")) until(")", field); };
  const directives = () => { while (skip("@")) { name(); args(); } };
  const type = () => { if (skip("[")) { type(); need("]"); } else name(); skip("!"); };
  const variable = () => { need("$"); name(); need(":"); type(); if (skip("=")) value(); directives(); };
  const selections = () => { need("{"); until("}", selection); };
  function selection() {
    if (skip("...")) {
      if (nameNext() && !is("on")) { name(); return directives(); } // a fragment, by name
      if (skip("on")) name();
      directives();
      return selections();
    }
    name();
    if (skip(":")) name();
    args();
    directives();
    if (is("{")) selections();
  }
  const operations = [];
  while (at < tokens.length) {
    if (is("{")) operations.push("query");
    else {
      const kind = name();
      if (kind === "fragment") { if (is("on")) throw new Error("no name"); name(); need("on"); name(); }
      else if (["query", "mutation", "subscription"].includes(kind)) {
        operations.push(kind);
        if (nameNext()) name();
        if (skip("(")) until(")", variable);
      } else throw new Error(`unknown ${kind}`);
      directives();
    }
    selections();
  }
  return operations;
}

/** `input`, a request as JSON, as it may be sent: exactly what was checked, so nothing
 * another reader of JSON could see differently. Fails unless it is one query. */
export function readOnly(input) {
  try {
    const request = JSON.parse(input);
    if (Object.keys(request).every((key) => KEYS.has(key)) && operationsOf(request.query).join() === "query") return JSON.stringify(request);
  } catch {}
  throw new Error("This plugin may only read from GitHub here, with one query at a time.");
}
