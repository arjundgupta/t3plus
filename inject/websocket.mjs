// The server side of WebSockets (RFC 6455), as much of it as t3+'s service needs: text
// messages, pings and closing. On a plain TCP server, with no dependency, and no timers but the
// one that drops a connection whose request head is late and the one that ends a closed one.
import { createHash } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HEAD = 8 * 1024;
// t3+'s own messages are a few KB (the large load goes the other way). A dev eval's answer may
// be bigger: still capped, so no client can make this process hold much.
export const MAX_MESSAGE = 4 * 1024 * 1024;
// What a fragment counts toward MAX_MESSAGE at least: its bookkeeping, whatever its size.
const FRAGMENT_COST = 64;
// A connection that has not sent its whole request head by then is dropped, however it trickles in.
const HEAD_MS = 2000;
// How long a closed connection's other end has to end it too: then it is ended here.
const CLOSE_MS = 1000;
// Connections still sending their request head: past this many, the oldest is dropped, so
// connections that never finish theirs cannot keep a real client out.
const MAX_PENDING = 16;
// Connections let in: past this many, one more is refused.
const MAX_OPEN = 64;

function frame(socket, op, data) {
  if (!socket.writable) return;
  const n = data.length;
  const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
  head[0] = 0x80 | op;
  if (n < 126) head[1] = n;
  else if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  socket.cork();
  socket.write(head);
  socket.write(data);
  socket.uncork();
}

// Ended from this side: a client that never ends its own does not keep the connection.
function endSoon(socket, last) {
  socket.end(last);
  if (socket.destroyed) return;
  const timer = setTimeout(() => socket.destroy(), CLOSE_MS);
  timer.unref();
  socket.once("close", () => clearTimeout(timer));
}

/** An open WebSocket: send(text), close(code), and its onmessage(text) and onclose() to set. */
function connection(socket, rest) {
  // What came and is not read yet: store[start, end), grown by doubling, so a frame that comes
  // in many pieces is copied a few times, not once per piece.
  let store = Buffer.alloc(0);
  let start = 0;
  let end = 0;
  let parts = [];
  let size = 0;
  let inMessage = false;
  let closing = false;
  const conn = {
    onmessage: null,
    onclose: null,
    send: (text) => { if (!closing) frame(socket, 1, Buffer.from(text)); },
    close(code) {
      if (closing) return;
      closing = true;
      const payload = Buffer.alloc(code ? 2 : 0);
      if (code) payload.writeUInt16BE(code);
      frame(socket, 8, payload);
      endSoon(socket);
    },
  };
  const append = (chunk) => {
    const live = end - start;
    if (end + chunk.length > store.length) {
      if (live + chunk.length <= store.length) store.copy(store, 0, start, end);
      else {
        const next = Buffer.allocUnsafe(Math.max(store.length * 2, live + chunk.length, 4096));
        store.copy(next, 0, start, end);
        store = next;
      }
      start = 0;
      end = live;
    }
    chunk.copy(store, end);
    end += chunk.length;
  };
  const receive = (chunk) => {
    if (closing) return;
    append(chunk);
    for (;;) {
      if (closing) return;
      const buf = store.subarray(start, end);
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80;
      const op = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
      // A client masks every frame it sends.
      if (!(buf[1] & 0x80)) return conn.close(1002);
      if (size + len > MAX_MESSAGE) return conn.close(1009);
      if (buf.length < at + 4 + len) return;
      const data = Buffer.from(buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < len; i += 1) data[i] ^= buf[at + (i & 3)];
      start += at + 4 + len;
      if (start === end) {
        start = 0;
        end = 0;
        if (store.length > 64 * 1024) store = Buffer.alloc(0); // a big message's room is not kept
      }
      // Control frames are whole and small (RFC 6455 5.5).
      if (op >= 8 && (!fin || len > 125)) return conn.close(1002);
      if (op === 8) return conn.close(len >= 2 ? data.readUInt16BE(0) : 0);
      if (op === 9) { frame(socket, 10, data); continue; }
      if (op === 10) continue;
      if (op !== 0 && op !== 1) return conn.close(1003);
      // A continuation only inside a message, a new message only outside one.
      if ((op === 0) !== inMessage) return conn.close(1002);
      if (len) parts.push(data);
      // Each fragment counted at FRAGMENT_COST at least: empty or tiny ones cannot pile up unbounded.
      size += Math.max(len, FRAGMENT_COST);
      if (size > MAX_MESSAGE) return conn.close(1009);
      inMessage = !fin;
      if (!fin) continue;
      const text = Buffer.concat(parts).toString("utf8");
      parts = [];
      size = 0;
      try { conn.onmessage?.(text); } catch {}
    }
  };
  socket.on("data", receive);
  socket.on("end", () => socket.end());
  socket.on("close", () => {
    closing = true;
    try { conn.onclose?.(); } catch {}
  });
  // What came after the request's head, once whoever took the connection has set its handlers.
  if (rest.length) queueMicrotask(() => receive(rest));
  return conn;
}

