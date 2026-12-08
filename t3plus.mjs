#!/usr/bin/env node
// t3+ inside the T3 Code desktop app.
//   node ~/.t3plus/t3plus.mjs on        inject into the running app (autostart does this at each launch)
//   node ~/.t3plus/t3plus.mjs off       remove it and reload the app window
//   node ~/.t3plus/t3plus.mjs status    show windows and the loader's log
//   node ~/.t3plus/t3plus.mjs relaunch  restart T3 Code with its DevTools port on (newer T3 builds need it)
//   node ~/.t3plus/t3plus.mjs launch    open T3 Code, with its DevTools port on where the build needs it
// Two ways in, by T3 build. Older builds: it briefly opens Node's inspector on 127.0.0.1:9229 in
// the app's main process and closes it again. Newer builds turned that off (Electron's
// EnableNodeCliInspectArguments fuse): there T3 runs with Chromium's DevTools port on 127.0.0.1,
// and a process of t3+'s own (inject/cdp-host.mjs) loads t3+ into the app's page through it.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { appProcesses, findDevtools, inspectorAllowed, isHost, launchWithDevtools, relaunchWithDevtools } from "./inject/app.mjs";

const HOME = join(homedir(), ".t3plus");
// Where SIGUSR1 opens T3's inspector: Node's default port (another one only for the tests' stand-in app).
const PORT = Number(process.env.T3PLUS_INSPECTOR_PORT) || 9229;
// How long T3 has to open its inspector once signalled (its main thread may be busy at launch:
// a dialog, a menu; a wait past the first seconds is said), until when one that opens later is
// still looked for (to close it), and when this script gives up altogether.
const OPEN_QUIET_MS = 5_000;
const OPEN_WAIT_MS = 30_000;
const LATE_OPEN_MS = 40_000;
const GIVE_UP_MS = 45_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Closes T3's inspector from inside it, once the reply is out. `require` is the inspector's
 * command-line API, there only while an evaluation runs (T3's main module has no global one),
 * so the inspector module is taken at once, never inside a timer.
 */
export const CLOSE_INSPECTOR = "(() => { clearTimeout(globalThis.__t3plusInspectorTimer); const i = require('inspector'); setTimeout(() => i.close(), 50); return 0; })()";
/**
 * A dead man's switch inside T3: it closes its inspector itself `ms` from now, whatever happens
 * to this script (a hang, a kill -9). A previous run's timer is replaced, so it cannot cut this run short.
 */
export const deadMansSwitch = (ms) =>
  `(() => { const i = require('inspector'); clearTimeout(globalThis.__t3plusInspectorTimer); globalThis.__t3plusInspectorTimer = setTimeout(() => { try { i.close(); } catch {} }, ${Math.max(0, Math.floor(ms))}); return 0; })()`;

/**
 * The running app: this user's, launched by launchd, its binary run as the app. Not T3's own
 * server, `t3` command or background service, which run that binary as Node (inject/app.mjs).
 */
function theApp() {
  const apps = appProcesses();
  if (apps.length !== 1) throw new Error(`expected one running T3 Code app, found ${apps.length}`);
  return apps[0];
}
const mainPid = () => theApp().pid;
/**
 * The inspector's targets on the port: null when nothing is there, [] when what is there gives
 * no inspector's list (it never answers, or answers something else). Either way at once: a
 * listener that never answers must not hang this script, nor autostart behind it.
 */
export async function targets(port = PORT) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })).json();
    return Array.isArray(list) ? list : [];
  } catch (error) {
    return error?.name === "TimeoutError" || error instanceof SyntaxError ? [] : null;
  }
}
/** The targets once an inspector answers, or null at `until` (a Date.now() time). */
async function targetsBy(until) {
  let list = await targets();
  while (!list && Date.now() < until) {
    await sleep(100);
    list = await targets();
  }
  return list;
}
// T3's inspector names its process: "<…>/T3 Code (Nightly)[<pid>]". Anything else
// on the port (a "node --inspect" session, another Electron app) is not ours to
// inject into, nor to close.
export const isT3 = (list, pid) => Array.isArray(list) && list.length > 0 && list.every((t) => String(t.title ?? "").endsWith(`[${pid}]`));
const owner = (list) => String(list[0]?.title ?? "not an inspector").slice(0, 120);
/** A WebSocket to `url` once it is open; an error, or no answer within `ms`, fails it. */
function openSocket(url, ms) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("inspector connection timed out"));
    }, ms);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve(ws);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("inspector connection failed"));
    };
  });
}
// Set once SIGUSR1 went to T3, so every way out closes the inspector it opened, and
// only that one: never another process's, never one this script did not open.
let signalled = null; // { pid, at }: T3's pid and when it was signalled
let opened = null; // the target list of the inspector that opened
/** Closes T3's inspector without a live connection (a failed connect, a signal). */
async function closeOpened() {
  if (signalled === null) return;
  // T3 may open it only after this script gave up waiting: it is looked for a little longer.
  const list = opened ?? (await targetsBy(signalled.at + LATE_OPEN_MS));
  opened = null;
  if (!isT3(list, signalled.pid) || !list[0].webSocketDebuggerUrl) return;
  try {
    const ws = await openSocket(list[0].webSocketDebuggerUrl, 2000);
    ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: CLOSE_INSPECTOR, includeCommandLineAPI: true } }));
    await sleep(150);
    ws.close();
  } catch {}
}
async function connect() {
  // Checked before T3's inspector is opened: without WebSocket (Node before 22) it
  // could be opened but never used, nor closed again.
  if (typeof WebSocket !== "function" || typeof fetch !== "function") throw new Error(`t3+ needs Node 22 or newer (this is ${process.version})`);
  const app = theApp();
  const pid = app.pid;
  // Only to a build whose fuses say it opens the inspector: on any other SIGUSR1 may be unhandled, and end the app.
  if (inspectorAllowed(app.bundle) !== true) throw new Error("this T3 build does not open Node's inspector");
  let list = await targets();
  if (list && !isT3(list, pid)) throw new Error(`port ${PORT} belongs to another process (${owner(list)}), not T3 Code (pid ${pid})`);
  if (!list) {
    process.kill(pid, "SIGUSR1");
    signalled = { pid, at: Date.now() };
    list = await targetsBy(signalled.at + OPEN_QUIET_MS);
    if (!list) {
      console.error("t3+: T3 Code has not opened its inspector yet (busy?), waiting a little longer");
      list = await targetsBy(signalled.at + OPEN_WAIT_MS);
    }
    if (list && !isT3(list, pid)) throw new Error(`port ${PORT} was taken by another process (${owner(list)})`);
    if (list?.length) opened = list;
  }
  if (!list?.length) throw new Error("the app's inspector did not open");
  const ws = await openSocket(list[0].webSocketDebuggerUrl, 5000);
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    const settle = m && pending.get(m.id);
    if (!settle) return;
    pending.delete(m.id);
    settle(m);
  };
  // T3 quit, or its inspector closed: whatever still waits fails now, not at the give-up.
  ws.onclose = () => {
    for (const settle of pending.values()) settle({ error: { message: "the inspector connection closed" } });
    pending.clear();
  };
  const evaluate = (expression) => new Promise((resolve, reject) => {
    const n = (id += 1);
    pending.set(n, (m) => {
      const r = m.result;
      if (m.error || r?.exceptionDetails) reject(new Error(m.error?.message ?? r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
      else resolve(r.result.value);
    });
    ws.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression, includeCommandLineAPI: true, awaitPromise: true, returnByValue: true } }));
  });
  const close = async () => { try { ws.send(JSON.stringify({ id: 9e6, method: "Runtime.evaluate", params: { expression: CLOSE_INSPECTOR, includeCommandLineAPI: true } })); await sleep(150); } catch {} ws.close(); };
  // Without T3's own safety net the inspector is not used at all: closed again at once.
  try {
    await evaluate(deadMansSwitch(GIVE_UP_MS));
  } catch (error) {
    await close();
    throw new Error(`could not arm the inspector's safety timer, so it was closed again (${error.message})`);
  }
  return { evaluate, close };
}

