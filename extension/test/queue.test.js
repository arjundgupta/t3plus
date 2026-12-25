import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { collect, deliver, finish, graph, migrate } from "../../inject/queue/jobs.mjs";
import { plan, upgrade } from "../../inject/queue/policy.mjs";
import { boundLog, readLog, cancelProcess, inspectProcess, processPaths, startProcess, registerProcess, writeAtomic, writeOnce } from "../../inject/queue/processes.mjs";
import { interrupt, track } from "../../inject/queue/queue.mjs";
import { canInterrupt, canSend, Database, latest } from "../../inject/queue/t3.mjs";
import { call, serve } from "../../inject/queue/rpc.mjs";
import { pack, unpack } from "../../inject/queue/transfer.mjs";
import { until, world } from "./folder-world.mjs";

const bridge = createRequire(import.meta.url)("../../inject/queue/bridge.cjs");
const source = (file) => new URL(`../../inject/queue/${file}`, import.meta.url);
const offline = "--import=data:text/javascript," + encodeURIComponent("globalThis.fetch = async () => { throw Error('offline') }");

function folder(t, worker) {
  const dir = mkdtempSync(join(tmpdir(), "t3plus-queue-"));
  t.after(async () => {
    // Finish the worker's last write before removing its temporary home.
    const child = worker?.();
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.kill();
      await closed;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const queue = (...jobs) => upgrade({ jobs, limit: 3, settings: { slots: 2 } });
const job = (id, fields = {}) => ({ id, phase: "ready", ...fields });

function t3Database(path = ":memory:") {
  const db = new Database(path);
  db.exec(`
    create table projection_projects (project_id text primary key, title text, workspace_root text, archived_at text, deleted_at text, default_model_selection_json text);
    create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text, updated_at text, archived_at text, deleted_at text, payload_json text);
    create table orchestration_v2_projection_runs (run_id text primary key, thread_id text, ordinal integer, status text, requested_at text, completed_at text, payload_json text);
    create table orchestration_v2_projection_messages (message_id text primary key, thread_id text, run_id text, role text, payload_json text);
    create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text, status text);
    create table orchestration_v2_projection_subagents (thread_id text, run_id text, child_thread_id text, origin text, status text);
    insert into projection_projects values ('p', 'Project', null, null, null, null);
    insert into orchestration_v2_projection_threads values ('t', 'p', 'Thread', '2026-01-01', null, null, '{}');
  `);
  return db;
}

function addRun(db, ordinal, status) {
  const message = "m" + ordinal;
  db.query("insert into orchestration_v2_projection_messages values (?, 't', null, 'user', ?)").run(message, JSON.stringify({ createdBy: "user" }));
  db.query("insert into orchestration_v2_projection_runs values (?, 't', ?, ?, 'x', null, ?)").run("r" + ordinal, ordinal, status, JSON.stringify({ userMessageId: message }));
}

test("queue: unplugging stops only plugged-in jobs, and never one waiting for an answer", () => {
  const anywhere = job("anywhere", { phase: "running", ac: false });
  const plugged = job("plugged", { phase: "running", ac: true });
  const state = queue(anywhere, plugged);
  assert.equal(plan(state, true), undefined);
  assert.deepEqual(plan(state, false), { job: plugged, action: "stop" });
  plugged.activity = { approvals: 1, kind: "approval" };
  assert.equal(plan(state, false), undefined);
  state.settings.profile = "Plugged in";
  assert.deepEqual(plan(state, false), { job: anywhere, action: "stop" });
});

test("queue: low battery and a missing remote keep power-sensitive jobs queued", () => {
  const remote = job("remote", { host: "remote", ac: true });
  const local = job("local");
  const state = queue(remote, local);
  assert.equal(plan(state, false, { battery: 5 }), undefined);
  assert.equal(local.reason, "Low battery");
  assert.match(remote.reason, /offline/);
  assert.equal(plan(state, true).job, local);
});

test("queue: a waiting job for a named Mac cannot launch on its replacement", () => {
  const remote = job("remote", { host: "remote", remoteEnv: "original", compatible: true });
  const state = queue(remote);
  const other = { online: true, ac: true, env: "replacement" };
  assert.equal(plan(state, true, {}, other), undefined);
  assert.match(remote.reason, /original Mac/);
  assert.equal(plan(state, true, {}, { ...other, env: "original" }).job, remote);
});

test("queue: a late dispatch receipt resumes exactly once and a missed receipt needs review", () => {
  const j = { id: "j", phase: "sending", run: "r1", mid: "m2", retries: 0, sentAt: 1000 };
  const lost = { ...j };
  track(j, { id: "r1", status: "interrupted" }, 2000, []);
  assert.equal(j.phase, "sending");
  const resumed = { id: "r2", mid: "m2", status: "running" };
  track(j, resumed, 3000, []);
  track(j, resumed, 4000, []);
  assert.deepEqual([j.run, j.phase, j.retries], ["r2", "running", 1]);
  track(lost, null, 31001, []);
  assert.equal(lost.phase, "review");
});

test("queue: a job waiting on the model frees its slot, one with a live process keeps it", () => {
  const first = job("first", { phase: "running", workload: "build", activity: { kind: "model" } });
  const next = job("next", { workload: "build" });
  const state = queue(first, next);
  assert.equal(plan(state, true).job, next);
  first.activity.liveProcesses = 1;
  assert.equal(plan(state, true), undefined);
  assert.equal(next.reason, "Compute slots occupied");
});

test("queue: a graph refuses cycles whole, and a join waits for every prerequisite to succeed", () => {
  const state = queue();
  const item = (key, dependsOn = []) => ({ argv: ["true"], key, readOnly: true, options: { dependsOn } });
  assert.throws(() => graph(state, [item("a", ["b"]), item("b", ["a"])]), /cycle/);
  assert.throws(() => graph(state, [item("a"), { ...item("b"), ac: "true" }]), /power/);
  assert.equal(state.jobs.length, 0);
  const [a, b, join] = graph(state, [item("a"), item("b"), item("join", ["a", "b"])]);
  finish(a, 0);
  finish(b, 1);
  assert.equal(plan(state, true), undefined);
  assert.equal(join.reason, "Prerequisite failed");
  finish(b, 0);
  assert.equal(plan(state, true).job, join);
});

test("queue: only a run cut off by this Mac's sleep resumes", () => {
  const cutOff = { id: "r", status: "interrupted", end: new Date(11_000).toISOString() };
  const slept = { thread: "t", run: "r", phase: "running", retries: 0, sleepAt: 10_000, sleepUntil: 15_000 };
  track(slept, cutOff, 12_000, []);
  assert.equal(slept.phase, "ready");
  const stopped = { thread: "t", run: "r", phase: "running", retries: 0 };
  track(stopped, cutOff, 12_000, []);
  assert.equal(stopped.phase, "review");
  const cancelled = { ...stopped, phase: "running", sleepAt: 10_000, sleepUntil: 15_000 };
  track(cancelled, { ...cutOff, status: "cancelled" }, 12_000, []);
  assert.equal(cancelled.phase, "review", "manual cancellations stay cancelled after wake");
});

test("queue: messages queued behind a run are held by a pause and followed after it", () => {
  const managed = { thread: "t", run: "r1", phase: "running", ac: true, retries: 0 };
  const row = (run, status) => ({ thread: "t", run, status });
  track(managed, { id: "r1", status: "running" }, 0, [row("r1", "running"), row("r2", "queued")]);
  assert.equal(interrupt(managed).holdQueue, true);
  track(managed, { id: "r1", status: "completed" }, 0, [row("r2", "queued")]);
  assert.equal(managed.phase, "draining");
  track(managed, { id: "r2", status: "running" }, 0, [row("r2", "running")]);
  assert.deepEqual([managed.phase, managed.run], ["running", "r2"]);
});

test("queue: a new follow-up never inherits an old run's sleep recovery", () => {
  const managed = { thread: "t", run: "r1", phase: "running", followUps: ["r2"], sleepAt: 10000, sleepUntil: 15000, retries: 0 };
  track(managed, { id: "r2", status: "running" }, 11000, [{ run: "r2", status: "running" }]);
  track(managed, { id: "r2", status: "interrupted", end: new Date(12000).toISOString() }, 12000, []);
  assert.equal(managed.phase, "review");
});

test("queue: dispatch checks the exact run and child approvals even after the initial poll", () => {
  const db = t3Database();
  const j = { thread: "t", run: "r1" };
  addRun(db, 1, "running");
  assert.equal(canInterrupt(db, j), true);
  assert.equal(canSend(db, j), false);
  db.exec(`insert into orchestration_v2_projection_subagents values ('t','r1','child','native','waiting');
    insert into orchestration_v2_projection_runtime_requests values ('q','child','pending')`);
  assert.equal(canInterrupt(db, j), false);
  db.exec("update orchestration_v2_projection_runs set status='interrupted'");
  assert.equal(canSend(db, j), false);
  db.exec("delete from orchestration_v2_projection_runtime_requests");
  assert.equal(canInterrupt(db, j), false);
  assert.equal(canSend(db, j), true);
  addRun(db, 2, "queued");
  assert.equal(canSend(db, j), false, "a user's queued message takes precedence");
  db.exec(`update orchestration_v2_projection_runs set payload_json='{"queueHeld":true}' where run_id='r2'`);
  assert.equal(canSend(db, j), true, "a held queue still needs the continuation");
  db.exec(`update orchestration_v2_projection_threads set payload_json='{"settledOverride":"settled"}'`);
  assert.equal(canSend(db, j), false);
  db.close();
});

test("queue: owner notifications recheck pause and settlement before the final send", async () => {
  const db = t3Database();
  const j = { id: "job", owner: "t", attempt: 1 };
  finish(j, 0);
  let enabled = true, sent = 0;
  const deliverAfter = (change) => deliver(db, j, () => {}, async (_, allowed) => {
    assert.ok(allowed());
    change();
    if (!allowed()) return false;
    sent++;
  }, () => enabled);
  await deliverAfter(() => { enabled = false; });
  enabled = true;
  await deliverAfter(() => db.exec("update orchestration_v2_projection_threads set archived_at='x'"));
  assert.equal(sent, 0);
  assert.equal(j.deliveredAttempt, undefined);
  db.exec("update orchestration_v2_projection_threads set archived_at=null");
  await deliverAfter(() => {});
  assert.equal(sent, 1);
  db.close();
});

test("queue: after restart, older queued turns are tracked past a newer continuation", () => {
  const db = t3Database();
  addRun(db, 1, "interrupted");
  addRun(db, 2, "queued");
  addRun(db, 3, "completed");
  db.exec(`update orchestration_v2_projection_runs set completed_at='x' where status<>'queued'`);
  const state = { thread: "t", phase: "sending", run: "r1", mid: "m3", retries: 0, followUps: ["r2"] };
  track(state, latest(db, "t"), 0, [{ status: "queued", run: "r2" }]);
  assert.equal(state.phase, "draining");
  const held = structuredClone(state);
  track(held, latest(db, "t"), 1, [{ status: "queued", run: "r2", held: true }]);
  assert.equal(held.phase, "review", "a hold that T3 did not lift cannot drain forever");
  assert.match(held.note, /Resume/);
  const restored = JSON.parse(JSON.stringify(state));
  db.exec(`update orchestration_v2_projection_runs set status='running' where run_id='r2'`);
  track(restored, latest(db, "t"), 2, [{ run: "r2", status: "running" }]);
  assert.deepEqual([restored.phase, restored.run], ["running", "r2"]);
  db.exec(`update orchestration_v2_projection_runs set status='completed', completed_at='y' where run_id='r2'`);
  track(restored, latest(db, "t"), 3, []);
  assert.equal(restored.phase, "done");
  db.close();
});

test("queue: log tails stay bounded and follow rotation", async (t) => {
  const file = join(folder(t), "output.log");
  writeFileSync(file, "x".repeat(200000));
  assert.equal((await readLog(file)).length, 64000);
  await boundLog(file, 1024);
  writeFileSync(file, "last");
  assert.equal(await readLog(file), "x".repeat(1024) + "last");
});

test("queue: a finished job tells its thread once, even after a crash, and not over a pending question", async () => {
  const db = t3Database();
  const done = { id: "job", kind: "external", owner: "t", attempt: 1 };
  finish(done, 0);
  let sent = 0;
  const send = async (m) => {
    sent += 1;
    db.query("insert into orchestration_v2_projection_messages values (?, ?, null, 'user', '{}')").run(m.messageId, m.threadId);
  };
  addRun(db, 1, "completed");
  await deliver(db, { ...done, phase: "cancelled" }, () => {}, send);
  assert.equal(sent, 0, "cancelling does not start another agent turn");
  db.exec("insert into orchestration_v2_projection_runtime_requests values ('q', 't', 'pending')");
  await deliver(db, done, () => {}, send);
  assert.equal(sent, 0);
  db.exec("delete from orchestration_v2_projection_runtime_requests");
  await deliver(db, done, () => {}, send);
  delete done.deliveredAttempt;
  await deliver(db, done, () => {}, send);
  assert.equal(sent, 1);
  db.close();
});

test("queue: a slow cancellation retains ownership, including across a pending migration", async () => {
  const j = job("a", {
    phase: "cancelling", kind: "process", assignedHost: "remote",
    migrationRequestedAt: 1, attempt: 1,
  });
  const peer = { request: async () => ({ status: "running", cancelRequested: true }) };
  await collect(null, j, peer, () => {}, () => assert.fail("remote polling ran ps"));
  assert.equal(j.phase, "cancelling");
  peer.request = async () => ({ status: "failed", exitCode: 75 });
  await collect(null, j, peer, () => {});
  assert.equal(j.phase, "cancelled");
  assert.equal(j.attempt, 1);
});

test("queue: a confirmed signal is a failure, an unobserved exit still requires review", async () => {
  const j = { id: "job", phase: "running", kind: "process", assignedHost: "remote" };
  const unknown = { ...j };
  const peer = { request: async () => ({ status: "failed", exitCode: null, signal: "SIGTERM" }) };
  await collect(null, j, peer, () => {});
  assert.equal(j.phase, "failed");
  assert.match(j.reason, /SIGTERM/);
  peer.request = async () => ({ status: "completed", exitCode: null, reason: "exited-unobserved" });
  await collect(null, unknown, peer, () => {});
  assert.equal(unknown.phase, "review");
});

test("queue: a registered process cannot be signalled by the scheduler", async (t) => {
  const dir = folder(t);
  const j = { id: crypto.randomUUID(), attempt: 1 };
  const paths = processPaths(dir, j);
  const bystander = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  t.after(() => bystander.kill());
  await registerProcess(dir, j, bystander.pid);
  await assert.rejects(cancelProcess(dir, j), { code: "EUNOWNED" });
  assert.equal(existsSync(paths.cancel), false);
});

test("queue: a process starts once, and cancelling it ends its children", async (t) => {
  const dir = folder(t);
  const child = join(dir, "child");
  const j = { id: crypto.randomUUID(), attempt: 1, cwd: dir, argv: ["/bin/sh", "-c", `echo started >> starts; sleep 60 & echo $! > "${child}"; wait`], graceMs: 300 };
  await Promise.all([startProcess(dir, j), startProcess(dir, j)]);
  while (!existsSync(child) || !readFileSync(child, "utf8").trim()) await sleep(20);
  assert.equal(readFileSync(join(dir, "starts"), "utf8"), "started\n");
  assert.equal((await cancelProcess(dir, j)).status, "cancelled");
  assert.throws(() => process.kill(Number(readFileSync(child, "utf8")), 0), { code: "ESRCH" });
});

test("queue: unplugging suspends a real managed command and resumes the same child", { timeout: 20000 }, async (t) => {
  const home = folder(t, () => child);
  const dir = join(home, "queue"), file = join(dir, "cli.sock");
  mkdirSync(join(home, "userdata"));
  writeFileSync(join(home, "userdata/environment-id"), "fixture");
  t3Database(join(home, "userdata/statev2.sqlite")).close();
  const child = spawn(process.execPath, [offline, source("engine.mjs").pathname, "--api"], {
    env: { HOME: home, T3CODE_HOME: home }, cwd: home, stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const power = (ac) => child.stdin.write(JSON.stringify({ type: "power", ac }) + "\n");
  async function phase(expected) {
    for (;;) {
      const state = JSON.parse((await lines.next()).value);
      assert.ok(!state.warning, state.warning);
      if (state.jobs?.[0]?.phase === expected) return state.jobs[0];
    }
  }
  assert.ok(await until(() => existsSync(file)));
  power(false);
  const script = `
    const fs = require("node:fs");
    fs.appendFileSync("started", String(process.pid) + "\\n");
    setInterval(() => { if (fs.existsSync("finish")) process.exit(0); }, 25);
    setTimeout(() => process.exit(1), 15000);
  `;
  const j = await call(file, { type: "run", ac: true, cwd: home, argv: [process.execPath, "-e", script] });
  try {
    assert.equal((await phase("ready")).reason, "Waiting for power");
    power(true);
    const { process: first } = await phase("running");
    assert.ok(await until(() => existsSync(join(home, "started"))));
    power(false);
    assert.equal((await phase("suspended")).process.paused, true);
    assert.match(execFileSync("/bin/ps", ["-o", "stat=", "-p", String(first.pid)], { encoding: "utf8" }).trim(), /^T/);
    power(true);
    assert.equal((await phase("running")).process.pid, first.pid);
    writeFileSync(join(home, "finish"), "");
    assert.equal((await call(file, { type: "wait", id: j.id })).phase, "done");
    assert.equal(readFileSync(join(home, "started"), "utf8"), first.pid + "\n");
  } finally {
    await cancelProcess(dir, j);
  }
});

test("queue: a process id reused by another program is never signalled", async (t) => {
  const dir = folder(t);
  const bystander = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  t.after(() => bystander.kill("SIGKILL"));
  const j = { id: crypto.randomUUID(), attempt: 1, graceMs: 100 };
  const paths = processPaths(dir, j);
  mkdirSync(paths.home, { recursive: true });
  await writeAtomic(paths.intent, { id: j.id, attempt: 1, owned: true, logLimitBytes: 1024, stallMs: 1000, createdAt: Date.now() });
  await writeOnce(paths.receipt, { runner: { pid: bystander.pid, started: "Thu Jan  1 00:00:00 1970" }, pgid: bystander.pid });
  await cancelProcess(dir, j);
  assert.doesNotThrow(() => process.kill(bystander.pid, 0));
});

test("queue: a job the other Mac rejects stays here, with its checkpoint", async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "input"), "source");
  const j = { id: crypto.randomUUID(), kind: "process", attempt: 1, cwd: dir, phase: "running", assignedHost: "local", checkpoint: "resume", sync: ["input"], argv: ["/bin/sh", "-c", "echo ok > resume; exit 75"], migration: true };
  migrate(dir, j, { config: { id: "original" } });
  await startProcess(dir, j);
  while ((await inspectProcess(dir, j)).exitCode !== 75) await sleep(20);
  const peer = { health: { online: true }, config: { id: "replacement" }, request: async () => { throw Object.assign(new Error("mismatch"), { rejected: true }); } };
  await collect(dir, j, peer, () => {});
  assert.equal(j.phase, "migrating");
  assert.match(j.reason, /original Mac/);
  peer.config.id = "original";
  await collect(dir, j, peer, () => {});
  assert.deepEqual([j.phase, j.assignedHost, j.attempt, j.migration], ["ready", "local", 2, false]);
  assert.equal(readFileSync(join(dir, "resume"), "utf8"), "ok\n");
});

test("queue: a transfer keeps to plain workspace files and refuses changed contents", (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "input"), "data");
  for (const name of ["../input", ".env", "server.pem"]) assert.throws(() => pack(dir, [name]), /workspace files/);
  const files = pack(dir, ["input"]);
  const j = { id: crypto.randomUUID(), attempt: 1 };
  assert.throws(() => unpack(dir, j, [{ ...files[0], hash: "other" }]), /mismatch/);
  assert.deepEqual(pack(unpack(dir, j, files), ["input"]), files);
});

