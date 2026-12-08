// A stand-in for a newer T3 Code app in the DevTools tests (a4-inject-devtools.test.js): one
// page at t3code://app/ (jsdom) that a test drives over Chromium's DevTools protocol, as
// cdp-host.mjs and t3plus.mjs drive T3's window. Started with --remote-debugging-port=N, it
// answers DevTools there; without it, it has no port (T3 opened from the Dock). It also runs
// "T3's server" (/.well-known/t3/environment) and writes <t3Home>/userdata/server-runtime.json,
// and notes its pid, start and port under --dir for the fake ps and lsof. SIGTERM quits it; a
// SIGUSR1 (which ends a newer T3) is noted in <dir>/sigusr1.
//   node devtools-app.fixture.mjs --dir <dir> --t3home <dir> [--remote-debugging-port=N]
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { JSDOM, VirtualConsole } from "jsdom";
import { WebSocketServer } from "ws";

const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const dir = arg("--dir");
const t3Home = arg("--t3home");
const port = Number((argv.find((a) => a.startsWith("--remote-debugging-port=")) || "").split("=")[1]) || null;
// A listener keeps Node from opening its inspector: the test sees the signal instead. Set before
// anything says where this app is, so no SIGUSR1 can come before it.
process.on("SIGUSR1", () => writeFileSync(join(dir, "sigusr1"), String(process.pid)));
for (const sub of ["started", "ports"]) mkdirSync(join(dir, sub), { recursive: true });
writeFileSync(join(dir, "started", String(process.pid)), new Date().toString());
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

// --- the page ---------------------------------------------------------------------------
const URL_NOW = "t3code://app/index.html";
let n = 0;
const newDocScripts = new Map(); // identifier -> source (Page.addScriptToEvaluateOnNewDocument)
const sessions = new Map(); // sessionId -> socket
let dom = null;
let contextId = 0; // the main frame's own context (a new one for each document)
let frameContextId = 0; // a frame's in the page (an app shown in T3)
let listeners = []; // the window's listeners, in the order they run (for getEventListeners)
let logged = []; // this document's console lines, as V8 keeps them (replayed by Runtime.enable)
function emit(method, params) {
  for (const [sessionId, ws] of sessions) if (ws.readyState === 1) ws.send(JSON.stringify({ method, params, sessionId }));
}
function load() {
  const virtualConsole = new VirtualConsole();
  logged = [];
  virtualConsole.on("debug", (text) => {
    const params = { type: "debug", args: [{ type: "string", value: String(text) }], executionContextId: contextId, timestamp: Date.now() };
    logged.push(params);
    if (logged.length > 1000) logged.shift();
    emit("Runtime.consoleAPICalled", params);
  });
  virtualConsole.on("jsdomError", (e) => process.stderr.write(`page error: ${e && e.message}\n`));
  dom = new JSDOM(`<!doctype html><html><head><title>T3 Code</title><style id="t3">body { color: black }</style></head><body><div id="root"></div></body></html>`, { url: URL_NOW, runScripts: "outside-only", virtualConsole });
  const w = dom.window;
  // T3's page has localStorage (t3code:// is a standard scheme there); jsdom's is for http only.
  const store = new Map();
  const storage = Object.create({
    getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
    setItem(k, v) { store.set(String(k), String(v)); this[String(k)] = String(v); },
    removeItem(k) { store.delete(String(k)); delete this[String(k)]; },
    key: (i) => [...store.keys()][i] ?? null,
    clear() { for (const k of store.keys()) delete this[k]; store.clear(); },
  });
  Object.defineProperty(w, "localStorage", { value: storage, configurable: true });
  // The window's listeners, kept in the order they run, as DevTools lists them.
  listeners = [];
  const add = w.addEventListener.bind(w);
  const remove = w.removeEventListener.bind(w);
  const captureOf = (o) => (typeof o === "boolean" ? o : Boolean(o && o.capture));
  w.addEventListener = (type, listener, options) => {
    const useCapture = captureOf(options);
    if (!listeners.some((l) => l.type === type && l.listener === listener && l.useCapture === useCapture)) {
      listeners.push({ type, listener, useCapture, passive: Boolean(options && options.passive), once: Boolean(options && options.once) });
    }
    return add(type, listener, options);
  };
  w.removeEventListener = (type, listener, options) => {
    const useCapture = captureOf(options);
    listeners = listeners.filter((l) => !(l.type === type && l.listener === listener && l.useCapture === useCapture));
    return remove(type, listener, options);
  };
  // Scripts added for new documents run before the page's own.
  for (const source of newDocScripts.values()) { try { w.eval(source); } catch (e) { process.stderr.write(`new-document script: ${e.message}\n`); } }
  // T3's preload bridge, as contextBridge leaves it with ContextBridgeMutability: the folder
  // menu answers with the id of the item named in window.__pick.
  w.__menus = [];
  w.desktopBridge = { showContextMenu: async (items) => { w.__menus.push(items); return w.__pick ?? null; } };
  // "T3": its thread keys at the window, in the capture phase, stopped there unless taken.
  w.eval(`window.__order = [];
    window.addEventListener("keydown", (e) => {
      window.__order.push(e.defaultPrevented ? "t3 skipped" : "t3");
      if (!e.defaultPrevented) e.stopPropagation();
    }, true);`);
}
load();
function contexts() {
  contextId = (n += 1);
  frameContextId = (n += 1);
  emit("Runtime.executionContextCreated", { context: { id: contextId, origin: "t3code://app", name: "", auxData: { isDefault: true, type: "default", frameId: "F1" } } });
  emit("Runtime.executionContextCreated", { context: { id: frameContextId, origin: "null", name: "", auxData: { isDefault: true, type: "default", frameId: "F2" } } });
}
function reload() {
  dom.window.close();
  emit("Runtime.executionContextsCleared", {});
  load();
  emit("Page.frameNavigated", { frame: { id: "F1", url: URL_NOW } });
  contexts();
  emit("Page.loadEventFired", { timestamp: Date.now() / 1000 });
}
/** A note as a frame in the page would send it (test hook): the host must not take it. */
function frameNote(text) {
  emit("Runtime.consoleAPICalled", { type: "debug", args: [{ type: "string", value: text }], executionContextId: frameContextId });
}