// The app's inspector is closed again however this script ends: a kill (autostart's
// timeout), Ctrl+C, or a command that hangs. Left open, any local process could run
// code inside T3 Code.
let c = null;
let closing = null;
function shutdown(code) {
  // Out within a few seconds, even when closing stalls.
  setTimeout(() => process.exit(code), 3000).unref();
  closing ??= (async () => {
    try { if (c) await c.close(); else await closeOpened(); } catch {}
    process.exit(code);
  })();
}

const LIST = `JSON.stringify(require("electron").webContents.getAllWebContents().map((w) => ({ id: w.id, type: w.getType(), url: w.getURL().slice(0, 80) })))`;
const COMMANDS = new Set(["on", "off", "status", "eval", "page", "relaunch", "launch"]);
async function run(cmd, args) {
  if (cmd === "eval") console.log(await c.evaluate(args[0]));
  else if (cmd === "page") {
    // dev: run a file's code as an async function body in the app window; optional screenshot afterwards
    const body = readFileSync(args[0], "utf8");
    const shot = args[1] ?? "";
    const wait = Number(args[2] ?? 0);
    console.log(await c.evaluate(`(async () => { const e = require("electron"); const fs = require("fs");
      const wc = e.webContents.getAllWebContents().find((w) => w.getType() === "window" && w.getURL().startsWith("t3code://app"));
      const r = await wc.executeJavaScript(${JSON.stringify(`(async () => { ${body}
 })()`)});
      if (${JSON.stringify(wait)}) await new Promise((res) => setTimeout(res, ${JSON.stringify(wait)}));
      if (${JSON.stringify(shot)}) fs.writeFileSync(${JSON.stringify(shot)}, (await wc.capturePage()).toPNG());
      return typeof r === "string" ? r : JSON.stringify(r); })()`));
  }
  else if (cmd === "status") {
    console.log("windows:", await c.evaluate(LIST));
    console.log("loader:", await c.evaluate(`globalThis.__t3plus ? JSON.stringify({ injected: [...globalThis.__t3plus.injected], log: globalThis.__t3plus.log.slice(-12) }) : "not loaded"`));
  } else if (cmd === "off") console.log(await c.evaluate(`globalThis.__t3plus ? globalThis.__t3plus.dispose(true) : "not loaded"`));
  else if (cmd === "on") {
    const list = JSON.parse(await c.evaluate(LIST));
    // T3's own window first (t3code://): a sign-in popup is a window with an http(s)
    // page, and taking it would put t3+ and its data into that page.
    const app = (w) => w.type === "window" && /^(t3code|t3):/.test(w.url);
    const win = list.find(app) ?? list.find((w) => w.type === "window" && /^https?:/.test(w.url));
    if (!win) throw new Error(`no app window found: ${JSON.stringify(list)}`);
    const origin = args[0] ?? new URL(win.url).origin;
    const loader = readFileSync(join(HOME, "inject/main-loader.js"), "utf8").replace("__APP_ORIGIN__", JSON.stringify(origin === "null" ? win.url.split("/").slice(0, 3).join("/") : origin));
    const result = await c.evaluate(loader);
    console.log("app origin:", origin, "->", result);
    // A window that could not be loaded is a failure (autostart reads stderr for the reason).
    if (/:error\b/.test(String(result))) throw new Error(`could not load: ${result}`);
  }
}
// --- Newer T3 builds: over Chromium's DevTools ---------------------------------------------
const HOST_SCRIPT = join(HOME, "inject", "cdp-host.mjs");
const HOST_FILE = join(HOME, "state", "cdp-host.json");
const readHost = () => { try { return JSON.parse(readFileSync(HOST_FILE, "utf8")); } catch { return null; } };
/** The host loading t3+ into this app launch, if one is running (its pid may name another process by now). */
const runningHost = (appPid) => { const h = readHost(); return h && h.appPid === appPid && isHost(h.pid) ? h : null; };
/** Waits for the host file to satisfy `check`; the file then, or null. */
async function waitForHost(check, ms) {
  const until = Date.now() + ms;
  for (;;) {
    const h = readHost();
    if (h && check(h)) return h;
    if (Date.now() > until) return null;
    await sleep(200);
  }
}
// node:sqlite without a flag: Node 22.13+ or 23.4+ (by version: loading it here would print
// Node's "experimental" warning on every run of this script).
const hasSqlite = (v = process.versions.node) => { const [a, b] = v.split(".").map(Number); return a > 23 || (a === 23 && b >= 4) || (a === 22 && b >= 13); };
/** What `on` prints: the host's answer for each app page ("1:injected"); throws when none loaded. */
function report(result) {
  console.log("app origin: devtools ->", result);
  // A page that could not be loaded is a failure (autostart reads stderr for the reason).
  if (/:error\b/.test(result) || !/injected/.test(result)) throw new Error(`could not load: ${result}`);
}
const lineAfter = (h, word, since) => [...(h?.log ?? [])].reverse().find((l) => l.slice(0, 24) >= since && l.includes(` ${word}: `)) ?? null;
const answer = (line, word) => line.slice(line.indexOf(` ${word}: `) + word.length + 3);
/**
 * The environment a host runs in: this one, less what marks an agent session it may have been
 * started from (an `on` typed in an agent's shell): the host outlives that session.
 */
