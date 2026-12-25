// t3+ progress strip, loader side (inside T3 Code's main process, with the other
// feeds). Reporters (progress.mjs: `t3p run`, `t3p watch`, ...) write one small
// JSON file per task into ~/.t3plus/progress; this watches the folder, checks the
// files, works out which tasks went stale, resolves each task's root thread (so a
// child thread's work also shows where the user is), and hands the page one text:
// window.__t3plusFeeds.progress. It never looks inside a process: only file
// contents, and whether a recorded pid still exists (signal 0 sends nothing).
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const VERSION = 1;
const NAME = /^([0-9a-f]{8})-([A-Za-z0-9._-]{1,64})\.json$/;
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_FILES = 32;
const MAX_BYTES = 16 * 1024;
const DAY_MS = 24 * 3600 * 1000;
const QUIET_MS = 10 * 60 * 1000; // no pid: quiet after 10 minutes
const QUIET_LIVE_MS = 30 * 60 * 1000; // a live pid: at least 30 minutes
const LIVENESS_MS = 15 * 1000;
const DEBOUNCE_MS = 100;

// Drop control characters before JSON encoding, where one could take six
// characters and a full set of reports could exceed the page's feed limit.
const str = (v, max) => (typeof v === "string" ? v.slice(0, max).replace(/[\u0000-\u001f\u007f]/g, " ") : null);
const iso = (v) => {
  if (typeof v !== "string" || v.length > 40) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** A task file's contents, checked: the fields the page reads, or null. Text is clamped again by the page. */
function checkTask(raw, fileKey) {
  if (!raw || typeof raw !== "object" || raw.v !== VERSION) return null;
  if (typeof raw.id !== "string" || !ID.test(raw.id)) return null;
  const threadId = typeof raw.threadId === "string" && raw.threadId && raw.threadId.length <= 300 && !/[\s\u0000-\u001f]/.test(raw.threadId) ? raw.threadId : null;
  if (!threadId || !["running", "done", "failed"].includes(raw.state)) return null;
  const startedAt = iso(raw.startedAt);
  if (!startedAt || typeof raw.title !== "string" || !raw.title.trim()) return null;
  if (fileKey !== taskKey(threadId, raw.id)) return null; // a file renamed by hand, or copied to another thread
  const steps = Array.isArray(raw.steps)
    ? raw.steps.slice(0, 12).filter((s) => s && typeof s === "object" && typeof s.name === "string").map((s) => ({
      name: str(s.name, 80),
      expectSec: num(s.expectSec) !== null && s.expectSec > 0 ? s.expectSec : null,
      startedAt: iso(s.startedAt),
      endedAt: iso(s.endedAt),
    }))
    : [];
  const pct = num(raw.percent);
  return {
    id: raw.id,
    threadId,
    title: str(raw.title, 120),
    state: raw.state,
    steps: steps.length ? steps : null,
    step: steps.length ? Math.max(0, Math.min(steps.length - 1, Math.floor(num(raw.step) ?? 0))) : null,
    percent: pct === null ? null : Math.max(0, Math.min(100, pct)),
    detail: str(raw.detail, 120),
    message: str(raw.message, 320),
    pid: Number.isInteger(raw.pid) && raw.pid > 1 ? raw.pid : null,
    staleAfterSec: num(raw.staleAfterSec) !== null && raw.staleAfterSec > 0 ? raw.staleAfterSec : null,
    startedAt,
    updatedAt: iso(raw.updatedAt) || startedAt,
    endedAt: iso(raw.endedAt),
  };
}

/** "<first 8 hex of sha1(threadId)>-<id>": the file name without .json, the task's key. */
function taskKey(threadId, id) {
  return `${crypto.createHash("sha1").update(String(threadId)).digest("hex").slice(0, 8)}-${id}`;
}

/** Whether a process exists (signal 0 sends nothing; EPERM means it exists but is not ours). */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === "EPERM");
  }
}

/**
 * Stale is worked out here, never written by a reporter:
 *   gone   running, a pid was given, and that process no longer exists
 *   quiet  running, and nothing was heard for longer than the quiet limit:
 *          staleAfterSec when given; else 10 min with no pid, and with a live pid
 *          the larger of 30 min and three times the running step's estimate
 */