// --- DevTools -------------------------------------------------------------------------------
async function handle(ws, { id, method, params = {}, sessionId }) {
  const reply = (result) => ws.send(JSON.stringify({ id, result, ...(sessionId ? { sessionId } : {}) }));
  switch (method) {
    case "Target.getTargets":
      return reply({ targetInfos: [{ targetId: "T1", type: "page", url: URL_NOW, title: "T3 Code", attached: sessions.size > 0 }] });
    case "Target.attachToTarget": {
      const sid = `S${(n += 1)}`;
      sessions.set(sid, ws);
      return reply({ sessionId: sid });
    }
    case "Target.detachFromTarget":
      sessions.delete(params.sessionId);
      return reply({});
    case "Page.addScriptToEvaluateOnNewDocument": {
      const identifier = String((n += 1));
      newDocScripts.set(identifier, params.source);
      return reply({ identifier });
    }
    case "Page.removeScriptToEvaluateOnNewDocument":
      newDocScripts.delete(params.identifier);
      return reply({});
    case "Page.reload":
      reply({});
      setTimeout(reload, 20);
      return undefined;
    case "Page.captureScreenshot":
      return reply({ data: PNG });
    case "Page.getFrameTree":
      return reply({ frameTree: { frame: { id: "F1", url: URL_NOW }, childFrames: [{ frame: { id: "F2", parentId: "F1", url: "about:srcdoc" } }] } });
    case "Runtime.enable":
      if (!contextId) { contextId = (n += 1); frameContextId = (n += 1); }
      for (const [cid, frameId] of [[contextId, "F1"], [frameContextId, "F2"]]) {
        ws.send(JSON.stringify({ method: "Runtime.executionContextCreated", params: { context: { id: cid, origin: "", name: "", auxData: { isDefault: true, type: "default", frameId } } }, sessionId }));
      }
      // As V8 does: the document's earlier console lines, again, before the answer.
      for (const params of logged) ws.send(JSON.stringify({ method: "Runtime.consoleAPICalled", params, sessionId }));
      return reply({});
    case "Runtime.evaluate": {
      const w = dom.window;
      try {
        if (params.includeCommandLineAPI) {
          w.getEventListeners = (target) => (target === w ? { keydown: listeners.filter((l) => l.type === "keydown").map((l) => ({ ...l })) } : {});
        }
        let value;
        try { value = w.eval(params.expression); } finally { delete w.getEventListeners; }
        if (params.awaitPromise && value && typeof value.then === "function") value = await value;
        return reply({ result: { type: typeof value, value } });
      } catch (e) {
        return reply({ result: { type: "object", subtype: "error" }, exceptionDetails: { text: "Uncaught", exception: { description: String((e && e.stack) || e) } } });
      }
    }
    default: // Target.setDiscoverTargets, Page.enable, Runtime.enable…
      return reply({});
  }
}
const servers = [];
let devtoolsDownUntil = 0;
if (port) {
  const id = "b0f1c2d3";
  const http = createServer((req, res) => {
    if (req.url !== "/json/version" || Date.now() < devtoolsDownUntil) { res.statusCode = 404; res.end(); return; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ Browser: "Chrome/152.0.0.0", "User-Agent": "T3Code", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${id}` }));
  });
  const wss = new WebSocketServer({ server: http, path: `/devtools/browser/${id}` });
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => { handle(ws, JSON.parse(String(raw))).catch((e) => process.stderr.write(`cdp: ${e.message}\n`)); });
    ws.on("close", () => { for (const [sid, s] of sessions) if (s === ws) sessions.delete(sid); });
  });
  await new Promise((resolve) => http.listen(port, "127.0.0.1", resolve));
  servers.push(http, wss);
  writeFileSync(join(dir, "ports", String(process.pid)), String(port));
}

// --- "T3's server", and a test hook: /test/reload reloads the page as T3 would ----------------
const backend = createServer((req, res) => {
  if (req.url === "/.well-known/t3/environment") { res.end(JSON.stringify({ environmentId: "env-test", label: "Test Mac", platform: { machine: "arm64" } })); return; }
  if (req.url === "/test/reload") { reload(); res.end("ok"); return; }
  // As the Mac going to sleep does: every DevTools connection drops, the app and its port stay.
  // ?<ms>: its port then answers nothing for that long, as while the Mac is still waking.
  if (req.url.startsWith("/test/drop-devtools")) {
    devtoolsDownUntil = Date.now() + (Number(req.url.split("?")[1]) || 0);
    for (const s of servers) for (const ws of s.clients ?? []) { try { ws.terminate(); } catch {} }
    res.end("ok");
    return;
  }
  if (req.url.startsWith("/test/frame-note?")) { frameNote(decodeURIComponent(req.url.slice(req.url.indexOf("?") + 1))); res.end("ok"); return; }
  res.statusCode = 404;
  res.end();
});
await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
servers.push(backend);
mkdirSync(join(t3Home, "userdata"), { recursive: true });
writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ pid: process.pid, port: backend.address().port }));
writeFileSync(join(dir, "app.pid"), String(process.pid));
writeFileSync(join(dir, `backend.${process.pid}`), String(backend.address().port));

process.on("SIGTERM", () => {
  // Quits as T3 does: its windows close, then the process ends (a moment later).
  for (const s of servers) {
    for (const ws of s.clients ?? []) { try { ws.terminate(); } catch {} }
    try { s.close(); } catch {}
  }
  setTimeout(() => process.exit(0), 150);
});
setInterval(() => {}, 1000);
// A test cut short (a timeout, the Mac asleep) never quits it: it ends on its own.
setTimeout(() => process.exit(0), 10 * 60_000).unref();
process.stdout.write("up\n");