function hostEnv(env) {
  const session = /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_AGENT_SDK_VERSION|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|T3CODE_THREAD_ID|T3CODE_DESKTOP_HOST_SCOPE)$/;
  return Object.fromEntries(Object.entries(env).filter(([k]) => !session.test(k)));
}

// `off` leaves this until the next `on` (see hostOff).
const OFF_NOTE = join(HOME, "state", "off-asked");

/**
 * `on` on a newer T3. With `unlessOff` (autostart's watch, when the host is gone): nothing after an
 * `off`, no host replaced, and the note kept; the host it starts checks for an `off` itself too.
 */
async function hostOn(app, devtools, { unlessOff = false } = {}) {
  const since = new Date().toISOString();
  const host = runningHost(app.pid);
  if (unlessOff && (existsSync(OFF_NOTE) || host)) { console.log(host ? "app origin: devtools -> loaded already" : "app origin: devtools -> off"); return; }
  if (host) {
    // A new host loads every file anew (its own code, hub.js, the feeds, t3+'s version), as
    // main-loader.js does on older builds. The running one ends and leaves t3+ in the page,
    // where the new one replaces it (no reload).
    try { process.kill(host.pid, "SIGTERM"); } catch {} // it may have ended just now
    const until = Date.now() + 10_000;
    while (isHost(host.pid) && Date.now() < until) await sleep(200);
    if (isHost(host.pid)) throw new Error("the running t3+ host did not end");
  }
  // Its own process, outside the launch agent's group (launchd ends a job's group with it) and
  // this script's: it lives as long as this T3 launch does.
  mkdirSync(join(HOME, "state"), { recursive: true });
  // `on` after an `off`: hosts that take over after a dropped connection load t3+ again.
  if (!unlessOff) rmSync(OFF_NOTE, { force: true });
  const outFile = join(HOME, "state", "cdp-host.out");
  const out = openSync(outFile, "a");
  // t3+'s data feeds run in the host and read T3's database with node:sqlite, which Node has
  // without a flag from 22.13 on. An older Node: T3's own runtime instead (its app runs as Node).
  const env = hostEnv(process.env);
  const own = hasSqlite() ? { runtime: process.execPath, env } : { runtime: app.binary, env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
  const hostArgs = [HOST_SCRIPT, "--pid", String(app.pid), "--port", String(devtools.port), ...(unlessOff ? ["--again", "0"] : [])];
  const child = spawn(own.runtime, hostArgs, { detached: true, stdio: ["ignore", out, out], env: own.env });
  closeSync(out);
  child.unref();
  // This launch's host: the one started here, or one an `on` run at the same time (autostart's,
  // say) started in its place after this one began. That one's answer counts then.
  const ours = (h) => h.appPid === app.pid && Number.isInteger(h.pid) && (h.pid === child.pid || String(h.startedAt ?? "") >= since);
  const started = await waitForHost((h) => ours(h) && lineAfter(h, "start", since), 40_000);
  if (!started) {
    const other = runningHost(app.pid);
    if (other && other.pid !== child.pid) return report(`${other.injected?.length ? other.injected.map((id) => `${id}:injected`).join(", ") : "loading"} (by the host already running)`);
    let why = "";
    try { why = readFileSync(outFile, "utf8").trim().split("\n").pop(); } catch {}
    throw new Error(`the t3+ host did not start${why ? ` (${why})` : ""}`);
  }
  const result = answer(lineAfter(started, "start", since), "start");
  if (!/no app page yet/.test(result)) return report(result);
  // T3's window is still opening (just after a restart): the host loads t3+ once its page is there.
  const loaded = await waitForHost((h) => ours(h) && h.injected?.length, 30_000);
  return report(loaded ? loaded.injected.map((id) => `${id}:injected`).join(", ") : "no app page yet");
}

/** Runs `fn(page)` with a session on the app's page (eval, page, off without a host). */
async function withAppPage(devtools, fn) {
  const { connectCdp, appOriginOf } = await import("./inject/cdp-host.mjs");
  const cdp = await connectCdp(devtools.ws);
  try {
    const { targetInfos = [] } = await cdp.send("Target.getTargets");
    const target = targetInfos.find((t) => t.type === "page" && appOriginOf(t.url));
    if (!target) throw new Error(`no app window found: ${JSON.stringify(targetInfos.map((t) => ({ type: t.type, url: t.url.slice(0, 80) })))}`);
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
    const evaluate = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result?.value;
    };
    const shot = async (file) => { const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId); writeFileSync(file, Buffer.from(data, "base64")); };
    return await fn({ cdp, sessionId, evaluate, shot, target });
  } finally {
    cdp.close();
  }
}

