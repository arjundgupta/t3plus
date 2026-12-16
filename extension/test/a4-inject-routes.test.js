import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appLayout, appProcesses, appVersion, customFrontendSupported, inspectorAllowed, loadRoute, readFuseWire, runsAsNode, UNSUPPORTED } from "../../inject/app.mjs";
import { bundledClientInfo } from "../../inject/frontend.mjs";
import { serviceOutdated } from "../../t3plus.mjs";
import { INSPECTOR_OFF, INSPECTOR_ON, until, world, writeAsar, writeBundle } from "./folder-world.mjs";

// The ways t3+ gets into T3, by build (inject/app.mjs), and the CLI (t3plus.mjs) on each: run
// in the folder world (folder-world.mjs), against stand-ins only. The real T3 is never found,
// signalled, opened or set up.
const ROOT = new URL("../../", import.meta.url).pathname;
const SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";
const fuses = (wire) => Buffer.concat([Buffer.from(SENTINEL), Buffer.from([1, wire.length]), Buffer.from(wire)]);
function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("an app's Electron fuses are read from its framework, wherever they sit in the file", (t) => {
  const dir = scratch(t, "t3plus-fuses-");
  const CHUNK = 8 * 1024 * 1024;
  // Across the reader's chunks: the sentinel cut, the count cut, the fuses cut.
  for (const at of [100, CHUNK - SENTINEL.length, CHUNK - SENTINEL.length - 1, CHUNK - SENTINEL.length - 5, CHUNK - 10]) {
    const file = join(dir, `framework-${at}`);
    writeFileSync(file, Buffer.concat([Buffer.alloc(at, 0x41), fuses(INSPECTOR_OFF), Buffer.alloc(64, 0x42)]));
    assert.equal(readFuseWire(file), INSPECTOR_OFF, `sentinel at ${at}`);
  }
  writeFileSync(join(dir, "none"), Buffer.alloc(1024, 0x41));
  assert.equal(readFuseWire(join(dir, "none")), null);
  assert.equal(readFuseWire(join(dir, "missing")), null);
  // A fuse layout t3+ does not know (another version byte): its bytes are not read as fuses.
  writeFileSync(join(dir, "v2"), Buffer.concat([Buffer.alloc(100, 0x41), Buffer.from(SENTINEL), Buffer.from([2, INSPECTOR_ON.length]), Buffer.from(INSPECTOR_ON)]));
  assert.equal(readFuseWire(join(dir, "v2")), null);
});

