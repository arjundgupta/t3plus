#!/usr/bin/env node
// t3+'s service, for T3 Code builds that load a custom frontend. One long-lived process, run by
// the launch agent com.t3plus.service (through service.sh). T3's window shows t3+'s copy of its
// page (<home>/frontend, built by inject/frontend.mjs), whose boot script (inject/frontend-boot.js)
// connects here. This process loads t3+ into each such page, answers its notes and publishes the
// feeds (inject/hub.js, which the inspector route shares). It keeps the frontend in step with the
// installed T3, and takes the CLI's commands (on, off, status, eval, rebuild) on /control.
// It listens on 127.0.0.1 only, at the port in <home>/state/service.json, and asks for its token.
// With no page connected it has no timers: it only watches the app's folder.
//   node ~/.t3plus/inject/service.mjs
// SIGTERM and SIGINT end it and leave t3+ in the pages: they connect again to the next one.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, truncateSync, watch, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { appLayout, appProcesses, HOME, runsReplacedBinary, startTimes, t3Home as t3HomeOf } from "./app.mjs";
import { buildFrontend, bundledClientInfo, frontendState, refreshBoot } from "./frontend.mjs";
import { acceptWebSockets } from "./websocket.mjs";

const require = createRequire(import.meta.url);
const { APP_ORIGIN } = require("./page-hooks.js");
const LOG_CAP = 200_000;
// How long the hub outlives the last page: a reload connects again within this.
const LINGER_MS = 3000;
// T3's updater replaces the app in a few steps: the frontend is checked once they settle.
const SETTLE_MS = 1000;
const EVAL_MS = 60_000;
// The token comes as the WebSocket's subprotocol "t3plus.<token>", never in the URL: a URL
// that fails to connect is on the page's console.
const PROTOCOL = "t3plus.";

const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
/** Written whole: a reader never sees half a file. */
function writeAtomic(file, value, mode = 0o644) {
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 1), { mode });
  renameSync(`${file}.tmp`, file);
}
/** The service's files in state/. `off` is there while t3+ is off (the CLI writes it too). */
export const serviceFiles = (home) => ({ service: join(home, "state", "service.json"), status: join(home, "state", "service-status.json"), log: join(home, "state", "service.log"), err: join(home, "state", "service.err"), off: join(home, "state", "off-asked") });
const files = serviceFiles;
const sameToken = (given, token) => typeof given === "string" && given.length === token.length && timingSafeEqual(Buffer.from(given), Buffer.from(token));
function givenToken(headers) {
  const offered = String(headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim()).find((p) => p.startsWith(PROTOCOL));
  return offered ? offered.slice(PROTOCOL.length) : null;
}
const realOf = (path) => { try { return realpathSync(path); } catch { return path; } };
const listen = (server, port) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(server.address().port); });
});
// Loaded anew for each hub, as main-loader.js does: an update's files count from the next hub on.
// The old module is taken out of this one's children too, or each reload would be kept for good.
function fresh(file) {
  const path = require.resolve(file);
  const old = require.cache[path];
  delete require.cache[path];
  const loaded = require(file);
  const kids = require.cache[path]?.parent?.children;
  const at = old && kids ? kids.indexOf(old) : -1;
  if (at >= 0) kids.splice(at, 1);
  return loaded;
}
const versionOf = (home) => readJson(join(home, "extension", "package.json"))?.version ?? "0.0.0";

