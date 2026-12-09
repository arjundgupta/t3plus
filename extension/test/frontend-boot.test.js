import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";

// The boot script in T3's custom frontend (inject/frontend-boot.js, filled in by page-hooks.js's
// bootScript): first in index.html's head, in a page whose desktopBridge is frozen, talking to a
// stand-in for the t3+ service over a real WebSocket.
const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");
const { bootScript } = require("../../inject/page-hooks.js");
const STUB = readFileSync(new URL("../../inject/page-stub.js", import.meta.url), "utf8");
const TOKEN = "ab".repeat(32);

// Values made in the page, as plain ones of this realm.
const plain = (value) => JSON.parse(JSON.stringify(value));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, ms = 4000) => {
  for (const end = Date.now() + ms; !ok(); await sleep(10)) if (Date.now() > end) throw new Error("timed out");
};

/** The service's stand-in: each page connection, with what it said. With `drop` set, each one is closed as it comes. */
async function service(t, { port = 0 } = {}) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port });
  const conns = [];
  wss.on("connection", (ws, req) => {
    const conn = { ws, url: req.url, protocol: req.headers["sec-websocket-protocol"], got: [], send: (m) => ws.send(JSON.stringify(m)) };
    ws.on("message", (data) => conn.got.push(JSON.parse(String(data))));
    conns.push(conn);
    if (svc.drop) ws.close();
  });
  await new Promise((r) => wss.once("listening", r));
  const stop = () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(r); });
  t.after(stop);
  const svc = { port: wss.address().port, conns, stop, last: () => conns.at(-1), drop: false };
  return svc;
}

// T3's page: the boot script first, then T3's own window key listener, which skips a key t3+ took.
function t3Page(t, port, { url = "t3code://app/index.html", before } = {}) {
  const html = `<!doctype html><html><head><script id="t3plus-boot">${bootScript({ port, token: TOKEN })}</script>
<script>
  window.__order = [];
  window.addEventListener("keydown", (e) => window.__order.push(e.defaultPrevented ? "t3 skipped" : "t3"), true);
</script><style id="t3"></style></head><body><div id="root"></div></body></html>`;
  // Quiet: one test makes a syntax error on purpose. jsdom does not navigate: a reload the
  // page asks for comes here as an error, and is counted (window.__reloads).
  const virtualConsole = new VirtualConsole();
  let reloads = 0;
  virtualConsole.on("jsdomError", (e) => { if (/^Not implemented: navigation\b/.test(e?.message ?? "")) reloads += 1; });
  const dom = new JSDOM(html, {
    url,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(win) {
      Object.defineProperty(win, "__reloads", { get: () => reloads });
      const bridge = Object.freeze({
        async showContextMenu(items, position, source) {
          win.__menus.push({ ids: items.map((i) => i.id + (i.separatorBefore ? "|" : "")), same: items === win.__lastItems, position, source, self: this === bridge });
          return win.__pick ?? null;
        },
      });
      Object.defineProperty(win, "desktopBridge", { value: bridge, writable: false, configurable: false, enumerable: true });
      win.__menus = [];
      win.__debug = [];
      win.console.debug = (...a) => win.__debug.push(a.join(" "));
      before?.(win);
    },
  });
  t.after(() => dom.window.close());
  return dom.window;
}

// t3+'s build as the tests' worlds have it: counts its runs and stops, takes Cmd+Shift+] and
// offers a submenu for project folders.
const content = (version = "1") => `
  window.__runs = (window.__runs || 0) + 1;
  window.__picks = window.__picks || [];
  const onKey = (e) => { window.__order.push("t3plus"); if (e.metaKey && e.shiftKey && e.key === "]") e.preventDefault(); };
  window.__t3plusKeydown = onKey;
  window.__t3plusApp = {
    version: ${JSON.stringify(version)},
    stop() { window.__stops = (window.__stops || 0) + 1; if (window.__t3plusKeydown === onKey) window.__t3plusKeydown = null; },
    projectMenu: () => (window.__noMenu ? null : { id: "t3plus:move:menu", children: [{ id: "t3plus:move:p2" }] }),
    projectMenuPick: (pick) => window.__picks.push(pick),
  };`;
const load = (version = "1", css = "#root { --t3plus-test: 1; }") => ({ type: "load", boot: { version, feeds: { home: "h0" } }, css, stub: STUB, js: content(version) });

