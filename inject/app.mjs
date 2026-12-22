// What t3+ learns about the T3 Code app from outside it: which process is its main one, where
// its app bundle is, its version, and which way t3+ gets into it (loadRoute). Used by
// t3plus.mjs, autostart.mjs and inject/service.mjs.
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openAsar } from "./asar.mjs";

export const HOME = join(homedir(), ".t3plus");
const STATE = join(HOME, "state");
const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };

/** The app's main binary: /…/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly), any channel. */
export const APP_BINARY = /\/T3 Code[^/]*\.app\/Contents\/MacOS\/T3 Code[^/]*$/;
/**
 * On Linux: the app's binary in its folder, as T3's AppImage (or a package made from it, such as
 * /opt/t3code-nightly-bin) has it: /…/t3code, with resources/app.asar beside it.
 */
export const LINUX_BINARY = /^\/.+\/t3-?code$/i;
/**
 * Where the parts t3+ reads are in the app at `bundle`: a macOS app bundle (…/T3 Code.app), or
 * on Linux the folder the app's binary is in (its "bundle" here), told apart by the .app name.
 */
export function appLayout(bundle) {
  if (/\.app\/?$/.test(bundle)) {
    return {
      mac: true,
      binary: join(bundle, "Contents", "MacOS", basename(bundle, ".app")),
      asar: join(bundle, "Contents", "Resources", "app.asar"),
      electron: join(bundle, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework"),
    };
  }
  // Linux: Electron is linked into the app's own binary, so its fuses are there.
  const binary = ["t3code", "t3-code"].map((n) => join(bundle, n)).find((b) => existsSync(b)) ?? join(bundle, "t3code");
  return { mac: false, binary, asar: join(bundle, "resources", "app.asar"), electron: binary };
}

/**
 * Whether a process on the app's binary, with these arguments after the binary's path, runs
 * as Node (ELECTRON_RUN_AS_NODE) rather than as the app: T3's own server, its `t3` command
 * and background service, or t3+'s autostart all run the app's binary so, with a script or
 * Node's options. The app itself gets none of those: nothing, or Chromium switches
 * (--lang=…, say) and macOS's old -psn_ argument.
 */
export const runsAsNode = (rest) => String(rest).trim().split(/\s+/).filter(Boolean).some((a) => !a.startsWith("-") || /^(-r|--require|-e|--eval|-p|--print|--import|--input-type|--inspect\S*)(=|$)/.test(a));
/**
 * T3's main processes, this user's only (with fast user switching another user's T3 is not
 * ours), the app's own binary run as the app (not as Node). Not `exclude`d ones: this script and
 * the autostart that ran it may run on that same binary.
 * On macOS: launched by launchd (ppid 1), ps's comm the binary's whole path. On Linux, where
 * comm is the name alone (and the app's parent is whatever launched it): the binary from the
 * process's arguments, and none of Chromium's helpers (--type=…).
 */
export function appProcesses(exclude = [process.pid, process.ppid], table = null) {
  const skip = new Set(exclude.map(Number));
  const uid = String(process.getuid());
  const comm = table?.comm ?? run("ps", ["-U", uid, "-o", "pid=,ppid=,comm="]);
  const argsText = table?.args ?? run("ps", ["-U", uid, "-o", "pid=,args="]);
  const args = new Map(argsText.split("\n").map((l) => l.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean).map((m) => [Number(m[1]), m[2]]));
  const found = [];
  for (const m of comm.split("\n").map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))) {
    if (!m || skip.has(Number(m[1]))) continue;
    const line = args.get(Number(m[1])) ?? m[3];
    if (APP_BINARY.test(m[3])) {
      if (m[2] !== "1" || (line.startsWith(m[3]) && runsAsNode(line.slice(m[3].length)))) continue;
      found.push({ pid: Number(m[1]), binary: m[3], bundle: m[3].replace(/\/Contents\/MacOS\/[^/]+$/, "") });
    } else if (!m[3].includes("/")) {
      const binary = line.split(/\s+/)[0];
      const rest = line.slice(binary.length);
      if (!LINUX_BINARY.test(binary) || /(^|\s)--type=/.test(rest) || runsAsNode(rest)) continue;
      found.push({ pid: Number(m[1]), binary, bundle: dirname(binary) });
    }
  }
  return found;
}

/**
 * When each of these processes started (ms since the epoch), from ps's elapsed time, which is in
 * whole seconds: a start is never put earlier than it was. A process ps does not list is left out.
 */