test("queue: a page cannot run commands", () => {
  for (const type of ["run", "register", "graph", "power", "sleep"]) assert.equal(bridge.allowed({ type, id: "x", argv: ["true"] }), false, type);
});

test("queue: a second engine cannot wake jobs or overwrite the owner's queue", { timeout: 5000 }, async (t) => {
  const home = folder(t, () => child);
  const dir = join(home, "queue");
  mkdirSync(dir);
  const file = join(dir, "jobs.json");
  const original = JSON.stringify({ jobs: [{ phase: "running", sleepAt: 1 }], limit: 2, sleepAt: 1 });
  writeFileSync(file, original);
  const server = serve(join(dir, "cli.sock"), () => "owner");
  t.after(() => server.close());
  await once(server, "listening");
  const child = spawn(process.execPath, [offline, source("engine.mjs").pathname, "--api"], {
    env: { HOME: home, T3CODE_HOME: home }, stdio: ["pipe", "ignore", "ignore"],
  });
  const [code] = await once(child, "close");
  assert.notEqual(code, 0);
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(await call(join(dir, "cli.sock"), {}), "owner");
});

test("queue: command graphs use the sender's workspace and retries stay on the original Mac", { timeout: 10000 }, async (t) => {
  const home = folder(t, () => child);
  const dir = join(home, "queue"), workspace = join(home, "work");
  mkdirSync(dir);
  mkdirSync(join(workspace, "sub"), { recursive: true });
  mkdirSync(join(home, "userdata"));
  writeFileSync(join(home, "userdata/environment-id"), "fixture");
  t3Database(join(home, "userdata/statev2.sqlite")).close();
  const j = job("remote-job", { phase: "failed", kind: "process", assignedHost: "remote", remoteEnv: "other" });
  writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs: [j], limit: 2, paused: true }));
  const env = { HOME: home, T3CODE_HOME: home };
  const child = spawn(process.execPath, [offline, source("engine.mjs").pathname, "--api"], {
    env, cwd: home, stdio: ["pipe", "ignore", "ignore"],
  });
  const file = join(dir, "cli.sock");
  assert.ok(await until(() => existsSync(file)));
  await assert.rejects(call(file, { type: "retry", id: j.id }), /original Mac/);
  writeFileSync(join(workspace, "graph.json"), JSON.stringify([{ argv: ["echo"] }, { cwd: "sub", argv: ["echo"] }]));
  const result = execFileSync(process.execPath, [offline, source("client.mjs").pathname, "graph", "graph.json"], {
    env, cwd: workspace, encoding: "utf8", timeout: 5000,
  });
  assert.deepEqual(JSON.parse(result).map((j) => j.cwd), [realpathSync(workspace), realpathSync(join(workspace, "sub"))]);
  const cli = (...args) => execFileSync(process.execPath, [offline, source("client.mjs").pathname, ...args], {
    env, cwd: workspace, encoding: "utf8", timeout: 5000, stdio: "pipe",
  });
  const id = JSON.parse(result)[0].id;
  const deadline = "2030-01-01T00:00:00Z";
  cli("configure", id, "--deadline", deadline);
  assert.throws(() => cli("configure", id, "--deadline", "invalid"), /Invalid deadline/);
  assert.throws(() => cli("run", "--profile", "Remote only", "--", "echo"), /Unsupported option/);
  assert.throws(() => cli("finish", id, "--code", " "), /Missing --code/);
  assert.equal((await call(file, { type: "status", id })).deadline, Date.parse(deadline));
});

