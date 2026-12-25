import net from "node:net";
import fs from "node:fs";
function receive(socket, handler) {
  const chunks = [];
  let size = 0;
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    size += chunk.length;
    if (size > 24000000) return socket.destroy();
    const end = chunk.indexOf("\n");
    chunks.push(end < 0 ? chunk : chunk.slice(0, end));
    if (end < 0) return;
    socket.removeAllListeners("data");
    try {
      handler(JSON.parse(chunks.join("")));
    } catch {
      socket.destroy();
    }
  });
}
export function serve(file, handler) {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.setTimeout(45000, () => socket.destroy());
    receive(socket, async (message) => {
      let reply;
      try {
        reply = { value: await handler(message) };
      } catch (e) {
        reply = { error: e.message };
      }
      socket.end(JSON.stringify(reply) + "\n");
    });
  });
  if (fs.existsSync(file)) fs.unlinkSync(file);
  server.listen(file, () => fs.chmodSync(file, 0o600));
  return server;
}
export function call(file, message, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(file);
    socket.setTimeout(timeout, () =>
      socket.destroy(Error("Connection timeout")),
    );
    socket.on("error", reject);
    socket.on("close", () =>
      reject(Error("Disconnected before acknowledgement")),
    );
    socket.on("connect", () => socket.write(JSON.stringify(message) + "\n"));
    receive(socket, (reply) => {
      socket.destroy();
      if (reply.error)
        reject(Object.assign(Error(reply.error), { rejected: true }));
      else resolve(reply.value);
    });
  });
}
