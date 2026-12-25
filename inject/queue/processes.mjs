import { spawn, execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { isAbsolute, join } from "node:path";
import {
  mkdir,
  open,
  rename,
  link,
  unlink,
  readFile,
  stat,
  truncate,
} from "node:fs/promises";
import { constants, statSync } from "node:fs";

const run = promisify(execFile);
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const terminal = ["completed", "failed", "lost", "cancelled"];
const runnerScript = fileURLToPath(new URL("./runner.mjs", import.meta.url));

export const startTimeoutMs = 15000;
export const defaultLogLimitBytes = 1024 * 1024;
export const defaultStallMs = 10 * 60 * 1000;
export const defaultGraceMs = 3000;

function failure(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function validateJob(j) {
  if (!j || typeof j.id !== "string" || !uuidPattern.test(j.id))
    throw failure("EINVAL", "j.id must be a UUID");
  if (!Number.isInteger(j.attempt) || j.attempt < 0)
    throw failure("EINVAL", "j.attempt must be a non-negative integer");
}

export function processPaths(dir, j) {
  validateJob(j);
  if (typeof dir !== "string" || !isAbsolute(dir))
    throw failure("EINVAL", "dir must be an absolute path");
  const root = join(dir, "processes");
  const home = join(root, `${j.id.toLowerCase()}.${j.attempt}`);
  return {
    root,
    pids: join(root, "pids"),
    home,
    intent: join(home, "intent.json"),
    launch: join(home, "launch.json"),
    receipt: join(home, "receipt.json"),
    runner: join(home, "runner.json"),
    child: join(home, "child.json"),
    exit: join(home, "exit.json"),
    cancel: join(home, "cancel.json"),
    pause: join(home, "pause.json"),
    log: join(home, "output.log"),
  };
}

async function writeTemp(path, value) {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  return temp;
}

export async function writeAtomic(path, value) {
  await rename(await writeTemp(path, value), path);
}

export async function writeOnce(path, value) {
  const temp = await writeTemp(path, value);
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function processTable() {
  const { stdout } = await run(
    "/bin/ps",
    ["-A", "-o", "pid=,pgid=,stat=,%cpu=,rss=,lstart="],
    { env: { LC_ALL: "C", TZ: "UTC", PATH: "/bin:/usr/bin" }, maxBuffer: 1 << 26, timeout: 5000 },
  );
  const table = new Map();
  for (const line of stdout.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) continue;
    const [pid, pgid, state, cpu, rss, ...started] = fields;
    table.set(Number(pid), {
      pid: Number(pid),
      pgid: Number(pgid),
      state,
      cpu: Number(cpu),
      rssKB: Number(rss),
      started: started.join(" "),
    });
  }
  return table;
}

export function identityOf(entry) {
  return entry && { pid: entry.pid, started: entry.started };
}

function live(table, identity) {
  const entry = identity && table.get(identity.pid);
  if (!entry || entry.started !== identity.started) return null;
  return entry.state.startsWith("Z") ? null : entry;
}

function pidKey(identity) {
  const digest = createHash("sha256").update(identity.started).digest("hex");
  return `${identity.pid}-${digest.slice(0, 16)}.json`;
}

export async function claimPid(paths, identity, owner) {
  await mkdir(paths.pids, { recursive: true, mode: 0o700 });
  const file = join(paths.pids, pidKey(identity));
  if (await writeOnce(file, owner)) return owner;
  return readJson(file);
}

export async function boundLog(path, limit) {
  const size = await stat(path).then(
    (s) => s.size,
    () => 0,
  );
  if (size <= limit) return false;
  const keep = Math.min(size, limit);
  const source = await open(path, "r");
  const tail = Buffer.alloc(keep);
  try {
    await source.read(tail, 0, keep, size - keep);
  } finally {
    await source.close();
  }
  const rotated = `${path}.1`;
  const temp = `${rotated}.${process.pid}.${randomUUID()}.tmp`;
  const target = await open(temp, "wx", 0o600);
  try {
    await target.writeFile(tail);
  } finally {
    await target.close();
  }
  await rename(temp, rotated);
  await truncate(path, 0);
  return true;
}

// Read at most a tail even if a busy writer has outpaced rotation. When the
// current file was just rotated, include the preceding bytes from .1.
export async function readLog(path) {
  const total = 64000;
  const tail = async (name, limit) => {
    let file;
    try {
      file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await file.stat();
      if (!info.isFile()) throw Error("Expected a regular log file");
      const len = Math.min(info.size, limit);
      const output = Buffer.alloc(len);
      const { bytesRead } = await file.read(output, 0, len, info.size - len);
      return output.subarray(0, bytesRead);
    } catch (error) {
      if (error.code === "ENOENT") return Buffer.alloc(0);
      throw error;
    } finally {
      await file?.close();
    }
  };
  if (!path) throw Error("No managed log");
  const current = await tail(path, total);
  if (current.length === total) return current.toString("utf8");
  const previous = await tail(path + ".1", total - current.length);
  return Buffer.concat([previous, current]).toString("utf8");
}

function sameOwner(a, b) {
  return a && b && a.id === b.id && a.attempt === b.attempt;
}

function epoch(started) {
  const value = Date.parse(`${started} UTC`);
  return Number.isNaN(value) ? null : value;
}

async function records(paths) {
  const [intent, receipt, runner, child, exit, cancel, pause] = await Promise.all(
    [
      paths.intent,
      paths.receipt,
      paths.runner,
      paths.child,
      paths.exit,
      paths.cancel,
      paths.pause,
    ].map(readJson),
  );
  return { intent, receipt, runner, child, exit, cancel, pause };
}

function homeAge(paths) {
  try {
    return Date.now() - statSync(paths.home).ctimeMs;
  } catch {
    return null;
  }
}

function ownedView(table, r) {
  const runnerIdentity = r.receipt?.runner ?? r.runner?.identity ?? null;
  const childIdentity = r.child?.identity ?? null;
  const runnerEntry = live(table, runnerIdentity);
  const childEntry = live(table, childIdentity);
  const pgid = r.receipt?.pgid ?? r.runner?.pgid ?? runnerIdentity?.pid ?? null;
  // A detached runner leads its own process group. Never signal group zero
  // (our own group), group one, or a group named by an unrelated record.
  const verified = Number.isSafeInteger(pgid) && pgid > 1 &&
    pgid === runnerIdentity?.pid &&
    ((runnerEntry && runnerEntry.pgid === pgid) ||
     (childEntry && childEntry.pgid === pgid));
  const members = verified
    ? [...table.values()].filter((e) => e.pgid === pgid && !e.state.startsWith("Z"))
    : [];
  return { runnerIdentity, childIdentity, runnerEntry, childEntry, pgid, verified, members };
}

function terminalStatus(exit, cancel) {
  if (exit.lost) return "lost";
  if (cancel || exit.cancelled) return "cancelled";
  if (exit.unobserved) return "completed";
  return exit.exitCode === 0 ? "completed" : "failed";
}

async function settle(paths, value) {
  await writeOnce(paths.exit, { ...value, endedAt: Date.now() });
  return readJson(paths.exit);
}

export async function inspectProcess(dir, j, sharedTable) {
  const paths = processPaths(dir, j);
  const earlier = await sharedTable;
  const r = await records(paths);
  let table = earlier ?? (await processTable());
  const base = {
    id: j.id,
    attempt: j.attempt,
    owned: r.intent ? r.intent.owned : null,
    pid: null,
    pgid: null,
    runnerPid: null,
    identity: null,
    cpu: 0,
    rssMB: 0,
    exitCode: null,
    signal: null,
    log: null,
    logBytes: 0,
    lastActivityAt: null,
    stalled: false,
    paused: false,
    orphaned: false,
    cancelRequested: Boolean(r.cancel),
    startedAt: r.intent?.createdAt ?? null,
    endedAt: r.exit?.endedAt ?? null,
    reason: r.exit?.reason ?? null,
  };
  const finish = (exit, extra) => ({
    ...base,
    ...extra,
    status: terminalStatus(exit, r.cancel),
    exitCode: exit.exitCode ?? null,
    signal: exit.signal ?? null,
    endedAt: exit.endedAt ?? null,
    reason: exit.reason ?? null,
    cpu: 0,
    rssMB: 0,
    stalled: false,
    paused: false,
    orphaned: false,
  });

  if (!r.intent) {
    const age = homeAge(paths);
    if (age === null) return { ...base, status: "lost", reason: "no-record" };
    if (r.exit) return finish(r.exit, {});
    if (age < startTimeoutMs) return { ...base, status: "starting" };
    return finish(await settle(paths, { lost: true, exitCode: null, reason: "start-interrupted" }), {});
  }

  if (!r.intent.owned) {
    const target = r.receipt?.target ?? r.intent.target;
    const entry = live(table, target);
    const extra = { pid: target.pid, identity: target };
    if (r.exit) return finish(r.exit, extra);
    if (entry)
      return {
        ...base,
        ...extra,
        status: "running",
        cpu: entry.cpu,
        rssMB: Math.round(entry.rssKB / 102.4) / 10,
        paused: entry.state.startsWith("T"),
      };
    const exit = await settle(paths, {
      exitCode: null,
      reason: r.cancel ? "cancelled" : "exited-unobserved",
      cancelled: Boolean(r.cancel),
      unobserved: true,
    });
    return finish(exit, extra);
  }

  // A shared snapshot can predate a just-launched runner or child. Confirm
  // missing identities before recording an irreversible lost result.
  if (earlier && !r.exit && !ownedView(earlier, r).verified)
    table = await processTable();
  const view = ownedView(table, r);
  const logStat = await stat(paths.log).catch(() => null);
  const childStarted = view.childIdentity ? epoch(view.childIdentity.started) : null;
  const lastActivityAt = Math.max(
    logStat ? Math.floor(logStat.mtimeMs) : 0,
    childStarted ?? 0,
    r.intent.createdAt,
    r.pause?.at ?? 0,
  );
  const identity = view.childIdentity ?? view.runnerIdentity;
  const extra = {
    pid: identity?.pid ?? null,
    pgid: view.pgid,
    runnerPid: view.runnerIdentity?.pid ?? null,
    identity,
    log: paths.log,
    logBytes: logStat?.size ?? 0,
    lastActivityAt,
  };
  if (r.exit) return finish(r.exit, extra);

  if (view.verified) {
    const cpu = Math.round(view.members.reduce((t, e) => t + e.cpu, 0) * 10) / 10;
    const rssKB = view.members.reduce((t, e) => t + e.rssKB, 0);
    const paused = Boolean(r.pause?.paused);
    const orphaned = !view.runnerEntry && Boolean(view.childEntry);
    if (orphaned) await boundLog(paths.log, r.intent.logLimitBytes);
    const stallMs = j.stallMs ?? r.intent.stallMs;
    const status = r.child ? "running" : "starting";
    return {
      ...base,
      ...extra,
      status,
      cpu,
      rssMB: Math.round(rssKB / 102.4) / 10,
      paused,
      orphaned,
      stalled:
        status === "running" && !paused && cpu < 1 && Date.now() - lastActivityAt > stallMs,
    };
  }

  const age = Date.now() - r.intent.createdAt;
  if (!view.runnerIdentity && !r.cancel && age < startTimeoutMs)
    return { ...base, ...extra, status: "starting" };
  const exit = r.cancel
    ? await settle(paths, { cancelled: true, exitCode: null, reason: "cancelled" })
    : await settle(paths, {
        lost: true,
        exitCode: null,
        reason: view.runnerIdentity ? "runner-vanished" : "runner-never-started",
      });
  return finish(exit, extra);
}

export async function startProcess(dir, j) {
  const paths = processPaths(dir, j);
  if (!Array.isArray(j.argv) || j.argv.length === 0 || j.argv.some((a) => typeof a !== "string"))
    throw failure("EINVAL", "j.argv must be a non-empty string array");
  if (typeof j.cwd !== "string" || !isAbsolute(j.cwd))
    throw failure("EINVAL", "j.cwd must be an absolute path");
  if (!statSync(j.cwd, { throwIfNoEntry: false })?.isDirectory())
    throw failure("ENOENT", "j.cwd is not a directory");
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  try {
    await mkdir(paths.home, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const intent = await readJson(paths.intent);
    if (intent && !intent.owned)
      throw failure("EEXIST", "attempt is registered to an external process");
    return inspectProcess(dir, j);
  }
  await writeAtomic(paths.launch, {
    argv: j.argv,
    cwd: j.cwd,
    env: j.env && typeof j.env === "object" ? j.env : null,
  });
  await writeAtomic(paths.intent, {
    id: j.id,
    attempt: j.attempt,
    owned: true,
    argvCount: j.argv.length,
    logLimitBytes: j.logLimitBytes ?? defaultLogLimitBytes,
    stallMs: j.stallMs ?? defaultStallMs,
    createdAt: Date.now(),
  });
  const runner = spawn(process.execPath, [runnerScript, paths.home], {
    cwd: paths.home,
    detached: true,
    stdio: "ignore",
  });
  await new Promise((resolve, reject) => {
    runner.once("error", reject);
    runner.once("spawn", resolve);
  });
  runner.unref();
  const pid = runner.pid;
  if (pid) {
    const identity = identityOf((await processTable()).get(pid));
    if (identity) {
      await writeOnce(paths.receipt, { runner: identity, pgid: pid, at: Date.now() });
      await claimPid(paths, identity, { id: j.id, attempt: j.attempt, role: "runner" });
    }
  }
  return inspectProcess(dir, j);
}

export async function registerProcess(dir, j, pid, canReclaim = () => false) {
  const paths = processPaths(dir, j);
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid)
    throw failure("EINVAL", "pid must be another process id");
  const existing = await readJson(paths.intent);
  if (existing) {
    if (existing.owned || existing.target.pid !== pid)
      throw failure("EEXIST", "attempt already bound to a different process");
    return inspectProcess(dir, j);
  }
  const entry = (await processTable()).get(pid);
  const identity = entry && !entry.state.startsWith("Z") ? identityOf(entry) : null;
  if (!identity) throw failure("ESRCH", `process ${pid} is not running`);
  const owner = { id: j.id, attempt: j.attempt, role: "registered" };
  const claimed = await claimPid(paths, identity, owner);
  if (claimed?.role === "registered" && canReclaim(claimed.id)) {
    // Only the scheduler may replace an inactive tracking receipt. Never
    // release a runner or managed child, even if its job has been removed.
    await writeAtomic(join(paths.pids, pidKey(identity)), owner);
  } else if (!sameOwner(claimed, owner))
    throw failure("EDUPLICATE", `process ${pid} already belongs to another job`, {
      owner: claimed && { id: claimed.id, attempt: claimed.attempt },
    });
  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  await writeOnce(paths.intent, {
    id: j.id,
    attempt: j.attempt,
    owned: false,
    target: identity,
    createdAt: Date.now(),
  });
  const intent = await readJson(paths.intent);
  if (intent.owned || intent.target.pid !== pid || intent.target.started !== identity.started)
    throw failure("EEXIST", "attempt already bound to a different process");
  await writeOnce(paths.receipt, { target: identity, at: Date.now() });
  return inspectProcess(dir, j);
}

function signal(target, name) {
  try {
    process.kill(target, name);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function verifiedMembers(paths) {
  const r = await records(paths);
  const table = await processTable();
  if (!r.intent?.owned) throw failure("EUNOWNED", "only scheduler-owned processes can be signalled");
  const view = ownedView(table, r);
  return {
    owned: true,
    pgid: view.verified ? view.pgid : null,
    members: view.members.map(identityOf),
    table,
  };
}

async function survivors(snapshot) {
  const table = await processTable();
  return snapshot.filter((identity) => live(table, identity));
}

export async function cancelProcess(dir, j) {
  const paths = processPaths(dir, j);
  const before = await inspectProcess(dir, j);
  if (terminal.includes(before.status)) return before;
  if (!before.owned) throw failure("EUNOWNED", "only scheduler-owned processes can be cancelled");
  await writeOnce(paths.cancel, { requestedAt: Date.now() });
  const graceMs = j.graceMs ?? defaultGraceMs;
  const first = await verifiedMembers(paths);
  let snapshot = first.members;
  if (first.pgid) {
    signal(-first.pgid, "SIGTERM");
    signal(-first.pgid, "SIGCONT");
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    const current = await verifiedMembers(paths);
    for (const identity of current.members)
      if (!snapshot.some((s) => s.pid === identity.pid)) snapshot.push(identity);
    snapshot = snapshot.filter((identity) => live(current.table, identity));
    if (snapshot.length === 0) break;
    await pause(50);
  }
  const remaining = await survivors(snapshot);
  if (remaining.length) {
    const again = await verifiedMembers(paths);
    if (again.pgid) signal(-again.pgid, "SIGKILL");
    for (const identity of await survivors(remaining)) signal(identity.pid, "SIGKILL");
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline && (await survivors(remaining)).length) await pause(25);
  }
  const settleDeadline = Date.now() + 1000;
  while (Date.now() < settleDeadline && !(await readJson(paths.exit))) {
    const view = await verifiedMembers(paths);
    if (view.members.length === 0) break;
    await pause(25);
  }
  return inspectProcess(dir, j);
}

export async function pauseProcess(dir, j, paused) {
  const paths = processPaths(dir, j);
  const intent = await readJson(paths.intent);
  if (!intent) throw failure("ENOENT", "no process for this attempt");
  if (!intent.owned) throw failure("EUNOWNED", "only scheduler-owned processes can be paused");
  const before = await inspectProcess(dir, j);
  if (terminal.includes(before.status) || before.cancelRequested) return before;
  const view = await verifiedMembers(paths);
  if (!view.pgid) return before;
  await writeAtomic(paths.pause, { paused: Boolean(paused), at: Date.now() });
  signal(-view.pgid, paused ? "SIGSTOP" : "SIGCONT");
  return inspectProcess(dir, j);
}
