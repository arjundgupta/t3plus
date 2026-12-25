const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const { isBuiltin } = require("node:module");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { promisify } = require("node:util");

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
    return JSON.parse(fs.readFileSync(file, "utf8"));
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
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config, null, 2) + "\n");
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
  await run("/usr/bin/xcrun", ["swiftc", "-O", powerSource, "-o", built + ".new"]);
  fs.renameSync(built + ".new", built);
}

function publish(state) {
  if (state.jobs) current = state;
  for (const listener of listeners) listener(state);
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
      publish(JSON.parse(line));
    } catch {}
  });
  started.once("close", () => {
    if (child !== started) return;
    child = null;
    publish({ warning: "Reconnecting to the scheduler…" });
    restart = setTimeout(start, 5000, home, config);
    restart.unref();
  });
}

function stop() {
  clearTimeout(restart);
  const running = child;
  child = null;
  current = null;
  return new Promise((resolve) => {
    if (!running) return resolve();
    running.once("close", resolve);
    running.stdin.end();
  });
}

async function ensureRunning(home, config) {
  if (!isBuiltin("node:sqlite")) throw Error("The job queue needs Node 22.13 or newer.");
  await buildPowerMonitor(home);
  if (child && sourceTime() <= startedFrom) return;
  await stop();
  start(home, config);
}

function allowed(m) {
  if (!m || typeof m !== "object") return false;
  switch (m.type) {
    case "pause":
      return true;
    case "limit":
      return Number.isInteger(m.value) && m.value >= 1 && m.value <= 8;
    case "watch":
      return typeof m.thread === "string" && typeof m.ac === "boolean";
    case "new":
      return (
        typeof m.project === "string" && typeof m.text === "string" && !!m.text.trim() && typeof m.ac === "boolean"
      );
    case "settings":
      return !!m.settings && typeof m.settings === "object";
    case "remote":
      return typeof m.host === "string";
    case "configure":
    case "cancel":
    case "remove":
    case "toggle":
    case "first":
    case "retry":
      return typeof m.id === "string";
    default:
      return false;
  }
}

function attach(home, pages, config) {
  if (!supported) return null;
  const tell = (message) => {
    for (const page of pages()) page.send(message);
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
  inTurn(() => (enabled(home) ? ensureRunning(home, config) : stop())).then(() => problem && announce());
  return {
    status,
    dispose: () => listeners.delete(broadcast),
    async turn(on) {
      switching = true;
      problem = "";
      announce();
      await inTurn(async () => {
        if (on) await ensureRunning(home, config);
        remember(home, on);
        if (!on) await stop();
      });
      switching = false;
      announce(panel(home));
    },
    receive(page, m) {
      if (m?.type === "snapshot" && current) page.send({ kind: "jobQueue", state: current });
      else if (allowed(m) && child?.stdin.writable) child.stdin.write(JSON.stringify(m) + "\n");
    },
  };
}

module.exports = { allowed, attach, panel, stop };
