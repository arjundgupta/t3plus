import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { appProcesses, inspectorAllowed, readFuseWire, runsAsNode, startedAt } from "../../inject/app.mjs";
import { explain, relaunchDecision, RELAUNCH_PAUSE_MS, RELAUNCH_WITHIN_MS } from "../../autostart.mjs";
import { takeLock } from "../../inject/cdp-host.mjs";

// Newer T3 builds turned off Node's inspector (an Electron fuse), t3+'s way in until then: there
// t3+ loads through Chromium's DevTools port, from a process of its own (inject/cdp-host.mjs).
// Run against stand-ins only: a fake app that speaks DevTools (devtools-app.fixture.mjs) and fake
// `ps`, `lsof`, `open` and `test` (the only commands on the PATH), so the real T3 is never found,
// signalled or opened.
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./devtools-app.fixture.mjs", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";
const OLD_WIRE = "101100011"; // T3 0.1.10: the inspector fuse (the fourth) on
const NEW_WIRE = "101000011"; // T3 0.1.14 and later nightlies: off

function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const fuses = (wire) => Buffer.concat([Buffer.from(SENTINEL), Buffer.from([1, wire.length]), Buffer.from(wire)]);
async function until(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(50);
  }
  return false;
}

test("an app's Electron fuses are read from its framework, wherever they sit in the file", (t) => {
  const dir = scratch(t, "t3plus-fuses-");
  const CHUNK = 8 * 1024 * 1024;
  // Across the reader's chunks: the sentinel cut, the count cut, the fuses cut.
  for (const at of [100, CHUNK - SENTINEL.length, CHUNK - SENTINEL.length - 1, CHUNK - SENTINEL.length - 5, CHUNK - 10]) {
    const file = join(dir, `framework-${at}`);
    const filler = Buffer.alloc(at, 0x41);
    writeFileSync(file, Buffer.concat([filler, fuses(NEW_WIRE), Buffer.alloc(64, 0x42)]));
    assert.equal(readFuseWire(file), NEW_WIRE, `sentinel at ${at}`);
  }
  writeFileSync(join(dir, "none"), Buffer.alloc(1024, 0x41));
  assert.equal(readFuseWire(join(dir, "none")), null);
  assert.equal(readFuseWire(join(dir, "missing")), null);
  // A fuse layout t3+ does not know (another version byte): its bytes are not read as fuses.
  writeFileSync(join(dir, "v2"), Buffer.concat([Buffer.alloc(100, 0x41), Buffer.from(SENTINEL), Buffer.from([2, OLD_WIRE.length]), Buffer.from(OLD_WIRE)]));
  assert.equal(readFuseWire(join(dir, "v2")), null);
});

/** A bundle whose framework carries `wire` (or no fuses at all, for null). */
function fakeBundle(dir, wire, name = "T3 Code.app") {
  const bundle = join(dir, name);
  const fw = join(bundle, "Contents", "Frameworks", "Electron Framework.framework");
  mkdirSync(fw, { recursive: true });
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(fw, "Electron Framework"), wire ? Buffer.concat([Buffer.alloc(4096, 0x41), fuses(wire)]) : Buffer.alloc(4096, 0x41));
  return bundle;
}

