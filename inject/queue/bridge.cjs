const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");

const engine = path.join(__dirname, "engine.mjs");
const listeners = new Set();
let child = null;
let current = null;
let startedFrom = 0;
let restart = null;

function enabled(home) {
  if (process.platform !== "darwin" || process.versions.electron) return false;
  try {
    return JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")).jobQueue === true;
  } catch {
    return false;
  }
}

function panel(home) {
  if (!enabled(home)) return "";
  const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
  return "\n;" + read("panel.js").replace("__PANEL__", () => JSON.stringify(read("panel.html")));
}

function sourceTime() {
  return Math.max(...fs.readdirSync(__dirname).map((file) => fs.statSync(path.join(__dirname, file)).mtimeMs));
}

function publish(state) {
  if (state.jobs) current = state;
  for (const listener of listeners) listener(state);
}

function start() {
  clearTimeout(restart);
  startedFrom = sourceTime();
  const started = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", engine, "--desktop"], {
    stdio: ["pipe", "pipe", "inherit"],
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
    restart = setTimeout(start, 5000);
    restart.unref();
  });
}

function stop() {
  clearTimeout(restart);
  const running = child;
  child = null;
  return new Promise((resolve) => {
    if (!running) return resolve();
    running.once("close", resolve);
    running.stdin.end();
  });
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

function attach(home, pages) {
  if (!enabled(home)) {
    stop();
    return null;
  }
  const broadcast = (state) => {
    for (const page of pages()) page.send({ kind: "jobQueue", state });
  };
  listeners.add(broadcast);
  if (!child) start();
  else if (sourceTime() > startedFrom) stop().then(() => child || start());
  return {
    dispose: () => listeners.delete(broadcast),
    receive(page, m) {
      if (m?.type === "snapshot" && current) page.send({ kind: "jobQueue", state: current });
      else if (allowed(m) && child?.stdin.writable) child.stdin.write(JSON.stringify(m) + "\n");
    },
  };
}

module.exports = { allowed, attach, enabled, panel, stop };
