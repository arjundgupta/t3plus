import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { call } from "./rpc.mjs";

const run = promisify(execFile);
const jobFields = [
  "id",
  "attempt",
  "checkpoint",
  "relative",
  "rev",
  "thread",
  "mid",
  "run",
  "followUps",
  "ac",
];
const launchFields = [...jobFields, "argv", "text", "title"];
const firstRetryMs = 6000;
const longestRetryMs = 300000;
const busyCheckMs = 15000;
const idleCheckMs = 60000;
const sshOptions = [
  "BatchMode=yes",
  "ConnectTimeout=10",
  "ControlMaster=no",
  "ControlPath=none",
  "ServerAliveInterval=15",
].flatMap((option) => ["-o", option]);
const worker = (mode) => ".t3plus/inject/queue/t3q --worker " + mode;

export async function pair(host, ownId) {
  if (!/^\w[\w.@:%-]*$/.test(host)) throw Error("Name the other Mac as you would for ssh");
  let found;
  try {
    const { stdout } = await run("ssh", [...sshOptions, host, worker("--describe")], { timeout: 30000 });
    found = JSON.parse(stdout.trim().split("\n").at(-1));
  } catch {
    throw Error(`No t3+ found on ${host}. Set up t3+ there, and SSH to it that needs no password.`);
  }
  const { id, name, socket } = found;
  if (![id, name, socket].every((value) => typeof value === "string" && value)) throw Error("Update t3+ on " + host);
  if (id === ownId) throw Error(host + " is this Mac");
  const command = ["ssh", ...sshOptions, "-o", "ExitOnForwardFailure=yes", "-L", "{socket}:" + socket, host, worker("--attached")];
  return { id, name, host, command };
}

export async function descriptor(j) {
  const root = j.cwd || j.workspace;
  if (!root?.startsWith(process.env.HOME + "/")) return {};
  const relative = root.slice(process.env.HOME.length + 1);
  try {
    const { stdout } = await run("/usr/bin/git", ["-C", root, "rev-parse", "HEAD"], { timeout: 2000 });
    return { relative, rev: stdout.trim() };
  } catch {
    return { relative };
  }
}

function readConfig(dir) {
  try {
    const { id, name, host, command } = JSON.parse(readFileSync(dir + "/peer.json", "utf8"));
    if (typeof id === "string" && Array.isArray(command) && command.length)
      return { id, name: name || "Remote Mac", host, command };
  } catch {}
  return null;
}

export function connectPeer(dir, enabled, onChange = () => {}) {
  const file = dir + "/peer.sock";
  let config = enabled ? readConfig(dir) : null;
  const unavailable = (why) => ({ online: false, reason: (config?.name ?? "Remote Mac") + " " + why });
  let child;
  let busy = false;
  let nextCheck = 0;
  let retryMs = firstRetryMs;
  let health = unavailable("not connected");
  function request(op, j, files) {
    const fields = op === "start" || op === "thread" ? launchFields : jobFields;
    const job = j && Object.fromEntries(fields.map((k) => [k, j[k]]));
    return call(file, { op, j: job, env: config?.id, files }, op === "health" ? 5000 : 20000);
  }
  function launch() {
    if (child) return;
    if (existsSync(file)) unlinkSync(file);
    const [program, ...args] = config.command.map((part) => part.replace("{socket}", file));
    const started = spawn(program, args, { stdio: ["pipe", "ignore", "ignore"] });
    child = started;
    started.stdin.on("error", () => {});
    started.on("error", () => {});
    started.on("close", () => {
      if (child === started) child = null;
    });
  }
  async function refresh(working) {
    if (!config || busy || Date.now() < nextCheck) return;
    busy = true;
    const wasOnline = health.online;
    try {
      launch();
      const info = await request("health");
      if (info.env !== config.id) throw Error("Unexpected remote environment");
      health = info;
      retryMs = firstRetryMs;
      nextCheck = Date.now() + (working ? busyCheckMs : idleCheckMs);
    } catch {
      if (child && existsSync(file)) child.kill();
      health = unavailable("offline");
      nextCheck = Date.now() + retryMs;
      retryMs = Math.min(retryMs * 2, longestRetryMs);
    } finally {
      busy = false;
      if (health.online || wasOnline) onChange();
    }
  }
  return {
    get config() {
      return config;
    },
    use(next) {
      const path = dir + "/peer.json";
      if (next) writeFileSync(path, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
      else rmSync(path, { force: true });
      child?.kill();
      child = null;
      config = next;
      health = unavailable("not connected");
      nextCheck = 0;
      retryMs = firstRetryMs;
    },
    request,
    refresh,
    retryNow() {
      nextCheck = 0;
      retryMs = firstRetryMs;
    },
    get health() {
      return health;
    },
    close() {
      child?.kill();
    },
  };
}
