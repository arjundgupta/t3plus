import { serve } from "./rpc.mjs";
import {
  startProcess,
  inspectProcess,
  readLog,
  cancelProcess,
  pauseProcess,
} from "./processes.mjs";
import { canInterrupt, canSend, database, home, snapshot, dispatch, latest } from "./t3.mjs";
import { launch, interrupt } from "./queue.mjs";
import { activity } from "./telemetry.mjs";
import { unpack } from "./transfer.mjs";
import { jobPath } from "./home.mjs";
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
process.umask(0o077);
const dir = home + "/queue-peer";
const socket = dir + "/worker.sock";
const env = fs.readFileSync(home + "/userdata/environment-id", "utf8").trim();
if (process.argv.includes("--describe")) {
  const name = execFileSync("/usr/sbin/scutil", ["--get", "ComputerName"], { encoding: "utf8" }).trim();
  console.log(JSON.stringify({ id: env, name, socket }));
  process.exit();
}
if (process.argv.includes("--attached")) process.stdin.resume().on("close", () => process.exit());
const db = database();
const resources = {
  ac: true,
  arch: process.arch,
  env,
  online: true,
  cores: os.cpus().length,
};
let previous = os.cpus();
function sample() {
  const now = os.cpus();
  const idle = now.reduce(
    (n, c, i) => n + c.times.idle - (previous[i]?.times.idle || 0),
    0,
  );
  const diff = now.reduce(
    (n, c, i) =>
      n +
      Object.keys(c.times).reduce(
        (d, k) => d + c.times[k] - (previous[i]?.times[k] || 0),
        0,
      ),
    0,
  );
  if (diff > 0) resources.cpu = Math.round(100 * (1 - idle / diff));
  previous = now;
  resources.freeMB = Math.round(os.freemem() / 1048576);
}
function pressure() {
  // A paired laptop may also be on battery. Unknown power must never
  // qualify an AC-only job for dispatch there.
  resources.ac = false;
  try {
    const power = execFileSync("/usr/bin/pmset", ["-g", "batt"], { encoding: "utf8", timeout: 1500 });
    resources.ac = /'AC Power'/.test(power);
    const level = power.match(/(\d+)%/);
    resources.battery = level ? Number(level[1]) : null;
  } catch {}
  try {
    const level = Number(
      execFileSync(
        "/usr/sbin/sysctl",
        ["-n", "kern.memorystatus_vm_pressure_level"],
        {
          encoding: "utf8",
          timeout: 1500,
          stdio: ["ignore", "pipe", "ignore"],
        },
      ),
    );
    resources.memory =
      level >= 4 ? "critical" : level === 2 ? "warning" : "normal";
  } catch {
    resources.memory = "unknown";
  }
}
function revision(cwd) {
  try {
    return execFileSync("/usr/bin/git", ["-C", cwd, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}
function checkPower(j) {
  if (!j.ac) return;
  pressure();
  if (!resources.ac) throw Error("Second Mac is on battery");
}
const projects = () =>
  db
    .query(
      "select project_id id,workspace_root root from projection_projects where deleted_at is null and archived_at is null",
    )
    .all();
function workspace(j) {
  const root = process.env.HOME + "/" + j.relative;
  if (typeof j.relative !== "string" || j.relative.split("/").some((s) => !s || s === "." || s === "..") ||
      !fs.existsSync(root) || !fs.realpathSync(root).startsWith(fs.realpathSync(process.env.HOME) + "/"))
    throw Error("No matching workspace");
  if (!j.rev || revision(root) !== j.rev)
    throw Error("Workspace revision differs");
  return root;
}
async function handle({ op, j, files, env: expected }) {
  if (expected !== env) throw Error("Remote environment mismatch");
  if (op === "health") {
    sample();
    pressure();
    return {
      ...resources,
      projects: projects()
        .filter((p) => p.root?.startsWith(process.env.HOME + "/"))
        .map((p) => p.root.slice(process.env.HOME.length + 1)),
    };
  }
  if (op === "probe") return { compatible: !!workspace(j) };
  if (op === "prepare") return { cwd: unpack(dir, j, files) };
  if (op === "start") {
    if (!Array.isArray(j.argv) || !j.argv[0] || j.argv.some((v) => typeof v !== "string" || v.includes("\0")))
      throw Error("Invalid job arguments");
    const cwd = files ? unpack(dir, j, files) : workspace(j);
    checkPower(j);
    return startProcess(dir, {
      ...j,
      cwd,
      env: {
        PATH: jobPath,
        HOME: process.env.HOME,
        T3_QUEUE_ID: j.id,
        T3_QUEUE_CHECKPOINT: j.checkpoint || "",
      },
    });
  }
  if (op === "inspect") return inspectProcess(dir, j);
  if (op === "cancel") return cancelProcess(dir, j);
  if (op === "resume") checkPower(j);
  if (op === "pause" || op === "resume")
    return pauseProcess(dir, j, op === "pause");
  if (op === "log") {
    const p = await inspectProcess(dir, j);
    return readLog(p.log);
  }
  if (op === "thread") {
    checkPower(j);
    const root = workspace(j);
    const project = projects().find((p) => p.root === root);
    if (!project) throw Error("Project not open on the remote Mac");
    const model = snapshot(db).projects.find((p) => p.id === project.id)?.model;
    if (!model) throw Error("No default model on the remote Mac");
    const [create, send] = launch({ ...j, project: project.id }, model);
    if (
      !db
        .query(
          "select 1 from orchestration_v2_projection_threads where thread_id=?",
        )
        .get(j.thread)
    )
      await dispatch(create);
    const current = latest(db, j.thread);
    if (current?.mid !== j.mid) {
      if (current?.id !== j.run || current?.asking)
        throw Error("Thread changed on the remote Mac");
      const allowed = () => {
        checkPower(j);
        return canSend(db, j);
      };
      if (await dispatch(send, allowed) === false) throw Error("Thread changed on the remote Mac");
    }
  }
  if (op === "stop" || op === "cancelThread") {
    const allowed = () => canInterrupt(db, j);
    if (!allowed() || await dispatch(interrupt(j, op === "cancelThread"), allowed) === false) throw Error("Thread changed on the remote Mac");
    if (op === "cancelThread") return { cancelled: true };
  }
  if (["thread", "read", "stop"].includes(op)) {
    const r = latest(db, j.thread);
    return {
      r,
      rows: snapshot(db).live.filter((t) => t.thread === j.thread),
      activity: activity(db, { ...j, run: r?.id }),
    };
  }
  throw Error("Unknown worker command");
}
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
let tail = Promise.resolve();
serve(socket, (m) => {
  const result = tail.then(() => handle(m));
  tail = result.catch(() => {});
  return result;
});