test("whether an app still opens Node's inspector: from its fuses, kept in state/ by the framework's size and time", (t) => {
  const dir = scratch(t, "t3plus-inspector-");
  const state = join(dir, "state");
  assert.equal(inspectorAllowed(writeBundle(join(dir, "old.app"), { fuses: INSPECTOR_ON }), state), true);
  assert.equal(inspectorAllowed(writeBundle(join(dir, "new.app"), { fuses: INSPECTOR_OFF }), state), false);
  assert.equal(inspectorAllowed(writeBundle(join(dir, "plain.app")), state), null, "no fuses t3+ can read: it cannot tell");
  assert.equal(inspectorAllowed(join(dir, "nothing.app"), state), null);
  const kept = JSON.parse(readFileSync(join(state, "app-fuses.json"), "utf8"));
  assert.equal(kept.wire, INSPECTOR_OFF, "the last one read: a read that failed is not kept");
  assert.match(kept.key, /Electron Framework\|\d+\|/);
  // A failed read kept by an older t3+ is read again, not taken as the answer.
  const bundle = writeBundle(join(dir, "again.app"), { fuses: INSPECTOR_OFF });
  const framework = join(bundle, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework");
  const { size, mtimeMs } = statSync(framework);
  writeFileSync(join(state, "app-fuses.json"), JSON.stringify({ key: `${framework}|${size}|${mtimeMs}`, wire: null }));
  assert.equal(inspectorAllowed(bundle, state), false);
});

test("T3's main process is the one run as the app, not T3's server, its `t3` command or t3+ on the same binary", () => {
  assert.equal(runsAsNode(""), false);
  assert.equal(runsAsNode(" --lang=de"), false);
  assert.equal(runsAsNode(" -psn_0_123456"), false);
  assert.equal(runsAsNode(" --require /x/cache.cjs /x/server/bin.mjs --bootstrap-fd 3"), true, "T3's server");
  assert.equal(runsAsNode(" /Users/me/.local/share/t3/bin.mjs serve"), true, "the t3 command or its service");
  assert.equal(runsAsNode(" /Users/me/.t3plus/autostart.mjs"), true, "autostart without a Node of its own");
  assert.equal(runsAsNode(" -e 1"), true);
  assert.equal(runsAsNode(" --inspect=0"), true);
  const bin = "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)";
  const comm = [`  100     1 ${bin}`, `  200   100 ${bin}`, `  300     1 ${bin}`, `  400     1 /Applications/Other.app/Contents/MacOS/Other`, `  500     1 ${bin}`].join("\n");
  const args = [`  100 ${bin} --lang=de`, `  200 ${bin} --type=renderer`, `  300 ${bin} /x/bin.mjs serve`, `  400 /Applications/Other.app/Contents/MacOS/Other`, `  500 ${bin}`].join("\n");
  assert.deepEqual(appProcesses([], { comm, args }).map((a) => a.pid), [100, 500]);
  assert.deepEqual(appProcesses([500], { comm, args }), [{ pid: 100, binary: bin, bundle: "/Applications/T3 Code (Nightly).app" }]);
});

test("on Linux, T3's main process is its binary run with no --type= (its parent is whatever launched it), not a helper or T3's server", () => {
  const bin = "/opt/t3code-nightly-bin/t3code";
  // ps's comm on Linux is the name alone: the binary is read from the arguments.
  const comm = [`  100  4321 t3code`, `  200   100 t3code`, `  300   100 t3code`, `  400  4321 t3code`, `  500     1 t3code`, `  600  4321 node`].join("\n");
  const args = [`  100 ${bin}`, `  200 ${bin} --type=zygote --no-zygote-sandbox`, `  300 ${bin} --type=renderer --lang=en-US`, `  400 ${bin} /x/server/bin.mjs --bootstrap-fd 3`, `  500 /tmp/.mount_T3Codeab12/t3code --ozone-platform=wayland`, `  600 /usr/bin/node /home/me/.t3plus/inject/service.mjs`].join("\n");
  assert.deepEqual(appProcesses([], { comm, args }), [
    { pid: 100, binary: bin, bundle: "/opt/t3code-nightly-bin" },
    { pid: 500, binary: "/tmp/.mount_T3Codeab12/t3code", bundle: "/tmp/.mount_T3Codeab12" },
  ]);
  assert.deepEqual(appProcesses([100, 500], { comm, args }), []);
});

test("on Linux, the app's folder: app.asar under resources/, the fuses in its own binary, the version from app.asar's package.json", (t) => {
  const dir = scratch(t, "t3plus-linux-");
  const bundle = join(dir, "t3code-nightly-bin");
  mkdirSync(join(bundle, "resources"), { recursive: true });
  writeFileSync(join(bundle, "t3code"), Buffer.concat([Buffer.alloc(4096, 0x41), fuses(INSPECTOR_OFF)]));
  writeAsar(join(bundle, "resources", "app.asar"), {
    "package.json": JSON.stringify({ name: "t3code", version: "0.1.17-nightly.20261215.6275" }),
    "apps/desktop/dist-electron/preload.cjs": "contextBridge.exposeInMainWorld('desktopBridge', { isCustomFrontend: () => true })",
  });
  assert.deepEqual(appLayout(bundle), { mac: false, binary: join(bundle, "t3code"), asar: join(bundle, "resources", "app.asar"), electron: join(bundle, "t3code") });
  assert.equal(appLayout("/Applications/T3 Code.app").mac, true);
  assert.equal(appVersion(bundle), "0.1.17-nightly.20261215.6275");
  assert.equal(bundledClientInfo(bundle).t3Version, "0.1.17-nightly.20261215.6275");
  assert.equal(inspectorAllowed(bundle, join(dir, "state")), false);
  assert.equal(customFrontendSupported(bundle), true);
  assert.equal(loadRoute(bundle, join(dir, "state")), "folder");
});

test("the way in, by T3 build: its inspector while its fuses open it, else its custom frontend, else none", (t) => {
  const dir = scratch(t, "t3plus-route-");
  const state = join(dir, "state");
  const route = (name, options) => loadRoute(writeBundle(join(dir, `${name}.app`), options), state);
  assert.equal(route("old", { fuses: INSPECTOR_ON, customFrontend: false }), "inspector", "T3 0.1.13 and before");
  assert.equal(route("both", { fuses: INSPECTOR_ON }), "inspector");
  assert.equal(route("newer", { fuses: INSPECTOR_OFF }), "folder", "0.1.16-nightly.20261208.5927 and later");
  assert.equal(route("unread", {}), "folder", "fuses t3+ cannot read, a custom frontend");
  assert.equal(route("between", { fuses: INSPECTOR_OFF, customFrontend: false }), "unsupported", "0.1.14 to 0.1.15");
  assert.equal(loadRoute(join(dir, "gone.app"), state), "unsupported");
});

const cli = (w, ...args) => w.run("t3plus.mjs", args);

test("CLI: a T3 that can't load t3+ is told so, in one line, and left alone", async (t) => {
  const w = await world(t, { bundle: { customFrontend: false, fuses: INSPECTOR_OFF } });
  await w.openApp();
  for (const cmd of ["on", "setup", "status"]) {
    const run = await cli(w, cmd);
    assert.deepEqual([run.status, run.stdout, run.stderr], [1, "", `t3+: ${UNSUPPORTED}\n`], cmd);
  }
  assert.deepEqual(w.signals(), []);
});

test("CLI launch: opens the installed T3 as the Dock does, with nothing added; not while it runs", async (t) => {
  const w = await world(t);
  const beta = writeBundle(join(w.home, "Applications", "T3 Code (Beta).app"));
  const run = await cli(w, "launch");
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "opened T3 Code\n", ""]);
  assert.deepEqual(w.calls("open"), [`-a ${beta}`]);
  await w.openApp();
  const again = await cli(w, "launch");
  assert.deepEqual([again.status, again.stderr], [1, "t3+: T3 Code is already running\n"]);
  assert.equal(w.calls("open").length, 1);
});

