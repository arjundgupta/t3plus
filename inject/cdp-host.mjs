#!/usr/bin/env node
// t3+'s loader for T3 Code builds that no longer open Node's inspector (T3 0.1.14 and later
// turned Electron's EnableNodeCliInspectArguments fuse off). There T3 runs with Chromium's
// DevTools port on (--remote-debugging-port, on 127.0.0.1; autostart.mjs starts it so), and
// this process, one per app launch, does from outside what inject/main-loader.js does from
// inside older builds: loads t3+ into the app's page, again after each reload, answers the
// page's notes and publishes the feeds (inject/hub.js, which both share). It ends when the app
// quits.
//   node ~/.t3plus/inject/cdp-host.mjs --pid <T3's main pid> --port <its DevTools port>
// Signals: SIGTERM and SIGINT end it and leave the page as it is (t3plus.mjs on ends it so, then
// starts a new host, which loads every file anew), SIGUSR2 takes t3+ out of the page and ends
// (t3plus.mjs off), SIGHUP loads the page's files again and keeps this host's own code.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HOME, alive, appVersion, devtoolsVersion, isHost } from "./app.mjs";

const require = createRequire(import.meta.url);
const STATE = join(HOME, "state");
export const HOST_FILE = join(STATE, "cdp-host.json");
const LOG_FILE = join(STATE, "cdp-host.log");

