import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { UNSUPPORTED, t3Home } from "../../inject/app.mjs";
import { backendReady, explain } from "../../autostart.mjs";
import { INSPECTOR_OFF, INSPECTOR_ON, sleep, until, world, writeAsar, writeBundle } from "./folder-world.mjs";

// autostart.mjs, run by the launch agent at every T3 launch: its pieces, and the whole of it in
// the folder world (folder-world.mjs), against stand-ins only.
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3plus-autostart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("why t3+ did not load: the CLI's own line, not Node's version banner after an uncaught error", (t) => {
  // The real CLI, a mistyped command, with a `ps` that finds nothing (it is not even run).
  const ps = scratch(t);
  writeFileSync(join(ps, "ps"), "#!/bin/sh\n");
  chmodSync(join(ps, "ps"), 0o755);
  const cli = fileURLToPath(new URL("../../t3plus.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [cli, "bogus"], { encoding: "utf8", env: { PATH: ps, HOME: scratch(t), T3PLUS_INSPECTOR_PORT: "1" } });
  assert.equal(run.status, 1);
  assert.match(explain(run.stderr), /^t3\+: unknown command bogus/);
  const uncaught = "file:///x/t3plus.mjs:142\n    if (!win) throw new Error(`no app window found`);\n              ^\n\nError: no app window found: []\n    at file:///x/t3plus.mjs:142:21\n\nNode.js v22.23.2\n";
  assert.equal(explain(uncaught), "Error: no app window found: []");
  assert.match(explain("t3+: the app's inspector did not open\n"), /did not open its debugger port/);
  assert.equal(explain(""), "unknown error");
});

test("T3's home as the loader finds it: t3+'s config, else T3CODE_HOME, else ~/.t3", (t) => {
  const home = scratch(t);
  const before = process.env.T3CODE_HOME;
  t.after(() => { if (before === undefined) delete process.env.T3CODE_HOME; else process.env.T3CODE_HOME = before; });
  delete process.env.T3CODE_HOME;
  assert.equal(t3Home(home), join(homedir(), ".t3"));
  process.env.T3CODE_HOME = " /elsewhere/t3 ";
  assert.equal(t3Home(home), "/elsewhere/t3");
  mkdirSync(join(home, "server"));
  writeFileSync(join(home, "server", "config.local.json"), JSON.stringify({ t3Home: "/local/t3" }));
  assert.equal(t3Home(home), "/local/t3");
  writeFileSync(join(home, "config.json"), JSON.stringify({ t3Home: "/configured/t3" }));
  assert.equal(t3Home(home), "/configured/t3", "config.json first, as in inject/feeds.js");
});

test("the app's backend is up once the server its runtime file names answers, and is the app's", async (t) => {
  const server = createServer((req, res) => {
    res.statusCode = req.url === "/.well-known/t3/environment" ? 200 : 404;
    res.end("{}");
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => server.close());
  const dir = scratch(t);
  const runtime = join(dir, "server-runtime.json");
  // This test process stands in for T3's server; its parent for the app's main process.
  writeFileSync(runtime, JSON.stringify({ pid: process.pid, port: server.address().port }));
  assert.equal(await backendReady(process.ppid, runtime), true);
  assert.equal(await backendReady(process.pid, runtime), false, "a server that is another app's");
  assert.equal(await backendReady(process.ppid, join(dir, "missing.json")), false);
});

// --- the whole of it, at a T3 launch, by T3 build ----------------------------------------------
// It asks the service again every 2 s: here sooner.
const autostart = (w, retryMs = 200) => w.run("autostart.mjs", [], { env: { T3PLUS_TEST_RETRY_MS: String(retryMs) } });
const said = (w) => w.calls("osascript").map((c) => /^-e display notification "(.*)" with title "t3\+"$/.exec(c)?.[1] ?? c);
const autostartLog = (w) => readFileSync(w.file("state/autostart.log"), "utf8");
/** T3 opened anew: a new main process, which rewrites its runtime file. */
async function launch(w) {
  w.quitApp();
  await w.openApp();
  const runtime = join(w.t3Home, "userdata", "server-runtime.json");
  utimesSync(runtime, new Date(), new Date());
}
const READY = "t3+ is ready. To load it into T3 Code, run: node ~/.t3plus/t3plus.mjs setup";

test("autostart, newer T3: the service builds t3+'s frontend for this app and takes back an off; until T3 has it chosen, that is said once per launch", async (t) => {
  const w = await world(t);
  await w.startService();
  await launch(w);
  const first = await autostart(w);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(existsSync(join(w.frontend, "index.html")), "built");
  assert.equal(w.json("frontend/t3plus-frontend.json").bundlePath, w.bundle, "for the running app");
  assert.deepEqual(said(w), [READY]);
  // T3 rewrites its file again in the same launch: nothing more.
  assert.equal((await autostart(w)).status, 0);
  assert.deepEqual(said(w), [READY]);
  // `off`, then T3 starts again, its frontend chosen by now: the off is taken back, nothing said.
  await w.control("off");
  writeFileSync(join(w.t3Home, "userdata", "desktop-settings.json"), JSON.stringify({ customFrontend: { directory: realpathSync(w.frontend) } }));
  await launch(w);
  assert.equal((await autostart(w)).status, 0);
  assert.equal((await w.control("status")).off, false);
  assert.deepEqual(said(w), [READY]);
  assert.match(autostartLog(w), /through the service, frontend built anew\n/);
  assert.match(autostartLog(w), /through the service, frontend current, off taken back\n/);
  assert.deepEqual([w.signals(), w.calls("open"), w.calls("launchctl")], [[], [], []], "T3 never signalled, quit or opened");
});

test("autostart, newer T3: no service to load t3+ is said once per launch", async (t) => {
  const w = await world(t);
  await launch(w);
  assert.equal((await autostart(w)).status, 0);
  assert.deepEqual(said(w), ["t3+ did not load: the t3+ service has not run yet (installed t3+ before 0.25? Run step 3 of the install in ~/.t3plus/README.md, then node ~/.t3plus/t3plus.mjs setup). Details: ~/.t3plus/state/autostart.log"]);
  assert.equal((await autostart(w)).status, 0);
  assert.equal(said(w).length, 1);
  assert.deepEqual([w.signals(), w.calls("open")], [[], []]);
});

test("autostart, newer T3: a service that comes up while it asks is used; one that can't build for the app is said once", async (t) => {
  const w = await world(t);
  await launch(w);
  // At login both start: the service a moment after.
  const running = autostart(w, 1000);
  await sleep(1200);
  await w.startService();
  const first = await running;
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(said(w), [READY]);
  assert.match(autostartLog(w), /through the service, frontend built anew\n/);
  // An app whose page has no index.html: the service says why, and so does the notification.
  const asar = join(w.bundle, "Contents", "Resources", "app.asar");
  writeAsar(asar, { "apps/desktop/dist-electron/preload.cjs": "isCustomFrontend", "apps/server/dist/client/x.js": "x" });
  // Dated well before the launch: ps counts whole seconds, and an app.asar newer than T3 would hold the frontend back.
  utimesSync(asar, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  await launch(w);
  assert.equal((await autostart(w)).status, 0);
  assert.match(autostartLog(w), /the service could not get t3\+ ready: no index\.html in the app's bundled page\n/);
  assert.deepEqual(said(w), [READY, "t3+ did not load: no index.html in the app's bundled page. Details: ~/.t3plus/state/autostart.log"]);
});

test("autostart, newer T3 with another T3 app running: the newest is taken when each loads t3+ through the service; else the apps found are logged. t3+ 0.24's loader is ended first", async (t) => {
  const w = await world(t);
  await w.startService();
  await launch(w);
  w.otherApp(writeBundle(join(w.dir, "apps", "T3 Code.app")));
  const host = await w.oldHost();
  const run = await autostart(w);
  assert.equal(run.status, 0, run.stderr);
  await host.gone;
  assert.deepEqual(w.hostSignals(), ["SIGTERM"]);
  assert.equal(w.json("frontend/t3plus-frontend.json").bundlePath, w.bundle, "for the app just launched");
  assert.deepEqual(said(w), [READY]);
  assert.match(autostartLog(w), /t3\+ 0\.24's loader ended\n.*through the service, frontend built anew\n/s);
  // One of them on the inspector's route: which one to load is not for autostart to guess.
  const older = writeBundle(join(w.dir, "apps2", "T3 Code (Beta).app"), { fuses: INSPECTOR_ON });
  w.otherApp(older);
  await launch(w);
  assert.equal((await autostart(w)).status, 0);
  assert.match(autostartLog(w), new RegExp(`more than one T3 Code app runs, not each loading t3\\+ through its service: ${older.replace(/[()]/g, "\\$&")}, ${w.bundle.replace(/[()]/g, "\\$&")}\n$`));
  assert.deepEqual(said(w), [READY]);
  assert.deepEqual(w.signals(), []);
});

test("autostart, a T3 that can't load t3+ (no inspector, no custom frontend): said once per launch, and T3 is left alone", async (t) => {
  const w = await world(t, { bundle: { customFrontend: false, fuses: INSPECTOR_OFF } });
  await launch(w);
  assert.equal((await autostart(w)).status, 0);
  assert.equal((await autostart(w)).status, 0);
  assert.deepEqual(said(w), [UNSUPPORTED]);
  await launch(w);
  assert.equal((await autostart(w)).status, 0);
  assert.deepEqual(said(w), [UNSUPPORTED, UNSUPPORTED], "the next launch says it again");
  assert.deepEqual([w.signals(), w.calls("open")], [[], []]);
});

test("autostart, older T3: in through its inspector (here the CLI's stand-in); a launch it could not load into is said once, not tried again", async (t) => {
  const w = await world(t, { bundle: { fuses: INSPECTOR_ON } });
  // The CLI autostart runs, a stand-in: the stand-in app has no inspector to open.
  const cli = (out) => writeFileSync(w.file("t3plus.mjs"), out);
  cli(`console.error("t3+: t3+ files missing in ~/.t3plus"); process.exitCode = 1;`);
  await launch(w);
  assert.equal((await autostart(w)).status, 1);
  assert.match(autostartLog(w), /could not load t3\+ after 1 attempts: t3\+'s built files are missing/);
  assert.equal((await autostart(w)).status, 0, "this launch is not tried again");
  assert.deepEqual(said(w), ["t3+ did not load. t3+'s built files are missing. Run ~/.t3plus/build.sh. Details: ~/.t3plus/state/autostart.log"]);
  cli(`console.log("app origin: t3code://app -> 1:injected");`);
  await launch(w);
  assert.equal((await autostart(w)).status, 0);
  assert.match(autostartLog(w), /1:injected \(attempt 1\)\n$/);
  assert.equal(said(w).length, 1, "nothing said when it loads");
  assert.deepEqual([w.signals(), w.calls("open")], [[], []]);
});
