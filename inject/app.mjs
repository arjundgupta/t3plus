// What t3+ learns about the running T3 Code app from outside it: which process is its main
// one, where its app bundle is, its version, whether it still opens Node's inspector (t3+'s
// way in on older builds) and its DevTools port (the way in on newer ones). Used by
// t3plus.mjs, autostart.mjs and inject/cdp-host.mjs.
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME = join(homedir(), ".t3plus");
const STATE = join(HOME, "state");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, env = null) => { try { return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], ...(env ? { env: { ...process.env, ...env } } : {}) }); } catch { return ""; } };

/** The app's main binary: /…/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly), any channel. */
export const APP_BINARY = /\/T3 Code[^/]*\.app\/Contents\/MacOS\/T3 Code[^/]*$/;

/**
 * Whether a process on the app's binary, with these arguments after the binary's path, runs
 * as Node (ELECTRON_RUN_AS_NODE) rather than as the app: T3's own server, its `t3` command
 * and background service, or t3+'s autostart all run the app's binary so, with a script or
 * Node's options. The app itself gets none of those: nothing, or Chromium switches
 * (--remote-debugging-port=…) and macOS's old -psn_ argument.
 */
export const runsAsNode = (rest) => String(rest).trim().split(/\s+/).filter(Boolean).some((a) => !a.startsWith("-") || /^(-r|--require|-e|--eval|-p|--print|--import|--input-type|--inspect\S*)(=|$)/.test(a));
/**
 * T3's main processes: launched by launchd (ppid 1), the app's own binary run as the app (not
 * as Node), this user's only (with fast user switching another user's T3 is not ours). Not
 * `exclude`d ones: this script and the autostart that ran it may run on that same binary.
 */
export function appProcesses(exclude = [process.pid, process.ppid], table = null) {
  const skip = new Set(exclude.map(Number));
  const uid = String(process.getuid());
  const comm = table?.comm ?? run("ps", ["-U", uid, "-o", "pid=,ppid=,comm="]);
  const argsText = table?.args ?? run("ps", ["-U", uid, "-o", "pid=,args="]);
  const args = new Map(argsText.split("\n").map((l) => l.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean).map((m) => [Number(m[1]), m[2]]));
  return comm.split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m) => m && m[2] === "1" && !skip.has(Number(m[1])) && APP_BINARY.test(m[3]))
    .filter((m) => {
      const line = args.get(Number(m[1])) ?? m[3];
      return !(line.startsWith(m[3]) && runsAsNode(line.slice(m[3].length)));
    })
    .map((m) => ({ pid: Number(m[1]), binary: m[3], bundle: m[3].replace(/\/Contents\/MacOS\/[^/]+$/, "") }));
}
export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
/** Whether `pid` runs t3+'s host (inject/cdp-host.mjs): a pid kept in state/ may name another process by now. */
export const isHost = (pid) => Number.isInteger(pid) && pid > 0 && /\/inject\/cdp-host\.mjs(\s|$)/.test(run("ps", ["-o", "args=", "-p", String(pid)]));
/** When a process started (ps's lstart), as a Date.now() time; null when it is gone. */
export function startedAt(pid) {
  // ps writes lstart in LANG's language, which Date.parse cannot read: C's is English.
  const text = run("ps", ["-o", "lstart=", "-p", String(pid)], { LC_ALL: "C" }).trim();
  const at = text ? Date.parse(text) : NaN;
  return Number.isFinite(at) ? at : null;
}

/** The app's version (its Info.plist), or null. */
export function appVersion(bundle) {
  return run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(bundle, "Contents", "Info.plist")]).trim() || null;
}