/** The app page's origin from its address: T3's own scheme (t3code://app), not a sign-in page's. */
export const appOriginOf = (url) => {
  const m = /^((?:t3code|t3)[\w-]*:\/\/[^/?#]+)(?:[/?#]|$)/.exec(String(url));
  return m ? m[1] : null;
};

/** t3+ out of a page: its app stopped, its styles gone (the page reloads after). */
export const REMOVE = `(() => { try { window.__t3plusApp?.stop(); } catch {} document.getElementById("t3plus-css")?.remove(); const s = window.__t3plusSheet; if (s) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== s); })();0`;

// T3 handles its thread keys (Cmd+Shift+[ and ]) at the window, in the capture phase, and
// stops them there; t3+'s profiles keep them to the open profile's threads, so t3+ must see
// them first. A window listener added before T3's own runs before it: in each new document,
// by a script that runs before the page's; in the document there now, by moving the
// window's capture listeners for keys (T3's) behind it. It hands keys to
// window.__t3plusKeydown, which t3+ sets; T3 skips a key t3+ took (defaultPrevented).
const KEYS_LISTENER = `(e) => { const f = window.__t3plusKeydown; if (typeof f === "function") { try { f(e); } catch {} } }`;
export const keysFirstOnLoad = (origin) => `(() => {
  const at = location.href;
  if (window.top !== window || (at !== ${JSON.stringify(origin)} && !at.startsWith(${JSON.stringify(`${origin}/`)})) || window.__t3plusKeysFirst) return;
  window.__t3plusKeysFirst = ${KEYS_LISTENER};
  window.addEventListener("keydown", window.__t3plusKeysFirst, true);
})();`;
// getEventListeners is DevTools' own (the command-line API): the page cannot list its listeners.
export const KEYS_FIRST_NOW = `(() => {
  if (window.__t3plusKeysFirst) return "already";
  const first = ${KEYS_LISTENER};
  const theirs = (typeof getEventListeners === "function" ? getEventListeners(window).keydown || [] : []).filter((l) => l.useCapture);
  for (const l of theirs) window.removeEventListener("keydown", l.listener, true);
  window.__t3plusKeysFirst = first;
  window.addEventListener("keydown", first, true);
  for (const l of theirs) window.addEventListener("keydown", l.listener, { capture: true, passive: l.passive, once: l.once });
  return "moved " + theirs.length;
})()`;

// T3's native menu for a project folder gets t3+'s "Move to profile" submenu, as main-loader.js
// does from T3's main process on older builds. Here from the page: T3's page asks its preload's
// desktopBridge.showContextMenu(items, position, source) for each menu, and that object can be
// changed only when T3 runs with --enable-features=ContextBridgeMutability (t3+ starts it so).
// Without it (frozen), nothing changes: a folder still moves by dragging it onto a profile.
export const PROJECT_MENU = `(() => {
  const bridge = window.desktopBridge;
  if (!bridge || typeof bridge.showContextMenu !== "function") return "no bridge";
  if (window.__t3plusMenuOwn) return "already";
  if (Object.isFrozen(bridge)) return "frozen";
  const own = bridge.showContextMenu;
  const isProjectMenu = (items) => Array.isArray(items) && items.some((i) => i && i.id === "copy-path") && items.some((i) => i && i.id === "project-settings");
  const wrapped = async (items, ...rest) => {
    let input = items;
    try {
      const extra = window.__t3plusInjected && isProjectMenu(items) ? window.__t3plusApp?.projectMenu?.() ?? null : null;
      if (extra && typeof extra.id === "string" && Array.isArray(extra.children)) {
        // Before T3's destructive items (kept last, after their separator), else at the end.
        const at = items.findIndex((i) => i && i.destructive === true);
        input = [...items];
        if (at >= 0) input[at] = { ...input[at], separatorBefore: true };
        input.splice(at < 0 ? input.length : at, 0, extra);
      }
    } catch {}
    const picked = await own(input, ...rest);
    // Told whenever t3+'s submenu was in it, a pick of its or not (T3 ignores ids it does not know).
    if (input !== items) { try { window.__t3plusApp?.projectMenuPick?.(typeof picked === "string" && picked.startsWith("t3plus:") ? picked : null); } catch {} }
    return picked;
  };
  try { bridge.showContextMenu = wrapped; } catch {}
  if (bridge.showContextMenu !== wrapped) return "read-only";
  window.__t3plusMenuOwn = own;
  return "added";
})()`;

/** A DevTools connection: send(method, params, sessionId), on(listener), close(). */
export async function connectCdp(url, { timeoutMs = 5000 } = {}) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("DevTools connection timed out")); }, timeoutMs);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("DevTools connection failed")); };
  });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  let closed = false;
  let onClosed;
  const done = new Promise((r) => { onClosed = r; });
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id !== undefined && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || "DevTools error"));
      else p.resolve(m.result ?? {});
      return;
    }
    for (const fn of [...listeners]) { try { fn(m); } catch {} }
  };
  ws.onclose = () => {
    closed = true;
    for (const p of pending.values()) p.reject(new Error("the DevTools connection closed"));
    pending.clear();
    onClosed();
  };
  return {
    send(method, params = {}, sessionId) {
      if (closed) return Promise.reject(new Error("the DevTools connection closed"));
      return new Promise((resolve, reject) => {
        const n = (id += 1);
        pending.set(n, { resolve, reject });
        ws.send(JSON.stringify(sessionId ? { id: n, method, params, sessionId } : { id: n, method, params }));
      });
    },
    on: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    close: () => { try { ws.close(); } catch {} },
    closed: done,
  };
}

/**
 * The loader over DevTools. `cdp` is connectCdp()'s, at the browser level. Testable with a
 * stand-in for it (test/cdpHost.test.js).
 */
