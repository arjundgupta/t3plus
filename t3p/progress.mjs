#!/usr/bin/env node
// t3p: reports long-running work to t3+'s progress strip (the card above a
// thread's composer in T3 Code). One small JSON file per task in
// ~/.t3plus/progress, always written whole (temp file, then rename); t3+'s
// loader (inject/progress.js) watches the folder and the page draws it.
//
// The thread comes from T3CODE_THREAD_ID (every shell an agent runs in a T3
// thread has it; --thread overrides). Without one, `run` still runs the command
// and everything else exits 0 quietly, so a script that uses t3p still works
// outside T3. No dependencies; Node 22.2+ (and python3 for the pty, optional).
//
//   t3p run    <id> [--title T] [--steps file.json | --steps "A,B,C"] [--no-pty] -- <command...>
//   t3p start  <id> --title T [--steps ...] [--pid N] [--stale-after SEC] [--detail D]
//   t3p step   <id> <name | number from 1> [--percent N]
//   t3p set    <id> [--percent N] [--detail D] [--title T]
//   t3p done   <id>
//   t3p fail   <id> [--message M]
//   t3p follow <id> --log FILE [--title T] [--steps ...] [--pid N]
//   t3p watch  <id> --title T [--every SEC] -- <probe command...>
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const LIMITS = Object.freeze({ title: 60, stepName: 40, detail: 60, message: 160, steps: 12 });
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_BYTES = 16 * 1024;
const HEARTBEAT_MS = 15 * 1000;
const PERCENT_WRITE_MS = 250;

