import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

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

/** A bundle whose framework carries `wire` (or no fuses at all, for null). */
function fakeBundle(dir, wire, name = "T3 Code.app") {
  const bundle = join(dir, name);
  const fw = join(bundle, "Contents", "Frameworks", "Electron Framework.framework");
  mkdirSync(fw, { recursive: true });
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(fw, "Electron Framework"), wire ? Buffer.concat([Buffer.alloc(4096, 0x41), fuses(wire)]) : Buffer.alloc(4096, 0x41));
  return bundle;
}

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

export { ROOT, FIXTURE, sleep, SENTINEL, OLD_WIRE, NEW_WIRE, scratch, fuses, until, fakeBundle, world, freePort, startApp, openApp, cli, cliAlong, autostart, signalled, page, hostFile, alive };