async function connected(t, options) {
  const svc = await service(t);
  const win = t3Page(t, svc.port, options);
  await until(() => svc.last()?.got.length);
  return { svc, win, conn: svc.last() };
}
async function loaded(t) {
  const world = await connected(t);
  world.conn.send(load());
  await until(() => world.win.__t3plusInjected === true);
  return world;
}
const key = (win, init) => {
  win.__order.length = 0;
  win.dispatchEvent(new win.KeyboardEvent("keydown", { cancelable: true, ...init }));
  return [...win.__order];
};
const menu = (win, items) => {
  win.__lastItems = items;
  return win.__t3plusShowContextMenu(items, { x: 1, y: 2 }, "mouse");
};
const PROJECT = () => [{ id: "copy-path" }, { id: "project-settings" }, { id: "remove", destructive: true }];

test("boot: it connects with the token at once and says hello; its key listener runs before T3's", async (t) => {
  const { win, conn } = await connected(t);
  // The token as the subprotocol, never in the URL (a failed connection's URL is on the page's console).
  assert.deepEqual([conn.url, conn.protocol], ["/page", `t3plus.${TOKEN}`]);
  assert.deepEqual(conn.got, [{ type: "hello", visible: true, focused: win.document.hasFocus(), href: "t3code://app/index.html", t3plusLoaded: false }]);
  assert.equal(typeof win.__t3plusKeysFirst, "function");
  assert.deepEqual(key(win, { key: "]", metaKey: true, shiftKey: true }), ["t3"], "nothing of t3+'s takes keys yet");
  win.__t3plusKeydown = (e) => { win.__order.push("t3plus"); e.preventDefault(); };
  assert.deepEqual(key(win, { key: "]", metaKey: true, shiftKey: true }), ["t3plus", "t3 skipped"]);
});

test("boot: in a page of another origin t3+'s keys are not put first", async (t) => {
  const svc = await service(t);
  const win = t3Page(t, svc.port, { url: "t3code://apple/index.html" });
  assert.equal(win.__t3plusKeysFirst, undefined);
  assert.equal(typeof win.__t3plusShowContextMenu, "function");
});

test("boot: the folder menu goes to the real bridge untouched until t3+ is loaded, then gets Move to profile", async (t) => {
  const { win, conn } = await connected(t);
  // Not loaded: the same items, the same arguments, the bridge's answer, nothing reported.
  win.__pick = "copy-path";
  assert.equal(await menu(win, PROJECT()), "copy-path");
  assert.deepEqual(plain(win.__menus.pop()), { ids: ["copy-path", "project-settings", "remove"], same: true, position: { x: 1, y: 2 }, source: "mouse", self: true });
  conn.send(load());
  await until(() => win.__t3plusInjected === true);
  // A project folder's menu: t3+'s submenu before T3's destructive items, and the pick told.
  win.__pick = "t3plus:move:p2";
  assert.equal(await menu(win, PROJECT()), "t3plus:move:p2");
  assert.deepEqual(plain(win.__menus.pop()), { ids: ["copy-path", "project-settings", "t3plus:move:menu", "remove|"], same: false, position: { x: 1, y: 2 }, source: "mouse", self: true });
  win.__pick = null;
  await menu(win, [{ id: "copy-path" }, { id: "project-settings" }]);
  assert.deepEqual(plain(win.__menus.pop()).ids, ["copy-path", "project-settings", "t3plus:move:menu"], "at the end without destructive items");
  assert.deepEqual(plain(win.__picks), ["t3plus:move:p2", null]);
  // Another menu, or no submenu from t3+: untouched, nothing told.
  await menu(win, [{ id: "copy", children: [{ id: "copy-path" }] }]);
  assert.equal(plain(win.__menus.pop()).same, true);
  win.__noMenu = true;
  await menu(win, PROJECT());
  assert.equal(plain(win.__menus.pop()).same, true);
  win.__t3plusApp.projectMenu = () => { throw new Error("broken"); };
  assert.equal(await menu(win, PROJECT()), null, "t3+ failing does not break T3's menu");
  assert.equal(plain(win.__menus.pop()).same, true);
  assert.deepEqual(plain(win.__picks), ["t3plus:move:p2", null]);
});

