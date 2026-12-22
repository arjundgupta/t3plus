#!/usr/bin/env node
// t3+ inside the T3 Code desktop app.
//   node ~/.t3plus/t3plus.mjs setup     make T3 Code load t3+ (newer T3 builds, once)
//   node ~/.t3plus/t3plus.mjs on        load t3+ into the running app, or load it anew (autostart does this at each launch)
//   node ~/.t3plus/t3plus.mjs off       remove it and reload the app window; it stays out until T3 Code starts again
//   node ~/.t3plus/t3plus.mjs status    show windows and the loader's log
//   node ~/.t3plus/t3plus.mjs launch    open T3 Code
// Two ways in, by T3 build (loadRoute in inject/app.mjs). Older builds: it briefly opens Node's
// inspector on 127.0.0.1:9229 in the app's main process and closes it again. Newer builds turned
// that off, and load a custom frontend instead: there T3 shows t3+'s copy of its page, which
// t3+'s service (inject/service.mjs) loads t3+ into, and this script asks that service.
// The builds in between have neither: t3+ can't load there.
// Dev, through the service: `eval <code>` gives an expression's value in the page, or runs
// statements (with `return` for a value); `page <file> "" [ms]` runs a file as a function body
// and waits ms before it answers.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appLayout, appProcesses, inspectorAllowed, loadRoute, stopOldHosts, t3Home, UNSUPPORTED } from "./inject/app.mjs";
import { control, serviceFiles } from "./inject/service.mjs";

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
async function connect(app) {
  // Checked before T3's inspector is opened: without WebSocket (Node before 22) it
  // could be opened but never used, nor closed again.
  if (typeof WebSocket !== "function" || typeof fetch !== "function") throw new Error(`t3+ needs Node 22 or newer (this is ${process.version})`);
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
const COMMANDS = new Set(["setup", "on", "off", "status", "eval", "page", "launch"]);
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

// --- Newer T3 builds: through t3+'s service ----------------------------------------------------
// The code the service loaded when it started. One started before that code last changed (an
// update) runs the old code: `on` has launchd (systemd on Linux) start it anew first. A service
// neither runs (started by hand) is left as it is, and `on` says so and goes on.
const SERVICE_CODE = ["service.mjs", "frontend.mjs", "websocket.mjs", "app.mjs", "asar.mjs", "page-hooks.js", "frontend-boot.js"];
const HERE = dirname(fileURLToPath(import.meta.url));
export function serviceOutdated(status, dir = HERE) {
  const started = Date.parse(status?.startedAt);
  return SERVICE_CODE.some((f) => { try { return statSync(join(dir, "inject", f)).mtimeMs > started; } catch { return false; } });
}
/**
 * The service's job started anew: by launchd (com.t3plus.service), or where there is no launchctl
 * (Linux), by systemd (the user unit t3plus.service). A failure is thrown with `manager` set.
 */
function restartServiceJob() {
  const opts = { stdio: ["ignore", "ignore", "pipe"], timeout: 15_000 };
  try {
    execFileSync("launchctl", ["kickstart", "-k", `gui/${process.getuid()}/com.t3plus.service`], opts);
    return;
  } catch (e) {
    if (e.code !== "ENOENT") throw Object.assign(e, { manager: "launchd" });
  }
  try {
    execFileSync("systemctl", ["--user", "restart", "t3plus.service"], opts);
  } catch (e) {
    throw Object.assign(e, { manager: "systemd" });
  }
}
/** The service started anew by launchd or systemd: whether it was. */
async function restartService(before) {
  try {
    restartServiceJob();
  } catch (e) {
    const why = String(e.stderr || e.message || e).trim().split("\n").pop();
    console.error(`t3+: the t3+ service runs older code and ${e.manager} could not restart it (${why}). Restart it to use the new code.`);
    return false;
  }
  for (const until = Date.now() + 10_000; Date.now() < until; await sleep(200)) {
    try { if ((await control("status")).pid !== before.pid) return true; } catch {}
  }
  throw new Error("the t3+ service did not come back after its restart");
}
// T3's own settings, where its custom frontend is chosen (View → Use Custom Frontend…).
const settingsFile = () => join(t3Home(), "userdata", "desktop-settings.json");
function readSettings(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch (e) {
    if (e.code === "ENOENT") return {};
    throw new Error(`could not read T3's settings (${file}): ${e.message}`);
  }
}
/** Whether T3 has t3+'s frontend chosen: by the folder's real path, as T3 checks it. */
const chosen = (settings) => { try { return settings.customFrontend?.directory === realpathSync(join(HOME, "frontend")); } catch { return false; } };
const hintSetup = () => { try { if (!chosen(readSettings(settingsFile()))) console.log("T3 Code does not load t3+'s frontend yet. Run: node ~/.t3plus/t3plus.mjs setup"); } catch {} };

// t3+ 0.24's loader for these builds, if it still runs from before an update: ended, or it would
// load t3+ into the page beside the service (and `off` could not reach it). For `off` it takes
// t3+ out of its page first.
async function endOldHost(signal) {
  if (await stopOldHosts(HOME, signal)) console.log("t3+ 0.24's loader was still running: ended it");
}

async function viaService(cmd, args) {
  if (cmd === "on" || cmd === "off") await endOldHost(cmd === "off" ? "SIGUSR2" : "SIGTERM");
  if (cmd === "on") {
    const status = await control("status");
    if (serviceOutdated(status)) await restartService(status);
    const { rebuilt, results } = await control("on");
    console.log("app origin: service ->", rebuilt ? "frontend built anew, T3 Code reloads into it" : results.join(", ") || "no T3 window connected");
    if (results.some((r) => /:error\b/.test(r))) throw new Error(`could not load: ${results.join(", ")}`);
    hintSetup();
  } else if (cmd === "off") {
    // Noted first, as the service notes it: kept until the next on, whatever the service does now.
    const { off } = serviceFiles(HOME);
    mkdirSync(dirname(off), { recursive: true });
    writeFileSync(off, String(Date.now()));
    let results;
    try {
      ({ results } = await control("off"));
    } catch (e) {
      throw new Error(`${e.message}. t3+ stays in open windows until the service is back, then leaves them`);
    }
    console.log("disposed:", results.join(", ") || "no T3 window connected");
  } else if (cmd === "status") {
    const s = await control("status");
    console.log("windows:", JSON.stringify(s.pages));
    console.log("loader:", JSON.stringify({ via: `service 127.0.0.1:${s.port}`, pid: s.pid, version: s.version, t3Version: s.t3Version, off: s.off, frontend: s.frontend, log: s.log }));
    hintSetup();
  } else if (cmd === "eval") console.log(await control("eval", { code: args[0] }));
  else if (cmd === "page") {
    // dev: run a file's code as an async function body in the app page
    if (args[1]) throw new Error("screenshots need T3's inspector, which this T3 build does not open");
    const wait = Number(args[2] ?? 0);
    const r = await control("eval", { code: `(async () => { ${readFileSync(args[0], "utf8")}\n })()` });
    if (wait) await sleep(wait);
    console.log(typeof r === "string" ? r : JSON.stringify(r));
  }
}

/**
 * Has T3 load t3+'s frontend: built now by the service, then chosen in T3's settings. Those are
 * written only while T3 is not running (it would not read them, and its own saves would undo
 * them); while it runs, you choose the folder in T3. Run again, it changes nothing.
 */
async function setup(app, bundle) {
  await endOldHost();
  const { frontend } = await control("rebuild", { bundle });
  if (frontend.menu !== "rewritten") console.log("T3's menu call was not found: a project's menu has no Move to profile.");
  const dir = realpathSync(join(HOME, "frontend"));
  const file = settingsFile();
  const settings = readSettings(file);
  if (chosen(settings)) { console.log("T3 Code loads t3+ already"); return; }
  if (app) {
    if (copy(dir)) console.log(`T3 Code is open. In it, choose View → Use Custom Frontend…, paste the folder (it is on the clipboard: ${dir}), then Trust and Use.`);
    else console.log(`T3 Code is open. In it, choose View → Use Custom Frontend…, give it this folder: ${dir}, then Trust and Use.`);
    return;
  }
  // Written whole, every other setting kept.
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.t3plus`, `${JSON.stringify({ ...settings, customFrontend: { directory: dir } }, null, 2)}\n`);
  renameSync(`${file}.t3plus`, file);
  console.log("T3 Code loads t3+ when it starts next");
}

/** `text` on the clipboard: pbcopy on macOS, wl-copy or xclip on Linux. Whether it is. */
function copy(text) {
  for (const [cmd, args] of [["pbcopy", []], ["wl-copy", []], ["xclip", ["-selection", "clipboard"]]]) {
    try { execFileSync(cmd, args, { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 5000 }); return true; } catch {}
  }
  return false;
}

/**
 * On Linux: the folders T3 Code may be installed in, each one its binary's folder (an AppImage
 * extracted, or a package made from one, such as the AUR's /opt/t3code-nightly-bin), nightly
 * first. T3PLUS_APP names one directly (an AppImage extracted somewhere else, say).
 */
function linuxAppDirs() {
  const dirs = process.env.T3PLUS_APP ? [process.env.T3PLUS_APP] : [];
  const rank = (n) => (/nightly/i.test(n) ? 0 : /beta/i.test(n) ? 1 : 2);
  for (const root of ["/opt", "/usr/lib", "/usr/local/lib", join(homedir(), ".local", "lib"), join(homedir(), "Applications")]) {
    let names = [];
    try { names = readdirSync(root).filter((n) => /^t3-?code/i.test(n)); } catch {}
    dirs.push(...names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).map((n) => join(root, n)));
  }
  return dirs;
}

/**
 * The installed app: the channels autostart.sh looks for, in /Applications, then in
 * ~/Applications; on Linux, a T3 Code folder with resources/app.asar in it (linuxAppDirs).
 */
function installedApp() {
  const names = ["T3 Code (Nightly).app", "T3 Code (Beta).app", "T3 Code.app"];
  const isDir = (d) => { try { execFileSync("test", ["-d", d]); return true; } catch { return false; } };
  const bundle = [...names.map((n) => join("/Applications", n)), ...names.map((n) => join(homedir(), "Applications", n))].find(isDir)
    ?? (process.platform === "linux" ? linuxAppDirs().find((d) => isDir(join(d, "resources"))) : undefined);
  if (!bundle) throw new Error(process.platform === "linux" ? "T3 Code was not found in /opt or /usr/lib (set T3PLUS_APP to its folder)" : "T3 Code was not found in /Applications or ~/Applications");
  return bundle;
}

/** T3 Code opened: by `open` on macOS, on Linux its binary started on its own. */
function openApp(bundle) {
  const layout = appLayout(bundle);
  if (layout.mac) { execFileSync("open", ["-a", bundle], { stdio: "ignore", timeout: 15_000 }); return; }
  spawn(layout.binary, [], { detached: true, stdio: "ignore" }).unref();
}

async function main([cmd = "status", ...args]) {
  // Before anything opens T3's inspector: a mistyped command does not open it for nothing.
  if (!COMMANDS.has(cmd)) throw new Error(`unknown command ${cmd} (setup, on, off, status or launch)`);
  // The running app: this user's, launched by launchd, its binary run as the app. Not T3's own
  // server, `t3` command or background service, which run that binary as Node (inject/app.mjs).
  const apps = appProcesses();
  const app = apps.length === 1 ? apps[0] : null;
  if (cmd === "launch") {
    if (apps.length) throw new Error("T3 Code is already running");
    openApp(installedApp());
    console.log("opened T3 Code");
    return;
  }
  // More than one running (two channels, say): the service's commands need none of them, as
  // long as each loads t3+ through it. Anything else has to know which one.
  if (apps.length > 1) {
    if (cmd === "setup" || !apps.every((a) => loadRoute(a.bundle) === "folder")) throw new Error(`expected one running T3 Code app, found ${apps.length}: ${apps.map((a) => a.bundle).join(", ")}`);
    return viaService(cmd, args);
  }
  // The running app's way in, else the installed one's (setup, and the service's commands, need no running app).
  const bundle = app?.bundle ?? installedApp();
  const route = loadRoute(bundle);
  if (route === "unsupported") throw new Error(UNSUPPORTED);
  if (cmd === "setup") {
    if (route === "inspector") console.log("not needed: this T3 Code version lets t3+ in through its inspector. With T3 Code open: node ~/.t3plus/t3plus.mjs on");
    else await setup(app, bundle);
    return;
  }
  if (route === "folder") return viaService(cmd, args);
  if (!app) throw new Error("expected one running T3 Code app, found 0");
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => shutdown(1));
  setTimeout(() => { console.error("t3+: gave up after 45 s"); shutdown(1); }, GIVE_UP_MS).unref();
  try {
    c = await connect(app);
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