test("queue: queued remote work keeps its destination and stopped registrations can track again", { timeout: 10000 }, async (t) => {
  const home = folder(t, () => child);
  const dir = join(home, "queue");
  mkdirSync(dir);
  mkdirSync(join(home, "userdata"));
  writeFileSync(join(home, "userdata/environment-id"), "fixture");
  t3Database(join(home, "userdata/statev2.sqlite")).close();
  const peer = { id: "original", host: "fixture.local", name: "Other", socket: "/tmp/queue-peer/worker.sock" };
  writeFileSync(join(dir, "peer.json"), JSON.stringify(peer));
  writeFileSync(join(dir, "peer.sock"), "prevent any connection");
  const lost = { id: "lost", phase: "review", kind: "process", assignedHost: "local" };
  writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs: [lost], limit: 2, paused: true }));
  const child = spawn(process.execPath, [offline, source("engine.mjs").pathname, "--api", "--peer"], {
    env: { HOME: home, T3CODE_HOME: home }, cwd: home, stdio: ["pipe", "ignore", "ignore"],
  });
  const file = join(dir, "cli.sock");
  assert.ok(await until(() => existsSync(file)));
  const send = (m) => call(file, m);
  assert.equal((await send({ type: "cancel", id: lost.id })).reason, "Stopped tracking");
  await assert.rejects(send({ type: "retry", id: lost.id }), /original process/);
  const options = { host: "remote" };
  const j = await send({ type: "run", options, argv: ["echo"] });
  assert.equal(j.remoteEnv, peer.id);
  assert.equal(j.assignedHost, undefined);
  await assert.rejects(send({ type: "configure", id: j.id, options, remoteEnv: "different" }), /paired Mac changed/);
  await send({ type: "remote", host: "" });
  assert.equal((await send({ type: "status", id: j.id })).remoteEnv, peer.id);
  assert.equal((await send({ type: "configure", id: j.id, options: { host: "local" } })).remoteEnv, undefined);
  const bystander = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  t.after(() => bystander.kill());
  for (const fields of [{ pid: bystander.pid }, { remoteId: "external-job" }]) {
    const register = () => send({ type: "register", ...fields });
    const first = await register();
    if (fields.pid) await assert.rejects(register(), /Already tracked/);
    else assert.equal((await register()).id, first.id);
    await send({ type: "cancel", id: first.id });
    const second = await register();
    assert.notEqual(second.id, first.id);
    assert.equal(second.phase, "running");
    assert.equal(bystander.exitCode, null);
    assert.equal(bystander.signalCode, null);
  }
});