test("boot: load puts the styles first in the head, then the boot object, the stub and t3+, once", async (t) => {
  const { win, conn } = await loaded(t);
  const doc = win.document;
  assert.deepEqual([...doc.head.children].map((el) => el.id), ["t3plus-css", "t3plus-boot", "", "t3"]);
  assert.equal(win.getComputedStyle(doc.getElementById("root")).getPropertyValue("--t3plus-test").trim(), "1");
  assert.equal(win.__runs, 1);
  assert.equal(win.__t3plusBoot.version, "1");
  assert.equal(win.chrome.runtime.getManifest().version, "1", "the stub ran with that boot object");
  assert.equal(doc.querySelectorAll("script").length, 2, "no script element left behind");
  assert.deepEqual(key(win, { key: "]", metaKey: true, shiftKey: true }), ["t3plus", "t3 skipped"]);
  assert.deepEqual(key(win, { key: "k", metaKey: true }), ["t3plus", "t3"]);
  // The stub's notes go over the socket, not to the console.
  win.chrome.runtime.sendMessage({ url: "https://x/t3plus-home.json" }, () => {});
  win.__t3plusTell("health", { problems: [] });
  await until(() => conn.got.length === 3);
  assert.deepEqual(conn.got.slice(1), [
    { type: "note", text: '[t3plus]{"what":"ask","kind":"home","hidden":false}' },
    { type: "note", text: '[t3plus]{"what":"health","problems":[]}' },
  ]);
  assert.deepEqual(win.__debug, []);
});

test("boot: a load that comes while the document is parsed waits for it; a later off cancels it", async (t) => {
  const { win, conn } = await connected(t);
  const doc = win.document;
  Object.defineProperty(doc, "readyState", { value: "loading", configurable: true });
  conn.send(load());
  await sleep(50);
  assert.equal(win.__runs, undefined);
  delete doc.readyState;
  doc.dispatchEvent(new win.Event("DOMContentLoaded"));
  assert.equal(win.__runs, 1);

  Object.defineProperty(doc, "readyState", { value: "loading", configurable: true });
  conn.send(load("2"));
  conn.send({ type: "off" });
  await sleep(50);
  delete doc.readyState;
  doc.dispatchEvent(new win.Event("DOMContentLoaded"));
  assert.deepEqual([win.__runs, win.__t3plusApp.version], [1, "1"]);
});

test("boot: a load that fails is told to the service, and nothing is thrown into T3's page", async (t) => {
  const { win, conn } = await connected(t);
  let thrown = 0;
  win.addEventListener("error", () => { thrown += 1; });
  conn.send({ ...load(), js: "throw new Error('t3+ broke')" });
  await until(() => conn.got.length === 2);
  assert.deepEqual(conn.got[1], { type: "note", text: '[t3plus]{"what":"loadFailed","error":"Error: t3+ broke"}' });
  assert.equal(thrown, 0);
});

test("boot: a second load replaces t3+ in place: the old copy stopped, one stylesheet, no reload", async (t) => {
  const { win, conn } = await loaded(t);
  win.__mark = "same document";
  conn.send(load("2", "#root { --t3plus-test: 2; }"));
  await until(() => win.__runs === 2);
  const doc = win.document;
  assert.deepEqual([win.__stops, win.__t3plusApp.version, win.__t3plusBoot.version, win.__mark], [1, "2", "2", "same document"]);
  assert.equal(doc.querySelectorAll("#t3plus-css").length, 1);
  assert.equal(doc.head.firstElementChild.id, "t3plus-css");
  assert.equal(win.getComputedStyle(doc.getElementById("root")).getPropertyValue("--t3plus-test").trim(), "2");
  assert.deepEqual(key(win, { key: "]", metaKey: true, shiftKey: true }), ["t3plus", "t3 skipped"], "one listener, the new copy's");
  assert.equal(win.__reloads, 0);
});

test("boot: remove takes t3+ out, then reloads the page; off does nothing; a later load brings it back", async (t) => {
  const { win, conn } = await loaded(t);
  conn.send({ type: "remove" });
  await until(() => win.__t3plusInjected === false);
  const doc = win.document;
  // As main-loader.js does: t3+ stopped and its styles gone, then one reload.
  assert.deepEqual([win.__stops, win.__t3plusApp, doc.getElementById("t3plus-css"), win.__reloads], [1, null, null, 1]);
  assert.equal(win.getComputedStyle(doc.getElementById("root")).getPropertyValue("--t3plus-test").trim(), "");
  assert.deepEqual(key(win, { key: "]", metaKey: true, shiftKey: true }), ["t3"]);
  win.__pick = null;
  await menu(win, PROJECT());
  assert.equal(plain(win.__menus.pop()).same, true, "the menu is T3's own again");
  // A page without t3+ is not reloaded: an off, or a second remove.
  conn.send({ type: "off" });
  conn.send({ type: "remove" });
  await sleep(50);
  assert.deepEqual([win.__runs, win.__t3plusInjected, win.__reloads], [1, false, 1]);
  conn.send(load("3"));
  await until(() => win.__runs === 2);
  assert.deepEqual([win.__stops, win.__t3plusApp.version, doc.querySelectorAll("#t3plus-css").length, win.__reloads], [1, "3", 1, 1]);
});

