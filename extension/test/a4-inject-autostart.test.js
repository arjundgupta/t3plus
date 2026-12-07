import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { backendReady, explain, runUnderWay, t3Home } from "../../autostart.mjs";

// autostart.mjs, run by the launch agent at every T3 launch: its pieces, never its main part
// (which would load t3+ into a running T3).
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3plus-autostart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("why t3+ did not load: the CLI's own line, not Node's version banner after an uncaught error", (t) => {
  // The real CLI, a mistyped command, with a `ps` that finds nothing (it is not even run).
  const ps = scratch(t);
  writeFileSync(join(ps, "ps"), "#!/bin/sh\n");
  chmodSync(join(ps, "ps"), 0o755);
  const cli = fileURLToPath(new URL("../../t3plus.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [cli, "bogus"], { encoding: "utf8", env: { PATH: ps, HOME: scratch(t), T3PLUS_INSPECTOR_PORT: "1" } });
  assert.equal(run.status, 1);
  assert.match(explain(run.stderr), /^t3\+: unknown command bogus/);
  const uncaught = "file:///x/t3plus.mjs:142\n    if (!win) throw new Error(`no app window found`);\n              ^\n\nError: no app window found: []\n    at file:///x/t3plus.mjs:142:21\n\nNode.js v22.23.2\n";
  assert.equal(explain(uncaught), "Error: no app window found: []");
  assert.match(explain("t3+: the app's inspector did not open\n"), /did not open its debugger port/);
  assert.equal(explain(""), "unknown error");
});

test("T3's home as the loader finds it: t3+'s config, else T3CODE_HOME, else ~/.t3", (t) => {
  const home = scratch(t);
  const before = process.env.T3CODE_HOME;
  t.after(() => { if (before === undefined) delete process.env.T3CODE_HOME; else process.env.T3CODE_HOME = before; });
  delete process.env.T3CODE_HOME;
  assert.equal(t3Home(home), join(homedir(), ".t3"));
  process.env.T3CODE_HOME = " /elsewhere/t3 ";
  assert.equal(t3Home(home), "/elsewhere/t3");
  mkdirSync(join(home, "server"));
  writeFileSync(join(home, "server", "config.local.json"), JSON.stringify({ t3Home: "/local/t3" }));
  assert.equal(t3Home(home), "/local/t3");
  writeFileSync(join(home, "config.json"), JSON.stringify({ t3Home: "/configured/t3" }));
  assert.equal(t3Home(home), "/configured/t3", "config.json first, as in inject/feeds.js");
});

test("the app's backend is up once the server its runtime file names answers, and is the app's", async (t) => {
  const server = createServer((req, res) => {
    res.statusCode = req.url === "/.well-known/t3/environment" ? 200 : 404;
    res.end("{}");
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => server.close());
  const dir = scratch(t);
  const runtime = join(dir, "server-runtime.json");
  // This test process stands in for T3's server; its parent for the app's main process.
  writeFileSync(runtime, JSON.stringify({ pid: process.pid, port: server.address().port }));
  assert.equal(await backendReady(process.ppid, runtime), true);
  assert.equal(await backendReady(process.pid, runtime), false, "a server that is another app's");
  assert.equal(await backendReady(process.ppid, join(dir, "missing.json")), false);
});

test("whether an agent is at work in T3: a run under way in its database, read only; null when that cannot be told", (t) => {
  const home = scratch(t);
  assert.equal(runUnderWay(home), null, "no database");
  mkdirSync(join(home, "userdata"));
  const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"));
  t.after(() => db.close());
  db.exec("CREATE TABLE other (x)");
  assert.equal(runUnderWay(home), null, "a database without T3's runs");
  db.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL)");
  const add = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?)");
  for (const status of ["completed", "failed", "interrupted", "cancelled", "rolled_back", "queued"]) add.run(`run-${status}`, "thread-1", status);
  assert.equal(runUnderWay(home), false, "runs that are over, or held in the queue");
  // The runs T3 shows as active: setting up, starting, running, waiting on you.
  for (const status of ["preparing", "starting", "running", "waiting"]) {
    db.exec("DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'run-now'");
    add.run("run-now", "thread-2", status);
    assert.equal(runUnderWay(home), true, status);
  }
});

/** runUnderWay(home) in a Node of its own (started with `flags`): what it prints, also a moment later. */
function underWayIn(t, home, flags = [], env = {}) {
  const url = new URL("../../autostart.mjs", import.meta.url).href;
  // Not autostart.mjs as the script (argv[1]): its main part must not run. Nor is there a `ps`.
  const code = `const m = await import(${JSON.stringify(url)}); console.log(m.runUnderWay(${JSON.stringify(home)})); await new Promise((r) => setTimeout(r, 50));`;
  return spawnSync(process.execPath, [...flags, "--input-type=module", "-e", code], { encoding: "utf8", env: { HOME: home, PATH: scratch(t), ...env } });
}

test("reading T3's database prints no Node warning, also when autostart goes on afterwards", (t) => {
  const home = scratch(t);
  mkdirSync(join(home, "userdata"));
  const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"));
  db.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL)");
  db.close();
  const run = underWayIn(t, home);
  assert.equal(run.stdout, "false\n");
  assert.equal(run.stderr, "");
});

test("on a Node without node:sqlite (before 22.13), whether an agent is at work is read with macOS's sqlite3", (t) => {
  // Such a Node, as this one is with node:sqlite turned off.
  const without = ["--no-experimental-sqlite"];
  const probe = spawnSync(process.execPath, [...without, "-e", "try { require('node:sqlite'); console.log('has it') } catch { console.log('none') }"], { encoding: "utf8" });
  if (probe.stdout !== "none\n") return t.skip("this Node keeps node:sqlite on");
  const home = scratch(t);
  assert.equal(underWayIn(t, home, without).stdout, "null\n", "no database");
  mkdirSync(join(home, "userdata"));
  const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"));
  t.after(() => db.close());
  db.exec("CREATE TABLE other (x)");
  assert.equal(underWayIn(t, home, without).stdout, "null\n", "a database without T3's runs");
  db.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL)");
  const add = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?)");
  add.run("run-done", "thread-1", "completed");
  // Your own sqlite3 settings, which change what it prints, are not read: here XDG_CONFIG_HOME's.
  const config = scratch(t);
  mkdirSync(join(config, "sqlite3"));
  writeFileSync(join(config, "sqlite3", "sqliterc"), ".headers on\n.mode box\n");
  const env = { XDG_CONFIG_HOME: config };
  assert.equal(underWayIn(t, home, without, env).stdout, "false\n");
  add.run("run-now", "thread-2", "waiting");
  const run = underWayIn(t, home, without, env);
  assert.equal(run.stdout, "true\n");
  assert.equal(run.stderr, "");
});