/** T3's settings file in the world, and what it holds. */
const settingsFile = (w) => join(w.t3Home, "userdata", "desktop-settings.json");
const settings = (w) => JSON.parse(readFileSync(settingsFile(w), "utf8"));

test("CLI setup, T3 not running: builds t3+'s frontend and chooses it in T3's settings, every other setting kept; again, changes nothing", async (t) => {
  const w = await world(t);
  await w.startService();
  // Not running: the installed app is the one set up.
  writeBundle(join(w.home, "Applications", "T3 Code (Nightly).app"));
  const others = { windowBounds: { x: 10, y: 20, width: 1200, height: 800 }, updateChannel: "nightly", customFrontend: { directory: "/somewhere/else" } };
  writeFileSync(settingsFile(w), JSON.stringify(others));
  const run = await cli(w, "setup");
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "T3 Code loads t3+ when it starts next\n", ""]);
  assert.ok(existsSync(join(w.frontend, "index.html")), "built");
  assert.deepEqual(settings(w), { ...others, customFrontend: { directory: realpathSync(w.frontend) } });
  assert.deepEqual(readdirSync(join(w.t3Home, "userdata")).filter((f) => f.startsWith("desktop-settings")), ["desktop-settings.json"], "written whole: no file left beside it");
  assert.doesNotMatch((await cli(w, "status")).stdout, /setup/, "no hint to set up");
  const before = readFileSync(settingsFile(w), "utf8");
  const again = await cli(w, "setup");
  assert.deepEqual([again.status, again.stdout], [0, "T3 Code loads t3+ already\n"]);
  assert.equal(readFileSync(settingsFile(w), "utf8"), before);
  assert.deepEqual(w.calls("pbcopy"), []);
});

