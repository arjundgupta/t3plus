import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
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
  "ForwardAgent=no",
  "ForwardX11=no",
  "PermitLocalCommand=no",
  "ConnectTimeout=10",
  "ControlMaster=no",
  "ControlPath=none",
  "ServerAliveInterval=15",
].flatMap((option) => ["-o", option]);
const worker = (mode) => ".t3plus/inject/queue/t3q --worker " + mode;
const validHost = (s) => typeof s === "string" && s.length <= 255 && /^\w[\w.@:%-]*$/.test(s);
function peerConfig({ id, name, host, socket }) {
  if (!validHost(host) || typeof id !== "string" || !id || id.length > 300 ||
      typeof name !== "string" || !name || typeof socket !== "string" ||
      !socket.startsWith("/") || !socket.endsWith("/queue-peer/worker.sock") ||
      /[:\x00-\x1f]/.test(socket)) throw Error("Invalid t3+ peer details");
  return { id, name: name.slice(0, 128), host, socket };
}

export async function pair(host, ownId) {
  if (!validHost(host)) throw Error("Name the other Mac as you would for ssh");
  let found;
  try {
    const { stdout } = await run("/usr/bin/ssh", [...sshOptions, host, worker("--describe")], { timeout: 30000 });
    found = JSON.parse(stdout.trim().split("\n").at(-1));
  } catch {
    throw Error(`No t3+ found on ${host}. Set up t3+ there, and SSH to it that needs no password.`);
  }
  const { id, name, socket } = found;
  if (![id, name, socket].every((value) => typeof value === "string" && value)) throw Error("Update t3+ on " + host);
  if (id === ownId) throw Error(host + " is this Mac");
  return peerConfig({ id, name, host, socket });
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
    return peerConfig(JSON.parse(readFileSync(dir + "/peer.json", "utf8")));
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
  function backoff(reason) {
    health = unavailable(reason);
    nextCheck = Date.now() + retryMs;
    retryMs = Math.min(retryMs * 2, longestRetryMs);
  }
  function request(op, j, files) {
    if (j?.remoteEnv && j.remoteEnv !== config?.id)
      return Promise.reject(Error("Reconnect the original Mac to manage this job"));
    if (!config || (op !== "health" && !health.online)) return Promise.reject(Error("Second Mac not connected"));
    const fields = op === "start" || op === "thread" ? launchFields : jobFields;
    const job = j && Object.fromEntries(fields.map((k) => [k, j[k]]));
    return call(file, { op, j: job, env: config?.id, files }, op === "health" ? 5000 : 20000);
  }
  function launch() {
    if (child) return;
    const previous = lstatSync(file, { throwIfNoEntry: false });
    if (previous) {
      if (!previous.isSocket()) throw Error("Forwarding socket path is occupied");
      unlinkSync(file);
    }
    const args = [...sshOptions, "-o", "ExitOnForwardFailure=yes", "-L",
      file + ":" + config.socket, config.host, worker("--attached")];
    const started = spawn("/usr/bin/ssh", args, { stdio: ["pipe", "ignore", "ignore"] });
    child = started;
    started.stdin.on("error", () => {});
    started.on("error", () => {});
    started.on("close", () => {
      if (child === started) {
        child = null;
        backoff("disconnected");
        onChange();
      }
    });
  }
  async function refresh(working) {
    if (!config || busy || Date.now() < nextCheck) return;
    busy = true;
    const target = config;
    const wasOnline = health.online;
    try {
      launch();
      // The forwarding socket and the remote worker become ready separately.
      let info;
      for (let i = 0; ; i++) {
        if (target !== config || !child) return;
        try {
          if (existsSync(file)) info = await request("health");
        } catch (e) {
          if (!["ECONNREFUSED", "ENOENT", "ECONNRESET"].includes(e.code) && !/Disconnected/.test(e.message)) throw e;
        }
        if (info || i >= 40) break;
        await delay(250);
      }
      if (config !== target || !child) return;
      if (!info) throw Error("Timed out connecting to worker");
      if (info.env !== config.id) throw Error("Unexpected remote environment");
      health = info;
      retryMs = firstRetryMs;
      nextCheck = Date.now() + (working ? busyCheckMs : idleCheckMs);
    } catch {
      if (config !== target) return;
      child?.kill();
      child = null;
      backoff("offline");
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
      if (next) next = peerConfig(next);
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
      config = null;
      child?.kill();
      child = null;
    },
  };
}