export function createCdpHost({ cdp, home = HOME, log, inUse = () => true, t3Version = () => "unknown", createHub, createFeeds, origin: fixedOrigin = null }) {
  const pages = new Map(); // targetId -> { id, targetId, sessionId, url, origin, injected }
  let seq = 0;
  let disposed = false;
  // T3's own scheme, fixed by the first app page found (or given: the tests' web origin).
  const originOf = (url) => {
    if (!fixedOrigin) return appOriginOf(url);
    const u = String(url);
    return u === fixedOrigin || u.startsWith(`${fixedOrigin}/`) ? fixedOrigin : null;
  };
  let appOrigin = fixedOrigin;
  const isApp = (url) => {
    const origin = originOf(url);
    return origin !== null && (appOrigin === null || origin === appOrigin);
  };
  const guard = (origin) => `if (location.href !== ${JSON.stringify(origin)} && !location.href.startsWith(${JSON.stringify(`${origin}/`)})) throw new Error("t3+: not the app page");\n`;
  async function evaluate(page, code, { commandLineAPI = false } = {}) {
    const r = await cdp.send("Runtime.evaluate", { expression: guard(page.origin) + code, awaitPromise: true, returnByValue: true, includeCommandLineAPI: commandLineAPI }, page.sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split("\n")[0] ?? r.exceptionDetails.text ?? "page error");
    return r.result?.value;
  }
  const pageOf = (page) => ({ id: page.id, run: (code) => evaluate(page, code) });
  const hub = createHub({
    home,
    log,
    createFeeds,
    t3Version,
    pages: () => [...pages.values()].filter((p) => p.injected && isApp(p.url)).map(pageOf),
    inUse: (id) => {
      const page = [...pages.values()].find((p) => p.id === id);
      return page ? inUse(page) : false;
    },
  });

  async function inject(page) {
    // Asked again after each wait: by then the page may show something else, or be gone.
    const gone = () => disposed || !pages.has(page.targetId) || !isApp(page.url);
    if (gone()) return "skip";
    const files = hub.bundle();
    if (!files) throw new Error("t3+ files missing in ~/.t3plus");
    // A copy already running (a re-run of `on`, new files) is stopped first: no reload needed.
    // Its styles stay until the new ones replace them, so the page is never unstyled.
    const replaced = await evaluate(page, `(async () => {
      if (!window.__t3plusInjected) return false;
      if (window.__t3plusApp) { try { window.__t3plusApp.stop(); } catch {} window.__t3plusApp = null; }
      window.__t3plusInjected = false;
      return true;
    })()`);
    if (gone()) return "skip";
    const asking = hub.hostEnvironment();
    const environment = await Promise.race([asking, new Promise((r) => setTimeout(() => r(null), 400))]);
    if (gone()) return "skip";
    if (!environment) asking.then((env) => env && !gone() && evaluate(page, `window.__t3plusBoot && (window.__t3plusBoot.environment = ${JSON.stringify(env)});0`).catch(() => {}));
    const { boot, feedTimes } = hub.boot(environment);
    // T3's thread keys come first to t3+ (profiles keep them to the open profile's threads):
    // see KEYS_FIRST. In this document now; in each new one, by the script added at attach.
    await evaluate(page, KEYS_FIRST_NOW, { commandLineAPI: true }).catch((e) => log("keys:", e && e.message));
    // Its styles where Electron's insertCSS put them on older builds: before the page's own
    // sheets, so T3's rules still win ties as they always did. A page whose policy refused
    // inline styles gets a constructed sheet instead (after the page's own).
    await evaluate(page, `(() => {
      const css = ${JSON.stringify(files.css)};
      let el = document.getElementById("t3plus-css");
      if (!el) { el = document.createElement("style"); el.id = "t3plus-css"; }
      if (el.textContent !== css) el.textContent = css;
      const head = document.head || document.documentElement;
      if (head.firstChild !== el) head.insertBefore(el, head.firstChild);
      const sheet = window.__t3plusSheet;
      if (el.sheet && el.sheet.cssRules.length) {
        if (sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== sheet);
      } else {
        el.remove();
        const own = sheet || (window.__t3plusSheet = new CSSStyleSheet());
        own.replaceSync(css);
        if (!document.adoptedStyleSheets.includes(own)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, own];
      }
      window.__t3plusBoot = ${JSON.stringify(boot)};
    })();\n${files.stub}\n;window.__t3plusInjected = true;\n${files.js}\n;0`);
    page.injected = true;
    hub.delivered(page.id, feedTimes);
    const menu = await evaluate(page, PROJECT_MENU).catch((e) => `error ${e && e.message}`);
    if (menu !== "already" && menu !== page.menu) log(`project menu in ${page.id}:`, menu === "added" ? "Move to profile added" : `${menu}, Move to profile off`);
    page.menu = menu === "already" ? page.menu : menu;
    log(replaced ? "re-injected into" : "injected into", page.id);
    writeStatus();
    return replaced ? "re-injected" : "injected";
  }
  // One injection at a time per page, as in main-loader.js.
  const injecting = new Map();
  function injectOnce(page) {
    const before = injecting.get(page.targetId);
    const ready = before ? Promise.race([before, new Promise((r) => setTimeout(r, 5000))]) : Promise.resolve();
    const run = ready.then(() => inject(page));
    const settled = run.then(() => {}, () => {});
    injecting.set(page.targetId, settled);
    settled.then(() => { if (injecting.get(page.targetId) === settled) injecting.delete(page.targetId); });
    return run;
  }

  /** Attaches to an app page and loads t3+ into it; the same promise for a page already being attached. */
  function attach(info) {
    const known = pages.get(info.targetId);
    if (known) return known.ready;
    if (disposed || info.type !== "page" || !isApp(info.url)) return Promise.resolve("skip");
    appOrigin ??= originOf(info.url);
    const page = { id: (seq += 1), targetId: info.targetId, sessionId: null, url: info.url, origin: appOrigin, injected: false, ready: null, mainFrame: info.targetId, mainContext: null, live: false };
    pages.set(info.targetId, page);
    page.ready = (async () => {
      try {
        const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: info.targetId, flatten: true });
        page.sessionId = sessionId;
        await cdp.send("Page.enable", {}, sessionId);
        const tree = await cdp.send("Page.getFrameTree", {}, sessionId).catch(() => null);
        page.mainFrame = tree?.frameTree?.frame?.id ?? info.targetId;
        // Its contexts are announced as Runtime is enabled: the main frame's own is noted. So
        // are the console lines it logged before (V8 keeps them until the page navigates), all
        // before this answer: t3+'s notes count from here on, as a loader that was there hears them.
        await cdp.send("Runtime.enable", {}, sessionId);
        page.live = true;
        const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: keysFirstOnLoad(page.origin) }, sessionId).catch(() => ({}));
        page.keysScript = identifier ?? null;
        return await injectOnce(page);
      } catch (e) {
        log("attach failed:", String(e && e.message).slice(0, 160));
        if (!page.sessionId && pages.get(info.targetId) === page) pages.delete(info.targetId);
        return `error ${e && e.message}`;
      }
    })();
    return page.ready;
  }
  function forget(targetId) {
    const page = pages.get(targetId);
    if (!page) return;
    pages.delete(targetId);
    hub.forget(page.id);
    writeStatus();
  }
  const pageBySession = (sessionId) => [...pages.values()].find((p) => p.sessionId === sessionId) ?? null;
  const off = cdp.on((m) => {
    if (disposed) return;
    const p = m.params ?? {};
    switch (m.method) {
      case "Target.targetCreated":
      case "Target.targetInfoChanged": {
        const info = p.targetInfo;
        if (!info || info.type !== "page") break;
        const page = pages.get(info.targetId);
        if (!page) { if (isApp(info.url)) attach(info).catch(() => {}); break; }
        page.url = info.url;
        // Gone to another page: t3+ went with the old document, and the guard keeps it out of the new one.
        if (!isApp(info.url)) page.injected = false;
        break;
      }
      case "Target.targetDestroyed": forget(p.targetId); break;
      case "Target.detachedFromTarget": { const page = pageBySession(p.sessionId); if (page) forget(page.targetId); break; }
      case "Page.loadEventFired": {
        const page = pageBySession(m.sessionId);
        if (page) { page.injected = false; injectOnce(page).catch((e) => log("inject failed:", e && e.message)); }
        break;
      }
      case "Page.frameNavigated": {
        // A new document in the page's main frame: t3+ is gone from it until the load event.
        const page = pageBySession(m.sessionId);
        if (page && p.frame && !p.frame.parentId) { page.url = p.frame.url ?? page.url; page.mainFrame = p.frame.id ?? page.mainFrame; page.injected = false; }
        break;
      }
      case "Runtime.executionContextCreated": {
        const page = pageBySession(m.sessionId);
        const aux = p.context?.auxData ?? {};
        if (page && aux.isDefault === true && aux.frameId === page.mainFrame) page.mainContext = p.context.id;
        break;
      }
      case "Runtime.executionContextDestroyed": {
        const page = pageBySession(m.sessionId);
        if (page && p.executionContextId === page.mainContext) page.mainContext = null;
        break;
      }
      case "Runtime.executionContextsCleared": {
        const page = pageBySession(m.sessionId);
        if (page) page.mainContext = null;
        break;
      }
      case "Runtime.consoleAPICalled": {
        const page = pageBySession(m.sessionId);
        const text = p.args?.[0]?.value;
        // The stand-in's notes (console.debug "[t3plus]{…}"), from the page's own document only:
        // not from a frame in it (an app or a page an agent made, shown in T3), nor told again
        // (the ones from before this host, replayed as it attached).
        if (page?.live && typeof text === "string" && text.startsWith("[t3plus]") && isApp(page.url) && page.mainContext !== null && p.executionContextId === page.mainContext) hub.onNote(pageOf(page), text);
        break;
      }
      default:
    }
  });

  // What `t3plus.mjs status` shows, and how a second `on` finds this host.
  const recent = [];
  function note(...a) {
    const line = `${new Date().toISOString()} ${a.join(" ")}`;
    recent.push(line);
    if (recent.length > 40) recent.shift();
    return line;
  }
  let statusTimer = null;
  function writeStatus() {
    if (statusTimer || disposed) return;
    statusTimer = setTimeout(() => { statusTimer = null; status.write?.(); }, 50);
    statusTimer.unref?.();
  }
  const status = { write: null };

  return {
    hub,
    pages,
    note,
    recent,
    status,
    async start() {
      await cdp.send("Target.setDiscoverTargets", { discover: true });
      const { targetInfos = [] } = await cdp.send("Target.getTargets");
      const results = [];
      for (const info of targetInfos) {
        if (info.type !== "page" || !isApp(info.url)) continue;
        const result = await attach(info);
        results.push(`${pages.get(info.targetId)?.id ?? "?"}:${result}`);
      }
      return results;
    },
    /** Loads t3+'s files again into every app page (`on` with new files). */
    async reinject() {
      const results = [];
      for (const page of pages.values()) {
        try { results.push(`${page.id}:${await injectOnce(page)}`); } catch (e) { results.push(`${page.id}:error ${e && e.message}`); }
      }
      return results;
    },
    /** `off`: t3+ out of every app page (each reloads, clean), then nothing more from here. */
    async remove() {
      for (const page of pages.values()) {
        if (!page.sessionId) continue;
        if (page.keysScript) await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: page.keysScript }, page.sessionId).catch(() => {});
        try { await evaluate(page, REMOVE); } catch {}
        try { await cdp.send("Page.reload", {}, page.sessionId); } catch {}
      }
      this.dispose();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(statusTimer);
      statusTimer = null;
      off();
      hub.dispose();
      for (const page of pages.values()) { if (page.sessionId) cdp.send("Target.detachFromTarget", { sessionId: page.sessionId }).catch(() => {}); }
    },
  };
}