test("queue: paired worker checks its environment and power on both start and resume", { timeout: 10000 }, async (t) => {
  const home = folder(t, () => child);
  mkdirSync(join(home, "userdata"));
  writeFileSync(join(home, "userdata/environment-id"), "fixture");
  t3Database(join(home, "userdata/statev2.sqlite")).close();
  const preload = join(home, "battery.mjs");
  writeFileSync(preload, `
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    cp.execFileSync = (file) => file === "/usr/bin/pmset" ? "'Battery Power' 85%" : "1";
    syncBuiltinESMExports();
  `);
  const child = spawn(process.execPath, [offline, "--import", preload, source("peer.mjs").pathname, "--attached"], {
    env: { HOME: home, T3CODE_HOME: home }, stdio: ["pipe", "ignore", "ignore"],
  });
  const file = join(home, "queue-peer/worker.sock");
  assert.ok(await until(() => existsSync(file)));
  await assert.rejects(call(file, { op: "health", env: "unpaired" }), /mismatch/);
  assert.equal((await call(file, { op: "health", env: "fixture" })).ac, false);
  const j = { id: crypto.randomUUID(), attempt: 1, ac: true, argv: ["/usr/bin/true"] };
  writeFileSync(join(home, "input"), "source");
  const files = pack(home, ["input"]);
  for (const op of ["start", "resume"])
    await assert.rejects(call(file, { op, env: "fixture", j, files }), /battery/);
  assert.equal(existsSync(join(home, "queue-peer/processes")), false);
});