test("boot: a remove waits for the document to be parsed, and reloads only once t3+ is out", async (t) => {
  const { win, conn } = await loaded(t);
  const doc = win.document;
  Object.defineProperty(doc, "readyState", { value: "loading", configurable: true });
  conn.send({ type: "remove" });
  await sleep(50);
  assert.deepEqual([win.__t3plusInjected, win.__reloads], [true, 0]);
  delete doc.readyState;
  doc.dispatchEvent(new win.Event("DOMContentLoaded"));
  assert.deepEqual([win.__stops, win.__t3plusInjected, doc.getElementById("t3plus-css"), win.__reloads], [1, false, null, 1]);
});

test("boot: the hub's messages reach window.__t3plusReceive; a broken one is dropped", async (t) => {
  const { win, conn } = await loaded(t);
  conn.ws.send("not json");
  conn.send({ type: "message", message: { kind: "feeds", feeds: { home: "h1" } } });
  conn.send({ type: "message", message: { kind: "update", info: { latest: "9.9.9", url: "u" } } });
  conn.send({ type: "message", message: { kind: "environment", env: { id: "e", label: "Mac", machine: "m" } } });
  await until(() => win.__t3plusBoot.environment);
  assert.equal(win.__t3plusFeeds.home, "h1");
  assert.deepEqual(plain(win.__t3plusBoot.update), { latest: "9.9.9", url: "u" });
  conn.send({ type: "message", message: { kind: "feeds", feeds: null } });
  conn.send({ type: "message", message: { kind: "keybindings", rules: [] } });
  await until(() => win.__t3plusBoot.keybindings);
});

test("boot: the hub's messages that come while a load waits for the document are kept, and handed to t3+ once it runs; an off drops them", async (t) => {
  const { win, conn } = await connected(t);
  const doc = win.document;
  Object.defineProperty(doc, "readyState", { value: "loading", configurable: true });
  conn.send(load());
  conn.send({ type: "message", message: { kind: "environment", env: { id: "e", label: "Mac", machine: "m" } } });
  conn.send({ type: "message", message: { kind: "feeds", feeds: { home: "h1" } } });
  await sleep(50);
  assert.equal(win.__runs, undefined);
  delete doc.readyState;
  doc.dispatchEvent(new win.Event("DOMContentLoaded"));
  assert.deepEqual([win.__runs, plain(win.__t3plusBoot.environment), win.__t3plusFeeds.home], [1, { id: "e", label: "Mac", machine: "m" }, "h1"]);
});

test("boot: messages kept for a load that an off cancelled are dropped with it", async (t) => {
  const { win, conn } = await connected(t);
  const doc = win.document;
  Object.defineProperty(doc, "readyState", { value: "loading", configurable: true });
  conn.send(load());
  conn.send({ type: "message", message: { kind: "feeds", feeds: { home: "old" } } });
  conn.send({ type: "off" });
  await sleep(50);
  delete doc.readyState;
  doc.dispatchEvent(new win.Event("DOMContentLoaded"));
  conn.send(load("2"));
  await until(() => win.__runs === 1);
  assert.equal(win.__t3plusFeeds?.home, "h0", "the load's own feeds, not the dropped message's");
});