export const progressDir = () => process.env.T3PLUS_PROGRESS_DIR || join(homedir(), ".t3plus", "progress");
const iso = (t = Date.now()) => new Date(t).toISOString();
const clamp = (value, max) => {
  const chars = [...String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}\u2026` : chars.join("");
};

/** "<first 8 hex of sha1(threadId)>-<id>": the file name, so two threads can use the same id. */
export const taskKey = (threadId, id) => `${createHash("sha1").update(String(threadId)).digest("hex").slice(0, 8)}-${id}`;
export function taskPath(threadId, id, dir = progressDir()) {
  if (typeof id !== "string" || !ID.test(id)) throw new Error("Invalid progress id");
  if (typeof threadId !== "string" || !threadId || threadId.length > 300 || /[\s\u0000-\u001f]/.test(threadId)) throw new Error("Invalid thread id");
  return join(dir, `${taskKey(threadId, id)}.json`);
}

export function readTask(threadId, id, dir = progressDir()) {
  let fd;
  try {
    if (!lstatSync(dir).isDirectory()) return null;
    fd = openSync(taskPath(threadId, id, dir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const bytes = Buffer.alloc(st.size + 1);
    if (readSync(fd, bytes) !== st.size) return null;
    const task = JSON.parse(bytes.toString("utf8", 0, st.size));
    return task && task.v === 1 && task.id === id && task.threadId === threadId ? task : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Written whole to a temp file, then renamed: a reader never sees half a file. */
export function writeTask(task, dir = progressDir()) {
  const file = taskPath(task.threadId, task.id, dir);
  const text = `${JSON.stringify(task)}\n`;
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("Progress report is too large");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid progress directory");
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  try {
    renameSync(tmp, file);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
  return file;
}

/** Steps from a JSON file ([{ name, expectSec?, match? }]) or a comma list ("Checks,Build,Archive"). */
export function parseSteps(arg) {
  if (!arg) return null;
  let list;
  if (existsSync(arg) && statSync(arg).isFile()) {
    const raw = JSON.parse(readFileSync(arg, "utf8"));
    list = (Array.isArray(raw) ? raw : raw?.steps ?? []).map((s) => (typeof s === "string" ? { name: s } : s));
  } else list = String(arg).split(",").map((name) => ({ name }));
  const steps = list
    .filter((s) => s && typeof s.name === "string" && s.name.trim())
    .slice(0, LIMITS.steps)
    .map((s) => {
      let match = null;
      if (typeof s.match === "string" && s.match) {
        try {
          match = new RegExp(s.match);
        } catch {
          throw new Error(`step "${s.name}": its match is not a valid pattern`);
        }
      }
      const expectSec = Number(s.expectSec);
      return { name: clamp(s.name, LIMITS.stepName), expectSec: Number.isFinite(expectSec) && expectSec > 0 ? expectSec : null, match };
    });
  return steps.length ? steps : null;
}

/** A new running task. */
export function newTask({ id, threadId, title, steps = null, pid = null, staleAfterSec = null, detail = null, now = Date.now() }) {
  const task = {
    v: 1,
    id,
    threadId,
    title: clamp(title, LIMITS.title) || id,
    state: "running",
    steps: steps ? steps.slice(0, LIMITS.steps).map((s, i) => ({ name: clamp(s.name, LIMITS.stepName), ...(s.expectSec ? { expectSec: s.expectSec } : {}), ...(i === 0 ? { startedAt: iso(now) } : {}) })) : null,
    step: steps ? 0 : null,
    percent: null,
    detail: detail ? clamp(detail, LIMITS.detail) : null,
    message: null,
    pid: Number.isInteger(pid) && pid > 1 ? pid : null,
    startedAt: iso(now),
    updatedAt: iso(now),
    endedAt: null,
  };
  if (staleAfterSec) task.staleAfterSec = staleAfterSec;
  return task;
}

/**
 * Moves to a step by name (case does not matter; an unknown name is added) or
 * by number from 1. Every step before it ends; the percent is the new step's own.
 */
export function moveToStep(task, which, now = Date.now()) {
  task.steps ??= [];
  let index = -1;
  if (typeof which === "number" || /^\d+$/.test(String(which))) {
    index = Number(which) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= task.steps.length) throw new Error(`there is no step ${which} (the task has ${task.steps.length})`);
  } else {
    const name = clamp(which, LIMITS.stepName);
    index = task.steps.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
    if (index < 0) {
      if (task.steps.length >= LIMITS.steps) return false;
      task.steps.push({ name });
      index = task.steps.length - 1;
    }
  }
  if (task.step === index && task.steps[index].startedAt) return false;
  task.steps.forEach((s, i) => {
    if (i < index) {
      s.startedAt ??= iso(now);
      s.endedAt ??= iso(now);
    } else if (i === index) {
      s.startedAt = iso(now);
      delete s.endedAt;
    } else {
      delete s.startedAt;
      delete s.endedAt;
    }
  });
  task.step = index;
  task.percent = null;
  return true;
}

export function finishTask(task, state, message = null, now = Date.now()) {
  task.state = state;
  task.endedAt = iso(now);
  task.updatedAt = iso(now);
  if (task.steps?.length) {
    const s = task.steps[task.step ?? 0];
    if (state === "done") {
      for (const step of task.steps) {
        step.startedAt ??= s.startedAt ?? iso(now);
        step.endedAt ??= iso(now);
      }
      task.step = task.steps.length - 1;
    } else if (s) s.endedAt ??= iso(now);
  }
  if (state === "done" && task.percent !== null && !task.steps?.length) task.percent = 100;
  task.message = message ? clamp(message, LIMITS.message) : null;
  return task;
}

/** An update after completion starts a fresh run with the same definition. */
export function resumeTask(task) {
  if (task.state === "running") return task;
  const { id, threadId, title, steps, staleAfterSec } = task;
  return newTask({ id, threadId, title, steps, staleAfterSec });
}

// ---------- Reading output ----------

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
export const stripAnsi = (s) => String(s).replace(ANSI, "");

/** A tool's own bar in one piece of output: "62%", "[ 62%]", "34/120", "[34/120]"; else null. */
export function readBar(text) {
  const pcts = [...text.matchAll(/(?<![\d.\-])(\d{1,3}(?:\.\d+)?)\s?%/g)].map((m) => Number(m[1])).filter((v) => v <= 100);
  if (pcts.length) return pcts.at(-1);
  const m = text.match(/\[\s*(\d+)\s*\/\s*(\d+)\s*\]/) ?? text.match(/(?:^|\s)(\d+)\s?\/\s?(\d+)(?=[\s:,)]|$)/);
  if (m) {
    const [n, total] = [Number(m[1]), Number(m[2])];
    if (total > 0 && n <= total) return (n / total) * 100;
  }
  return null;
}

/**
 * Turns a command's output into what matters, line by line as it arrives:
 *   marker lines anywhere in the output ("::t3p step Archive", "::t3p percent 62",
 *     "::t3p detail Uploading", "::t3p done", "::t3p fail <reason>"),
 *   else a step whose pattern matches (a later step ends every step before it),
 *   and the tool's own bar from the newest piece of output (the text after the
 *     last carriage return), trusted once it has been seen twice without going
 *     down by much (a test named "50%" is not progress).
 * @param {{ steps?: { match: RegExp | null }[] | null, onMarker(kind, value), onPatternStep(index), onBar(percent) }} o
 */
export function createOutputReader({ steps = null, onMarker = () => {}, onPatternStep = () => {}, onBar = () => {} }) {
  let markersSeen = false;
  let current = -1;
  const trust = { n: 0, last: null };
  const resetBar = () => {
    trust.n = 0;
    trust.last = null;
  };
  function bar(text, shown, complete) {
    const v = readBar(text);
    if (v === null) return;
    const n = trust.last !== null && v < trust.last - 5 ? 1 : trust.n + 1;
    if (complete) {
      trust.n = n;
      trust.last = v;
    }
    if (n >= 2) {
      if (shown !== v) onBar(v);
      return v;
    }
  }
  function line(raw, preview) {
    const text = stripAnsi(raw);
    if (!text.trim()) return;
    const marker = text.match(/::t3p\s+(step|percent|detail|done|fail)\b\s*(.*)$/);
    if (marker) {
      markersSeen ||= marker[1] === "step";
      if (marker[1] === "step") resetBar();
      onMarker(marker[1], marker[2].trim());
      return;
    }
    if (!markersSeen && steps) {
      for (let i = steps.length - 1; i > current; i -= 1) {
        if (steps[i].match?.test(text)) {
          current = i;
          resetBar();
          onPatternStep(i);
          return;
        }
      }
    }
    bar(text, preview, true);
  }
  const make = () => {
    const decoder = new StringDecoder("utf8");
    let buf = "";
    let preview;
    return (chunk) => {
      buf += typeof chunk === "string" ? chunk : decoder.write(chunk);
      const lines = buf.split(/[\r\n]/);
      buf = lines.pop();
      for (const l of lines) {
        line(l, preview);
        preview = undefined;
      }
      if (buf.length > 64 * 1024) buf = buf.slice(-4096);
      // Display an in-place bar promptly, but only count a complete redraw
      // once. A chunk boundary (or a split CRLF) is not evidence of progress.
      if (buf && !buf.includes("::t3p")) {
        preview = bar(stripAnsi(buf.slice(-4096)), preview, false);
      }
    };
  };
  return {
    /** One reader per stream (stdout, stderr), sharing what they found. */
    stream: make,
    /** Whether the step was moved by hand (a marker), not by a step's pattern. */
    markersSeen: () => markersSeen,
    resetBar,
  };
}

// ---------- Writing as things change ----------

function createWriter(task, dir) {
  let timer = null;
  let lastPercent = task.percent === null ? null : Math.floor(task.percent);
  let saved = structuredClone(task);
  // Stop updating if the user dismissed this report, another reporter
  // finished it or the same id now refers to a different run.
  const current = () => {
    const report = readTask(task.threadId, task.id, dir);
    if (report?.state !== "running" || report.startedAt !== task.startedAt || report.pid !== task.pid) return false;
    // A manual set/step or MCP update can arrive between heartbeats. Take
    // it forward for fields this reporter has not changed in the meantime.
    if (task.state === "running") {
      for (const key of ["title", "detail"]) if (task[key] === saved[key]) task[key] = report[key];
      if (task.step === saved.step && JSON.stringify(task.steps) === JSON.stringify(saved.steps)) {
        task.step = report.step;
        task.steps = report.steps;
        if (task.percent === saved.percent || report.step !== saved.step) {
          task.percent = report.percent;
          lastPercent = task.percent === null ? null : Math.floor(task.percent);
        }
      }
      saved = report;
    }
    return true;
  };
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!current()) return;
    task.updatedAt = iso();
    try {
      writeTask(task, dir);
      saved = structuredClone(task);
    } catch (e) {
      process.stderr.write(`t3p: could not write progress (${e.message})\n`);
    }
  };
  return {
    current,
    flush,
    /** At most four writes a second, and only when the whole number changes. */
    percent(v) {
      const whole = Math.floor(Math.max(0, Math.min(100, v)));
      if (whole === lastPercent) return;
      lastPercent = whole;
      task.percent = whole;
      if (!timer) timer = setTimeout(flush, PERCENT_WRITE_MS);
    },
    resetPercent() {
      lastPercent = null;
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

function applyMarker(task, writer, kind, value, ending) {
  if (kind === "step" && value) {
    try {
      if (moveToStep(task, value)) {
        writer.resetPercent();
        writer.flush();
      }
    } catch { return false; }
  } else if (kind === "percent") {
    const n = String(value).replace(/%$/, "").trim();
    if (!n || !Number.isFinite(Number(n))) return false;
    writer.percent(Number(n));
  } else if (kind === "detail") {
    task.detail = value ? clamp(value, LIMITS.detail) : null;
    writer.flush();
  } else if (kind === "done" || kind === "fail") ending(kind, value);
  else return false;
  return true;
}

// ---------- Commands ----------

function parseArgs(argv) {
  const dash = argv.indexOf("--");
  const head = dash < 0 ? argv : argv.slice(0, dash);
  const command = dash < 0 ? [] : argv.slice(dash + 1);
  const opts = {};
  const pos = [];
  const flags = new Set(["no-pty", "help"]);
  for (let i = 0; i < head.length; i += 1) {
    const a = head[i];
    if (a.startsWith("--")) {
      const [name, inline] = a.slice(2).split(/=(.*)/s);
      if (flags.has(name)) opts[name] = true;
      else {
        const value = inline !== undefined ? inline : head[++i];
        if (value === undefined) throw new Error(`--${name} needs a value`);
        opts[name] = value;
      }
    } else pos.push(a);
  }
  return { pos, opts, command };
}

const USAGE = `t3p: show long-running work above the composer in T3 Code (t3+).

  t3p run    <id> [--title T] [--steps file.json | --steps "A,B,C"] [--no-pty] -- <command...>
  t3p start  <id> --title T [--steps ...] [--pid N] [--stale-after SEC] [--detail D]
  t3p step   <id> <name | number from 1> [--percent N]
  t3p set    <id> [--percent N] [--detail D] [--title T]
  t3p done   <id>
  t3p fail   <id> [--message M]
  t3p follow <id> --log FILE [--title T] [--steps ...] [--pid N]
  t3p watch  <id> --title T [--every SEC] -- <probe command...>

run passes the command's output and exit code through unchanged. It moves to a
step when a line matches that step's "match" pattern (steps file), reads marker
lines anywhere in the output (::t3p step NAME, ::t3p percent N, ::t3p detail TEXT),
and reads the command's own bar (62%, [34/120]). Done or failed from the exit code.
The thread is T3CODE_THREAD_ID (or --thread); without one, nothing is reported.`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ptyChecked = null;
function ptyAvailable() {
  if (ptyChecked === null) {
    const r = spawnSync("python3", ["-I", "-c", "import pty, termios, fcntl"], { stdio: "ignore", timeout: 5000 });
    ptyChecked = r.status === 0 && existsSync(join(HERE, "progress-pty.py"));
  }
  return ptyChecked;
}

/** Runs a command with nothing reported (no thread): output and exit code as they are. */
function passThrough(command) {
  return new Promise((done) => {
    const child = spawn(command[0], command.slice(1), { stdio: "inherit" });
    child.on("error", (e) => {
      process.stderr.write(`t3p: ${command[0]}: ${e.code === "ENOENT" ? "command not found" : e.message}\n`);
      done(127);
    });
    child.on("close", (code, signal) => done(code ?? 128 + (signalNumber(signal) || 1)));
  });
}

const signalNumber = (name) => osConstants.signals[name] ?? 0;

export async function cmdRun({ id, threadId, opts, command, dir = progressDir() }) {
  if (!command.length) throw new Error("run needs a command after --");
  if (!threadId) return passThrough(command);
  const steps = parseSteps(opts.steps);
  const task = newTask({ id, threadId, title: opts.title || basename(command[0]), steps, pid: process.pid });
  writeTask(task, dir);
  const writer = createWriter(task, dir);
  let failReason = null;
  const reader = createOutputReader({
    steps,
    onMarker: (kind, value) => applyMarker(task, writer, kind, value, (k, v) => {
      if (k === "fail") failReason = v || "Failed";
    }),
    onPatternStep: (i) => {
      if (moveToStep(task, i + 1)) {
        writer.resetPercent();
        writer.flush();
      }
    },
    onBar: (v) => writer.percent(v),
  });
  const usePty = !opts["no-pty"] && ptyAvailable();
  const child = usePty
    ? spawn("python3", ["-I", join(HERE, "progress-pty.py"), ...command], { stdio: ["inherit", "pipe", "inherit"] })
    : spawn(command[0], command.slice(1), { stdio: ["inherit", "pipe", "pipe"] });
  // Let Node apply backpressure if the caller drains output slowly. Keep
  // reading progress even after a consumer such as head closes its pipe.
  const relay = (input, output) => {
    const read = reader.stream();
    const resume = () => input.resume();
    output.on("error", resume);
    input.pipe(output, { end: false });
    input.on("data", read);
    input.once("end", () => read("\n")); // flush an unterminated marker
    input.once("close", () => output.off("error", resume));
  };
  relay(child.stdout, process.stdout);
  if (child.stderr) relay(child.stderr, process.stderr);
  // A long silent step is never stale while the command lives.
  const heartbeat = setInterval(() => writer.flush(), HEARTBEAT_MS);
  let stoppedBy = null;
  const forward = (sig) => {
    stoppedBy = sig;
    try {
      child.kill(sig);
    } catch {}
  };
  const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((sig) => [sig, () => forward(sig)]);
  for (const [sig, listener] of handlers) process.on(sig, listener);
  const code = await new Promise((done) => {
    child.on("error", (e) => {
      process.stderr.write(`t3p: ${command[0]}: ${e.code === "ENOENT" ? "command not found" : e.message}\n`);
      failReason = e.code === "ENOENT" ? "Command not found" : "Could not start command";
      done(127);
    });
    child.on("close", (c, signal) => done(c ?? 128 + (signalNumber(signal) || 1)));
  });
  clearInterval(heartbeat);
  writer.stop();
  for (const [sig, listener] of handlers) process.off(sig, listener);
  if (!writer.current()) return code;
  const ok = code === 0 && !failReason;
  // Arbitrary stderr can contain private text. Only a deliberate marker
  // should copy a command's output to the strip or the report on disk.
  const message = ok ? null : failReason || (stoppedBy ? `Stopped by ${stoppedBy}` : `Exited with code ${code}`);
  finishTask(task, ok ? "done" : "failed", message);
  writer.flush();
  return code;
}

function parsePid(value) {
  if (value === undefined) return null;
  const pid = Number(value);
  if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) throw new Error("--pid needs a process id greater than 1");
  return pid;
}

export function cmdStart({ id, threadId, opts, dir = progressDir() }) {
  const steps = parseSteps(opts.steps);
  const pid = parsePid(opts.pid);
  const staleAfterSec = opts["stale-after"] ? Math.max(5, Number(opts["stale-after"])) || null : null;
  writeTask(newTask({ id, threadId, title: opts.title || id, steps, pid, staleAfterSec, detail: opts.detail ?? null }), dir);
  return 0;
}

function existing(threadId, id, dir) {
  const task = readTask(threadId, id, dir);
  if (!task) throw new Error(`no task "${id}" in this thread (start it with: t3p start ${id} --title "...")`);
  return task;
}

export function cmdStep({ id, threadId, which, opts, dir = progressDir() }) {
  if (!String(which ?? "").trim()) throw new Error("step needs a step name or number");
  const task = resumeTask(existing(threadId, id, dir));
  moveToStep(task, which);
  if (opts.percent !== undefined) task.percent = Math.max(0, Math.min(100, Number(opts.percent) || 0));
  task.updatedAt = iso();
  writeTask(task, dir);
  return 0;
}

export function cmdSet({ id, threadId, opts, dir = progressDir() }) {
  const task = resumeTask(existing(threadId, id, dir));
  if (opts.percent !== undefined) task.percent = opts.percent === "" ? null : Math.max(0, Math.min(100, Number(opts.percent) || 0));
  if (opts.detail !== undefined) task.detail = opts.detail ? clamp(opts.detail, LIMITS.detail) : null;
  if (opts.title) task.title = clamp(opts.title, LIMITS.title) || task.title;
  task.updatedAt = iso();
  writeTask(task, dir);
  return 0;
}

export function cmdEnd({ id, threadId, state, opts, dir = progressDir() }) {
  const task = existing(threadId, id, dir);
  finishTask(task, state, state === "failed" ? opts.message || null : null);
  writeTask(task, dir);
  return 0;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** Tails a log the way run reads output, until the task ends or the --pid process is gone. */
export async function cmdFollow({ id, threadId, opts, dir = progressDir(), pollMs = 400 }) {
  const log = opts.log;
  if (!log) throw new Error("follow needs --log FILE");
  const steps = parseSteps(opts.steps);
  const pid = parsePid(opts.pid);
  let task = readTask(threadId, id, dir);
  if (!task || task.state !== "running") task = newTask({ id, threadId, title: opts.title || basename(log), steps, pid: pid ?? process.pid });
  else {
    task.pid = pid ?? task.pid ?? process.pid;
    // A separately started task may not yet know the steps in the log.
    if (steps && (task.steps?.length !== steps.length || steps.some((s, i) => task.steps[i].name !== s.name))) {
      task.steps = newTask({ id, threadId, steps }).steps;
      task.step = 0;
      task.percent = null;
    }
  }
  writeTask(task, dir);
  const writer = createWriter(task, dir);
  let ended = null;
  const reader = createOutputReader({
    steps,
    onMarker: (kind, value) => applyMarker(task, writer, kind, value, (k, v) => {
      ended = { state: k === "done" ? "done" : "failed", message: v || null };
    }),
    onPatternStep: (i) => {
      if (moveToStep(task, i + 1)) {
        writer.resetPercent();
        writer.flush();
      }
    },
    onBar: (v) => writer.percent(v),
  });
  let feed = reader.stream();
  let previous = null;
  let offset = 0;
  let beat = Date.now();
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    let fd;
    try {
      fd = openSync(log, constants.O_RDONLY | constants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error("--log must be a regular file");
      if (previous && (st.dev !== previous.dev || st.ino !== previous.ino || st.size < offset)) {
        offset = 0;
        feed = reader.stream();
        reader.resetBar();
      }
      previous = st;
      while (offset < st.size && !ended) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, st.size - offset), offset);
        if (n <= 0) break;
        offset += n;
        feed(buf.subarray(0, n));
      }
    } catch (e) {
      // It is normal for the producer to create the file later or rotate it.
      if (e.code !== "ENOENT") {
        writer.stop();
        throw e;
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    if (!writer.current()) {
      writer.stop();
      return 0;
    }
    const gone = task.pid !== process.pid && !alive(task.pid);
    if (gone) feed("\n"); // flush an unterminated last marker
    if (ended) {
      writer.stop();
      finishTask(task, ended.state, ended.message);
      writeTask(task, dir);
      return 0;
    }
    if (gone) {
      writer.stop();
      writer.flush();
      return 0; // the work is gone: t3+ shows it stopped without finishing unless someone ends it
    }
    if (Date.now() - beat > HEARTBEAT_MS) {
      beat = Date.now();
      writer.flush();
    }
    await sleep(pollMs);
  }
}

/** Runs a probe on a timer and reads its last line: percent N, step NAME, detail TEXT, done, fail REASON. */
export async function cmdWatch({ id, threadId, opts, command, dir = progressDir(), once = false }) {
  if (!command.length) throw new Error("watch needs a probe command after --");
  const every = Math.min(86400, Math.max(5, Number(opts.every) || 60));
  const steps = parseSteps(opts.steps);
  const task = newTask({ id, threadId, title: opts.title || id, steps, pid: process.pid, staleAfterSec: every * 3 });
  writeTask(task, dir);
  const writer = createWriter(task, dir);
  for (;;) {
    if (!writer.current()) return 0;
    const r = spawnSync(command[0], command.slice(1), { encoding: "utf8", timeout: Math.max(every, 30) * 1000, maxBuffer: 1024 * 1024 });
    if (!writer.current()) return 0;
    if (r.status === 0) {
      const last = stripAnsi(r.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) || "";
      const m = last.replace(/^::t3p\s+/, "").match(/^(percent|step|detail|done|fail)\b\s*(.*)$/i);
      let end = null;
      const valid = m && applyMarker(task, writer, m[1].toLowerCase(), m[2].trim(), (k, v) => (end = { state: k === "done" ? "done" : "failed", message: v || null }));
      writer.stop();
      if (end) {
        finishTask(task, end.state, end.message);
        writeTask(task, dir);
        return 0;
      }
      // Unrecognized output is not evidence that the work is still alive.
      if (valid) writer.flush();
    }
    // A failed probe is not news: after three intervals without one, t3+ shows the task as quiet.
    if (once) return 0;
    await sleep(every * 1000);
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`t3p: ${e.message}\n`);
    return 2;
  }
  const { pos, opts, command } = parsed;
  const [verb, id, which] = pos;
  if (!verb || verb === "help" || opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return verb || opts.help ? 0 : 2;
  }
  if (!["run", "start", "step", "set", "done", "fail", "follow", "watch"].includes(verb)) {
    process.stderr.write(`t3p: unknown command "${verb}"\n\n${USAGE}\n`);
    return 2;
  }
  if (!id || !ID.test(id)) {
    process.stderr.write(`t3p: ${verb} needs an id (letters, digits, . _ -; up to 64)\n`);
    return 2;
  }
  const threadId = (opts.thread || env.T3CODE_THREAD_ID || "").trim() || null;
  try {
    if (verb === "run") return await cmdRun({ id, threadId, opts, command });
    // Outside a T3 thread there is nowhere to show anything: quietly nothing.
    if (!threadId) return 0;
    if (verb === "start") return cmdStart({ id, threadId, opts });
    if (verb === "step") return cmdStep({ id, threadId, which, opts });
    if (verb === "set") return cmdSet({ id, threadId, opts });
    if (verb === "done") return cmdEnd({ id, threadId, state: "done", opts });
    if (verb === "fail") return cmdEnd({ id, threadId, state: "failed", opts });
    if (verb === "follow") return await cmdFollow({ id, threadId, opts });
    if (verb === "watch") return await cmdWatch({ id, threadId, opts, command });
  } catch (e) {
    process.stderr.write(`t3p: ${e.message}\n`);
    return 1;
  }
  return 0;
}

// Run as a program (not imported by the MCP server or the tests).
const invoked = (() => {
  try {
    return process.argv[1] ? pathToFileURL(realpathSync(resolve(process.argv[1]))).href : "";
  } catch {
    return "";
  }
})();
if (invoked && invoked === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href) {
  main().then((code) => { process.exitCode = code; });
}