test("queue: switched on in Settings it starts and shows itself, and off it goes, with the rest of config.json kept", { skip: process.platform !== "darwin" }, async (t) => {
  const w = await world(t, { real: true });
  const db = new Database(join(w.t3Home, "userdata/statev2.sqlite"));
  db.exec(`
    alter table projection_projects add column archived_at text;
    alter table projection_projects add column default_model_selection_json text;
    alter table orchestration_v2_projection_messages add column run_id text;
    alter table orchestration_v2_projection_subagents add column child_thread_id text;
  `);
  db.close();
  const power = w.file("dist/queue-power");
  writeFileSync(power, `#!/bin/sh\necho '{"type":"power","ac":true}'\nexec cat\n`, { mode: 0o755 });
  const kept = w.json("config.json");
  await w.startService();
  await w.control("rebuild", { bundle: w.bundle });
  const { page } = w.t3().open();
  assert.ok(await until(() => page.__t3plusApp));
  page.HTMLDialogElement.prototype.close = () => {};
  const toggle = page.__t3plusApp.panel.element.querySelector('[aria-label="Job queue"]');
  const shown = () => Boolean(page.document.querySelector("#t3-job-queue"));
  const settled = (on) => until(() => page.__t3plusBoot.jobQueue.on === on && !page.__t3plusBoot.jobQueue.switching && shown() === on);
  assert.ok(await settled(false));
  toggle.click();
  assert.ok(await settled(true));
  assert.deepEqual(w.json("config.json"), { ...kept, jobQueue: true });
  assert.ok(await until(() => existsSync(join(w.t3Home, "queue/cli.sock"))));
  page.__t3plusApp.actions.setJobQueue(false);
  assert.ok(await settled(false));
  assert.deepEqual(w.json("config.json"), kept);
});

