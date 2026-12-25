import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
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
    const { id, name, command } = JSON.parse(readFileSync(dir + "/peer.json", "utf8"));
    if (typeof id === "string" && Array.isArray(command) && command.length)
      return { id, name: name || "Remote Mac", command };
  } catch {}
  return null;
}

export function connectPeer(dir, enabled, onChange = () => {}) {
  const file = dir + "/peer.sock";
  const config = enabled ? readConfig(dir) : null;
  const name = config?.name ?? "Remote Mac";
  let child;
  let busy = false;
  let nextCheck = 0;
  let retryMs = firstRetryMs;
  let health = { online: false, reason: name + " not connected" };
  function request(op, j, files) {
    const fields = op === "start" || op === "thread" ? launchFields : jobFields;
    const job = j && Object.fromEntries(fields.map((k) => [k, j[k]]));
    return call(file, { op, j: job, env: config?.id, files }, op === "health" ? 5000 : 20000);
  }
  function launch() {
    if (child) return;
    if (existsSync(file)) unlinkSync(file);
    const [program, ...args] = config.command.map((part) => part.replace("{socket}", file));
    child = spawn(program, args, { stdio: "ignore" });
    child.on("error", () => {});
    child.on("close", () => {
      child = null;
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
      health = { online: false, reason: name + " offline" };
      nextCheck = Date.now() + retryMs;
      retryMs = Math.min(retryMs * 2, longestRetryMs);
    } finally {
      busy = false;
      if (health.online || wasOnline) onChange();
    }
  }
  return {
    config,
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
