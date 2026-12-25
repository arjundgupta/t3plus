import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { collect, deliver, finish, graph, migrate } from "../../inject/queue/jobs.mjs";
import { plan, upgrade } from "../../inject/queue/policy.mjs";
import { cancelProcess, inspectProcess, processPaths, startProcess, writeAtomic, writeOnce } from "../../inject/queue/processes.mjs";
import { interrupt, track } from "../../inject/queue/queue.mjs";
import { Database } from "../../inject/queue/t3.mjs";
import { pack, unpack } from "../../inject/queue/transfer.mjs";
import { until, world } from "./folder-world.mjs";

const bridge = createRequire(import.meta.url)("../../inject/queue/bridge.cjs");
const source = (file) => new URL(`../../inject/queue/${file}`, import.meta.url);

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3plus-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
  db.exec("insert into orchestration_v2_projection_runtime_requests values ('q', 't', 'pending')");
  await deliver(db, done, () => {}, send);
  assert.equal(sent, 0);
  db.exec("delete from orchestration_v2_projection_runtime_requests");
  await deliver(db, done, () => {}, send);
  delete done.deliveredAttempt;
  await deliver(db, done, () => {}, send);
  assert.equal(sent, 1);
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
  migrate(dir, j);
  await startProcess(dir, j);
  while ((await inspectProcess(dir, j)).exitCode !== 75) await sleep(20);
  const peer = { health: { online: true }, request: async () => { throw Object.assign(new Error("mismatch"), { rejected: true }); } };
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

test("queue: switched on in Settings it starts and shows itself, and off it goes, with the rest of config.json kept", { skip: process.platform !== "darwin" }, async (t) => {
  const w = await world(t, { real: true });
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
  const home = folder(t);
  mkdirSync(join(home, "userdata"));
  writeFileSync(join(home, "userdata/environment-id"), "env");
  const db = t3Database(join(home, "userdata/statev2.sqlite"));
  addRun(db, 1, "completed");
  let child;
  let lines;
  const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
  const start = () => {
    child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", source("engine.mjs").pathname], { env: { ...process.env, T3CODE_HOME: home }, stdio: ["pipe", "pipe", "inherit"] });
    lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    send({ type: "power", ac: true });
  };
  const until = async (ready) => {
    for (;;) {
      const state = JSON.parse((await lines.next()).value);
      if (ready(state)) return state;
    }
  };
  t.after(() => child.kill());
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
  db.close();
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