test("whether an app still opens Node's inspector: from its fuses, kept in state/ by the framework's size and time", (t) => {
  const dir = scratch(t, "t3plus-inspector-");
  const state = join(dir, "state");
  assert.equal(inspectorAllowed(fakeBundle(join(dir, "old"), OLD_WIRE), state), true);
  assert.equal(inspectorAllowed(fakeBundle(join(dir, "new"), NEW_WIRE), state), false);
  assert.equal(inspectorAllowed(fakeBundle(join(dir, "plain"), null), state), null, "no fuses t3+ can read: it cannot tell");
  assert.equal(inspectorAllowed(join(dir, "nothing.app"), state), null);
  const kept = JSON.parse(readFileSync(join(state, "app-fuses.json"), "utf8"));
  assert.equal(kept.wire, NEW_WIRE, "the last one read: a read that failed is not kept");
  assert.match(kept.key, /Electron Framework\|\d+\|/);
  // A failed read kept by an older t3+ is read again, not taken as the answer.
  const bundle = fakeBundle(join(dir, "again"), NEW_WIRE);
  const framework = join(bundle, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework");
  const { size, mtimeMs } = statSync(framework);
  writeFileSync(join(state, "app-fuses.json"), JSON.stringify({ key: `${framework}|${size}|${mtimeMs}`, wire: null }));
  assert.equal(inspectorAllowed(bundle, state), false);
});

test("T3's main process is the one run as the app, not T3's server, its `t3` command or t3+ on the same binary", () => {
  assert.equal(runsAsNode(""), false);
  assert.equal(runsAsNode(" --remote-debugging-port=51234"), false);
  assert.equal(runsAsNode(" -psn_0_123456"), false);
  assert.equal(runsAsNode(" --require /x/cache.cjs /x/server/bin.mjs --bootstrap-fd 3"), true, "T3's server");
  assert.equal(runsAsNode(" /Users/me/.local/share/t3/bin.mjs serve"), true, "the t3 command or its service");
  assert.equal(runsAsNode(" /Users/me/.t3plus/autostart.mjs"), true, "autostart without a Node of its own");
  assert.equal(runsAsNode(" -e 1"), true);
  assert.equal(runsAsNode(" --inspect=0"), true);
  const bin = "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)";
  const comm = [`  100     1 ${bin}`, `  200   100 ${bin}`, `  300     1 ${bin}`, `  400     1 /Applications/Other.app/Contents/MacOS/Other`, `  500     1 ${bin}`].join("\n");
  const args = [`  100 ${bin} --remote-debugging-port=5555`, `  200 ${bin} --type=renderer`, `  300 ${bin} /x/bin.mjs serve`, `  400 /Applications/Other.app/Contents/MacOS/Other`, `  500 ${bin}`].join("\n");
  assert.deepEqual(appProcesses([], { comm, args }).map((a) => a.pid), [100, 500]);
  assert.deepEqual(appProcesses([500], { comm, args }), [{ pid: 100, binary: bin, bundle: "/Applications/T3 Code (Nightly).app" }]);
});

test("a newer T3 opened without its DevTools port is restarted with it only right after it opened, and not when turned off", () => {
  assert.equal(relaunchDecision({ ageMs: 20_000, setting: undefined }), "relaunch");
  assert.equal(relaunchDecision({ ageMs: 20_000, setting: true }), "relaunch");
  assert.equal(relaunchDecision({ ageMs: 20_000, setting: false }), "off");
  assert.equal(relaunchDecision({ ageMs: RELAUNCH_WITHIN_MS + 1, setting: undefined }), "too-late", "the person is using it by now");
  assert.equal(relaunchDecision({ ageMs: NaN, setting: undefined }), "too-late", "its start unknown");
  // Not within minutes of a restart that did not come through: each one quits T3.
  assert.equal(relaunchDecision({ ageMs: 20_000, setting: undefined, failedMsAgo: 60_000 }), "failed-lately");
  assert.equal(relaunchDecision({ ageMs: 20_000, setting: undefined, failedMsAgo: RELAUNCH_PAUSE_MS + 1 }), "relaunch");
  assert.equal(relaunchDecision({ ageMs: 20_000, setting: undefined, failedMsAgo: null }), "relaunch");
  assert.match(explain("t3+: T3 Code is running without its DevTools port, which this T3 build needs for t3+. Run: node ~/.t3plus/t3plus.mjs relaunch\n"), /started without its DevTools port.*t3plus\.mjs relaunch/);
  assert.match(explain("t3+: T3 Code did not quit (it may be asking you something)\n"), /did not quit to restart/);
  assert.match(explain("t3+: could not read this T3 build's fuses, so t3+ did not open its inspector. Run: node ~/.t3plus/t3plus.mjs relaunch\n"), /could not tell how to load.*t3plus\.mjs relaunch/);
});

test("when T3 started is read in C's words, whatever language the shell speaks", (t) => {
  const dir = scratch(t, "t3plus-lstart-");
  // As macOS's ps: lstart in the language of LC_ALL, else LC_TIME, else LANG.
  writeFileSync(join(dir, "ps"), `#!/bin/sh\ncase "\${LC_ALL:-\${LC_TIME:-$LANG}}" in de*) echo 'Mo.  7 Dez. 04:29:57 2026' ;; *) echo 'Mon Dec  7 04:29:57 2026' ;; esac\n`);
  chmodSync(join(dir, "ps"), 0o755);
  const saved = Object.fromEntries(["PATH", "LANG", "LC_ALL", "LC_TIME"].map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, { PATH: dir, LANG: "de_DE.UTF-8" });
    delete process.env.LC_ALL;
    delete process.env.LC_TIME;
    assert.equal(startedAt(4242), Date.parse("Mon Dec  7 04:29:57 2026"));
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("a dead host's lock is taken over only as it was read: not once another host has taken it meanwhile", (t) => {
  const dir = scratch(t, "t3plus-lock-");
  const lock = join(dir, "cdp-host.lock");
  const DEAD = 999_991; // no real pids: macOS's stay below 100000
  const OTHER = 999_992;
  // `ps -o args= -p <pid>`, as isHost asks it: OTHER runs a host. With <dir>/meanwhile, OTHER (a
  // host that started a moment before this one) takes the lock over while ps looks at DEAD.
  writeFileSync(join(dir, "ps"), `#!/bin/sh\ncase "$4" in\n  ${DEAD}) [ -e "${dir}/meanwhile" ] && printf ${OTHER} > "${lock}" ;;\n  ${OTHER}) echo "node /x/.t3plus/inject/cdp-host.mjs --pid 1 --port 2" ;;\nesac\nexit 0\n`);
  chmodSync(join(dir, "ps"), 0o755);
  const path = process.env.PATH;
  try {
    process.env.PATH = dir;
    writeFileSync(join(dir, "meanwhile"), "");
    writeFileSync(lock, String(DEAD));
    assert.equal(takeLock(lock), null, "the other host has it now");
    assert.equal(readFileSync(lock, "utf8"), String(OTHER), "and keeps it");
    // A dead host's lock, or an empty one (its host died before writing its pid): taken, then let go.
    rmSync(join(dir, "meanwhile"));
    for (const left of [String(DEAD), ""]) {
      writeFileSync(lock, left);
      const release = takeLock(lock);
      assert.equal(typeof release, "function", `a lock holding ${JSON.stringify(left)}`);
      assert.equal(readFileSync(lock, "utf8"), String(process.pid));
      release();
      assert.equal(existsSync(lock), false);
    }
    // A live host's lock is left as it is.
    writeFileSync(lock, String(OTHER));
    assert.equal(takeLock(lock), null);
    assert.equal(readFileSync(lock, "utf8"), String(OTHER));
  } finally {
    process.env.PATH = path;
  }
});

// --- the whole way in, against the stand-in ----------------------------------------------------
/**
 * A scratch world: HOME with a ~/.t3plus whose code is this checkout's (linked) and whose built
 * page is a small test one, T3's home, a T3 bundle with the fuses `wire` (none for null), and
 * fake ps, lsof, open and test that see only the stand-in app (its pid in <dir>/app.pid) and
 * this world's folders. `ps -o args= -p <pid>` is the real one's: t3+ asks it whether a pid
 * it kept still runs its host.
 */
function world(t, { wire = NEW_WIRE } = {}) {
  // Not scratch(): what was started here must end before its folder goes.
  const dir = mkdtempSync(join(tmpdir(), "t3plus-devtools-"));
  const home = join(dir, "home");
  const t3plus = join(home, ".t3plus");
  const t3Home = join(dir, "t3");
  for (const sub of ["inject", "dist", "state", "extension"]) mkdirSync(join(t3plus, sub), { recursive: true });
  mkdirSync(join(t3Home, "userdata"), { recursive: true });
  for (const f of ["t3plus.mjs", "autostart.mjs", "inject/cdp-host.mjs", "inject/page-stub.js"]) symlinkSync(join(ROOT, f), join(t3plus, f));
  writeFileSync(join(t3plus, "extension", "package.json"), JSON.stringify({ version: "9.9.9" }));
  writeFileSync(join(t3plus, "config.json"), JSON.stringify({ t3Home }));
  // No update check off this machine while the tests run: one was just made.
  writeFileSync(join(t3plus, "state", "t3plus-update.json"), JSON.stringify({ latest: "9.9.9", url: null, checkedAt: Date.now() }));
  writeFileSync(join(t3plus, "dist", "content.css"), "#root { --t3plus-test: 1; }\n");
  // The page's t3+: takes ] (as profiles take T3's thread keys), says it is healthy.
  writeFileSync(join(t3plus, "dist", "content.js"), `
    window.__runs = (window.__runs || 0) + 1;
    window.__t3plusApp = {
      stop() { window.__stops = (window.__stops || 0) + 1; },
      projectMenu: () => ({ id: "t3plus:move:menu", label: "Move to profile", children: [{ id: "t3plus:move:p2", label: "Work" }] }),
      projectMenuPick: (id) => { (window.__picks ||= []).push(id); },
    };
    window.__t3plusKeydown = (e) => { window.__order.push("t3plus"); if (e.key === "]") e.preventDefault(); };
    window.__t3plusTell("health", { problems: [] });
  `);
  const bundle = fakeBundle(dir, wire);
  const binary = join(bundle, "Contents", "MacOS", "T3 Code");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const node = `#!${process.execPath}\nconst fs = require("fs"); const dir = ${JSON.stringify(dir)};\n`;
  const appPid = `const appPid = (() => { try { const p = Number(fs.readFileSync(dir + "/app.pid", "utf8")); process.kill(p, 0); return p; } catch { return 0; } })();\n`;
  writeFileSync(join(bin, "ps"), `${node}${appPid}
const a = process.argv.slice(2).join(" ");
const pid = (a.match(/-p (\\d+)/) || [])[1];
fs.appendFileSync(dir + "/ps.calls", a + "\\n");
const port = (() => { try { return fs.readFileSync(dir + "/ports/" + appPid, "utf8"); } catch { return ""; } })();
if (a.includes("-U") && a.includes("comm=")) { if (appPid) console.log(appPid + " 1 " + ${JSON.stringify(binary)}); }
else if (a.includes("-U") && a.includes("args=")) { if (appPid) console.log(appPid + " " + ${JSON.stringify(binary)} + (port ? " --remote-debugging-port=" + port : "")); }
else if (a.includes("args=") && pid) { try { process.stdout.write(require("child_process").execFileSync("/bin/ps", process.argv.slice(2), { encoding: "utf8" })); } catch { process.exitCode = 1; } }
else if (a.includes("ppid=")) console.log(String(appPid));
else if (a.includes("lstart=")) { try { console.log(fs.readFileSync(dir + "/started/" + pid, "utf8")); } catch {} }
else if (a.includes("comm=")) { if (Number(pid) === appPid) console.log(${JSON.stringify(binary)}); }
`);
  writeFileSync(join(bin, "lsof"), `${node}
const pid = process.argv[process.argv.indexOf("-p") + 1];
try { console.log("p" + pid + "\\nn127.0.0.1:" + fs.readFileSync(dir + "/ports/" + pid, "utf8")); } catch {}
`);
  writeFileSync(join(bin, "open"), `${node}
fs.appendFileSync(dir + "/open.calls", process.argv.slice(2).join(" ") + "\\n");
const port = (process.argv.find((x) => x.startsWith("--remote-debugging-port=")) || "");
// With <dir>/open.fails, T3 cannot be opened with its port (a test of a restart that fails).
if (port && fs.existsSync(dir + "/open.fails")) process.exit(1);
const { spawn } = require("child_process");
spawn(process.execPath, [${JSON.stringify(FIXTURE)}, "--dir", dir, "--t3home", ${JSON.stringify(t3Home)}, ...(port ? [port] : [])], { detached: true, stdio: "ignore" }).unref();
`);
  // test -d: only this world's folders are there, never an installed T3.
  writeFileSync(join(bin, "test"), `${node}
const path = process.argv[3] || "";
let there = false;
try { there = process.argv[2] === "-d" && path.startsWith(dir + "/") && fs.statSync(path).isDirectory(); } catch {}
process.exit(there ? 0 : 1);
`);
  for (const f of ["ps", "lsof", "open", "test"]) chmodSync(join(bin, f), 0o755);
  const env = { PATH: bin, HOME: home };
  // Everything started here ends with the test (stand-ins and t3+'s host), then its folder goes.
  t.after(() => {
    for (const f of (() => { try { return readdirSync(join(dir, "started")); } catch { return []; } })()) { try { process.kill(Number(f), "SIGKILL"); } catch {} }
    try { const h = JSON.parse(readFileSync(join(t3plus, "state", "cdp-host.json"), "utf8")); if (Number.isInteger(h.pid) && h.pid > 1 && h.pid !== process.pid) process.kill(h.pid, "SIGKILL"); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, home, t3plus, t3Home, bundle, env, bin };
}
const freePort = () => new Promise((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
/** Starts the stand-in app (with a DevTools port, or none) and waits until it is up. */
async function startApp(w, { port = null } = {}) {
  const args = [FIXTURE, "--dir", w.dir, "--t3home", w.t3Home, ...(port ? [`--remote-debugging-port=${port}`] : [])];
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("exit", () => reject(new Error("the stand-in app did not start")));
  });
  child.stdout.destroy(); // only its first line was wanted: it must not keep the test running
  child.unref();
  return child;
}
/** Opens the stand-in as the Dock does (through `open`): launchd's child, not this test's. */
async function openApp(w) {
  const before = (() => { try { return readFileSync(join(w.dir, "app.pid"), "utf8"); } catch { return ""; } })();
  spawnSync(join(w.bin, "open"), ["-a", w.bundle], { env: w.env });
  const up = await until(() => {
    try {
      const pid = readFileSync(join(w.dir, "app.pid"), "utf8");
      return pid !== before && existsSync(join(w.dir, `backend.${pid}`)) ? Number(pid) : false;
    } catch { return false; }
  }, 10_000);
  assert.ok(up, "the stand-in app opened");
  return Number(readFileSync(join(w.dir, "app.pid"), "utf8"));
}
const cli = (w, args, env = {}) => spawnSync(process.execPath, [join(w.t3plus, "t3plus.mjs"), ...args], { encoding: "utf8", env: { ...w.env, ...env }, timeout: 60_000 });
/** The CLI run alongside others: its status and output once it ends. */
const cliAlong = (w, args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [join(w.t3plus, "t3plus.mjs"), ...args], { env: w.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.on("close", (status) => resolve({ status, stdout, stderr }));
});
const autostart = (w) => spawnSync(process.execPath, [join(w.t3plus, "autostart.mjs")], { encoding: "utf8", env: w.env, timeout: 120_000 });
/** A SIGUSR1 at the stand-in (noted by it): on a newer T3 it would end the app. */
const signalled = (w) => existsSync(join(w.dir, "sigusr1"));
const page = (w, expression) => {
  const run = cli(w, ["eval", `(async () => JSON.stringify(await ${expression}))()`]);
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
};
const hostFile = (w) => { try { return JSON.parse(readFileSync(join(w.t3plus, "state", "cdp-host.json"), "utf8")); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("on a newer T3: `on` loads t3+ through its DevTools port from a host of its own, styles first and keys first", async (t) => {
  const w = world(t);
  await startApp(w, { port: await freePort() });
  const on = cli(w, ["on"]);
  assert.equal(on.stderr, "");
  assert.equal(on.status, 0);
  assert.equal(on.stdout, "app origin: devtools -> 1:injected\n");
  const host = hostFile(w);
  assert.ok(host && alive(host.pid), "the host stays, for this launch");
  assert.equal(signalled(w), false, "t3+ never sends SIGUSR1 to this build");
  const state = page(w, `({
    injected: window.__t3plusInjected, runs: window.__runs, boot: window.__t3plusBoot.version, t3: window.__t3plusBoot.t3Version,
    firstInHead: document.head.firstElementChild.id, css: getComputedStyle(document.getElementById("root")).getPropertyValue("--t3plus-test").trim(),
  })`);
  assert.deepEqual(state, { injected: true, runs: 1, boot: "9.9.9", t3: "unknown", firstInHead: "t3plus-css", css: "1" });
  // T3's own window listener was there first; t3+'s now runs before it, and T3 skips the key t3+ took.
  assert.deepEqual(page(w, `(() => {
    window.__order.length = 0;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", metaKey: true, shiftKey: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, cancelable: true }));
    return window.__order;
  })()`), ["t3plus", "t3 skipped", "t3plus", "t3"]);
  // Its notes reach the hub: the health report. A frame in the page (an app shown in T3) is not heard.
  assert.ok(await until(() => existsSync(join(w.t3plus, "state", "health.json")), 5000), "health written");
  assert.deepEqual(JSON.parse(readFileSync(join(w.t3plus, "state", "health.json"), "utf8")).problems, []);
  const backendPort = () => readFileSync(join(w.dir, `backend.${readFileSync(join(w.dir, "app.pid"), "utf8")}`), "utf8");
  await fetch(`http://127.0.0.1:${backendPort()}/test/frame-note?${encodeURIComponent('[t3plus]{"what":"health","problems":[{"feature":"Forged","missing":["x"]}]}')}`);
  await sleep(500);
  assert.deepEqual(JSON.parse(readFileSync(join(w.t3plus, "state", "health.json"), "utf8")).problems, [], "the frame's note was dropped");
  // The folder menu gets "Move to profile" before T3's destructive items; the pick goes to t3+.
  assert.deepEqual(page(w, `(async () => {
    window.__pick = "t3plus:move:p2";
    const picked = await window.desktopBridge.showContextMenu([{ id: "copy-path" }, { id: "project-settings" }, { id: "remove", destructive: true }], { x: 1, y: 1 }, "mouse");
    window.__pick = null;
    await window.desktopBridge.showContextMenu([{ id: "copy", children: [{ id: "copy-path" }] }], { x: 1, y: 1 }, "mouse");
    return { picked, ids: window.__menus.map((m) => m.map((i) => i.id + (i.separatorBefore ? "|" : ""))), picks: window.__picks };
  })()`), { picked: "t3plus:move:p2", ids: [["copy-path", "project-settings", "t3plus:move:menu", "remove|"], ["copy"]], picks: ["t3plus:move:p2"] });

  // Again, after an update (README's: pull, build, `on`): a new host loads every file anew, t3+'s
  // new version too, and replaces t3+ in the page in place (no reload). The one before is gone.
  writeFileSync(join(w.t3plus, "extension", "package.json"), JSON.stringify({ version: "9.9.10" }));
  const again = cli(w, ["on"]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, "app origin: devtools -> 1:re-injected\n");
  const second = hostFile(w);
  assert.notEqual(second.pid, host.pid);
  assert.equal(alive(host.pid), false);
  assert.equal(second.version, "9.9.10");
  assert.deepEqual(page(w, "[window.__runs, window.__stops, document.querySelectorAll('#t3plus-css').length, typeof window.__t3plusMenuOwn, window.__t3plusBoot.version, window.chrome.runtime.getManifest().version]"), [2, 1, 1, "function", "9.9.10", "9.9.10"]);

  // T3 reloads its page: t3+ comes back by itself, its key listener in before T3's.
  await fetch(`http://127.0.0.1:${backendPort()}/test/reload`);
  assert.ok(await until(() => { const s = page(w, "[window.__t3plusInjected === true, window.__runs]"); return s[0] && s[1] === 1; }, 5000), "re-injected after the reload");
  assert.deepEqual(page(w, `(() => {
    window.__order.length = 0;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", metaKey: true, shiftKey: true, cancelable: true }));
    return window.__order;
  })()`), ["t3plus", "t3 skipped"]);

  const status = cli(w, ["status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /windows: \[\{"id":"T1","type":"page","url":"t3code:\/\/app\/index\.html"\}\]/);
  assert.match(status.stdout, new RegExp(`loader: .*"host":${second.pid}.*"injected":\\[1\\]`));

  // off: out of the page (it reloads clean) and the host ends.
  const off = cli(w, ["off"]);
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, "disposed\n");
  assert.equal(alive(second.pid), false);
  assert.ok(await until(() => { const s = page(w, "[window.__t3plusInjected ?? null, document.getElementById('t3plus-css') === null]"); return s[0] === null && s[1]; }, 5000), "a clean page");
  assert.equal(signalled(w), false, "t3+ never sends SIGUSR1 to this build");
});

test("a DevTools connection that drops while T3 runs (the Mac asleep) gets a new host, and t3+ stays; a host that keeps losing it stops", async (t) => {
  const w = world(t);
  await startApp(w, { port: await freePort() });
  assert.equal(cli(w, ["on"]).status, 0);
  const backendPort = () => readFileSync(join(w.dir, `backend.${readFileSync(join(w.dir, "app.pid"), "utf8")}`), "utf8");
  const drop = () => fetch(`http://127.0.0.1:${backendPort()}/test/drop-devtools`);
  let host = hostFile(w);
  for (let i = 1; i <= 3; i += 1) {
    await drop();
    const before = host.pid;
    assert.ok(await until(() => { const h = hostFile(w); return h?.pid && h.pid !== before && h.injected?.length ? (host = h) : false; }, 10_000), `a new host after drop ${i}`);
    assert.equal(alive(before), false);
    assert.ok(alive(host.pid));
    assert.equal(page(w, "window.__t3plusInjected"), true);
  }
  const log = () => readFileSync(join(w.t3plus, "state", "cdp-host.log"), "utf8");
  assert.match(log(), /host ends: the DevTools connection closed while T3 runs; a new host takes over/);
  // A fourth time within a minute of the last: it stops, and says how to start it again.
  await drop();
  assert.ok(await until(() => !alive(host.pid), 10_000), "the host ended");
  await sleep(1000);
  assert.equal(hostFile(w).pid, null, "no new host");
  assert.match(log(), /host ends: the DevTools connection keeps closing; run on to load t3\+ again/);
  assert.equal(signalled(w), false);
});

test("a dropped connection while the port is slow to come back: a new host once it does; `off` meanwhile takes t3+ out, and no host comes back until `on`", async (t) => {
  const w = world(t);
  await startApp(w, { port: await freePort() });
  assert.equal(cli(w, ["on"]).status, 0);
  const backendPort = () => readFileSync(join(w.dir, `backend.${readFileSync(join(w.dir, "app.pid"), "utf8")}`), "utf8");
  const first = hostFile(w);
  await fetch(`http://127.0.0.1:${backendPort()}/test/drop-devtools?3000`);
  assert.ok(await until(() => { const h = hostFile(w); return h?.pid && h.pid !== first.pid && h.injected?.length; }, 15_000), "a new host after the port came back");
  assert.equal(page(w, "window.__t3plusInjected"), true);
  // Dropped again, and `off` while the host waits for the port: t3+ out, no host after it.
  const second = hostFile(w);
  await fetch(`http://127.0.0.1:${backendPort()}/test/drop-devtools?3000`);
  await sleep(300);
  assert.ok(alive(second.pid), "the host waits for the port");
  // `off` now, its port not answering yet: it ends the waiting host, then cleans the page once it can.
  const off = cli(w, ["off"]);
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, "disposed\n");
  assert.ok(await until(() => { const s = page(w, "[window.__t3plusInjected ?? null, document.getElementById('t3plus-css') === null]"); return s[0] === null && s[1]; }, 5000), "a clean page");
  await sleep(2500);
  assert.equal(hostFile(w).pid, null, "no host came back");
  assert.equal(page(w, "window.__t3plusInjected ?? null"), null);
  // A host taking over after an `off`, however late, stays out; one that `on` starts loads t3+ again.
  const app = Number(readFileSync(join(w.dir, "app.pid"), "utf8"));
  const late = spawnSync(process.execPath, [join(w.t3plus, "inject", "cdp-host.mjs"), "--pid", String(app), "--port", String(second.port), "--again", "1"], { encoding: "utf8", env: w.env, timeout: 20_000 });
  assert.equal(late.status, 0, late.stderr);
  assert.equal(page(w, "window.__t3plusInjected ?? null"), null);
  const on = cli(w, ["on"]);
  assert.equal(on.status, 0, on.stderr);
  assert.equal(on.stdout, "app origin: devtools -> 1:injected\n");
  assert.equal(existsSync(join(w.t3plus, "state", "off-asked")), false);
});

test("two `on`s at once (autostart's and yours, say) both load t3+, through one new host", async (t) => {
  const w = world(t);
  await startApp(w, { port: await freePort() });
  assert.equal(cli(w, ["on"]).status, 0);
  const first = hostFile(w);
  const began = Date.now();
  const both = await Promise.all([cliAlong(w, ["on"]), cliAlong(w, ["on"])]);
  for (const run of both) {
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^app origin: devtools -> 1:(re-)?injected/);
  }
  // Each takes the new host's answer, whichever of the two started it: neither waits it out.
  assert.ok(Date.now() - began < 20_000, `took ${Date.now() - began} ms`);
  assert.equal(alive(first.pid), false);
  assert.ok(alive(hostFile(w).pid), "the new host runs");
  assert.deepEqual(page(w, "[window.__t3plusInjected, document.querySelectorAll('#t3plus-css').length]"), [true, 1]);
});

test("a host file or lock that names another process (its pid taken since the host died) costs it nothing, and t3+ loads", async (t) => {
  const w = world(t);
  const port = await freePort();
  const app = await startApp(w, { port });
  // A program of yours that got the pid of a host that ended without clearing it (kill -9, a crash).
  const other = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  t.after(() => other.kill("SIGKILL"));
  let ended = null;
  other.on("exit", (code, signal) => { ended = signal ?? `exit ${code}`; });
  const untouched = async (what) => { await sleep(300); assert.equal(ended, null, `${what}: the other process was signalled`); };
  const state = (f) => join(w.t3plus, "state", f);
  const hostOf = (appPid) => writeFileSync(state("cdp-host.json"), JSON.stringify({ pid: other.pid, appPid, port, injected: [1], log: [] }));
  // Named as this launch's host: `off` takes t3+ out of the page itself, `on` starts a host.
  hostOf(app.pid);
  const off = cli(w, ["off"]);
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, "disposed\n");
  await untouched("off");
  hostOf(app.pid);
  const on = cli(w, ["on"]);
  assert.equal(on.status, 0, on.stderr);
  assert.equal(on.stdout, "app origin: devtools -> 1:injected\n");
  await untouched("on");
  assert.equal(cli(w, ["off"]).status, 0);
  // The lock and host file of a host of a launch that is over: the lock is taken over.
  hostOf(spawnSync("/usr/bin/true").pid);
  writeFileSync(state("cdp-host.lock"), String(other.pid));
  const locked = cli(w, ["on"]);
  assert.equal(locked.status, 0, locked.stderr);
  assert.equal(locked.stdout, "app origin: devtools -> 1:injected\n");
  await untouched("a stale lock");
  assert.equal(cli(w, ["off"]).status, 0);
  // A lock that names another user's process (launchd's pid 1): taken over all the same.
  writeFileSync(state("cdp-host.lock"), "1");
  const root = cli(w, ["on"]);
  assert.equal(root.status, 0, root.stderr);
  assert.equal(root.stdout, "app origin: devtools -> 1:injected\n");
  assert.equal(page(w, "window.__t3plusInjected"), true);
  await untouched("a lock naming pid 1");
  // A live host holds the lock, and the host file names the other process for a launch that is
  // over: a second host stays out and signals nothing.
  const live = readFileSync(state("cdp-host.json"), "utf8");
  hostOf(spawnSync("/usr/bin/true").pid);
  const extra = spawnSync(process.execPath, [join(w.t3plus, "inject", "cdp-host.mjs"), "--pid", String(app.pid), "--port", String(port)], { encoding: "utf8", env: w.env, timeout: 20_000 });
  assert.equal(extra.stdout, "t3+: another host is loading t3+ already\n");
  await untouched("a host file beside a live host's lock");
  writeFileSync(state("cdp-host.json"), live);
  assert.equal(signalled(w), false);
});

test("a T3 whose fuses t3+ cannot read gets no SIGUSR1: loaded through its DevTools port, or told to relaunch", async (t) => {
  const w = world(t, { wire: null });
  // Where the CLI would look for an inspector (it must not): a port where nothing listens.
  const quiet = { T3PLUS_INSPECTOR_PORT: String(await freePort()) };
  const bare = await startApp(w);
  const without = cli(w, ["on"], quiet);
  assert.equal(without.status, 1);
  assert.equal(without.stderr, "t3+: could not read this T3 build's fuses, so t3+ did not open its inspector. Run: node ~/.t3plus/t3plus.mjs relaunch\n");
  assert.equal(signalled(w), false, "no SIGUSR1 without the port");
  bare.kill("SIGTERM");
  assert.ok(await until(() => !alive(bare.pid), 5000));
  await startApp(w, { port: await freePort() });
  const on = cli(w, ["on"], quiet);
  assert.equal(on.status, 0, on.stderr);
  assert.equal(on.stdout, "app origin: devtools -> 1:injected\n");
  assert.equal(signalled(w), false, "no SIGUSR1 with it");
});

test("launch: T3 from /Applications or ~/Applications, with its DevTools port only for a build that needs it", async (t) => {
  const w = world(t);
  const apps = join(w.home, "Applications");
  const opened = () => readFileSync(join(w.dir, "open.calls"), "utf8").trim().split("\n");
  // T3 0.1.10 (its inspector on), the Beta channel's app: opened as the Dock does, no port.
  const beta = fakeBundle(apps, OLD_WIRE, "T3 Code (Beta).app");
  const older = cli(w, ["launch"]);
  assert.equal(older.status, 0, older.stderr);
  assert.equal(older.stdout, "opened T3 Code (this version needs no DevTools port)\n");
  assert.deepEqual(opened(), [`-a ${beta}`]);
  // It quits, and a newer T3 (its inspector off) is put in its place: opened with the port.
  assert.ok(await until(() => existsSync(join(w.dir, "app.pid")) && alive(Number(readFileSync(join(w.dir, "app.pid"), "utf8"))), 10_000), "the older one opened");
  const first = Number(readFileSync(join(w.dir, "app.pid"), "utf8"));
  process.kill(first, "SIGTERM");
  assert.ok(await until(() => !alive(first), 5000));
  rmSync(beta, { recursive: true, force: true });
  const stable = fakeBundle(apps, NEW_WIRE, "T3 Code.app");
  const newer = cli(w, ["launch"]);
  assert.equal(newer.status, 0, newer.stderr);
  const port = /^opened T3 Code with its DevTools port on 127\.0\.0\.1:(\d+)\n$/.exec(newer.stdout)?.[1];
  assert.ok(port, newer.stdout);
  assert.deepEqual(opened(), [`-a ${beta}`, `-a ${stable} --args --remote-debugging-port=${port} --enable-features=ContextBridgeMutability`]);
  // Up before the test ends, so the world's cleanup finds it (it notes its pid as it starts).
  assert.ok(await until(() => { const pid = Number(readFileSync(join(w.dir, "app.pid"), "utf8")); return pid !== first && alive(pid); }, 10_000), "the newer one opened");
  assert.equal(signalled(w), false);
});

test("a host that attaches to a page t3+ already ran in hears its new notes, not the old ones again", async (t) => {
  const w = world(t);
  await startApp(w, { port: await freePort() });
  assert.equal(cli(w, ["on"]).status, 0);
  const first = hostFile(w);
  // Every host's lines, in order (state/cdp-host.log).
  const heard = (what) => { try { return readFileSync(join(w.t3plus, "state", "cdp-host.log"), "utf8").split("\n").filter((l) => l.includes(what)).length; } catch { return 0; } };
  page(w, `(() => { window.__t3plusTell("health", { problems: [{ feature: "Old report", missing: ["x"] }] }); window.__t3plusTell("health", { problems: [] }); return 0; })()`);
  assert.ok(await until(() => heard("Old report") === 1, 5000), "the first host heard it");
  // That host goes (a crash); `on` starts another, which attaches to the same page.
  process.kill(first.pid, "SIGKILL");
  assert.ok(await until(() => !alive(first.pid), 5000));
  const again = cli(w, ["on"]);
  assert.equal(again.status, 0, again.stderr);
  assert.notEqual(hostFile(w).pid, first.pid);
  page(w, `(() => { window.__t3plusTell("health", { problems: [{ feature: "New report", missing: ["y"] }] }); return 0; })()`);
  assert.ok(await until(() => heard("New report") === 1, 5000), "the new host hears new notes");
  assert.equal(heard("Old report"), 1, "and not the old ones, replayed as it attached");
});

test("the host ends with the T3 launch it serves", async (t) => {
  const w = world(t);
  const app = await startApp(w, { port: await freePort() });
  assert.equal(cli(w, ["on"]).status, 0);
  const host = hostFile(w);
  app.kill("SIGTERM");
  assert.ok(await until(() => !alive(host.pid), 8000), "the host is gone");
  assert.equal(hostFile(w).pid, null);
  assert.match(hostFile(w).log.at(-1), /host ends: (T3 closed|T3 is gone)/);
});

test("autostart: a newer T3 opened from the Dock (no DevTools port) is restarted once with it, and t3+ loads", async (t) => {
  const w = world(t);
  const firstPid = await openApp(w); // from the Dock: no DevTools port
  const run = spawnSync(process.execPath, [join(w.t3plus, "autostart.mjs")], { encoding: "utf8", env: w.env, timeout: 120_000 });
  assert.equal(run.stderr, "");
  assert.equal(run.status, 0);
  assert.equal(alive(firstPid), false, "the first launch quit (SIGTERM, as Cmd+Q)");
  const opened = readFileSync(join(w.dir, "open.calls"), "utf8").trim().split("\n");
  assert.equal(opened.length, 2, "the Dock's, then autostart's");
  assert.match(opened[1], new RegExp(`^-a ${w.bundle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} --args --remote-debugging-port=\\d+ --enable-features=ContextBridgeMutability$`));
  const next = Number(readFileSync(join(w.dir, "app.pid"), "utf8"));
  assert.notEqual(next, firstPid);
  const mark = readFileSync(join(w.t3plus, "state", "injected-app"), "utf8");
  assert.ok(mark.startsWith(`${next}@`), "this launch is marked as done");
  const log = readFileSync(join(w.t3plus, "state", "autostart.log"), "utf8");
  assert.match(log, /started without its DevTools port, restarting it with the port/);
  assert.match(log, /app origin: devtools -> 1:injected \(restarted with the DevTools port\)/);
  assert.equal(existsSync(join(w.t3plus, "state", "relaunched")), false, "a restart that came through holds off none after it");
  assert.equal(page(w, "window.__t3plusInjected"), true);
  // Run again (T3 rewrote its runtime file): this launch already has t3+.
  const twice = spawnSync(process.execPath, [join(w.t3plus, "autostart.mjs")], { encoding: "utf8", env: w.env, timeout: 30_000 });
  assert.equal(twice.status, 0);
  assert.equal(readFileSync(join(w.dir, "open.calls"), "utf8").trim().split("\n").length, 2, "not restarted again");
  assert.equal(signalled(w), false, "t3+ never sends SIGUSR1 to this build");
});

test("autostart: a T3 whose fuses t3+ cannot read, opened without its port, is restarted with it, never signalled", async (t) => {
  const w = world(t, { wire: null });
  const firstPid = await openApp(w);
  const run = autostart(w);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(alive(firstPid), false, "the first launch quit");
  const opened = readFileSync(join(w.dir, "open.calls"), "utf8").trim().split("\n");
  assert.equal(opened.length, 2, "the Dock's, then autostart's");
  assert.match(opened[1], /--args --remote-debugging-port=\d+ /);
  assert.equal(page(w, "window.__t3plusInjected"), true);
  assert.equal(signalled(w), false);
});

test("autostart: a newer T3 opened without its port while an agent works in it is not restarted, and says so", async (t) => {
  const w = world(t);
  // T3's database, with a run under way (the restart would stop it, as quitting does).
  const db = new DatabaseSync(join(w.t3Home, "userdata", "statev2.sqlite"));
  db.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL)");
  db.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('run-1', 'thread-1', 'completed'), ('run-2', 'thread-2', 'running')");
  db.close();
  const app = await openApp(w);
  const run = autostart(w);
  assert.equal(run.stderr, "");
  assert.equal(run.status, 0);
  assert.equal(alive(app), true, "still running");
  assert.equal(readFileSync(join(w.dir, "open.calls"), "utf8").trim().split("\n").length, 1, "only the Dock's");
  assert.match(readFileSync(join(w.t3plus, "state", "autostart.log"), "utf8"), /not restarted \(an agent is working\)/);
  assert.ok(readFileSync(join(w.t3plus, "state", "injected-app"), "utf8").startsWith(`${app}@`), "said once for this launch");
  assert.equal(signalled(w), false);
});

test("autostart: after a restart that did not come through, T3 opened again minutes later is not restarted again", async (t) => {
  const w = world(t);
  writeFileSync(join(w.dir, "open.fails"), ""); // T3 cannot be opened with its port
  const first = await openApp(w);
  const failed = autostart(w);
  assert.equal(failed.status, 1);
  assert.equal(alive(first), false, "it quit for the restart");
  assert.match(readFileSync(join(w.t3plus, "state", "autostart.log"), "utf8"), /restarting with the DevTools port failed/);
  assert.ok(existsSync(join(w.t3plus, "state", "relaunched")), "the restart is noted until one comes through");
  // You open T3 again: left as it is this time, and told what to do.
  const second = await openApp(w);
  const run = autostart(w);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(alive(second), true, "not quit again");
  assert.equal(readFileSync(join(w.dir, "open.calls"), "utf8").trim().split("\n").length, 3, "the Dock's, the failed restart's, the Dock's");
  assert.match(readFileSync(join(w.t3plus, "state", "autostart.log"), "utf8"), /not restarted \(a restart for t3\+ did not come through minutes ago\)/);
  assert.equal(signalled(w), false);
});

test("autostart: with restarting turned off, a newer T3 without its port is left alone, said once", async (t) => {
  const w = world(t);
  writeFileSync(join(w.t3plus, "config.json"), JSON.stringify({ t3Home: w.t3Home, relaunch: false }));
  const app = await openApp(w);
  const run = spawnSync(process.execPath, [join(w.t3plus, "autostart.mjs")], { encoding: "utf8", env: w.env, timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(alive(app), true, "still running");
  assert.equal(readFileSync(join(w.dir, "open.calls"), "utf8").trim().split("\n").length, 1, "only the Dock's");
  assert.match(readFileSync(join(w.t3plus, "state", "autostart.log"), "utf8"), /not restarted \(relaunch is off in config\.json\)/);
  // The CLI says what to do.
  const on = cli(w, ["on"]);
  assert.equal(on.status, 1);
  assert.match(on.stderr, /without its DevTools port.*t3plus\.mjs relaunch/);
  assert.equal(signalled(w), false, "t3+ never sends SIGUSR1 to this build");
});
