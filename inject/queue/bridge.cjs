const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const { isBuiltin } = require("node:module");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { promisify } = require("node:util");
const { randomUUID } = require("node:crypto");

const run = promisify(execFile);
const supported = process.platform === "darwin" && process.type === undefined;
const engine = path.join(__dirname, "engine.mjs");
const powerSource = path.join(__dirname, "Power.swift");
const listeners = new Set();
let child = null;
let current = null;
let startedFrom = 0;
let restart = null;
let switching = false;
let problem = "";
let turns = Promise.resolve();

function readConfig(home) {
  const file = path.join(home, "config.json");
  if (!fs.existsSync(file)) return {};
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
    return value;
  } catch {
    throw Error("config.json in ~/.t3plus is not valid JSON. Fix it, then try again.");
  }
}

function enabled(home) {
  try {
    return supported && readConfig(home).jobQueue === true;
  } catch {
    return false;
  }
}

function remember(home, on) {
  const { jobQueue, ...rest } = readConfig(home);
  if ((jobQueue === true) === on) return;
  const config = on ? { ...rest, jobQueue: true } : rest;
  const file = path.join(home, "config.json");
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function panel(home) {
  if (!enabled(home)) return "";
  const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
  return "\n;" + read("panel.js").replace("__PANEL__", () => JSON.stringify(read("panel.html")));
}

const modified = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
const sourceTime = () => Math.max(...fs.readdirSync(__dirname).map((file) => modified(path.join(__dirname, file))));
const powerMonitor = (home) => path.join(home, "dist/queue-power");

async function buildPowerMonitor(home) {
  const built = powerMonitor(home);
  if (modified(built) > modified(powerSource)) return;
  try {
    await run("/usr/bin/xcrun", ["--find", "swiftc"]);
  } catch {
    throw Error("Apple's command line tools are needed. Run xcode-select --install in Terminal, then turn this on again.");
  }
  const tmp = built + "." + randomUUID();
  try {
    await run("/usr/bin/xcrun", ["swiftc", "-O", powerSource, "-o", tmp], { timeout: 120000 });
    fs.renameSync(tmp, built);
  } catch {
    throw Error("Could not build the power monitor. Check your Xcode command line tools.");
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function publish(state) {
  if (state.jobs) current = state;
  for (const listener of listeners) listener(state);
}

// A successful spawn alone tells us nothing about the power helper, CLI
// socket or database. Wait for the engine to confirm all three.
function expect(proc, type, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(null), timeout);
    function done(message) {
      clearTimeout(timer);
      proc.off(type, done);
      proc.off("close", closed);
      if (message) resolve(message);
      else reject(Error("The scheduler did not respond. Check that T3 is running and try again."));
    }
    const closed = () => done(null);
    proc.once(type, done);
    proc.once("close", closed);
  });
}

function start(home, config) {
  clearTimeout(restart);
  startedFrom = sourceTime();
  const started = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", engine, "--desktop"], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, T3CODE_HOME: config.t3Home, T3_CLI: config.t3Cli, T3_QUEUE_POWER: powerMonitor(home) },
  });
  child = started;
  started.stdin.on("error", () => {});
  started.on("error", () => publish({ warning: "Cannot start the job scheduler" }));
  createInterface({ input: started.stdout }).on("line", (line) => {
    try {
      if (child !== started) return;
      const state = JSON.parse(line);
      if (state.type === "ready" || state.type === "readyToStop") started.emit(state.type, state);
      else publish(state);
    } catch {}
  });
  started.once("close", () => {
    if (child !== started) return;
    child = null;
    current = null;
    reconnect(home, config);
  });
  return expect(started, "ready");
}

function reconnect(home, config) {
  clearTimeout(restart);
  if (!enabled(home)) return;
  publish({ warning: "Reconnecting to the scheduler…" });
  restart = setTimeout(() => {
    if (!child && !switching && enabled(home)) {
      turns = turns.then(() => ensureRunning(home, config)).catch(() => reconnect(home, config));
    }
  }, 5000);
  restart.unref();
}