// --- the process --------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--pid") out.pid = Number(argv[(i += 1)]);
    else if (argv[i] === "--port") out.port = Number(argv[(i += 1)]);
    else if (argv[i] === "--again") out.again = Number(argv[(i += 1)]);
  }
  return out;
}
/** The host recorded for this app launch, if its process still runs it. */
export function runningHost(appPid, file = HOST_FILE) {
  try {
    const h = JSON.parse(readFileSync(file, "utf8"));
    return h && h.appPid === appPid && isHost(h.pid) ? h : null;
  } catch {
    return null;
  }
}

/**
 * One host per app launch: taken with a lock file (made exclusively), so an autostart and an
 * `on` starting at the same moment do not both load t3+. A lock left by a host that died is
 * taken over, also when its pid names another process by now. Returns a release function, or
 * null when a live host holds it.
 */
export function takeLock(file = join(STATE, "cdp-host.lock")) {
  for (let i = 0; i < 2; i += 1) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => { try { if (readFileSync(file, "utf8").trim() === String(process.pid)) unlinkSync(file); } catch {} };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let seen = null;
      try { seen = readFileSync(file, "utf8"); } catch {}
      const holder = Number(seen?.trim());
      if (holder && holder !== process.pid && isHost(holder)) return null;
      // Only the lock that was read: another host may have taken it over while isHost ran ps.
      try { if (seen !== null && readFileSync(file, "utf8") === seen) unlinkSync(file); } catch {}
    }
  }
  return null;
}