test("queue: the scheduler adopts a thread's next run, across a restart", { timeout: 40_000 }, async (t) => {
  let child;
  const home = folder(t, () => child);
  mkdirSync(join(home, "userdata"));
  writeFileSync(join(home, "userdata/environment-id"), "env");
  const db = t3Database(join(home, "userdata/statev2.sqlite"));
  addRun(db, 1, "completed");
  let lines;
  const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
  const start = () => {
    child = spawn(process.execPath, [offline, source("engine.mjs").pathname], { env: { HOME: home, T3CODE_HOME: home }, stdio: ["pipe", "pipe", "ignore"] });
    lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    send({ type: "power", ac: true });
  };
  const until = async (ready) => {
    for (;;) {
      const state = JSON.parse((await lines.next()).value);
      if (ready(state)) return state;
    }
  };
  start();
  await until((s) => s.threads?.length === 1);
  send({ type: "watch", thread: "t", ac: true });
  await until((s) => s.jobs?.[0]?.phase === "armed");
  child.stdin.end();
  await new Promise((resolve) => child.once("close", resolve));
  start();
  await until((s) => s.jobs?.[0]?.phase === "armed");
  await sleep(3500);
  addRun(db, 2, "running");
  assert.equal((await until((s) => s.jobs?.[0]?.phase === "running")).jobs[0].run, "r2");
  send({ type: "prepareStop" });
  assert.equal((await until((s) => s.type === "readyToStop")).safe, false);
  db.close();
});

