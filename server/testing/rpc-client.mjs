// Test-only: a small WebSocket client for a buzz-host a test started, and a free port for it.
import { randomBytes } from "node:crypto";
import { createServer, request } from "node:http";

export async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function frame(payload) {
  const mask = randomBytes(4);
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x81, 0x80 | len]) : Buffer.from([0x81, 0x80 | 126, len >> 8, len & 255]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([head, mask, masked]);
}

/** One socket: `call(method, params)` resolves its result or rejects its error; `events` collects pushed ones. */
export async function connect(port, headers = {}, { timeoutMs = 15_000 } = {}) {
  const { socket, head } = await new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path: "/",
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"), ...headers },
    });
    req.on("upgrade", (_res, s, h) => resolve({ socket: s, head: h }));
    req.on("response", (res) => reject(new Error(`upgrade refused (${res.statusCode})`)));
    req.on("error", reject);
    req.end();
  });
  const waiting = new Map();
  const events = [];
  let buffer = Buffer.from(head ?? []);
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + len) return;
      const text = (buffer[0] & 0x0f) === 1 ? buffer.subarray(offset, offset + len).toString("utf8") : "";
      buffer = buffer.subarray(offset + len);
      if (!text) continue;
      const message = JSON.parse(text);
      if (message.event) events.push(message);
      const pending = waiting.get(message.id);
      if (!pending) continue;
      waiting.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.result);
    }
  });
  let next = 1;
  return {
    events,
    call(method, params = {}) {
      const id = next++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`${method} got no answer within ${timeoutMs} ms`));
        }, timeoutMs);
        waiting.set(id, { resolve, reject, timer });
        socket.write(frame(Buffer.from(JSON.stringify({ id, method, params }))));
      });
    },
    close() {
      for (const pending of waiting.values()) clearTimeout(pending.timer);
      waiting.clear();
      socket.destroy();
    },
  };
}
