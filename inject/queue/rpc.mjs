import net from "node:net";
import fs from "node:fs";
function receive(socket, handler) {
  const chunks = [];
  let size = 0;
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    size += Buffer.byteLength(chunk);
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
        reply = JSON.stringify({ value: await handler(message) });
      } catch (e) {
        reply = JSON.stringify({ error: e?.message || "Invalid queue request" });
      }
      if (!socket.destroyed) socket.end(reply + "\n");
    });
  });
  // A second instance must never detach a live scheduler's CLI socket.
  // Only remove a stale socket, and only if it is still the one we probed.
  const listen = () => server.listen(file, () => fs.chmodSync(file, 0o600));
  const old = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!old) listen();
  else {
    if (!old.isSocket()) throw Error("Queue socket path is occupied");
    const probe = net.createConnection(file);
    probe.once("connect", () => {
      probe.destroy();
      server.emit("error", Error("Queue already running"));
    });
    probe.once("error", (error) => {
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (current) {
        if (error.code !== "ECONNREFUSED" || !current.isSocket() || current.ino !== old.ino) {
          server.emit("error", error);
          return;
        }
        fs.unlinkSync(file);
      }
      listen();
    });
  }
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
    socket.on("connect", () => {
      try { socket.write(JSON.stringify(message) + "\n"); }
      catch (error) { socket.destroy(error); }
    });
    receive(socket, (reply) => {
      socket.destroy();
      if (reply.error)
        reject(Object.assign(Error(reply.error), { rejected: true }));
      else resolve(reply.value);
    });
  });
}
