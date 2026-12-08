#!/usr/bin/env node
// Test-only stdio MCP server. Behaviour from env:
//   FAKE_TOOLS      comma list of tool names (default "read_file,write_file,delete_file")
//   FAKE_MODE       "" | "hang" (never answers) | "crash" (exits 3 at start, printing FAKE_SECRET to stderr)
//                   | "child" (spawns a long-lived grandchild and writes its pid to FAKE_PIDFILE, then hangs)
//   FAKE_SECRET     echoed in serverInfo.version so tests can see env arrived
//   FAKE_PAGES      "1" to split tools/list over two pages
import { spawn } from "node:child_process";
import fs from "node:fs";

const mode = process.env.FAKE_MODE ?? "";
const tools = (process.env.FAKE_TOOLS ?? "read_file,write_file,delete_file").split(",").filter(Boolean);
if (mode === "crash") {
  process.stderr.write(`boom: bad token ${process.env.FAKE_SECRET ?? ""}\n`);
  process.exit(3);
}
if (mode === "child") {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  fs.writeFileSync(process.env.FAKE_PIDFILE, String(child.pid));
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const toolDef = (name) => ({ name, description: `The ${name} tool.`, inputSchema: { type: "object", properties: { path: { type: "string" } } } });
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (mode === "hang" || mode === "child") continue;
    if (message.method === "initialize") {
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: process.env.FAKE_SECRET ? "has-secret" : "no-secret" } } });
    } else if (message.method === "tools/list") {
      const all = tools.map(toolDef);
      if (process.env.FAKE_PAGES === "1" && !message.params?.cursor) send({ jsonrpc: "2.0", id: message.id, result: { tools: all.slice(0, 1), nextCursor: "p2" } });
      else if (process.env.FAKE_PAGES === "1") send({ jsonrpc: "2.0", id: message.id, result: { tools: all.slice(1) } });
      else send({ jsonrpc: "2.0", id: message.id, result: { tools: all } });
    } else if (message.method === "tools/call") {
      send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `called ${message.params.name}` }] } });
    } else if (message.id !== undefined && message.method) {
      send({ jsonrpc: "2.0", id: message.id, result: {} });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