function staleOf(task, now, alive = pidAlive) {
  if (task.state !== "running") return null;
  const live = task.pid !== null && alive(task.pid);
  if (task.pid !== null && !live) return "gone";
  const step = task.steps && task.steps[task.step];
  const limit = task.staleAfterSec !== null ? task.staleAfterSec * 1000 : live ? Math.max(QUIET_LIVE_MS, 3 * ((step && step.expectSec) || 0) * 1000) : QUIET_MS;
  return now - Date.parse(task.updatedAt) > limit ? "quiet" : null;
}

/** Ended over a day ago, or running and not updated for a day: the file goes. */
function expired(task, now) {
  const at = Date.parse(task.state === "running" ? task.updatedAt : task.endedAt || task.updatedAt);
  return now - at > DAY_MS;
}

// A page can only dismiss the exact report it saw. A reporter replaces
// its file atomically, often reusing an id on the very next run.
function sameFile(a, b) {
  return b.isFile() && a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeMs === b.mtimeMs;
}
function readReport(file, st, key) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (!sameFile(st, fs.fstatSync(fd))) return null;
    const data = Buffer.alloc(st.size + 1);
    if (fs.readSync(fd, data) !== st.size) return null;
    return checkTask(JSON.parse(data.toString("utf8", 0, st.size)), key);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function removeReport(file, st) {
  try {
    if (!sameFile(st, fs.lstatSync(file))) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {{
 *   home: string,                              ~/.t3plus
 *   log?: (...a: unknown[]) => void,
 *   roots?: (threadIds: string[]) => Promise<Record<string, string>>,  root thread ids (the feeds worker, read-only on T3's database)
 *   onChange?: (text: string) => void,         a new text for the page
 *   inUse?: () => boolean,                     a T3 window is shown (the liveness timer runs only then)
 *   now?: () => number, alive?: (pid: number) => boolean,
 * }} o
 */
function createProgress({ home, log = () => {}, roots = null, onChange = () => {}, inUse = () => true, now = () => Date.now(), alive = pidAlive }) {
  const dir = path.join(home, "progress");
  const rootOf = new Map(); // threadId -> root thread id (or itself), asked once per thread
  const asking = new Set();
  const retryAt = new Map();
  let listed = new Map(); // validated reports from the last scan
  // No time in it: the same tasks are the same text (a page is handed only a change).
  let text = JSON.stringify({ version: VERSION, tasks: [] });
  let body = "[]"; // the tasks part of text, to tell a change
  let watcher = null;
  let retryWatch = null;
  let retryMs = 1000;
  let debounce = null;
  let liveness = null;
  let disposed = false;
  let anyRunning = false;

  function scan() {
    let names = [];
    try {
      if (fs.lstatSync(dir).isDirectory()) names = fs.readdirSync(dir).filter((n) => NAME.test(n));
    } catch {
      names = [];
    }
    const t = now();
    const found = [];
    const stats = [];
    for (const name of names) {
      try {
        const st = fs.lstatSync(path.join(dir, name));
        if (st.isFile() && st.size <= MAX_BYTES) stats.push({ name, st });
      } catch {}
    }
    // The newest first: with more than the cap, the oldest are the ones left out.
    stats.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
    const keys = new Map();
    for (const { name, st } of stats.slice(0, MAX_FILES * 2)) {
      if (found.length === MAX_FILES) break;
      const key = name.slice(0, -5);
      const file = path.join(dir, name);
      const task = readReport(file, st, key);
      if (!task) continue;
      if (expired(task, t)) {
        removeReport(file, st);
        continue;
      }
      keys.set(key, { st, task });
      found.push({ key, task });
    }
    listed = keys;
    return found;
  }

  function askRoots(ids) {
    for (const id of rootOf.keys()) if (!ids.includes(id)) rootOf.delete(id);
    for (const [id, when] of retryAt) if (!ids.includes(id) || when <= now()) retryAt.delete(id);
    const unknown = ids.filter((id) => !rootOf.has(id) && !asking.has(id) && !retryAt.has(id));
    if (!unknown.length || !roots) return;
    for (const id of unknown) asking.add(id);
    Promise.resolve()
      .then(() => roots(unknown))
      .then((map) => {
        for (const id of unknown) rootOf.set(id, (map && typeof map[id] === "string" && map[id]) || id);
      })
      .catch((e) => {
        // Not resolvable now (the worker is busy or stopped): the task shows in its own thread.
        for (const id of unknown) retryAt.set(id, now() + LIVENESS_MS);
        log("progress roots failed:", String(e && e.message).slice(0, 120));
      })
      .finally(() => {
        for (const id of unknown) asking.delete(id);
        if (!disposed) refresh();
      });
  }

  function build() {
    const t = now();
    const found = scan();
    askRoots([...new Set(found.map((f) => f.task.threadId))]);
    anyRunning = found.some((f) => f.task.state === "running") || retryAt.size > 0;
    const tasks = found.map(({ key, task }) => {
      const root = rootOf.get(task.threadId);
      const showIn = root && root !== task.threadId ? [task.threadId, root] : [task.threadId];
      const stale = staleOf(task, t, alive);
      return {
        key,
        showIn,
        title: task.title,
        state: task.state,
        stale,
        steps: task.steps,
        step: task.step,
        percent: task.percent,
        detail: task.detail,
        message: task.message,
        startedAt: task.startedAt,
        updatedAt: task.updatedAt,
        endedAt: task.endedAt,
      };
    });
    tasks.sort((a, b) => (a.key < b.key ? -1 : 1));
    return { tasks };
  }

  /** Reads the folder again; hands the page a new text only when something changed. */
  function refresh() {
    if (disposed) return text;
    const { tasks } = build();
    const next = JSON.stringify(tasks);
    if (next !== body) {
      body = next;
      text = JSON.stringify({ version: VERSION, tasks });
      try { onChange(text); } catch {}
    }
    armLiveness();
    return text;
  }

  // Recheck running tasks and failed root lookups only while a T3 window is in use.
  function armLiveness() {
    if (liveness && !anyRunning) {
      clearInterval(liveness);
      liveness = null;
    }
    if (liveness || disposed || !anyRunning) return;
    liveness = setInterval(() => {
      if (inUse()) refresh();
    }, LIVENESS_MS);
    if (liveness.unref) liveness.unref();
  }

  function onEvent() {
    // Coalesce bursts without starving the strip when a command writes nonstop.
    if (disposed || debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      refresh();
    }, DEBOUNCE_MS);
    if (debounce.unref) debounce.unref();
  }

  // With no running tasks there is no liveness timer to pick up a report
  // after a watch failure. Retry the watch itself and scan once it is back.
  function watchFailed(error) {
    if (disposed || retryWatch) return;
    if (retryMs === 1000) log("progress watch failed:", error.message);
    retryWatch = setTimeout(() => {
      retryWatch = null;
      start();
    }, retryMs);
    retryWatch.unref?.();
    retryMs = Math.min(retryMs * 2, 60000);
  }

  function start() {
    if (disposed || watcher || retryWatch) return text;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(dir).isDirectory()) return text;
      const active = fs.watch(dir, { persistent: false }, onEvent);
      watcher = active;
      active.on("error", (error) => {
        if (watcher !== active) return;
        watcher = null;
        try { active.close(); } catch {}
        watchFailed(error);
      });
      retryMs = 1000;
    } catch (error) {
      watchFailed(error);
    }
    return refresh();
  }

  return {
    dir,
    /** Starts watching the folder (made if missing) and reads it once. */
    start,
    /** The text for the page as of the last read. */
    text: () => text,
    /** No tasks as of the last read. */
    empty: () => body === "[]",
    refresh,
    /**
     * The page dismissed a task (the x), or a finished one held its 4 seconds:
     * its file goes. Only a key the last read listed, and only inside the folder.
     */
    dismiss(key, updatedAt) {
      if (disposed || !listed.has(key)) return false;
      const { st, task } = listed.get(key);
      if (updatedAt !== Date.parse(task.updatedAt)) return false;
      if (task.state === "running" && !staleOf(task, now(), alive)) return false;
      try {
        if (!fs.lstatSync(dir).isDirectory() || !removeReport(path.join(dir, `${key}.json`), st)) return false;
      } catch {
        return false;
      }
      listed.delete(key);
      onEvent();
      return true;
    },
    dispose() {
      disposed = true;
      if (watcher) { try { watcher.close(); } catch {} }
      if (retryWatch) clearTimeout(retryWatch);
      retryWatch = null;
      if (debounce) clearTimeout(debounce);
      if (liveness) clearInterval(liveness);
      watcher = null;
      debounce = null;
      liveness = null;
    },
  };
}

module.exports = { createProgress, checkTask, staleOf, taskKey, pidAlive, expired };