async function main() {
  const { pid: appPid, port, again } = parseArgs(process.argv.slice(2));
  // A host started by one whose connection dropped (--again): not after an `off` just now.
  const takingOver = Number.isInteger(again);
  if (takingOver && offAsked()) return;
  if (!Number.isInteger(appPid) || !Number.isInteger(port)) throw new Error("usage: cdp-host.mjs --pid <T3 pid> --port <DevTools port>");
  mkdirSync(STATE, { recursive: true });
  try { if (statSync(LOG_FILE).size > 200_000) writeFileSync(LOG_FILE, ""); } catch {}
  let release = takeLock();
  if (!release) {
    // Held by the host of an app launch that is over (T3 restarted while it was still ending).
    // Signalled only while its pid still runs a host: never a process that got that pid since.
    const before = (() => { try { return JSON.parse(readFileSync(HOST_FILE, "utf8")); } catch { return null; } })();
    if (before?.pid && before.appPid !== appPid && !alive(before.appPid) && isHost(before.pid)) {
      try { process.kill(before.pid, "SIGTERM"); } catch {}
      await new Promise((r) => setTimeout(r, 800));
      release = takeLock();
    }
  }
  if (!release) { console.log("t3+: another host is loading t3+ already"); return; }
  process.on("exit", release);
  const version = await devtoolsVersion(port);
  if (!version) throw new Error(`nothing answers as DevTools on port ${port}`);
  const cdp = await connectCdp(version.ws);
  const { createHub } = require("./hub.js");
  const createFeeds = require("./feeds.js");
  let host = null;
  const log = (...a) => {
    const line = host ? host.note(...a) : `${new Date().toISOString()} ${a.join(" ")}`;
    try { appendFileSync(LOG_FILE, `${line}\n`); } catch {}
  };
  let t3v = null;
  const t3Version = () => (t3v ??= appVersionOf(appPid) ?? "unknown");
  host = createCdpHost({ cdp, log, t3Version, createHub, createFeeds });
  const startedAt = new Date().toISOString();
  let ending = false;
  let gaveUp = false;
  // Once it is ending, only its last word (no pid) is written: no later note says it still runs.
  const writeHostFile = (extra = {}) => {
    if (ending && extra.pid !== null) return;
    const data = { pid: process.pid, appPid, port, version: host.hub.version, t3Version: t3Version(), startedAt, injected: [...host.pages.values()].filter((p) => p.injected).map((p) => p.id), log: host.recent.slice(-12), ...extra };
    try {
      writeFileSync(`${HOST_FILE}.tmp`, JSON.stringify(data, null, 1));
      renameSync(`${HOST_FILE}.tmp`, HOST_FILE);
    } catch {}
  };
  host.status.write = () => writeHostFile();
  writeHostFile();
  const end = (code, why, then) => {
    if (ending) return;
    ending = true;
    log("host ends:", why);
    try { host.dispose(); } catch {}
    writeHostFile({ pid: null, endedAt: new Date().toISOString(), ...(gaveUp ? { gaveUp: true } : {}) });
    release();
    cdp.close();
    try { then?.(); } catch (e) { log("could not start a new host:", e?.message ?? e); }
    setTimeout(() => process.exit(code), 100).unref();
  };
  // The socket can drop while T3 runs on (the Mac going to sleep, say). A fresh host takes over
  // once the port answers again (the same command, after this one let go of the lock), and t3+
  // stays loaded. Only T3 quitting ends this launch's host. Counted in tries, not by the clock:
  // a Mac asleep for hours would run any deadline out before the first check.
  let dropped = false;
  const lost = async () => {
    dropped = true;
    // Hosts that keep losing it within a minute of starting: stop after a few, `on` starts one again.
    const next = Date.now() - Date.parse(startedAt) < 60_000 ? (again ?? 0) + 1 : 0;
    for (let i = 0; i < 60 && !ending && alive(appPid); i += 1) {
      if ((await devtoolsVersion(port)) && alive(appPid) && !ending) {
        // Said in its last host file too: autostart's watch does not start another then.
        if (next > 3) { gaveUp = true; return end(0, "the DevTools connection keeps closing; run on to load t3+ again"); }
        return end(0, "the DevTools connection closed while T3 runs; a new host takes over", () => {
          const out = openSync(join(STATE, "cdp-host.out"), "a");
          const args = [...process.execArgv, process.argv[1], "--pid", String(appPid), "--port", String(port), "--again", String(next)];
          spawn(process.execPath, args, { detached: true, stdio: ["ignore", out, out], env: process.env }).unref();
          closeSync(out);
        });
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    end(0, "T3 closed");
  };
  process.on("SIGHUP", () => { host.reinject().then((r) => { log("on:", r.join(", ") || "no app page"); writeHostFile(); }); });
  // `off`: with the connection gone, t3+ is left in the page for `off` to take out itself.
  process.on("SIGUSR2", () => { if (dropped) end(0, "off"); else host.remove().finally(() => end(0, "off")); });
  process.on("SIGTERM", () => end(0, "SIGTERM"));
  process.on("SIGINT", () => end(0, "SIGINT"));
  cdp.closed.then(lost);
  // The app's process gone without the socket closing first (a crash): checked now and then.
  setInterval(() => { if (!alive(appPid)) end(0, "T3 is gone"); }, 5000).unref();
  if (takingOver && offAsked()) return end(0, "off");
  const results = await host.start();
  log("start:", results.join(", ") || "no app page yet");
  writeHostFile();
  // Kept alive by the DevTools socket until T3 quits.
}

/** `off` leaves a note until the next `on`: a host taking over after a dropped connection stays out. */
export const OFF_FILE = join(STATE, "off-asked");
function offAsked() {
  return existsSync(OFF_FILE); // until the next `on`
}

/** The running app's version, from its bundle's Info.plist. */
function appVersionOf(pid) {
  try {
    const out = execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const bundle = out.replace(/\/Contents\/MacOS\/[^/]+$/, "");
    return bundle !== out ? appVersion(bundle) : null;
  } catch {
    return null;
  }
}

const isMain = (() => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (isMain) {
  main().catch((error) => {
    try { appendFileSync(LOG_FILE, `${new Date().toISOString()} host failed: ${error && error.message}\n`); } catch {}
    console.error(`t3+: ${String((error && error.message) || error)}`);
    process.exitCode = 1;
  });
}
