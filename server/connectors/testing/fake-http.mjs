// Test-only MCP servers over HTTP: Streamable HTTP (JSON or SSE answers) and
// legacy HTTP+SSE. Both require `authorization: Bearer <token>` when a token
// is given, and record the headers they saw.
import { createServer } from "node:http";

const toolDef = (name) => ({ name, description: `The ${name} tool.`, inputSchema: { type: "object" } });

function answer(message, tools) {
  if (message.method === "initialize")
    return { jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake-http", version: "1" } } };
  if (message.method === "tools/list") return { jsonrpc: "2.0", id: message.id, result: { tools: tools.map(toolDef) } };
  if (message.method === "tools/call") return { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `called ${message.params.name}` }] } };
  if (message.id !== undefined) return { jsonrpc: "2.0", id: message.id, result: {} };
  return null;
}

async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** {url, close, seen}. mode: "json" | "sse" (Streamable HTTP answer style) | "legacy" (HTTP+SSE). */
export async function startFakeHttp({ token = "", tools = ["search", "fetch_page"], mode = "json" } = {}) {
  const seen = [];
  const streams = new Set();
  const server = createServer(async (req, res) => {
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "text/plain" });
      return res.end("unauthorized");
    }
    if (mode === "legacy") {
      if (req.method === "GET" && req.url === "/sse") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`event: endpoint\ndata: /messages?session=1\n\n`);
        streams.add(res);
        req.on("close", () => streams.delete(res));
        return;
      }
      if (req.method === "POST" && req.url.startsWith("/messages")) {
        const message = JSON.parse(await body(req));
        res.writeHead(202).end();
        const out = answer(message, tools);
        if (out) for (const stream of streams) stream.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
        return;
      }
      res.writeHead(404).end();
      return;
    }
    if (req.method === "DELETE") return res.writeHead(200).end();
    if (req.method !== "POST") return res.writeHead(405).end();
    const message = JSON.parse(await body(req));
    const out = answer(message, tools);
    if (!out) return res.writeHead(202).end();
    const headers = message.method === "initialize" ? { "mcp-session-id": "sess-1" } : {};
    if (mode === "sse") {
      res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
      res.end(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
    } else {
      res.writeHead(200, { ...headers, "content-type": "application/json" });
      res.end(JSON.stringify(out));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}${mode === "legacy" ? "/sse" : "/mcp"}`,
    seen,
    close: () =>
      new Promise((resolve) => {
        for (const stream of streams) stream.end();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