/**
 * `off` on a newer T3. Noted first, and kept until the next `on`: a host that lost its connection
 * may be starting a new one right now, which then stays out. Each host found is ended; one that
 * ended while its connection was gone leaves t3+ in the page, taken out of every window here.
 */
async function hostOff(app) {
  const { REMOVE, OFF_FILE, connectCdp, appOriginOf } = await import("./inject/cdp-host.mjs");
  mkdirSync(dirname(OFF_FILE), { recursive: true });
  writeFileSync(OFF_FILE, String(Date.now()));
  for (let quiet = 0; quiet < 5; ) {
    const host = runningHost(app.pid);
    if (!host) { quiet += 1; await sleep(300); continue; }
    quiet = 0;
    process.kill(host.pid, "SIGUSR2");
    const until = Date.now() + 15_000;
    while (isHost(host.pid) && Date.now() < until) await sleep(200);
    if (isHost(host.pid)) { console.log("the t3+ host did not end"); return; }
  }
  let devtools = null;
  for (const until = Date.now() + 20_000; !(devtools = await findDevtools(app.pid)) && Date.now() < until; ) await sleep(500);
  if (!devtools) throw new Error("no t3+ host runs now, but T3 Code's DevTools port does not answer, so t3+ may still be in its window until that reloads. Run off again in a moment.");
  const cdp = await connectCdp(devtools.ws);
  try {
    const { targetInfos = [] } = await cdp.send("Target.getTargets");
    for (const target of targetInfos.filter((t) => t.type === "page" && appOriginOf(t.url))) {
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      const evaluate = async (expression) => (await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result?.value;
      if (await evaluate("window.__t3plusInjected === true || !!document.getElementById('t3plus-css')")) {
        await evaluate(REMOVE);
        await cdp.send("Page.reload", {}, sessionId);
      }
      await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  } finally {
    cdp.close();
  }
  console.log("disposed");
}

async function viaDevtools(app, cmd, args) {
  if (cmd === "relaunch") {
    if (await findDevtools(app.pid)) { console.log("T3 Code already runs with its DevTools port"); return; }
    const port = await relaunchWithDevtools(app);
    console.log(`restarted T3 Code with its DevTools port on 127.0.0.1:${port}; t3+ loads once it is up`);
    // Loaded from here too, autostart or not: once the new launch's DevTools answer.
    let next = null;
    let devtools = null;
    const until = Date.now() + 90_000;
    while (Date.now() < until && !devtools) {
      await sleep(1000);
      next = appProcesses().find((a) => a.pid !== app.pid) ?? null;
      if (next) devtools = await findDevtools(next.pid);
    }
    if (!devtools) throw new Error("T3 Code did not come back with its DevTools port");
    return hostOn(next, devtools);
  }
  // Before the port is asked for: it may be down a moment (the Mac waking), with a host waiting on it.
  if (cmd === "off") return hostOff(app);
  const devtools = await findDevtools(app.pid);
  if (!devtools) throw new Error("T3 Code is running without its DevTools port, which this T3 build needs for t3+. Run: node ~/.t3plus/t3plus.mjs relaunch");
  if (cmd === "on") return hostOn(app, devtools, { unlessOff: args.includes("--unless-off") });
  if (cmd === "status") {
    await withAppPage(devtools, async ({ cdp }) => {
      const { targetInfos = [] } = await cdp.send("Target.getTargets");
      console.log("windows:", JSON.stringify(targetInfos.filter((t) => t.type === "page").map((t) => ({ id: t.targetId.slice(0, 8), type: t.type, url: t.url.slice(0, 80) }))));
    }).catch((e) => console.log("windows:", e.message));
    const host = runningHost(app.pid);
    console.log("loader:", host ? JSON.stringify({ via: `devtools 127.0.0.1:${devtools.port}`, host: host.pid, injected: host.injected, log: host.log }) : "not loaded (no t3+ host for this launch)");
    return;
  }
  if (cmd === "eval") { console.log(await withAppPage(devtools, ({ evaluate }) => evaluate(args[0]))); return; }
  if (cmd === "page") {
    // dev: run a file's code as an async function body in the app page; optional screenshot afterwards
    const body = readFileSync(args[0], "utf8");
    const shotFile = args[1] ?? "";
    const wait = Number(args[2] ?? 0);
    console.log(await withAppPage(devtools, async ({ evaluate, shot }) => {
      const r = await evaluate(`(async () => { ${body}\n })()`);
      if (wait) await sleep(wait);
      if (shotFile) await shot(shotFile);
      return typeof r === "string" ? r : JSON.stringify(r);
    }));
  }
}

async function main([cmd = "status", ...args]) {
  // Before anything opens T3's inspector: a mistyped command does not open it for nothing.
  if (!COMMANDS.has(cmd)) throw new Error(`unknown command ${cmd} (on, off, status, relaunch or launch)`);
  if (cmd === "launch") {
    if (appProcesses().length) throw new Error("T3 Code is already running (relaunch restarts it)");
    // The channels autostart.sh looks for, in /Applications, then in ~/Applications.
    const names = ["T3 Code (Nightly).app", "T3 Code (Beta).app", "T3 Code.app"];
    const bundle = [...names.map((n) => join("/Applications", n)), ...names.map((n) => join(homedir(), "Applications", n))]
      .find((b) => { try { execFileSync("test", ["-d", b]); return true; } catch { return false; } });
    if (!bundle) throw new Error("T3 Code was not found in /Applications or ~/Applications");
    if (inspectorAllowed(bundle) === true) {
      // This version lets t3+ in through its inspector: it needs no DevTools port.
      execFileSync("open", ["-a", bundle], { stdio: "ignore", timeout: 15_000 });
      console.log("opened T3 Code (this version needs no DevTools port)");
      return;
    }
    console.log(`opened T3 Code with its DevTools port on 127.0.0.1:${await launchWithDevtools(bundle)}`);
    return;
  }
  const app = theApp();
  const inspector = inspectorAllowed(app.bundle);
  // Only a build whose fuses say so gets SIGUSR1: on any other it may end the app. Newer builds
  // (fuse off) always go through DevTools, and so does one whose fuses t3+ cannot read, once it
  // has its DevTools port.
  if (inspector !== true) {
    if (inspector === false || cmd === "relaunch" || (await findDevtools(app.pid))) return viaDevtools(app, cmd, args);
    throw new Error("could not read this T3 build's fuses, so t3+ did not open its inspector. Run: node ~/.t3plus/t3plus.mjs relaunch");
  }
  if (cmd === "relaunch") { console.log("not needed: this T3 build opens Node's inspector, which t3+ uses"); return; }
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => shutdown(1));
  setTimeout(() => { console.error("t3+: gave up after 45 s"); shutdown(1); }, GIVE_UP_MS).unref();
  try {
    c = await connect();
  } catch (error) {
    await closeOpened();
    throw error;
  }
  try {
    await run(cmd, args);
  } finally {
    await c.close();
  }
}

// Run as a script, not imported (the tests import the parts above).
const isMain = (() => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (isMain) {
  main(process.argv.slice(2)).catch((error) => {
    // One line with the reason, which autostart reports: an uncaught error ended with Node's version banner.
    console.error(`t3+: ${String((error && error.message) || error)}`);
    process.exitCode = 1;
  });
}