test("boot: eval runs code in the page and sends back its value, awaited, or its error", async (t) => {
  const { win, conn } = await loaded(t);
  const cases = [
    ["window.__runs + 1", { ok: true, value: 2 }],
    ["new Promise((r) => setTimeout(() => r({ a: [1, 'x'] }), 20))", { ok: true, value: { a: [1, "x"] } }],
    ["undefined", { ok: true }],
    ["(() => { throw new Error('boom'); })()", { ok: false, error: "Error: boom" }],
    ["Promise.reject(new TypeError('no'))", { ok: false, error: "TypeError: no" }],
    ["(() => { const a = {}; a.a = a; return a; })()", { ok: false, error: "the result is not JSON" }],
  ];
  cases.forEach(([code], id) => conn.send({ type: "eval", id, code }));
  conn.send({ type: "eval", id: "syntax", code: "1 +" });
  // Statements run as a function body; a SyntaxError the code throws as it runs is not run again.
  conn.send({ type: "eval", id: "body", code: "const a = 2; return a * 3;" });
  conn.send({ type: "eval", id: "statement", code: "document.title;" });
  conn.send({ type: "eval", id: "once", code: "window.__n = (window.__n || 0) + 1, JSON.parse('{')" });
  await until(() => conn.got.filter((m) => m.type === "evalResult").length === cases.length + 4);
  const results = Object.fromEntries(conn.got.filter((m) => m.type === "evalResult").map(({ id, ok, value, error }) => [id, { ok, value, error }]));
  cases.forEach(([code, want], id) => assert.deepEqual(plain(results[id]), want, code));
  assert.equal(results.syntax.ok, false);
  assert.match(results.syntax.error, /SyntaxError/);
  assert.deepEqual(plain(results.body), { ok: true, value: 6 });
  assert.deepEqual(plain(results.statement), { ok: true });
  assert.equal(results.once.ok, false);
  assert.match(results.once.error, /SyntaxError/);
  assert.equal(win.__n, 1);
});

test("boot: visibility and focus changes are reported, each once", async (t) => {
  const { win, conn } = await connected(t);
  const doc = win.document;
  const focused = doc.hasFocus();
  Object.defineProperty(doc, "visibilityState", { value: "hidden", configurable: true });
  doc.dispatchEvent(new win.Event("visibilitychange"));
  doc.dispatchEvent(new win.Event("visibilitychange"));
  doc.hasFocus = () => !focused;
  win.dispatchEvent(new win.Event("focus"));
  delete doc.visibilityState;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  win.dispatchEvent(new win.Event("blur"));
  await until(() => conn.got.length === 4);
  await sleep(50);
  assert.deepEqual(conn.got.slice(1), [
    { type: "visibility", visible: false, focused },
    { type: "visibility", visible: false, focused: !focused },
    { type: "visibility", visible: true, focused: !focused },
  ]);
});

test("boot: after the service drops the page connects again and says t3+ is loaded; tell uses the new socket", async (t) => {
  const { svc, win } = await loaded(t);
  // The connection dropped (a sleep, say): back within the first retry.
  svc.last().ws.terminate();
  await until(() => svc.conns.length === 2, 2000);
  await until(() => svc.last().got.length);
  assert.equal(svc.last().got[0].t3plusLoaded, true);
  // The service restarted: nothing listens for a moment, then a new one on the same port.
  const port = svc.port;
  await svc.stop();
  await sleep(400);
  const next = await service(t, { port });
  await until(() => next.last()?.got.length, 4000);
  assert.deepEqual(next.last().got[0].type, "hello");
  win.__t3plusTell("health", { problems: [] });
  await until(() => next.last().got.length === 2);
  assert.equal(next.last().got[1].type, "note");
  assert.deepEqual(win.__debug, []);
});

test("boot: no reconnect storm: retries back off from 250 ms to every 5 s, sooner again once the service answered", async (t) => {
  // Each connection closed as it comes, with nothing said. The page's timers run at once here,
  // their asked delays noted.
  const svc = await service(t);
  svc.drop = true;
  const delays = [];
  const win = t3Page(t, svc.port, {
    before(w) {
      const real = w.setTimeout;
      w.setTimeout = (fn, ms, ...a) => { delays.push(ms); return real(fn, 1, ...a); };
    },
  });
  await until(() => svc.conns.length >= 9);
  assert.deepEqual(delays.slice(0, 8), [250, 500, 1000, 2000, 4000, 5000, 5000, 5000]);
  // A connection the service answered starts again from 250 ms when it drops.
  svc.drop = false;
  const before = svc.conns.length;
  await until(() => svc.conns.length > before && svc.last().got.length);
  svc.last().send({ type: "off" });
  await sleep(50);
  delays.length = 0;
  svc.drop = true;
  svc.last().ws.terminate();
  await until(() => delays.length >= 2);
  assert.deepEqual(delays.slice(0, 2), [250, 500]);
  assert.equal(win.__t3plusInjected, undefined);
});
