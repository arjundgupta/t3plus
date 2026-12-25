import { cli, home } from "./home.mjs";
import { call } from "./rpc.mjs";
import fs from "node:fs";
import path from "node:path";
const [command, ...args] = process.argv.slice(2);
const help = `${cli} status [ID] | jobs | stats | logs ID | cancel ID | retry ID | migrate ID
${cli} run [--title NAME] [--cwd DIR] [--owner THREAD] [--ac] [--host local|remote|auto] [--after ID,ID] [--workload auto|interactive|browser|build|ml|render|monitor|apple] [--priority 0..10] [--deadline ISO] [--minutes N] [--exclusive] [--read-only] [--sync FILE,FILE] [--checkpoint FILE --migration] [--key KEY] -- executable args...
${cli} register --pid PID | --remote-id ID [--owner THREAD]
${cli} progress ID --percent N [--eta ISO] [--output PATH] | finish ID --code N
${cli} configure ID [options] | settings [--profile NAME] [--slots N] [--browsers N] [--cpu-limit N] [--battery-floor N]
${cli} graph FILE.json | wait ID
${cli} remote SSH_HOST | remote --off
Use relative paths for sync files. A migratable job saves its checkpoint and exits 75 on T3_QUEUE_REQUEST. Use a separate working tree for concurrent writers.`;
if (!command || ["help", "--help", "-h"].includes(command)) {
  console.log(help);
  process.exit();
}
const options = ["host", "workload", "priority", "deadline", "minutes", "after", "exclusive", "migration"];
const flags = {
  run: [...options, "title", "cwd", "owner", "ac", "readOnly", "sync", "checkpoint", "key"],
  configure: options,
  register: ["owner", "pid", "remoteId", "title"],
  progress: ["percent", "eta", "output"],
  finish: ["code"],
  settings: ["slots", "browsers", "cpuLimit", "batteryFloor", "profile"],
};
try {
  const m = { type: command, options: {}, settings: {} };
  if (
    [
      "logs",
      "status",
      "cancel",
      "retry",
      "configure",
      "progress",
      "finish",
      "migrate",
      "wait",
    ].includes(command)
  )
    m.id = args.shift();
  if (command === "remote") {
    const host = args.shift();
    if (!host) throw Error("Name the other Mac as you would for ssh");
    m.host = host === "--off" ? "" : host;
  }
  if (command === "graph") {
    const jobs = JSON.parse(fs.readFileSync(args.shift(), "utf8"));
    if (!Array.isArray(jobs)) throw Error("Expected an array of jobs");
    // Resolve in the caller's workspace, just like 'run'. The scheduler's
    // directory is unrelated to the shell that submitted this graph.
    m.jobs = jobs.map((job) => ({ ...job, cwd: path.resolve(job.cwd ?? ".") }));
  }
  if (["run", "register"].includes(command)) m.cwd = process.cwd();
  while (args.length) {
    const flag = args.shift();
    if (flag === "--") {
      if (command !== "run") throw Error("Only run accepts a command");
      m.argv = args.splice(0);
      break;
    }
    const key = flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (!flag.startsWith("--")) throw Error("Expected --option");
    if (!Object.hasOwn(flags, command) || !flags[command].includes(key))
      throw Error("Unsupported option for " + command + " " + flag);
    if (["ac", "readOnly"].includes(key)) {
      m[key] = true;
      continue;
    }
    if (["exclusive", "migration"].includes(key)) {
      m.options[key] = true;
      continue;
    }
    const value = args.shift();
    if (!value?.trim()) throw Error("Missing " + flag);
    if (["host", "workload"].includes(key)) m.options[key] = value;
    else if (key === "priority") m.options.priority = Number(value);
    else if (key === "minutes") m.options.estimateMs = Number(value) * 60000;
    else if (key === "deadline") m.options.deadline = Date.parse(value);
    else if (key === "after") m.options.dependsOn = value.split(",");
    else if (key === "sync") m.sync = value.split(",");
    else if (key === "cwd") m.cwd = path.resolve(value);
    else if (["pid", "percent", "code"].includes(key)) m[key] = Number(value);
    else if (key === "eta") m.eta = Date.parse(value);
    else if (
      ["title", "owner", "checkpoint", "key", "remoteId", "output"].includes(
        key,
      )
    )
      m[key] = value;
    else if (
      ["slots", "browsers", "cpuLimit", "batteryFloor", "profile"].includes(key)
    )
      m.settings[key] = key === "profile" ? value : Number(value);
    else throw Error("Unknown " + flag);
  }
  // JSON turns NaN into null. In configure, that silently clears an
  // existing deadline or estimate instead of reporting invalid input.
  for (const group of [m, m.options, m.settings]) {
    for (const [key, value] of Object.entries(group)) {
      if (typeof value === "number" && !Number.isFinite(value)) throw Error("Invalid " + key);
    }
  }
  const file = home + "/queue/cli.sock";
  let result;
  do {
    result = await call(file, m, 35000);
  } while (command === "wait" && result.pending);
  console.log(
    typeof result === "string" ? result : JSON.stringify(result, null, 2),
  );
  if (command === "wait" && result.phase !== "done") process.exitCode = 1;
} catch (e) {
  console.error(
    ["ENOENT", "ECONNREFUSED"].includes(e.code)
      ? "The job queue is off. Turn it on in T3 Code under Settings, t3+."
      : e.message,
  );
  process.exitCode = 1;
}
