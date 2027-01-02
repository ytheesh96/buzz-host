// node --test server/graphql-reads.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { readOnly } from "./graphql-reads.mjs";

const sent = (query, more = {}) => JSON.stringify({ query, ...more });

test("one query passes, however it is written, and is sent written again from what was read", () => {
  for (const query of [
    "{viewer{login}}",
    // The bundled GitHub plugin's, for rules that name an organization. Its others: plugin-watches.test.mjs.
    'query{\nu0:user(login:"example"){o0:organization(login:"example-org"){id}}\n}',
    "query{viewer{login}}",
    "\uFEFF# mutation{a}\r\n, query Q {\n  a # }\n}",
    "fragment F on User @x(a:1){login} query{viewer{...F}}",
    "query{viewer{...F ...on User@include(if:true){id} ...{id} ...@skip(if:false){id}}} fragment F on User{login}",
    "query mutation{mutation:query{subscription} fragment on}",
    'query($a:[ID!]!=["x"],$b:In={c:{d:[1,-2.5e3]},e:null}@x,$c:Int){a(b:$a,c:{},d:[],e:ENUM,f:"} mutation{\\"",g:$c)}',
  ]) {
    const out = readOnly(sent(query));
    assert.doesNotMatch(JSON.parse(out).query, /[#\r\n\uFEFF,]/, query);
    assert.equal(readOnly(out), out, query);
  }
  assert.equal(readOnly(sent("\uFEFF# mutation{a}\r\n, query Q {\n  a(b:$c) @d # }\n}")), sent("query Q { a ( b : $c ) @d }"));
  // Strings are sent as they were written, whatever is in them.
  assert.equal(
    readOnly(sent('query($q:String="$ 1 @ 2"){search(query:"fix $ 5 and mail @ home, \\"$ @ \\" ",first:$q)@x(a:"@ ",b:"$ "){id}}')),
    sent('query ( $q : String = "$ 1 @ 2" ) { search ( query : "fix $ 5 and mail @ home, \\"$ @ \\" " first : $q ) @x ( a : "@ " b : "$ " ) { id } }'),
  );
  assert.equal(readOnly('{"query":"mutation{a}", "query":"{a}","variables":{"n":1}}'), '{"query":"{ a }","variables":{"n":1}}');
});

test("anything but one query is refused", () => {
  const refused = (input) => assert.throws(() => readOnly(input), /may only read from GitHub here/, String(input));
  for (const query of [
    // Not a query.
    "mutation{a}", "mutation($i:In!){a(i:$i){id}}", "subscription{a}", "# query\nmutation{a}", "\uFEFF,,mutation M{a}",
    "fragment F on User{login} mutation{a{...F}}", "fragment query on User{login} mutation{a}", "#\rmutation{a}",
    // More than one operation, or none.
    "query A{a} mutation B{b}", "mutation B{b} query A{a}", "{a} mutation{b}", "{a}{b}", "query A{a} query B{b}", "query A{a} subscription B{b}",
    'query A{a(b:"\\\\")} mutation B{b(c:"")}', 'query A{a(b:"""\\\\"""\n""")} mutation B{b}', "", " # nothing", "fragment F on User{login}",
    'query A{a(b:"$ @ ")} mutation B{b(c:"@ $ ")}', 'mutation{a(b:"$ 5 @ home")}',
    // Not a document of operations.
    "query", "query{", "query{a}}", "query{}", "query(){a}", "query{a(}", "query{a()}", "query{a(b:)}", "query{a(b:[)]}", "query A B{a}",
    "query{a:}", "query{...on}", "query{@x}", "{a(b:1x)}", '{a(b:"x)}', '{a(b:"\n")}', '{a(b:"""x)}', "{a}\u00a0", "{a};", "type A{a:B}", "extend type A{a:B}",
    "fragment on on User{a} {b}", "{a".repeat(100_000), `{${"a ".repeat(1 << 19)}}`,
    // Stricter than the grammar: block strings, unusual line ends, escapes and numbers it doesn't have.
    '{a(b:"""x""")}', '{a(b:"""} mutation { \\""" " """,c:"",d:"""""")}', "{a #\r}", "#\r{a}", "{a} #\r", '{a(b:"\\q")}', '{a(b:"\\u12")}', "{a(b:01)}", "{a(b:-00.1)}",
    '{a(b:"\u0000")}', "{a} #\u2028", "{a} #\u0085", "{a} #\ud800",
    undefined, null, 1, {}, ["{a}"],
  ]) refused(sent(query));
  for (const input of ["", "{", "null", "1", '"{a}"', "[]", '[{"query":"{a}"}]', "{}", '{"query":"{a}","extensions":{}}', '{"query":"{a}","__proto__":{}}', undefined])
    refused(input);
});
