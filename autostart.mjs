#!/usr/bin/env node
// Loads t3+ into T3 Code whenever the app starts. Run by the launch agent
// com.t3plus.autostart, which fires when T3 rewrites <T3's home>/userdata/server-runtime.json
// (it does at every launch). Does nothing if the app is not running or this launch was seen.
// By T3 build (loadRoute in inject/app.mjs): older builds get t3+ through their inspector, from
// here. Newer ones load t3+'s copy of their page, which t3+'s service loads t3+ into: here the
// service is asked to keep that copy current and to undo an `off` from the last launch. Builds
// with neither get a notification. There is at most one notification per launch, and T3 is
// never restarted.
//   node ~/.t3plus/autostart.mjs [--force]
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { appProcesses, loadRoute, startTimes, stopOldHosts, t3Home, UNSUPPORTED } from "./inject/app.mjs";
import { connectControl } from "./inject/service.mjs";

const HOME = join(homedir(), ".t3plus");
const STATE = join(HOME, "state");
const LOG = join(STATE, "autostart.log");
const MARK = join(STATE, "injected-app");
// A launch t3+ could not load into (and said so): not tried again when T3 rewrites its file.
const FAILED = join(STATE, "failed-app");
/** Said once, and this launch not tried again until T3 starts anew (or --force). */
function failed(id, message) {
  try { writeFileSync(FAILED, id); } catch {}
  notify(message);
  process.exit(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// How long to wait before asking the service again (shorter in the tests).
const RETRY_MS = Number(process.env.T3PLUS_TEST_RETRY_MS) || 2000;
const log = (m) => appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`);
const ps = (...args) => { try { return execFileSync("ps", args, { encoding: "utf8" }); } catch { return ""; } };
/**
 * A notification (macOS's, or on Linux notify-send's), so a launch where t3+ could not load does
 * not just look like plain T3.
 */
function notify(message) {
  const quote = (s) => JSON.stringify(String(s)); // AppleScript strings use the same \" and \\ escapes
  try {
    execFileSync("osascript", ["-e", `display notification ${quote(message)} with title "t3+"`], { timeout: 10_000 });
  } catch (e) {
    if (e.code === "ENOENT") try { execFileSync("notify-send", ["--app-name=t3+", "t3+", String(message)], { timeout: 10_000 }); } catch {}
  }
}
/** Why loading failed, in plain words, from the CLI's error output. */
export function explain(stderr) {
  const text = String(stderr || "");
  if (/inspector did not open/.test(text)) return "T3 Code did not open its debugger port, which t3+ loads through. This T3 version may have turned that off.";
  if (/files missing/.test(text)) return "t3+'s built files are missing. Run ~/.t3plus/build.sh.";
  if (/expected one running T3 Code app/.test(text)) return "More than one T3 Code app is running.";
  if (/port \d+ (belongs to|was taken by) another process/.test(text)) return "Another program is using port 9229 (a Node debugger, maybe). Close it and reopen T3 Code.";
  if (/needs Node 22/.test(text)) return "The Node found for t3+ is older than 22. Install Node 22 or newer.";
  // The CLI's own "t3+: <why>" line, or an error's: an uncaught one ends with Node's version banner.
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines.findLast((l) => /^(\w*Error|t3\+):/.test(l)) ?? lines.at(-1);
  return last ? last.slice(0, 160) : "unknown error";
}

/** The apps' main processes (launched by launchd, ppid 1, the app's own binary run as the app;
 *  not this script, nor T3's server or `t3` command, which run on that same binary as Node:
 *  inject/app.mjs), and the one this launch is about: the only one, or with more than one, the
 *  newest, as long as each loads t3+ through the service (as the CLI takes them). */
function theApp() {
  const apps = appProcesses();
  if (apps.length < 2) return { app: apps[0] ?? null, apps };
  if (!apps.every((a) => loadRoute(a.bundle) === "folder")) return { app: null, apps };
  const started = startTimes(apps.map((a) => a.pid));
  return { app: apps.reduce((a, b) => ((started.get(b.pid) ?? 0) > (started.get(a.pid) ?? 0) ? b : a)), apps };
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
  // Run by T3 starting (it rewrote the file just now), or at login: then T3 may have been
  // open a while, and is left to its next launch.
  const launching = force || (() => { try { return Date.now() - statSync(runtime).mtimeMs < 90_000; } catch { return false; } })();
  let { app, apps } = theApp();
  for (let i = 0; launching && i < 20 && !apps.length; i += 1) { await sleep(1000); ({ app, apps } = theApp()); }
  if (!launching) process.exit(0); // not just launched (see above): left to its next launch
  if (!app) {
    // Not running (it quit, or something else touched the file), or more than one T3 app, not each through the service.
    if (apps.length > 1) log(`more than one T3 Code app runs, not each loading t3+ through its service: ${apps.map((a) => a.bundle).join(", ")}`);
    process.exit(0);
  }
  const id = identity(app.pid);
  const seen = (file) => { try { return readFileSync(file, "utf8").trim() === id; } catch { return false; } };
  if (!force && (seen(MARK) || seen(FAILED))) process.exit(0); // this launch was seen to

  const route = loadRoute(app.bundle);
  if (route === "unsupported") {
    writeFileSync(MARK, id);
    log(`app ${id}: ${UNSUPPORTED}`);
    notify(UNSUPPORTED);
    process.exit(0);
  }
  if (route === "folder") {
    writeFileSync(MARK, id); // whatever comes of it, said once
    await folderLaunch(app, id);
    process.exit(0);
  }

  let ready = false;
  for (let i = 0; i < 120 && !(ready = await backendReady(app.pid, runtime)); i += 1) {
    await sleep(1000);
    if (theApp().app?.pid !== app.pid) { log(`app ${id} went away while starting`); process.exit(0); }
  }
  if (!ready) {
    log(`app ${id}: backend never came up, giving up`);
    failed(id, "t3+ did not load: T3 Code's server never came up.");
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
    if (theApp().app?.pid !== app.pid) { log(`app ${id} quit before t3+ loaded`); process.exit(0); }
    // Errors that trying again cannot fix: stop now (each try opens T3's debugger port).
    if (/files missing|needs Node 22|belongs to another process|does not open Node's inspector/.test(lastError)) break;
    await sleep(2000);
  }
  const reason = explain(lastError);
  log(`app ${id}: could not load t3+ after ${attempt} attempts: ${reason}`);
  failed(id, `t3+ did not load. ${reason} Details: ~/.t3plus/state/autostart.log`);
}

/**
 * A launch of a newer T3: its page connects to t3+'s service, which loads t3+. The service is
 * asked to build t3+'s copy of this app's page if it changed, and to take back an `off`, which
 * lasts until T3 starts again. Until T3 has that copy chosen, it shows its own page: said once.
 */
async function folderLaunch(app, id) {
  // t3+ 0.24's loader, if it still runs from before an update, would load t3+ into the page too.
  if (await stopOldHosts(HOME)) log(`app ${id}: t3+ 0.24's loader ended`);
  let service = null;
  // Both start at login: the service may be a moment behind.
  for (let i = 0; !service; i += 1) {
    try { service = await connectControl(); } catch (e) {
      if (i === 4) { log(`app ${id}: ${e.message}`); notify(`t3+ did not load: ${e.message}. Details: ~/.t3plus/state/autostart.log`); return; }
      await sleep(RETRY_MS);
    }
  }
  try {
    const { swapped, frontend } = await service.request("rebuild", { bundle: app.bundle });
    const { off } = await service.request("status");
    if (off) await service.request("on");
    log(`app ${id}: through the service, frontend ${swapped ? "built anew" : "current"}${off ? ", off taken back" : ""}`);
    if (!frontend.chosen) notify("t3+ is ready. To load it into T3 Code, run: node ~/.t3plus/t3plus.mjs setup");
  } catch (e) {
    log(`app ${id}: the service could not get t3+ ready: ${e.message}`);
    notify(`t3+ did not load: ${e.message}. Details: ~/.t3plus/state/autostart.log`);
  } finally {
    service.close();
  }
}

// Run as a script, not imported (the tests import the parts above).
const isMain = (() => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (isMain) await main();