test("queue: a prepared stop blocks submissions until resumed and new job acknowledgements are durable", { timeout: 10_000 }, async (t) => {
  const home = folder(t, () => child);
  mkdirSync(join(home, "userdata"));
  writeFileSync(join(home, "userdata/environment-id"), "env");
  t3Database(join(home, "userdata/statev2.sqlite")).close();
  const child = spawn(process.execPath, [offline, source("engine.mjs").pathname], {
    env: { T3CODE_HOME: home, HOME: home }, stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (message, key) => {
    child.stdin.write(JSON.stringify(message) + "\n");
    for (;;) {
      const reply = JSON.parse((await lines.next()).value);
      if (Object.hasOwn(reply, key)) return reply;
    }
  };
  await ask({ type: "power", ac: false }, "jobs");
  assert.equal((await ask({ type: "prepareStop" }, "safe")).safe, true);
  const prompt = { type: "new", text: "Test", project: "p", ac: true, requestId: "test" };
  assert.equal((await ask(prompt, "accepted")).accepted, false);
  child.stdin.write('{"type":"resumeQueue"}\n');
  assert.equal((await ask({ ...prompt, text: "X".repeat(16001) }, "accepted")).accepted, false);
  assert.equal((await ask({ ...prompt, options: { argv: ["no"] } }, "accepted")).accepted, false);
  assert.equal((await ask(prompt, "accepted")).accepted, true);
  assert.equal((await ask(prompt, "accepted")).accepted, true);
  const tasks = JSON.parse(readFileSync(join(home, "queue/jobs.json"))).jobs;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].phase, "ready");
  assert.equal(tasks[0].host, "local");
});