export function startTimes(pids, now = Date.now()) {
  const starts = new Map();
  if (!pids.length) return starts;
  for (const line of run("ps", ["-o", "pid=,etime=", "-p", pids.join(",")]).split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
    if (!m) continue;
    const [days, hours, minutes, seconds] = m.slice(2).map((v) => Number(v ?? 0));
    starts.set(Number(m[1]), now - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000);
  }
  return starts;
}

/**
 * Whether the process `pid` runs from a binary other than the file now at `binary`: its app was
 * replaced while it ran (a new one renamed in, say), which its start time and the new app's
 * file times may not show. From the files lsof says it runs from. null when that can't be told.
 */
export function runsReplacedBinary(pid, binary) {
  let ino;
  // As BigInts: inodes can pass 2^53, where Numbers would round two of them together.
  try { ino = statSync(binary, { bigint: true }).ino; } catch { return null; }
  // lsof is in /usr/sbin, which a launch agent's PATH may lack.
  let out = "";
  try { out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "txt", "-F", "i"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, env: { ...process.env, PATH: `${process.env.PATH ?? "/usr/bin:/bin"}:/usr/sbin` } }); } catch {}
  const inodes = new Set([...out.matchAll(/^i(\d+)$/gm)].map((m) => BigInt(m[1])));
  return inodes.size ? !inodes.has(ino) : null;
}

/**
 * t3+ 0.24's loader for T3 builds without an inspector (inject/cdp-host.mjs), still running
 * from before an update to 0.25 (the file is gone; it has its code in memory): its pids.
 */
export function oldHosts(home = HOME) {
  // This install's loader only, run as `node <home>/inject/cdp-host.mjs …`: not another
  // install's (a test copy, say), nor a process that only names the file (an editor).
  const script = join(home, "inject", "cdp-host.mjs");
  return run("ps", ["-U", String(process.getuid()), "-o", "pid=,args="]).split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(.*)$/))
    .filter((m) => {
      if (!m || Number(m[1]) === process.pid) return false;
      const at = m[2].indexOf(` ${script}`);
      return at > 0 && /(^|\/)node$/.test(m[2].slice(0, at)) && /^(\s|$)/.test(m[2].slice(at + 1 + script.length));
    })
    .map((m) => Number(m[1]));
}
/**
 * Ends any such loader, waiting up to 5 s for each: by default with SIGTERM, which it takes as
 * "stop, and leave t3+ in the page" (for the service to replace in place); with SIGUSR2 it takes
 * t3+ out of the page first (`off`). How many there were.
 */
export async function stopOldHosts(home = HOME, signal = "SIGTERM") {
  const pids = oldHosts(home);
  for (const pid of pids) { try { process.kill(pid, signal); } catch {} }
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const until = Date.now() + 5000; pids.some(alive) && Date.now() < until; ) await new Promise((r) => setTimeout(r, 100));
  if (pids.length) rmSync(join(home, "state", "cdp-host.json"), { force: true });
  return pids.length;
}

/** The app's version (its Info.plist on macOS, its app.asar's package.json on Linux), or null. */
export function appVersion(bundle) {
  const layout = appLayout(bundle);
  if (layout.mac) return run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(bundle, "Contents", "Info.plist")]).trim() || null;
  let archive;
  try {
    archive = openAsar(layout.asar);
    return JSON.parse(archive.read("package.json")?.toString("utf8") ?? "null")?.version ?? null;
  } catch {
    return null;
  } finally {
    archive?.close();
  }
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
  const file = appLayout(bundle).electron;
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

/** Whether the app at `bundle` can load a custom frontend: its preload has the bridge's isCustomFrontend. */
export function customFrontendSupported(bundle) {
  let archive;
  try {
    archive = openAsar(appLayout(bundle).asar);
    return archive.read("apps/desktop/dist-electron/preload.cjs")?.includes("isCustomFrontend") ?? false;
  } catch {
    return false;
  } finally {
    archive?.close();
  }
}

/** Said wherever t3+ meets a T3 build it cannot get into. */
export const UNSUPPORTED = "This T3 Code version can't load t3+. Update T3 Code to 0.1.16-nightly.20261208.5927 or later.";
/**
 * The way t3+ gets into the app at `bundle`: "inspector" (older builds, which still open Node's
 * inspector), "folder" (newer ones, which load a custom frontend: t3+'s copy of their page) or
 * "unsupported" (builds between them, with neither).
 */
export function loadRoute(bundle, stateDir = STATE) {
  if (inspectorAllowed(bundle, stateDir) === true) return "inspector";
  return customFrontendSupported(bundle) ? "folder" : "unsupported";
}

/** t3+'s settings (config.json, then server/config.local.json). */
function config(home) {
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