// Electron's fuses: build-time switches in its framework binary, after this sentinel as
// [version][count][one byte per fuse: "1" on, "0" off, "r" removed]. The fourth is
// EnableNodeCliInspectArguments: off, the app ignores --inspect and SIGUSR1 (T3 0.1.14 and
// later turned it off in their packaged builds). SIGUSR1 then is no longer "open your
// inspector" but an unhandled signal, which ends the app: t3+ never sends it there.
const FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX");
const INSPECT_FUSE = 3;
/** The fuse bytes of the Electron framework at `file`, as a string ("101000011"), or null. */
export function readFuseWire(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const size = statSync(file).size;
    const CHUNK = 8 * 1024 * 1024;
    const keep = FUSE_SENTINEL.length + 2 + 64; // a sentinel and its fuses across two chunks
    const buf = Buffer.allocUnsafe(CHUNK + keep);
    let carry = 0;
    for (let pos = 0; pos < size; ) {
      const got = readSync(fd, buf, carry, CHUNK, pos);
      if (got <= 0) break;
      pos += got;
      const filled = carry + got;
      const at = buf.subarray(0, filled).indexOf(FUSE_SENTINEL);
      if (at >= 0 && at + FUSE_SENTINEL.length + 2 <= filled) {
        const start = at + FUSE_SENTINEL.length;
        if (buf[start] !== 1) return null; // a fuse layout t3+ does not know: its bytes may mean other things
        const count = buf[start + 1];
        if (start + 2 + count <= filled) return buf.toString("latin1", start + 2, start + 2 + count);
        // the fuses run past what was read: read them where they are
        const wire = Buffer.alloc(count);
        readSync(fd, wire, 0, count, pos - filled + start + 2);
        return wire.toString("latin1");
      }
      // Kept for the next chunk: the tail, which may hold the start of the sentinel.
      carry = Math.min(keep, filled);
      buf.copy(buf, 0, filled - carry, filled);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
/**
 * Whether the app at `bundle` still opens Node's inspector (true), has turned that off
 * (false), or cannot be told (null: no framework, no fuses, or a layout t3+ does not know).
 * Only true lets t3+ signal the app. Kept in state/ by the framework's path, size and time
 * (the file is large); a read that failed is not kept, so the next run reads it again.
 */
export function inspectorAllowed(bundle, stateDir = STATE) {
  const file = join(bundle, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework");
  let stat;
  try { stat = statSync(file); } catch { return null; }
  const key = `${file}|${stat.size}|${stat.mtimeMs}`;
  const cacheFile = join(stateDir, "app-fuses.json");
  const opens = (wire) => wire.length <= INSPECT_FUSE || wire[INSPECT_FUSE] === "1";
  try {
    const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (cached.key === key && typeof cached.wire === "string") return opens(cached.wire);
  } catch {}
  const wire = readFuseWire(file);
  if (wire === null) return null;
  try { mkdirSync(stateDir, { recursive: true }); writeFileSync(cacheFile, JSON.stringify({ key, wire })); } catch {}
  return opens(wire);
}

/** The TCP ports `pid` listens on at 127.0.0.1 (lsof). */
export function loopbackPorts(pid) {
  return [...new Set(run("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"]).split("\n")
    .map((l) => l.match(/^n(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/))
    .filter(Boolean)
    .map((m) => Number(m[1])))];
}
/** What answers DevTools' /json/version on `port`, or null. */
export async function devtoolsVersion(port, ms = 1500) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(ms) });
    if (!res.ok) return null;
    const info = await res.json();
    const ws = String(info?.webSocketDebuggerUrl ?? "");
    return ws.startsWith(`ws://127.0.0.1:${port}/devtools/browser/`) ? { port, ws, product: String(info.Browser ?? ""), userAgent: String(info["User-Agent"] ?? "") } : null;
  } catch {
    return null;
  }
}
/**
 * The app's DevTools endpoint: one of the ports its main process listens on that answers as
 * DevTools does. null when T3 was started without --remote-debugging-port.
 */
export async function findDevtools(pid) {
  for (const port of loopbackPorts(pid)) {
    const found = await devtoolsVersion(port);
    if (found) return found;
  }
  return null;
}

/** A port free on 127.0.0.1 now. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * What T3 is opened with for t3+: its DevTools port (127.0.0.1 only), and its preload's
 * desktopBridge left changeable by the page, for t3+'s "Move to profile" in the folder menu.
 */
export const launchArgs = (port) => [`--remote-debugging-port=${port}`, "--enable-features=ContextBridgeMutability"];
/**
 * Restarts T3 with its DevTools port on: quits it as Cmd+Q does (SIGTERM runs T3's own
 * shutdown: its server stops, its windows close) and opens the same app again with the
 * switch. Waits for the old process to end first: `open` would only bring a quitting app
 * forward and drop the switch. Returns the port, or throws when T3 does not quit.
 */
export async function relaunchWithDevtools({ pid, bundle }, { quitWithinMs = 30_000 } = {}) {
  const port = await freePort();
  // Its own processes (helpers, its server) end after it: the new launch waits for them, so
  // its server finds T3's home free (one server per home).
  const children = run("ps", ["-A", "-o", "pid=,ppid="]).split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter(([, ppid]) => ppid === pid).map(([p]) => p);
  process.kill(pid, "SIGTERM");
  const until = Date.now() + quitWithinMs;
  while (alive(pid) && Date.now() < until) await sleep(200);
  if (alive(pid)) throw new Error("T3 Code did not quit (it may be asking you something)");
  const settled = Date.now() + 10_000;
  while (children.some(alive) && Date.now() < settled) await sleep(200);
  await sleep(300);
  execFileSync("open", ["-a", bundle, "--args", ...launchArgs(port)], { stdio: "ignore", timeout: 15_000 });
  return port;
}
/** Opens the app with its DevTools port on (it must not be running). Returns the port. */
export async function launchWithDevtools(bundle) {
  const port = await freePort();
  execFileSync("open", ["-a", bundle, "--args", ...launchArgs(port)], { stdio: "ignore", timeout: 15_000 });
  return port;
}