function stop() {
  clearTimeout(restart);
  const running = child;
  child = null;
  current = null;
  return new Promise((resolve) => {
    if (!running) return resolve();
    const timer = setTimeout(() => running.kill(), 5000);
    running.once("close", () => { clearTimeout(timer); resolve(); });
    running.stdin.end();
  });
}

async function ensureRunning(home, config) {
  if (!isBuiltin("node:sqlite")) throw Error("The job queue needs Node 22.13 or newer.");
  await buildPowerMonitor(home);
  if (child && sourceTime() <= startedFrom) return;
  await stop();
  try {
    await start(home, config);
  } catch (error) {
    await stop();
    throw error;
  }
}

const identifier = (value) => typeof value === "string" && value.length > 0 && value.length <= 300 && !/[\s\0]/.test(value);
const record = (value) => value && typeof value === "object" && !Array.isArray(value);
function allowed(m) {
  if (!record(m) || ["argv", "cwd", "env", "sync", "jobs", "pid"].some((field) => Object.hasOwn(m, field))) return false;
  switch (m.type) {
    case "pause":
      return true;
    case "limit":
      return Number.isInteger(m.value) && m.value >= 1 && m.value <= 8;
    case "watch":
      return identifier(m.thread) && typeof m.ac === "boolean";
    case "new":
      return (
        identifier(m.project) && typeof m.text === "string" && m.text.length <= 16000 && !!m.text.trim() &&
        typeof m.ac === "boolean" && (m.requestId == null || identifier(m.requestId)) && (!m.options || !!record(m.options))
      );
    case "settings":
      return !!record(m.settings);
    case "remote":
      return typeof m.host === "string" && m.host.length <= 255 && (!m.host || /^\w[\w.@:%-]*$/.test(m.host));
    case "configure":
      return identifier(m.id) && !!record(m.options);
    case "cancel":
    case "remove":
    case "toggle":
    case "first":
    case "retry":
      return identifier(m.id);
    default:
      return false;
  }
}

function attach(home, pages, config) {
  if (!supported) return null;
  function send(page, message) {
    try { Promise.resolve(page.send(message)).catch(() => {}); } catch {}
  }
  const tell = (message) => {
    for (const page of pages()) send(page, message);
  };
  const broadcast = (state) => tell({ kind: "jobQueue", state });
  const status = () => ({ on: enabled(home), switching, problem });
  const inTurn = (task) => {
    turns = turns.then(task).catch((error) => {
      problem = error.message.trim().slice(0, 300);
    });
    return turns;
  };
  const announce = (code) => tell({ kind: "jobQueueSwitch", status: status(), panel: code });
  listeners.add(broadcast);
  if (enabled(home)) inTurn(() => ensureRunning(home, config)).then(() => {
    if (problem) announce();
    if (!child) reconnect(home, config);
  });
  return {
    status,
    dispose: () => listeners.delete(broadcast),
    async turn(on) {
      if (switching || typeof on !== "boolean") return;
      switching = true;
      problem = "";
      announce();
      await inTurn(async () => {
        if (on) {
          readConfig(home);
          await ensureRunning(home, config);
          try { remember(home, true); } catch (error) {
            await stop();
            throw error;
          }
        } else {
          const proc = child;
          try {
            if (proc) {
              const reply = expect(proc, "readyToStop");
              proc.stdin.write('{"type":"prepareStop"}\n');
              if (!(await reply).safe) throw Error("Finish or cancel active jobs before turning the queue off.");
            }
            remember(home, false);
          } catch (error) {
            if (proc?.stdin.writable) proc.stdin.write('{"type":"resumeQueue"}\n');
            throw error;
          }
          await stop();
        }
      });
      switching = false;
      announce(!problem && on ? panel(home) : undefined);
    },
    receive(page, m) {
      if (m?.type === "snapshot") {
        if (current) send(page, { kind: "jobQueue", state: current });
        return;
      }
      if (!switching && allowed(m) && child?.stdin.writable && child.stdin.writableLength < 256 * 1024) {
        child.stdin.write(JSON.stringify(m) + "\n");
      } else {
        send(page, { kind: "jobQueue", state: { requestId: m?.requestId, accepted: false, warning: "Queue unavailable or invalid request. Check your settings and try again." } });
      }
    },
  };
}

module.exports = { allowed, attach, panel, stop };