test("CLI setup, T3 running: its settings are left to it; the folder goes on the clipboard with one instruction", async (t) => {
  const w = await world(t);
  await w.startService();
  await w.openApp();
  writeFileSync(settingsFile(w), '{"windowBounds":{"x":1}}');
  const run = await cli(w, "setup");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `T3 Code is open. In it, choose View → Use Custom Frontend…, paste the folder (it is on the clipboard: ${realpathSync(w.frontend)}), then Trust and Use.\n`);
  assert.deepEqual(w.calls("pbcopy"), [realpathSync(w.frontend)]);
  assert.equal(readFileSync(settingsFile(w), "utf8"), '{"windowBounds":{"x":1}}');
  // Settings it can't read are never written over.
  writeFileSync(settingsFile(w), "{ not json");
  const broken = await cli(w, "setup");
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /^t3\+: could not read T3's settings \(.*desktop-settings\.json\)/);
  assert.equal(readFileSync(settingsFile(w), "utf8"), "{ not json");
});

test("CLI setup on an older T3: not needed", async (t) => {
  const w = await world(t, { bundle: { fuses: INSPECTOR_ON } });
  await w.openApp();
  const run = await cli(w, "setup");
  assert.deepEqual([run.status, run.stdout], [0, "not needed: this T3 Code version lets t3+ in through its inspector. With T3 Code open: node ~/.t3plus/t3plus.mjs on\n"]);
  assert.equal(existsSync(w.frontend), false);
  assert.deepEqual(w.signals(), []);
});

const SET_UP = "(installed t3+ before 0.25? Run step 3 of the install in ~/.t3plus/README.md, then node ~/.t3plus/t3plus.mjs setup)";

test("CLI on a newer T3 with no service yet: one line saying how to set it up, T3's settings left alone; off is noted all the same", async (t) => {
  const w = await world(t);
  await w.openApp();
  writeFileSync(settingsFile(w), '{"a":1}');
  for (const cmd of ["setup", "status", "on"]) {
    const run = await cli(w, cmd);
    assert.deepEqual([run.status, run.stdout, run.stderr], [1, "", `t3+: the t3+ service has not run yet ${SET_UP}\n`], cmd);
  }
  const off = await cli(w, "off");
  assert.deepEqual([off.status, off.stdout, off.stderr], [1, "", `t3+: the t3+ service has not run yet ${SET_UP}. t3+ stays in open windows until the service is back, then leaves them\n`]);
  assert.equal(readFileSync(settingsFile(w), "utf8"), '{"a":1}');
  // The service, once it runs, keeps that off. Run once and gone now: said so.
  const service = await w.startService();
  assert.equal((await w.control("status")).off, true, "the off kept");
  await service.stop();
  const down = await cli(w, "status");
  assert.deepEqual([down.status, down.stdout, down.stderr], [1, "", `t3+: the t3+ service is not running ${SET_UP}\n`]);
});

test("CLI setup on a T3 whose page has no menu call: said, and set up all the same", async (t) => {
  const w = await world(t, { bundle: { menu: false } });
  await w.startService();
  writeBundle(join(w.home, "Applications", "T3 Code (Nightly).app"), { menu: false });
  const run = await cli(w, "setup");
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "T3's menu call was not found: a project's menu has no Move to profile.\nT3 Code loads t3+ when it starts next\n", ""]);
  assert.equal(w.json("frontend/t3plus-frontend.json").menu, "unrewritten");
});

/** A newer T3 running with t3+'s frontend chosen, its window showing it, t3+ in it. */
async function running(t) {
  const w = await world(t);
  await w.startService();
  await w.openApp();
  await w.control("rebuild", { bundle: w.bundle });
  const win = w.t3().open();
  assert.ok(await until(() => win.page.__t3plusInjected === true), "t3+ loaded");
  return { w, win };
}