test("queue: an AC-only prompt dispatches once, pauses on unplug and resumes the same thread", { timeout: 15000 }, async (t) => {
  // Stand-in T3. Dispatches go to a local test database, never to a T3 instance.
  const home = folder(t, () => child);
  const data = join(home, "userdata");
  mkdirSync(data);
  const cli = join(home, "test-cli");
  writeFileSync(cli, "#!/bin/sh\necho fixture\n", { mode: 0o700 });
  writeFileSync(join(data, "environment-id"), "env");
  writeFileSync(join(data, "server-runtime.json"), JSON.stringify({ pid: process.pid, port: 3773 }));
  const db = t3Database(join(data, "statev2.sqlite"));
  db.exec(`update projection_projects set default_model_selection_json='{"model":"test"}'`);
  db.close();
  const preload = join(home, "test-t3.mjs");
  writeFileSync(preload, `
    import { DatabaseSync } from "node:sqlite";
    import { appendFileSync } from "node:fs";
    const db = new DatabaseSync(process.env.HOME + "/userdata/statev2.sqlite");
    globalThis.fetch = async (url) => ({
      ok: true, json: async () => url.endsWith("/environment")
        ? { environmentId: "env", orchestrationProtocolVersion: 2 } : { ticket: "fixture" },
    });
    let count = 0;
    globalThis.WebSocket = class {
      constructor() { queueMicrotask(() => this.onopen()); }
      send(value) {
        const { payload: m, id } = JSON.parse(value);
        appendFileSync(process.env.HOME + "/calls", JSON.stringify(m) + "\\n");
        if (m.type === "thread.create")
          db.prepare("insert into orchestration_v2_projection_threads values (?, ?, ?, 'x', null, null, '{}')").run(m.threadId, m.projectId, m.title);
        if (m.type === "message.dispatch")
          db.prepare("insert into orchestration_v2_projection_runs values (?, ?, ?, 'running', 'x', null, ?)").run("r" + (++count), m.threadId, count, JSON.stringify({ userMessageId: m.messageId }));
        if (m.type === "run.interrupt")
          db.prepare("update orchestration_v2_projection_runs set status='interrupted' where run_id=?").run(m.runId);
        this.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success" } }) });
      }
      close() {}
    };
  `);
  const child = spawn(process.execPath, ["--import", preload, source("engine.mjs").pathname], {
    env: { HOME: home, T3CODE_HOME: home, T3_CLI: cli }, stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function transition(message, phase) {
    child.stdin.write(JSON.stringify(message) + "\n");
    for (;;) {
      const state = JSON.parse((await lines.next()).value);
      assert.ok(!state.warning, state.warning);
      if (phase ? state.jobs?.[0]?.phase === phase : state.jobs) return state.jobs[0];
    }
  }
  await transition({ type: "power", ac: false });
  const queued = await transition({ type: "new", project: "p", text: "Run once", ac: true }, "ready");
  assert.equal(queued.reason, "Waiting for power");
  assert.equal(existsSync(join(home, "calls")), false);
  const first = await transition({ type: "power", ac: true }, "running");
  assert.equal(first.run, "r1");
  await transition({ type: "power", ac: false }, "ready");
  const resumed = await transition({ type: "power", ac: true }, "running");
  assert.equal(resumed.run, "r2");
  assert.equal(resumed.retries, 1);
  const calls = readFileSync(join(home, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls.map((m) => m.type), ["thread.create", "message.dispatch", "run.interrupt", "message.dispatch"]);
  assert.equal(calls[0].runtimeMode, "approval-required");
  assert.ok(calls.every((m) => m.threadId === queued.thread));
  assert.equal(calls[1].text, "Run once");
  assert.match(calls[3].text, /interrupted task/);
});

test("queue: the panel manages a thread from its menu and redraws only the cards that changed", async (t) => {
  const dom = new JSDOM('<div data-sidebar="group"></div><li data-thread-item="mac:t1"><div data-sidebar-row="mac:t1"><div><span>First</span></div><div><span></span></div></div></li>', { url: "t3code://app/#/mac/t1", runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  t.after(() => window.close());
  const { document } = window;
  const sent = [];
  Object.assign(window.HTMLDialogElement.prototype, { showModal() { this.open = true; }, close() { this.open = false; } });
  window.__t3plusTell = (_what, { command }) => sent.push(command);
  window.__t3plusReceive = () => {};
  window.__t3plusShowContextMenu = async () => "job-queue:ac";
  window.eval(readFileSync(source("panel.js"), "utf8").replace("__PANEL__", () => JSON.stringify(readFileSync(source("panel.html"), "utf8"))));
  const state = { env: "mac", ac: true, connected: true, limit: 2, projects: [], live: [], threads: [{ thread: "t1", title: "First" }, { thread: "t2", title: "Second" }], jobs: [] };
  const show = () => window.__t3plusReceive({ kind: "jobQueue", state: structuredClone(state) });
  show();
  document.querySelector("[data-sidebar-row]").dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true }));
  assert.equal(await window.__t3plusShowContextMenu([{ id: "rename" }, { id: "snooze" }]), null);
  assert.deepEqual({ ...sent.at(-1) }, { type: "watch", thread: "t1", ac: true });
  document.querySelector("#t3-job-queue-button").click();
  const cards = () => [...document.querySelector("#t3-job-queue").shadowRoot.querySelectorAll(".card")];
  const [first, second] = cards();
  state.jobs = [{ id: "j", thread: "t2", title: "Second", phase: "ready", ac: true, dependsOn: [] }];
  show();
  assert.equal(cards()[0], first);
  assert.notEqual(cards()[1], second);
  assert.match(cards()[1].textContent, /AC only/);
});
