#!/usr/bin/env node
// Loads t3+ into T3 Code whenever the app starts. Run by the launch agent
// com.t3plus.autostart, which fires when T3 rewrites <T3's home>/userdata/server-runtime.json
// (it does at every launch). Does nothing if the app is not running or already has t3+.
// Newer T3 builds load t3+ through their DevTools port, which T3 opens only when started with
// it: one started without it (from the Dock, say) is restarted once with it, right after it
// opened, unless an agent is at work in it (config "relaunch": false turns that off).
//   node ~/.t3plus/autostart.mjs [--force]
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { appProcesses, findDevtools, inspectorAllowed, startedAt } from "./inject/app.mjs";
import { runningHost } from "./inject/cdp-host.mjs";

const require = createRequire(import.meta.url);
const HOME = join(homedir(), ".t3plus");
const STATE = join(HOME, "state");
const LOG = join(STATE, "autostart.log");
const MARK = join(STATE, "injected-app");
// When autostart began a restart for t3+, until it sees it come through.
const RESTARTED = join(STATE, "relaunched");
// A launch t3+ could not load into (and said so): not tried again on the job's timer.
const FAILED = join(STATE, "failed-app");
/** Said once, and this launch not tried again until T3 starts anew (or --force). */
function failed(id, message) {
  try { writeFileSync(FAILED, id); } catch {}
  notify(message);
  process.exit(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`);
const ps = (...args) => { try { return execFileSync("ps", args, { encoding: "utf8" }); } catch { return ""; } };
/** A macOS notification, so a launch where t3+ could not load does not just look like plain T3. */
function notify(message) {
  const quote = (s) => JSON.stringify(String(s)); // AppleScript strings use the same \" and \\ escapes
  try { execFileSync("osascript", ["-e", `display notification ${quote(message)} with title "t3+"`], { timeout: 10_000 }); } catch {}
}
/** Why loading failed, in plain words, from the CLI's error output. */
export function explain(stderr) {
  const text = String(stderr || "");
  if (/inspector did not open/.test(text)) return "T3 Code did not open its debugger port, which t3+ loads through. This T3 version may have turned that off.";
  if (/without its DevTools port/.test(text)) return "T3 Code was started without its DevTools port, which t3+ needs on this T3 version. Run: node ~/.t3plus/t3plus.mjs relaunch";
  if (/could not read this T3 build's fuses/.test(text)) return "t3+ could not tell how to load into this T3 version. Run: node ~/.t3plus/t3plus.mjs relaunch";
  if (/did not quit/.test(text)) return "T3 Code did not quit to restart with t3+ (it may be asking you something).";
  if (/did not come back/.test(text)) return "T3 Code did not come back after the restart for t3+.";
  if (/files missing/.test(text)) return "t3+'s built files are missing. Run ~/.t3plus/build.sh.";
  if (/expected one running T3 Code app/.test(text)) return "More than one T3 Code app is running.";
  if (/port \d+ (belongs to|was taken by) another process/.test(text)) return "Another program is using port 9229 (a Node debugger, maybe). Close it and reopen T3 Code.";
  if (/needs Node 22/.test(text)) return "The Node found for t3+ is older than 22. Install Node 22 or newer.";
  // The CLI's own "t3+: <why>" line, or an error's: an uncaught one ends with Node's version banner.
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines.findLast((l) => /^(\w*Error|t3\+):/.test(l)) ?? lines.at(-1);
  return last ? last.slice(0, 160) : "unknown error";
}
/** t3+'s settings (config.json, then server/config.local.json). */
export function config(home = HOME) {
  let merged = {};
  for (const file of ["config.json", "server/config.local.json"]) {
    try { merged = { ...JSON.parse(readFileSync(join(home, file), "utf8")), ...merged }; } catch {}
  }
  return merged;
}
/** T3's home as the loader finds it (inject/feeds.js): t3+'s config, else T3CODE_HOME, else ~/.t3. */
export function t3Home(home = HOME) {
  return config(home).t3Home || (process.env.T3CODE_HOME || "").trim() || join(homedir(), ".t3");
}

/** The app's main process, when exactly one runs: launched by launchd (ppid 1), the app's own
 *  binary run as the app. Not this script, nor T3's server or `t3` command, which run on that
 *  same binary as Node (inject/app.mjs). */
function theApp() {
  const apps = appProcesses();
  return apps.length === 1 ? apps[0] : null;
}
// T3 restarted with its DevTools port only this soon after it opened: later, the person is using it.
export const RELAUNCH_WITHIN_MS = 3 * 60_000;
// No restart this long after one that did not come through (T3 came back without its port, say):
// each one quits T3, and a launch like that would be quit again and again.
export const RELAUNCH_PAUSE_MS = 10 * 60_000;
/**
 * What to do with a launch of a newer T3 (no inspector) that has no DevTools port: restart it
 * with the port ("relaunch") when it opened moments ago and that is not turned off, else say so.
 * Nor within minutes of a restart that did not come through (`failedMsAgo`, null for none): such
 * a launch is handled as one too late for a restart.
 */
export function relaunchDecision({ ageMs, setting, failedMsAgo = null }) {
  if (setting === false) return "off";
  if (!(ageMs >= 0) || ageMs > RELAUNCH_WITHIN_MS) return "too-late";
  if (Number.isFinite(failedMsAgo) && failedMsAgo >= 0 && failedMsAgo < RELAUNCH_PAUSE_MS) return "failed-lately";
  return "relaunch";
}
const NOT_RESTARTED = { off: "relaunch is off in config.json", "too-late": "it has been open a while", "failed-lately": "a restart for t3+ did not come through minutes ago" };
/** How long ago autostart began a restart that it did not see come through; null for none. */
function restartFailedMsAgo() {
  try {
    const at = Number(readFileSync(RESTARTED, "utf8"));
    return Number.isFinite(at) ? Date.now() - at : null;
  } catch {
    return null;
  }
}
const UNDER_WAY = "SELECT 1 FROM orchestration_v2_projection_runs WHERE status IN ('preparing', 'starting', 'running', 'waiting') LIMIT 1";
/**
 * Whether an agent is at work in T3: a run setting up, starting, running or waiting on you (the
 * runs T3 counts as active), from its database, read only. null when that cannot be told (no
 * database, or not one t3+ knows): autostart then goes on as it would without it.
 */
export function runUnderWay(home = t3Home()) {
  const file = join(home, "userdata", "statev2.sqlite");
  let sqlite = null;
  // Loading node:sqlite prints Node's "experimental" warning on some versions: not into autostart's log.
  const emitWarning = process.emitWarning;
  process.emitWarning = () => {};
  try { sqlite = require("node:sqlite"); } catch {} finally { process.emitWarning = emitWarning; }
  if (!sqlite) {
    // A Node before 22.13 (or 23.4) has no node:sqlite without a flag: macOS's own sqlite3 then,
    // read only, without your sqlite3 settings (they can change what it prints).
    try {
      const out = execFileSync("/usr/bin/sqlite3", ["-init", "/dev/null", "-readonly", "-batch", file, UNDER_WAY], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
      return out === "1" ? true : out === "" ? false : null;
    } catch {
      return null;
    }
  }
  try {
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      return Boolean(db.prepare(UNDER_WAY).get());
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}
const identity = (pid) => `${pid}@${ps("-o", "lstart=", "-p", String(pid)).trim()}`;

/** True once the app (main process `app`) has started its backend, as `runtimeFile` (T3's
 *  server-runtime.json) names it: by then the app's main process is fully up, so the debugger
 *  signal the loader sends is handled rather than fatal. */
export async function backendReady(app, runtimeFile) {
  try {
    const rt = JSON.parse(readFileSync(runtimeFile, "utf8"));
    if (Number(ps("-o", "ppid=", "-p", String(rt.pid)).trim()) !== app) return false;
    const res = await fetch(`http://127.0.0.1:${rt.port}/.well-known/t3/environment`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function main() {
  mkdirSync(STATE, { recursive: true });
  try { if (statSync(LOG).size > 200_000) writeFileSync(LOG, ""); } catch {}
  const runtime = join(t3Home(), "userdata", "server-runtime.json");
  const force = process.argv.includes("--force");
  // Run by T3 starting (it rewrote the file just now), or by the job's timer: a watch over a launch
  // that has t3+ already, which needs one look and no waiting.
  const launching = force || (() => { try { return Date.now() - statSync(runtime).mtimeMs < 90_000; } catch { return false; } })();
  let app = theApp();
  for (let i = 0; launching && i < 20 && !app; i += 1) { await sleep(1000); app = theApp(); }
  if (!app) process.exit(0); // the app is not running (it quit, or something else touched the file)
  const id = identity(app.pid);
  let done = "";
  try { done = readFileSync(MARK, "utf8").trim(); } catch {}
  if (done === id && !force) { await keepHost(app, id); process.exit(0); } // this launch has t3+
  if (!launching) process.exit(0); // a launch autostart did not load: left to the launch's own run
  if (!force && (() => { try { return readFileSync(FAILED, "utf8").trim() === id; } catch { return false; } })()) process.exit(0);

  let ready = false;
  for (let i = 0; i < 120 && !(ready = await backendReady(app.pid, runtime)); i += 1) {
    await sleep(1000);
    if (theApp()?.pid !== app.pid) { log(`app ${id} went away while starting`); process.exit(0); }
  }
  if (!ready) {
    log(`app ${id}: backend never came up, giving up`);
    failed(id, "t3+ did not load: T3 Code's server never came up.");
  }

  // Newer builds: in through T3's DevTools port, there only when T3 was started with it. So is a
  // build whose fuses t3+ cannot read: only one that says it opens its inspector is signalled.
  if (inspectorAllowed(app.bundle) !== true && !(await findDevtools(app.pid))) {
    const setting = config().relaunch;
    const decision = relaunchDecision({ ageMs: Date.now() - (startedAt(app.pid) ?? 0), setting, failedMsAgo: restartFailedMsAgo() });
    if (decision !== "relaunch") {
      writeFileSync(MARK, id); // said once per launch
      log(`app ${id}: started without its DevTools port, not restarted (${NOT_RESTARTED[decision]})`);
      notify("t3+ did not load: T3 Code was started without its DevTools port. Run: node ~/.t3plus/t3plus.mjs relaunch");
      process.exit(0);
    }
    // A restart stops what T3 is doing, as quitting does: not while an agent works.
    if (runUnderWay() === true) {
      writeFileSync(MARK, id);
      log(`app ${id}: started without its DevTools port, not restarted (an agent is working)`);
      notify("t3+ did not load: T3 Code is working, so t3+ did not restart it. When it is done, run: node ~/.t3plus/t3plus.mjs relaunch");
      process.exit(0);
    }
    log(`app ${id}: started without its DevTools port, restarting it with the port`);
    writeFileSync(RESTARTED, String(Date.now()));
    const run = spawnSync(process.execPath, [join(HOME, "t3plus.mjs"), "relaunch"], { encoding: "utf8", timeout: 180_000, env: process.env });
    const next = theApp();
    if (run.status === 0 && /injected/.test(run.stdout) && next) {
      try { unlinkSync(RESTARTED); } catch {}
      const nextId = identity(next.pid);
      writeFileSync(MARK, nextId);
      log(`app ${nextId}: ${run.stdout.trim().split("\n").pop()} (restarted with the DevTools port)`);
      process.exit(0);
    }
    const reason = explain(run.stderr || run.error?.message);
    log(`app ${id}: restarting with the DevTools port failed: ${reason}`);
    failed(id, `t3+ did not load. ${reason} Details: ~/.t3plus/state/autostart.log`);
  }

  // Tried for some minutes: an attempt takes seconds, or up to about 45 s while a busy app
  // is slow to open its debugger port.
  const tryUntil = Date.now() + 6 * 60_000;
  let lastError = "";
  let attempt = 0;
  while (Date.now() < tryUntil) {
    attempt += 1;
    const run = spawnSync(process.execPath, [join(HOME, "t3plus.mjs"), "on"], { encoding: "utf8", timeout: 60_000, env: process.env });
    lastError = run.stderr || lastError;
    if (run.status === 0 && /injected/.test(run.stdout)) {
      writeFileSync(MARK, id);
      log(`app ${id}: ${run.stdout.trim().split("\n").pop()} (attempt ${attempt})`);
      process.exit(0);
    }
    if (theApp()?.pid !== app.pid) { log(`app ${id} quit before t3+ loaded`); process.exit(0); }
    // Errors that trying again cannot fix: stop now (each try opens T3's debugger port).
    if (/files missing|needs Node 22|belongs to another process|without its DevTools port|does not open Node's inspector|could not read this T3 build's fuses/.test(lastError)) break;
    await sleep(2000);
  }
  const reason = explain(lastError);
  log(`app ${id}: could not load t3+ after ${attempt} attempts: ${reason}`);
  failed(id, `t3+ did not load. ${reason} Details: ~/.t3plus/state/autostart.log`);
}

/**
 * The watch, on a newer T3: its host gone while T3 runs on (ended by something outside t3+), it
 * is started again, unless `off` was run. Only when T3 has its DevTools port (no restart here).
 */
async function keepHost(app, id) {
  if (inspectorAllowed(app.bundle) === true) return; // an older T3: t3+ runs inside T3 itself
  if (existsSync(join(STATE, "off-asked")) || runningHost(app.pid)) return;
  // A host of this launch that stopped on purpose (its connection kept closing): `on` starts one.
  try { const last = JSON.parse(readFileSync(join(STATE, "cdp-host.json"), "utf8")); if (last?.appPid === app.pid && last.gaveUp) return; } catch {}
  if (!(await findDevtools(app.pid))) return;
  const run = spawnSync(process.execPath, [join(HOME, "t3plus.mjs"), "on", "--unless-off"], { encoding: "utf8", timeout: 60_000, env: process.env });
  const said = (run.stdout || run.stderr || "").trim().split("\n").pop();
  if (!/loaded already|-> off/.test(said)) log(`app ${id}: its t3+ host was gone; started again: ${said}`);
}

// Run as a script, not imported (the tests import the parts above).
const isMain = (() => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (isMain) await main();
