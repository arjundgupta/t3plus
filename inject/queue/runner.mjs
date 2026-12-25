import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  boundLog,
  claimPid,
  identityOf,
  processTable,
  readJson,
  writeOnce,
} from "./processes.mjs";

const home = process.argv[2];
const paths = {
  pids: join(home, "..", "pids"),
  intent: join(home, "intent.json"),
  launch: join(home, "launch.json"),
  runner: join(home, "runner.json"),
  child: join(home, "child.json"),
  exit: join(home, "exit.json"),
  cancel: join(home, "cancel.json"),
  log: join(home, "output.log"),
};

for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(name, () => {});

async function finish(value) {
  await writeOnce(paths.exit, { ...value, endedAt: Date.now() });
  process.exit(0);
}

const intent = await readJson(paths.intent);
const launch = await readJson(paths.launch);
const self = identityOf((await processTable()).get(process.pid));
const claimed = await writeOnce(paths.runner, { identity: self, pgid: process.pid, at: Date.now() });
if (!claimed) process.exit(0);
const owner = { id: intent.id, attempt: intent.attempt };
await claimPid(paths, self, { ...owner, role: "runner" });
await unlink(paths.launch).catch(() => {});

if (!launch) await finish({ exitCode: null, lost: true, reason: "launch-missing" });
if (await readJson(paths.cancel))
  await finish({ exitCode: null, cancelled: true, reason: "cancelled-before-start" });

const fd = openSync(paths.log, "a", 0o600);
const child = spawn(launch.argv[0], launch.argv.slice(1), {
  cwd: launch.cwd,
  env: launch.env ?? process.env,
  stdio: ["ignore", fd, fd],
});
closeSync(fd);

const exited = new Promise((resolve) => {
  child.once("error", (error) => resolve({ exitCode: 127, reason: `spawn-failed:${error.code}` }));
  child.once("exit", (code, signal) =>
    resolve({ exitCode: code ?? null, signal: signal ?? null, reason: signal ? "signalled" : "exited" }),
  );
});

if (child.pid) {
  const childIdentity = identityOf((await processTable()).get(child.pid));
  if (childIdentity) {
    await writeOnce(paths.child, { identity: childIdentity, at: Date.now() });
    await claimPid(paths, childIdentity, { ...owner, role: "child" });
  } else {
    await writeOnce(paths.child, { identity: null, at: Date.now() });
  }
}

const limit = intent.logLimitBytes;
const bounding = setInterval(() => boundLog(paths.log, limit).catch(() => {}), 250);
const result = await exited;
clearInterval(bounding);
await boundLog(paths.log, limit).catch(() => {});
await finish(result);