async function serve(home) {
  const paths = files(home);
  mkdirSync(join(home, "state"), { recursive: true });
  const startedAt = new Date().toISOString();
  const recent = [];
  let logSize = 0;
  try { logSize = statSync(paths.log).size; } catch {}
  // launchd's (or systemd's) file for this process's stderr (it appends to it): kept small as the log is.
  try { if (statSync(paths.err).size > LOG_CAP) truncateSync(paths.err, 0); } catch {}
  const log = (...a) => {
    const line = `${new Date().toISOString()} ${a.join(" ")}`;
    recent.push(line);
    if (recent.length > 40) recent.shift();
    try {
      if (logSize > LOG_CAP) { writeFileSync(paths.log, ""); logSize = 0; }
      appendFileSync(paths.log, `${line}\n`);
      logSize += line.length + 1;
    } catch {}
  };
  const t3Home = t3HomeOf(home);

  // Its port and token, made on the first run. A port taken by now gets a new one, and the
  // frontend is built again with it (below).
  const saved = readJson(paths.service);
  const token = /^[0-9a-f]{64}$/.test(saved?.token ?? "") ? saved.token : randomBytes(32).toString("hex");
  // A page: no Origin (T3's page sends none) or T3's own. The CLI: none. Both with the token.
  // Anything else is refused before a WebSocket opens.
  const authorize = (path, _query, headers) => {
    const origin = headers.origin;
    if (!sameToken(givenToken(headers), token)) return false;
    return (path === "/page" && (origin === undefined || origin === APP_ORIGIN)) || (path === "/control" && origin === undefined);
  };
  const server = createServer(acceptWebSockets(onSocket, { authorize }));
  let port;
  try {
    port = await listen(server, Number.isInteger(saved?.port) ? saved.port : 0);
  } catch (e) {
    if (e.code !== "EADDRINUSE") throw e;
    port = await listen(server, 0);
    log(`port ${saved.port} is taken: now ${port}`);
  }
  const service = { port, token };
  if (port !== saved?.port || token !== saved?.token) writeAtomic(paths.service, service, 0o600);

  let off = existsSync(paths.off);
  let ended = false;
  // t3+'s version, for the status: read again when `on` reads t3+'s files again.
  let version = versionOf(home);
  const pages = new Map(); // id -> { id, conn, visible, injected, hadT3plus, ready, queue, evals }
  const controls = new Set();
  let seq = 0;
  let evalSeq = 0;

  // --- the frontend ---------------------------------------------------------------------
  // The app it is built from: the one the last build named, or the one the CLI gives (rebuild).
  let bundle = readJson(join(home, "frontend", "t3plus-frontend.json"))?.bundlePath ?? null;
  let frontend = null; // frontendState(), for the status
  const build = () => {
    const { swapped, stamp } = buildFrontend({ bundle, home, service });
    if (swapped) log(`frontend built for T3 ${stamp.t3Version}${stamp.menu === "rewritten" ? "" : " (its menu call was not found: Move to profile is off)"}`);
    return swapped;
  };
  // The status file written again only when what it says of the frontend changed.
  const noteFrontend = (state = frontendState({ bundle, home, service, t3Home })) => {
    const before = JSON.stringify(frontend);
    frontend = state;
    if (JSON.stringify(frontend) !== before) writeStatus();
  };
  // T3 replaced (or its app.asar changed) while it runs, with a window open or not: its main
  // process still runs the old build, which a new page could not match. So the frontend is held
  // back while a T3 process from before the change runs, and follows once T3 starts again (or
  // has quit). What tells is on disk, not in this process, so a service started anew meanwhile
  // holds too: an app.asar newer than the process, or a process whose binary is no longer the
  // app's (an app renamed in keeps its old file times). Not when this process saw the change:
  // T3's updater starts the new app at once, maybe before the change is seen.
  let holding = false;
  // The last answer, by what it was worked out from: asked again for each page while held, it
  // costs no more ps or lsof runs until something changed.
  let lastOlder = { key: null, value: false };
  function olderAppRuns() {
    const real = realOf(bundle);
    const apps = appProcesses().filter((a) => a.bundle === bundle || realOf(a.bundle) === real);
    if (!apps.length) return false;
    let since = 0;
    try {
      const { asarMtimeMs } = bundledClientInfo(bundle);
      if (asarMtimeMs <= Date.now()) since = asarMtimeMs;
    } catch {}
    const inodes = apps.map((a) => { try { return statSync(a.binary).ino; } catch { return null; } });
    const key = JSON.stringify([since, apps.map((a) => a.pid), inodes]);
    if (lastOlder.key === key) return lastOlder.value;
    const value = (!!since && [...startTimes(apps.map((a) => a.pid)).values()].some((started) => started < since))
      || apps.some((a) => runsReplacedBinary(a.pid, a.binary) === true);
    lastOlder = { key, value };
    return value;
  }
  /**
   * Builds the frontend when the app changed (T3 reloads its window then), unless a T3 that
   * started before the change still runs. Whether it built. A failed build is logged, or
   * thrown with `rethrow`.
   */
  function checkFrontend({ rethrow = false } = {}) {
    let swapped = false;
    let state = null;
    try {
      if (bundle) {
        state = frontendState({ bundle, home, service, t3Home });
        if (state.upToDate) {
          holding = false;
        } else if (state.built && state.appChanged && olderAppRuns()) {
          if (!holding) log("T3 Code changed while it runs: t3+'s frontend follows when it starts again");
          holding = true;
          // Held, but its page must still find this service (its port or token may be new).
          if (refreshBoot({ home, service })) {
            log("frontend's boot stub made new for this service; T3's page kept as it is");
            swapped = true;
          }
        } else {
          swapped = build();
          holding = false;
        }
      }
    } catch (e) {
      state = null;
      log("frontend build failed:", e.message);
      if (rethrow) throw e;
    } finally {
      // Worked out again only when a build changed it, or it could not be worked out.
      noteFrontend(...(state && !swapped ? [state] : []));
    }
    return swapped;
  }
  // The folder the app is in: T3's updater puts a new app there in place of the old one. On
  // Linux, where a package manager replaces the files inside the app's folder instead, the
  // folder app.asar is in, for a new app.asar.
  let watcher = null;
  let watched = null;
  let settle = null;
  const watchTarget = (b) => {
    if (!b) return null;
    if (appLayout(b).mac) return { dir: dirname(b), name: basename(b) };
    const { asar } = appLayout(b);
    return { dir: dirname(asar), name: basename(asar) };
  };
  function watchBundle() {
    const dir = watchTarget(bundle)?.dir ?? null;
    if (dir === watched) return;
    watcher?.close();
    watcher = null;
    watched = dir;
    if (!dir) return;
    // The app's name as it is now: `rebuild` may name another app in the same folder.
    const onChange = (_event, file) => {
      if (!bundle || (file && file !== watchTarget(bundle)?.name)) return;
      clearTimeout(settle);
      settle = setTimeout(() => { settle = null; checkFrontend(); }, SETTLE_MS);
    };
    try {
      watcher = watch(dir, onChange);
      watcher.on("error", (e) => { log("watch failed:", e.message); watcher?.close(); watcher = null; watched = null; });
    } catch (e) {
      log("watch failed:", e.message);
      watched = null;
    }
  }

  // --- the hub --------------------------------------------------------------------------
  // There while a page is: with none it is ended, its timers and watchers with it.
  let hub = null;
  let hubEnd = null;
  const pageOf = (page) => ({ id: page.id, send: (message) => send(page, { type: "message", message }) });
  function theHub() {
    clearTimeout(hubEnd);
    hubEnd = null;
    hub ??= fresh("./hub.js").createHub({
      home,
      log,
      createFeeds: fresh("./feeds.js"),
      t3Version: () => frontend?.t3Version ?? "unknown",
      pages: () => [...pages.values()].filter((p) => p.injected).map(pageOf),
      // In use: shown and not minimized, as the page reports it.
      inUse: (id) => pages.get(id)?.visible === true,
    });
    return hub;
  }
  function endHub() {
    clearTimeout(hubEnd);
    hubEnd = null;
    hub?.dispose();
    hub = null;
  }

  // --- pages ----------------------------------------------------------------------------
  const send = (page, message) => page.conn.send(JSON.stringify(message));
  // t3+ into the page, as main-loader.js does: this machine's environment waited for briefly,
  // else handed over when T3's server answers. One load at a time per page.
  function load(page) {
    const run = page.queue.then(async () => {
      const gone = () => ended || off || !pages.has(page.id);
      if (gone()) return "skip";
      const h = theHub();
      const parts = h.bundle();
      if (!parts) throw new Error("t3+ files missing in ~/.t3plus");
      const asking = h.hostEnvironment();
      let timer;
      const environment = await Promise.race([asking, new Promise((r) => { timer = setTimeout(r, 400, null); })]);
      clearTimeout(timer);
      if (gone() || hub !== h) return "skip";
      if (!environment) asking.then((env) => { if (env && !gone()) pageOf(page).send({ kind: "environment", env }); });
      const { boot, feedTimes } = h.boot(environment);
      const again = page.injected || page.hadT3plus;
      send(page, { type: "load", boot, ...parts });
      page.injected = true;
      h.delivered(page.id, feedTimes);
      log(again ? "re-injected into" : "injected into", page.id);
      writeStatus();
      return again ? "re-injected" : "injected";
    });
    page.queue = run.catch(() => {});
    return run;
  }
  function hello(page, m) {
    page.visible = m.visible === true;
    page.hadT3plus = m.t3plusLoaded === true;
    page.ready = true; // from now on `on` loads into it; before, its hello does
    if (checkFrontend()) return; // T3 reloads its window into the new build
    if (off) {
      // Taken out here (and the page reloaded), if it still has it from before the off.
      send(page, { type: page.hadT3plus ? "remove" : "off" });
      page.hadT3plus = false;
      return;
    }
    load(page).catch((e) => log("load failed:", e.message));
  }
  function openPage(conn) {
    const page = { id: (seq += 1), conn, visible: false, injected: false, hadT3plus: false, ready: false, queue: Promise.resolve(), evals: new Map() };
    pages.set(page.id, page);
    clearTimeout(hubEnd);
    conn.onmessage = (text) => {
      let m;
      try { m = JSON.parse(text); } catch { return; }
      if (ended) return;
      if (m?.type === "hello") hello(page, m);
      else if (m?.type === "visibility") {
        // Focus alone changes nothing here: only whether the window is shown.
        if (page.visible !== (m.visible === true)) { page.visible = m.visible === true; writeStatus(); }
      }
      else if (m?.type === "note" && typeof m.text === "string" && !off) {
        if (m.text.startsWith('[t3plus]{"what":"loadFailed"')) log(`page ${page.id}: ${m.text.slice(8, 300)}`);
        theHub().onNote(pageOf(page), m.text);
      } else if (m?.type === "evalResult") page.evals.get(m.id)?.(m);
    };
    conn.onclose = () => {
      pages.delete(page.id);
      hub?.forget(page.id);
      for (const done of [...page.evals.values()]) done({ ok: false, error: "the page went away" });
      // No window for a while: the hub ends, and a frontend held back is looked at again.
      if (!pages.size && (hub || holding) && !ended) {
        hubEnd = setTimeout(() => {
          endHub();
          if (holding) checkFrontend();
        }, LINGER_MS);
      }
      writeStatus();
    };
    writeStatus();
  }

  // --- the CLI's commands ---------------------------------------------------------------
  const commands = {
    status: () => status(),
    // t3+'s files read anew (a new hub too), and every page's t3+ replaced in place.
    async on() {
      off = false;
      rmSync(paths.off, { force: true });
      endHub();
      version = versionOf(home);
      log("on");
      if (checkFrontend()) return { rebuilt: true, results: [] };
      const results = [];
      for (const page of pages.values()) {
        if (!page.ready) continue; // loaded when its hello comes
        try { results.push(`${page.id}:${await load(page)}`); } catch (e) { results.push(`${page.id}:error ${e.message}`); }
      }
      return { rebuilt: false, results };
    },
    // Out of every page (each reloads, clean), and kept out of new ones until `on` (autostart
    // sends one at T3's next launch).
    off() {
      off = true;
      writeFileSync(paths.off, String(Date.now()));
      const results = [];
      for (const page of pages.values()) {
        send(page, { type: "remove" });
        page.injected = false;
        page.hadT3plus = false;
        results.push(`${page.id}:removed`);
      }
      endHub();
      log("off");
      writeStatus();
      return { results };
    },
    // Dev: an expression's value in a page (the first one, unless `page` names one).
    eval({ code, page: id }) {
      const page = id === undefined ? pages.values().next().value : pages.get(id);
      if (!page) throw new Error("no T3 window is connected");
      if (typeof code !== "string") throw new Error("no code to run");
      const n = (evalSeq += 1);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => done({ ok: false, error: `the page did not answer within ${EVAL_MS / 1000} s` }), EVAL_MS);
        const done = (r) => {
          clearTimeout(timer);
          page.evals.delete(n);
          if (r.ok) resolve(r.value);
          else reject(new Error(String(r.error)));
        };
        page.evals.set(n, done);
        send(page, { type: "eval", id: n, code });
      });
    },
    // The frontend built now if it is not current: from the app at `bundle`, from now on, if given.
    rebuild({ bundle: next }) {
      if (next !== undefined) {
        if (typeof next !== "string") throw new Error("bundle must be a path");
        bundledClientInfo(next); // throws when it has no app.asar
        bundle = realOf(next);
        watchBundle();
      }
      if (!bundle) throw new Error("no T3 Code app known yet: give its bundle");
      const swapped = checkFrontend({ rethrow: true });
      return { swapped, frontend: status().frontend };
    },
  };
  function openControl(conn) {
    controls.add(conn);
    conn.onclose = () => controls.delete(conn);
    conn.onmessage = async (text) => {
      let m;
      try { m = JSON.parse(text); } catch { return; }
      if (ended) return;
      const { id, cmd, ...args } = m ?? {};
      let reply;
      try {
        if (!Object.hasOwn(commands, cmd)) throw new Error(`unknown command ${cmd}`);
        reply = { id, ok: true, result: await commands[cmd](args) };
      } catch (e) {
        reply = { id, ok: false, error: String(e?.message ?? e) };
      }
      conn.send(JSON.stringify(reply));
    };
  }
  // Let in by authorize (above): a page or the CLI.
  function onSocket(conn, { path }) {
    if (path === "/page") openPage(conn);
    else if (path === "/control") openControl(conn);
    else conn.close(1008);
  }

  // --- status ---------------------------------------------------------------------------
  function status() {
    const { built = false, upToDate = false, chosen = false, menu = null } = frontend ?? {};
    return {
      pid: process.pid,
      startedAt,
      version,
      t3Version: frontend?.t3Version ?? null,
      mode: "folder",
      port,
      pages: [...pages.values()].map((p) => ({ id: p.id, visible: p.visible, injected: p.injected })),
      off,
      log: recent.slice(-12),
      frontend: { built, upToDate, chosen, menu },
    };
  }
  function writeStatus(extra = {}) {
    if (ended && !extra.endedAt) return;
    try { writeAtomic(paths.status, { ...status(), ...extra }); } catch {}
  }

  log(`service started on 127.0.0.1:${port}${off ? " (t3+ is off)" : ""}`);
  watchBundle();
  checkFrontend();

  return {
    port,
    /** Ends it: t3+ stays in the pages, which connect again to the next service. */
    stop(why) {
      if (ended) return Promise.resolve();
      log("service ends:", why);
      ended = true;
      clearTimeout(settle);
      watcher?.close();
      endHub();
      for (const page of pages.values()) page.conn.close(1001);
      for (const conn of controls) conn.close(1001);
      writeStatus({ pid: null, pages: [], endedAt: new Date().toISOString() });
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** A connection to the running service's /control: request(cmd, args) gives its answer or throws. */
export async function connectControl({ home = HOME, timeoutMs = 3000 } = {}) {
  const saved = readJson(files(home).service);
  // Said to whoever comes from t3+ 0.24 or older, which had no service: how to set it up.
  const setUp = "(installed t3+ before 0.25? Run step 3 of the install in ~/.t3plus/README.md, then node ~/.t3plus/t3plus.mjs setup)";
  if (!saved?.port || !saved?.token) throw new Error(`the t3+ service has not run yet ${setUp}`);
  const ws = new WebSocket(`ws://127.0.0.1:${saved.port}/control`, `${PROTOCOL}${saved.token}`);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error("the t3+ service did not answer")); }, timeoutMs);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error(`the t3+ service is not running ${setUp}`)); };
  });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    const w = waiting.get(m?.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.ok) w.resolve(m.result);
    else w.reject(new Error(m.error));
  };
  ws.onclose = () => {
    for (const w of waiting.values()) w.reject(new Error("the t3+ service closed the connection"));
    waiting.clear();
  };
  return {
    request: (cmd, args = {}) => new Promise((resolve, reject) => {
      if (ws.readyState !== 1) return reject(new Error("the t3+ service closed the connection"));
      const id = (seq += 1);
      waiting.set(id, { resolve, reject });
      ws.send(JSON.stringify({ ...args, id, cmd }));
    }),
    close: () => ws.close(),
  };
}
/** One command to the running service: its answer, or it throws. */
export async function control(cmd, args = {}, options = {}) {
  const c = await connectControl(options);
  try { return await c.request(cmd, args); } finally { c.close(); }
}

async function main() {
  const service = await serve(HOME);
  const end = (why) => {
    service.stop(why).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on("SIGTERM", () => end("SIGTERM"));
  process.on("SIGINT", () => end("SIGINT"));
}

const isMain = (() => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (isMain) {
  main().catch((error) => {
    try { appendFileSync(files(HOME).log, `${new Date().toISOString()} service failed: ${error && error.message}\n`); } catch {}
    console.error(`t3+: ${String((error && error.message) || error)}`);
    process.exitCode = 1;
  });
}