// An answer that ends the connection: sent, and the socket destroyed soon after whatever the client does.
function refuse(socket, status) {
  endSoon(socket, `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * A listener for net.createServer: each connection's HTTP request head is read, and a
 * WebSocket upgrade that authorize(path, query, headers) lets in is accepted and handed to
 * onOpen(conn, { path, query, headers }), with the headers' names in lower case. One it does
 * not let in gets a 403, anything else a 400, both before any WebSocket is opened. A
 * connection that has not sent its whole head within headMs is dropped; so is the oldest one
 * still sending its head when more than maxPending are; past maxOpen connections let in, the
 * next gets a 503. The first subprotocol the client offers is accepted (a browser fails the
 * connection otherwise): authorize checks it.
 */
export function acceptWebSockets(onOpen, { authorize = () => true, headMs = HEAD_MS, maxPending = MAX_PENDING, maxOpen = MAX_OPEN } = {}) {
  const pending = new Set();
  let open = 0;
  return (socket) => {
    let head = Buffer.alloc(0);
    socket.on("error", () => socket.destroy());
    // A deadline, not an idle timeout: a head sent a byte at a time does not put it off.
    const late = setTimeout(() => socket.destroy(), headMs);
    late.unref();
    pending.add(socket);
    const settled = () => { clearTimeout(late); pending.delete(socket); };
    socket.once("close", settled);
    if (pending.size > maxPending) {
      const oldest = pending.values().next().value;
      pending.delete(oldest);
      oldest.destroy();
    }
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) { if (head.length > MAX_HEAD) socket.destroy(); return; }
      socket.off("data", onData);
      settled();
      const [line, ...fields] = head.toString("latin1", 0, end).split("\r\n");
      const headers = {};
      for (const field of fields) {
        const at = field.indexOf(":");
        if (at > 0) headers[field.slice(0, at).trim().toLowerCase()] = field.slice(at + 1).trim();
      }
      const [method, target = "/"] = line.split(" ");
      const key = headers["sec-websocket-key"];
      if (method !== "GET" || !/^websocket$/i.test(headers.upgrade ?? "") || !key || headers["sec-websocket-version"] !== "13") return refuse(socket, "400 Bad Request");
      let url;
      try { url = new URL(target, "ws://127.0.0.1"); } catch { url = new URL("ws://127.0.0.1/"); }
      const asked = { path: url.pathname, query: url.searchParams, headers };
      let allowed = false;
      try { allowed = authorize(asked.path, asked.query, headers) === true; } catch {}
      if (!allowed) return refuse(socket, "403 Forbidden");
      if (open >= maxOpen) return refuse(socket, "503 Service Unavailable");
      open += 1;
      socket.once("close", () => { open -= 1; });
      socket.setNoDelay(true);
      const protocol = (headers["sec-websocket-protocol"] ?? "").split(",")[0].trim();
      const chosen = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(protocol) ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : "";
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(key + GUID).digest("base64")}\r\n${chosen}\r\n`);
      onOpen(connection(socket, head.subarray(end + 4)), asked);
    };
    socket.on("data", onData);
  };
}