test("CLI on a newer T3: status, eval, page, off and on, through the service", async (t) => {
  const { w, win } = await running(t);
  const status = await cli(w, "status");
  assert.equal(status.status, 0, status.stderr);
  const [windows, loader, hint] = status.stdout.trim().split("\n");
  assert.equal(windows, 'windows: [{"id":1,"visible":true,"injected":true}]');
  const said = JSON.parse(loader.slice("loader: ".length));
  assert.deepEqual({ ...said, pid: typeof said.pid, log: Array.isArray(said.log) }, {
    via: `service 127.0.0.1:${w.json("state/service.json").port}`, pid: "number", version: "9.9.9", t3Version: "0.1.16-nightly.20261208.5927", off: false,
    frontend: { built: true, upToDate: true, chosen: false, menu: "rewritten" }, log: true,
  });
  assert.equal(hint, "T3 Code does not load t3+'s frontend yet. Run: node ~/.t3plus/t3plus.mjs setup");
  assert.deepEqual(await cli(w, "eval", "6 * 7"), { status: 0, stdout: "42\n", stderr: "" });
  writeFileSync(join(w.dir, "body.js"), "return document.getElementById('root').textContent;");
  assert.deepEqual(await cli(w, "page", join(w.dir, "body.js")), { status: 0, stdout: "T3\n", stderr: "" });
  const shot = await cli(w, "page", join(w.dir, "body.js"), join(w.dir, "shot.png"));
  assert.deepEqual([shot.status, shot.stderr], [1, "t3+: screenshots need T3's inspector, which this T3 build does not open\n"]);
  const off = await cli(w, "off");
  assert.deepEqual(off, { status: 0, stdout: "disposed: 1:removed\n", stderr: "" });
  // Taken out, then the window reloads, as main-loader.js does; the new page stays off.
  assert.ok(await until(() => win.reloads === 1 && w.json("state/service-status.json").pages.some((p) => p.id === 2)), "taken out and reloaded");
  assert.notEqual(win.page.__t3plusInjected, true);
  const on = await cli(w, "on");
  assert.equal(on.status, 0, on.stderr);
  assert.equal(on.stdout.split("\n")[0], "app origin: service -> 2:injected");
  assert.ok(await until(() => win.page.__t3plusInjected === true), "back");
  assert.deepEqual([w.signals(), w.calls("launchctl")], [[], []], "T3 never signalled; the service not restarted");
});

test("CLI on after an update: a service that runs code older than t3+'s now is started anew by launchd first", async (t) => {
  const { w, win } = await running(t);
  const before = w.json("state/service-status.json");
  assert.equal(serviceOutdated(before, ROOT), false);
  assert.equal(serviceOutdated({ startedAt: "2020-01-01T00:00:00Z" }, ROOT), true);
  // t3+ updated in place, the service still running: here a copy of the code, newer than it.
  cpSync(join(ROOT, "t3plus.mjs"), w.file("t3plus.mjs"));
  cpSync(join(ROOT, "inject"), w.file("inject"), { recursive: true, filter: (src) => !src.endsWith("page-stub.js") });
  const runs = win.page.__runs;
  const on = await w.run(w.file("t3plus.mjs"), ["on"]);
  assert.equal(on.status, 0, on.stderr);
  assert.deepEqual(w.calls("launchctl"), [`kickstart -k gui/${process.getuid()}/com.t3plus.service`]);
  const after = w.json("state/service-status.json");
  assert.notEqual(after.pid, before.pid);
  assert.ok(await until(() => win.page.__runs > runs && win.page.__t3plusInjected === true), "t3+ loaded anew by the new service");
});

test("CLI on after an update, with no launch agent for the service (started by hand): said, and t3+ turned on all the same, again and again", async (t) => {
  const { w, win } = await running(t);
  const before = w.json("state/service-status.json");
  cpSync(join(ROOT, "t3plus.mjs"), w.file("t3plus.mjs"));
  cpSync(join(ROOT, "inject"), w.file("inject"), { recursive: true, filter: (src) => !src.endsWith("page-stub.js") });
  const env = { T3PLUS_TEST_NO_AGENT: "1" };
  const off = await w.run(w.file("t3plus.mjs"), ["off"], { env });
  assert.equal(off.status, 0, off.stderr);
  assert.ok(await until(() => w.json("state/service-status.json").off === true));
  for (let i = 0; i < 2; i += 1) {
    const on = await w.run(w.file("t3plus.mjs"), ["on"], { env });
    assert.equal(on.status, 0, on.stderr);
    assert.match(on.stderr, /^t3\+: the t3\+ service runs older code and launchd could not restart it \(Could not find service "com\.t3plus\.service" in domain for user gui: 501\)\. Restart it to use the new code\.\n$/);
    assert.match(on.stdout, /^app origin: service -> \d+:(re-)?injected\n/);
    assert.ok(await until(() => win.page.__t3plusInjected === true), "t3+ on");
  }
  assert.equal(w.json("state/service-status.json").pid, before.pid, "the same service");
  assert.equal(w.calls("launchctl").length, 2);
});

test("CLI on a newer T3 after an update from 0.24: its old loader, still running, is ended first (off has it take t3+ out); then the service loads t3+", async (t) => {
  const { w, win } = await running(t);
  const host = await w.oldHost();
  const on = await cli(w, "on");
  assert.equal(on.status, 0, on.stderr);
  assert.deepEqual(on.stdout.split("\n").slice(0, 2), ["t3+ 0.24's loader was still running: ended it", "app origin: service -> 1:re-injected"]);
  await host.gone;
  assert.deepEqual(w.hostSignals(), ["SIGTERM"]);
  assert.equal(existsSync(w.file("state/cdp-host.json")), false);
  assert.ok(await until(() => win.page.__runs === 2));
  const again = await w.oldHost();
  const off = await cli(w, "off");
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout.split("\n")[0], "t3+ 0.24's loader was still running: ended it");
  await again.gone;
  assert.deepEqual(w.hostSignals(), ["SIGTERM", "SIGUSR2"]);
  // None left: nothing said.
  rmSync(join(w.dir, "more-procs"));
  assert.doesNotMatch((await cli(w, "on")).stdout, /0\.24/);
  // Another install's loader (a test copy under another home), or a process that only names this
  // one's file, is not this install's: left alone.
  const other = await w.oldHost({ script: join(w.dir, "elsewhere", ".t3plus", "inject", "cdp-host.mjs") });
  const offOther = await cli(w, "off");
  assert.equal(offOther.status, 0, offOther.stderr);
  assert.doesNotMatch(offOther.stdout, /0\.24/);
  writeFileSync(join(w.dir, "more-procs"), `${other.child.pid} tail -f ${w.file("inject/cdp-host.mjs")}\n`);
  assert.doesNotMatch((await cli(w, "on")).stdout, /0\.24/);
  assert.deepEqual(w.hostSignals(), ["SIGTERM", "SIGUSR2"]);
  other.child.kill("SIGKILL");
});

test("CLI page waits the time it is given before it answers", async (t) => {
  const { w } = await running(t);
  writeFileSync(join(w.dir, "body.js"), "return 1;");
  const started = Date.now();
  assert.deepEqual(await cli(w, "page", join(w.dir, "body.js"), "", "700"), { status: 0, stdout: "1\n", stderr: "" });
  assert.ok(Date.now() - started >= 700);
});

test("CLI with two T3 apps running: the service's commands work when both load t3+ through it; setup says which ones it found", async (t) => {
  const { w } = await running(t);
  const other = writeBundle(join(w.dir, "apps", "T3 Code.app"));
  w.otherApp(other);
  const status = await cli(w, "status");
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /^windows: \[\{"id":1,"visible":true,"injected":true\}\]\n/);
  const setup = await cli(w, "setup");
  assert.deepEqual([setup.status, setup.stderr], [1, `t3+: expected one running T3 Code app, found 2: ${other}, ${w.bundle}\n`]);
  // One of them on the inspector's route: that one would have to be chosen.
  const older = writeBundle(join(w.dir, "apps2", "T3 Code (Beta).app"), { fuses: INSPECTOR_ON });
  w.otherApp(older);
  const on = await cli(w, "on");
  assert.deepEqual([on.status, on.stderr], [1, `t3+: expected one running T3 Code app, found 2: ${older}, ${w.bundle}\n`]);
  assert.deepEqual(w.signals(), []);
});
