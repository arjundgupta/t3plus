import { spawn } from "node:child_process";
import { serve } from "./rpc.mjs";
import {
  plan,
  upgrade,
  settings,
  options,
  terminal,
  threadJob,
  active,
  demand,
} from "./policy.mjs";
import {
  graph,
  register,
  processAction,
  collect,
  finish,
  migrate,
  progress,
  deliver,
  publicJob,
} from "./jobs.mjs";
import { activity, measure, summary } from "./telemetry.mjs";
import { connectPeer, descriptor, pair } from "./remote.mjs";
import { processTable } from "./processes.mjs";
import { home, database, dataVersion, dispatch, latest, locate, online, snapshot, thread } from "./t3.mjs";
import { add, track, launch, interrupt } from "./queue.mjs";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  watch,
} from "node:fs";
import { createInterface } from "node:readline";
process.umask(0o077);
const pollMs = 3000;
const metricsSaveMs = 30000;
const warningMs = 10000;
const volatileKeys = new Set(["metrics", "activity", "cpu", "rssMB", "lastActivityAt", "logBytes", "score"]);
const dir = home + "/queue",
  file = dir + "/jobs.json";
mkdirSync(dir, { recursive: true, mode: 0o700 });
const state = existsSync(file)
  ? JSON.parse(readFileSync(file))
  : { jobs: [], limit: 2, paused: false };
upgrade(state);
const desktop = process.argv.includes("--desktop");
const peer = connectPeer(dir, desktop || process.argv.includes("--peer"), () => wakeUp());
let resources = {},
  tail = Promise.resolve(),
  scheduled = false,
  stale = true,
  seen = "",
  saved = "",
  savedAt = 0;
const listeners = new Set();
const durable = () => JSON.stringify(state, (key, value) => (volatileKeys.has(key) ? undefined : value));
function save(content = durable()) {
  writeFileSync(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
  renameSync(file + ".tmp", file);
  saved = content;
  savedAt = Date.now();
}
function saveIfNeeded() {
  const content = durable();
  if (content !== saved || (state.jobs.some(active) && Date.now() - savedAt >= metricsSaveMs)) save(content);
}
function wakeUp() {
  stale = true;
  schedule();
}
let ac = null,
  asleep = !!state.sleepAt,
  db,
  warning = "",
  warningTimer,
  generation = 0,
  previous = "";
function emit(data) {
  const line = JSON.stringify(data);
  if (previous !== line) process.stdout.write(line + "\n");
  previous = line;
}
function warn(text) {
  warning = text.slice(0, 180);
  clearTimeout(warningTimer);
  warningTimer = setTimeout(() => {
    warning = "";
    wakeUp();
  }, warningMs);
  emit({ warning });
}
function wake() {
  for (const j of state.jobs)
    if (j.sleepAt === state.sleepAt && state.sleepAt)
      j.sleepUntil = Date.now() + 120000;
  delete state.sleepAt;
  asleep = false;
  peer.retryNow();
  save();
}
if (asleep) wake();
async function command(m) {
  db ??= database();
  if (["status", "jobs"].includes(m.type) && !m.id)
    return {
      jobs: state.jobs.map(publicJob),
      settings: state.settings,
      limit: state.limit,
      resources,
      remote: remoteView(),
      ac,
      paused: state.paused,
    };
  if (m.type === "stats") return summary(state.jobs);
  if (
    !m.id &&
    [
      "cancel",
      "configure",
      "retry",
      "logs",
      "finish",
      "progress",
      "migrate",
    ].includes(m.type)
  )
    throw Error("Missing job ID");
  if (m.id && !state.jobs.some((j) => j.id === m.id))
    throw Error("Job not found");
  const j = state.jobs.find((j) => j.id === m.id);
  switch (m.type) {
    case "resources":
      resources = m;
      return;
    case "status":
      return publicJob(j);
    case "settings":
      Object.assign(state.settings, settings(m.settings));
      save();
      return state.settings;
    case "configure": {
      const opts = options(state, j, m.options);
      if (opts.migration && (!j.sync || !j.checkpoint))
        throw Error("Only a portable process can migrate");
      Object.assign(j, opts);
      break;
    }
    case "run":
    case "graph": {
      const jobs = graph(state, m.type === "graph" ? m.jobs : [m], db);
      save();
      return m.type === "graph" ? jobs.map(publicJob) : publicJob(jobs[0]);
    }
    case "register": {
      const job = await register(state, m, db, dir);
      save();
      return publicJob(job);
    }
    case "migrate":
      migrate(dir, j);
      break;
    case "logs":
      if (j.kind !== "process" || j.registered || !j.assignedHost)
        throw Error("No managed log");
      return processAction(dir, j, "log", peer);
    case "progress":
      progress(j, m);
      break;
    case "finish":
      if (j.kind !== "external" || terminal(j))
        throw Error("Expected active external job");
      finish(j, m.code);
      break;
    case "cancel": {
      if (terminal(j)) return publicJob(j);
      if (threadJob(j) && active(j)) {
        if (
          j.phase !== "running" ||
          j.status === "waiting" ||
          j.activity?.approvals
        )
          throw Error("Resolve pending requests in T3 first");
        if (j.assignedHost === "remote") await peer.request("stop", j);
        else if (
          (await dispatch(
            interrupt(j),
            () =>
              latest(db, j.thread)?.id === j.run &&
              !latest(db, j.thread)?.asking,
          )) === false
        )
          throw Error("Thread changed");
      } else if (
        !j.registered &&
        j.kind === "process" &&
        (active(j) || j.phase === "suspended") &&
        j.phase !== "migrating"
      ) {
        j.phase = "cancelling";
        save();
        await collect(dir, j, peer, save);
        break;
      }
      j.phase = "cancelled";
      j.finishedAt = Date.now();
      j.reason = j.registered ? "Stopped tracking" : "Cancelled";
      break;
    }
    case "power":
      ac = m.ac;
      break;
    case "sleep":
      asleep = true;
      state.sleepAt = Date.now();
      for (const j of state.jobs)
        if (
          threadJob(j) &&
          j.assignedHost !== "remote" &&
          ["running", "sending"].includes(j.phase)
        )
          j.sleepAt = state.sleepAt;
      break;
    case "wake":
      wake();
      break;
    case "pause":
      state.paused = !state.paused;
      break;
    case "limit":
      if ([1, 2, 3, 4, 5, 6, 7, 8].includes(m.value)) state.limit = m.value;
      break;
    case "new":
      if (!m.text.trim()) return;
      if (m.options?.migration)
        throw Error(
          "T3 threads stay on their original host. Only command-line jobs can move.",
        );
      const opts = options(state, { phase: "ready" }, m.options);
      add(state, {
        host: "auto",
        ...opts,
        thread: crypto.randomUUID(),
        title: m.text.trim().split("\n")[0].slice(0, 90),
        text: m.text.trim(),
        project: m.project,
        ac: m.ac,
      });
      break;
    case "watch": {
      db ??= database();
      const current = latest(db, m.thread);
      const base = current?.id ?? null;
      const rows = snapshot(db).live.filter((r) => r.thread === m.thread);
      const runs = rows.filter((r) => r.status !== "queued");
      const followUps = rows
        .filter((r) => r.status === "queued")
        .map((r) => r.run);
      if (runs.length > 1) throw Error("Multiple active turns in this thread");
      if (runs.length) {
        if (current?.asking || runs[0].status === "waiting")
          throw Error("Answer the pending question in T3 first");
        if (current?.id !== runs[0].run)
          throw Error("The active turn changed. Try again.");
        add(state, { ...runs[0], followUps, ac: m.ac });
        break;
      }
      if (followUps.length) {
        const { thread, title, project } = rows[0];
        add(state, { thread, title, project, base, followUps, ac: m.ac });
        break;
      }
      const idle = thread(db, m.thread);
      if (!idle) throw Error("Select an open thread");
      add(state, { ...idle, base, ac: m.ac });
      break;
    }
    case "toggle":
      if (j) j.ac = !j.ac;
      break;
    case "remove":
      if (state.jobs.some((k) => k.dependsOn.includes(j.id)))
        throw Error("A job depends on this one");
      if (!threadJob(j) && !terminal(j) && j.phase !== "review")
        throw Error("Cancel the process first");
      if (j && !["sending", "stopping"].includes(j.phase))
        state.jobs = state.jobs.filter((k) => k !== j);
      break;
    case "retry":
      if (!threadJob(j)) {
        if (j.registered || !["failed", "cancelled"].includes(j.phase))
          throw Error(
            "Verify the original process before starting another attempt",
          );
        j.phase = "ready";
        j.attempt++;
        j.retries++;
        for (const k of [
          "process",
          "exitCode",
          "finishedAt",
          "startedAt",
          "progress",
          "eta",
          "delivery",
          "deliveredAt",
          "agentResumedAt",
          "agentFinishedAt",
          "migrationRequestedAt",
          "outputs",
        ])
          delete j[k];
        break;
      }
      if (["review", "cancelled"].includes(j.phase)) {
        if (j.assignedHost === "remote")
          throw Error("Check the original thread on the remote Mac before resuming");
        if (!j.run && !j.text) {
          j.phase = "armed";
          j.base = latest(db, j.thread)?.id ?? null;
          delete j.target;
          delete j.finishedAt;
          break;
        }
        const r = latest(db, j.thread, j.base);
        if (
          r &&
          (!["failed", "cancelled", "interrupted"].includes(r.status) ||
            r.id !== j.run)
        )
          throw Error("Thread changed. Check T3 before continuing.");
        delete j.finishedAt;
        j.phase = "ready";
        j.retries = 0;
        delete j.note;
      }
      break;
    case "first":
      if (j?.phase === "ready")
        state.jobs = [j, ...state.jobs.filter((k) => k !== j)];
      break;
  }

  upgrade(state);
  save();
  return j ? publicJob(j) : undefined;
}
const environmentId = () => readFileSync(home + "/userdata/environment-id", "utf8").trim();
function remoteView() {
  if (!peer.config) return null;
  const { projects, ...health } = peer.health;
  return { ...health, name: peer.config.name, host: peer.config.host, env: peer.config.id };
}
async function observe(j, live, table) {
  const remote = j.assignedHost === "remote";
  if (remote && !peer.health.online) {
    j.disconnected = true;
    j.reason = (peer.config?.name ?? "Remote Mac") + " offline · ownership retained";
    return;
  }
  if (!threadJob(j)) {
    if (j.phase === "ready") j.disconnected = false;
    return collect(dir, j, peer, save, table);
  }
  const data = remote ? await peer.request("read", j) : null;
  const r = remote ? data.r : latest(db, j.thread, j.base);
  const rows = remote ? data.rows : live.filter((t) => t.thread === j.thread);
  j.disconnected = false;
  if (j.phase === "running") j.reason = "";
  const was = j.phase;
  track(j, r, Date.now(), rows);
  if (was === "stopping" && j.phase === "ready" && j.metrics)
    j.metrics.interruptions++;
  if (was === "sending" && j.phase === "running" && j.retries && j.metrics)
    j.metrics.resumes++;
  if (j.run) {
    try {
      j.activity = remote ? data.activity : activity(db, j);
      delete j.activity.tool;
    } catch {
      j.activity = { kind: "unknown" };
    }
  }
  if (j.activity?.approvals && j.phase === "running")
    j.reason = "Waiting for approval in T3";
  if (j.phase === "stopping" && Date.now() - j.stopAt > 30000) {
    j.phase = "running";
    warn("Still running in T3. Retrying pause.");
  }
  if (!remote && (j.phase === "armed" || (j.phase === "ready" && j.run))) {
    const found = db
      .query(
        "select 1 from orchestration_v2_projection_threads where thread_id=? and deleted_at is null and archived_at is null",
      )
      .get(j.thread);
    if (
      !found ||
      (j.phase === "ready" && rows.some((t) => t.status !== "queued"))
    ) {
      j.phase = "review";
      j.note = "Thread unavailable or busy";
    }
  }
}
async function placement(j) {
  if (j.project && !j.workspace) {
    try {
      j.workspace = db
        .query(
          "select workspace_root root from projection_projects where project_id=?",
        )
        .get(j.project)?.root;
    } catch {}
  }
  if (
    j.phase !== "ready" ||
    (j.host === "local" && !j.transferred) ||
    j.assignedHost === "local"
  )
    return;
  if (j.sync) {
    j.compatible = true;
    return;
  }
  if (!peer.health.online || j.probeAt > Date.now() - 60000) return;
  j.probeAt = Date.now();
  Object.assign(j, await descriptor(j));
  j.compatible = false;
  if (j.rev && (!threadJob(j) || peer.health.projects.includes(j.relative))) {
    try {
      j.compatible = (await peer.request("probe", j)).compatible;
    } catch (e) {
      j.compatible = false;
      j.incompatibleReason = e.message;
    }
  }
}
function record(j) {
  const now = Date.now();
  if (active(j)) j.startedAt ??= now;
  j.slotsUsed = active(j) ? demand(j).slots : 0;
  if (terminal(j)) j.finishedAt ??= now;
  if (j.metrics?.lastPhase !== j.phase || active(j) || j.phase === "suspended")
    measure(j, j.activity, now);
}
async function notify(j, connected) {
  if (j.registered && j.phase === "cancelled") return;
  if (j.nextDeliveryAt > Date.now()) return;
  if (!j.owner || !connected || asleep || !terminal(j) || j.agentFinishedAt)
    return;
  if (!j.delivery || j.deliveredAttempt !== j.attempt) {
    if (
      state.paused ||
      (!ac && (j.ac || state.settings.profile === "Plugged in")) ||
      state.settings.profile === "Remote only"
    )
      return;
    if (
      state.jobs.some(
        (k) => k.thread === j.owner && !terminal(k) && k.phase !== "armed",
      )
    ) {
      j.delivery = "Waiting for managed owner";
      return;
    }
    try {
      await deliver(db, j, save);
      delete j.nextDeliveryAt;
    } catch (e) {
      j.nextDeliveryAt = Date.now() + 30000;
      j.delivery = "Retrying · " + e.message.slice(0, 90);
      return;
    }
  }
  if (j.deliveredAttempt !== j.attempt) return;
  const row = db
    .query(
      "select r.status,r.completed_at finished from orchestration_v2_projection_messages m join orchestration_v2_projection_runs r on r.run_id=m.run_id where m.thread_id=? and m.message_id=?",
    )
    .get(j.owner, "job-result:" + j.id + ":" + j.attempt);
  if (row && row.status !== "queued") j.agentResumedAt ??= Date.now();
  if (row?.finished) j.agentFinishedAt = Date.parse(row.finished);
}
async function execute({ job: j, action, host }, projects, version) {
  if (action !== "start") {
    if (!threadJob(j)) {
      if (
        action === "stop" &&
        j.migration &&
        !j.transferred &&
        peer.health.online &&
        Date.now() - (j.migrationRequestedAt || Date.now()) < 30000
      ) {
        migrate(dir, j);
        save();
        return;
      }
      j.process = await processAction(dir, j, "pause", peer);
      j.phase = "suspended";
      j.reason =
        action === "yield" ? "Yielded compute capacity" : "Waiting for power";
    } else {
      if (j.activity?.approvals) return;
      j.phase = "stopping";
      j.stopAt = Date.now();
      save();
      if (j.assignedHost === "remote") await peer.request("stop", j);
      else if (
        (await dispatch(
          interrupt(j),
          () =>
            version === generation &&
            j.ac &&
            !ac &&
            !asleep &&
            latest(db, j.thread)?.id === j.run &&
            !latest(db, j.thread)?.asking,
        )) === false
      )
        j.phase = "running";
    }
  } else if (!threadJob(j)) {
    const resume = j.phase === "suspended";
    j.assignedHost = host;
    if (host === "remote") j.remoteId = j.id + "." + j.attempt;
    j.phase = "starting";
    j.startedAt ??= Date.now();
    save();
    try {
      j.process = await processAction(
        dir,
        j,
        resume ? "resume" : "start",
        peer,
      );
    } catch (e) {
      if (e.rejected || host === "local") {
        j.phase = "review";
        j.reason = e.message;
      }
      throw e;
    }
    await collect(dir, j, peer, save);
  } else {
    const project = projects.find((p) => p.id === j.project);
    if (host === "local" && (!project || (!j.run && !project.model))) {
      j.phase = "review";
      j.note = "Check project or model";
      save();
      return;
    }
    j.assignedHost = host;
    j.mid = crypto.randomUUID();
    j.phase = "sending";
    save();
    if (host === "remote") {
      j.remoteId = j.thread;
      const { r, rows } = await peer.request("thread", j);
      track(j, r, Date.now(), rows);
    } else {
      const [create, send] = launch(j, project.model);
      if (
        !j.run &&
        !db
          .query(
            "select 1 from orchestration_v2_projection_threads where thread_id=?",
          )
          .get(j.thread)
      )
        await dispatch(create);
      const allowed = () =>
        version === generation &&
        !asleep &&
        !state.paused &&
        (!j.ac || ac) &&
        latest(db, j.thread)?.id === j.run;
      if (!allowed() || (await dispatch(send, allowed)) === false)
        j.phase = "ready";
      else if (j.run) j.retries++;
    }
  }
  record(j);
  save();
}
async function tick() {
  if (asleep || ac === null) return;
  const version = generation;
  db ??= database();
  const snapshotData = snapshot(db);
  const { projects, live, connected } = snapshotData;
  let processes;
  const table = () => (processes ??= processTable());
  for (const j of state.jobs) {
    try {
      if (!terminal(j) && j.phase !== "review") {
        await observe(j, live, table);
        await placement(j);
      }
      record(j);
      await notify(j, connected);
    } catch (e) {
      j.reason = e.message.slice(0, 180);
      if (j.assignedHost === "remote") j.disconnected = true;
      else warn(j.reason);
    }
  }
  const work = plan(state, ac, { ...resources, connected }, peer.health);
  if (work && work.action === "start" && threadJob(work.job) && !connected)
    work.job.reason = "Waiting for T3";
  saveIfNeeded();
  const env = environmentId();
  emit({
    ...state,
    jobs: state.jobs.map(publicJob),
    ...snapshotData,
    projects: projects.map(({ id, title, model }) => ({ id, title, model: model && { model: model.model } })),
    env,
    warning,
    ac,
    resources,
    remote: remoteView(),
    analytics: summary(state.jobs),
  });
  for (const check of listeners) check();
  if (
    work &&
    version === generation &&
    (!threadJob(work.job) || connected) &&
    !work.job.disconnected
  )
    await execute(work, projects, version);
}
function serialize(fn) {
  const result = tail.then(fn);
  tail = result.catch(() => {});
  return result;
}
function schedule() {
  if (scheduled) return;
  scheduled = true;
  serialize(async () => {
    stale = false;
    try {
      await tick();
    } catch (e) {
      stale = true;
      warn(e.message);
      db?.close();
      db = null;
    } finally {
      scheduled = false;
    }
  });
}
async function run(m) {
  if (m.type !== "remote") return serialize(() => command(m));
  const found = m.host ? await pair(m.host, environmentId()) : null;
  return serialize(() => {
    if (state.jobs.some((j) => j.assignedHost === "remote" && (active(j) || j.phase === "suspended")))
      throw Error("Wait for the jobs on the other Mac to finish first");
    peer.use(found);
    return remoteView();
  });
}
function receive(line) {
  try {
    const m = JSON.parse(line);
    if (["sleep", "pause", "power", "wake"].includes(m.type)) generation++;
    run(m)
      .catch((e) => warn(e.message))
      .finally(wakeUp);
  } catch (e) {
    warn(e.message);
  }
}
if (desktop || process.argv.includes("--api")) {
  serve(dir + "/cli.sock", async (m) => {
    if (m.type === "wait")
      return new Promise((resolve, reject) => {
        const done = (value) => {
          clearTimeout(timer);
          listeners.delete(check);
          resolve(value);
        };
        const timer = setTimeout(() => done({ pending: true }), 24000);
        function check() {
          const j = state.jobs.find((k) => k.id === m.id);
          if (!j) {
            reject(Error("Job not found"));
            done();
          } else if (terminal(j) || j.phase === "review") done(publicJob(j));
        }
        listeners.add(check);
        check();
      });
    if (
      ![
        "status",
        "jobs",
        "stats",
        "run",
        "register",
        "graph",
        "logs",
        "cancel",
        "retry",
        "configure",
        "settings",
        "progress",
        "finish",
        "migrate",
        "remote",
      ].includes(m.type)
    )
      throw Error("Unknown CLI command");
    const result = await run(m);
    if (!["jobs", "status", "stats", "logs"].includes(m.type)) wakeUp();
    return result;
  });
  mkdirSync(dir + "/processes", { recursive: true });
  watch(dir + "/processes", { recursive: true }, (_, name) => {
    if (name?.endsWith("exit.json")) wakeUp();
  });
}
process.on("exit", () => {
  peer.close();
  if (state.jobs.some(active)) save();
});
createInterface({ input: process.stdin })
  .on("line", receive)
  .on("close", () => process.exit());
if (desktop) {
  const power = spawn(process.env.T3_QUEUE_POWER, [], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  createInterface({ input: power.stdout }).on("line", receive);
  power.on("error", () => process.exit(1));
  power.on("exit", () => process.exit(1));
}
function fingerprint() {
  db ??= database();
  return dataVersion(db) + ":" + online();
}
function poll() {
  const working = state.jobs.some(active);
  peer.refresh(working);
  locate();
  if (scheduled) return;
  let now;
  try {
    now = fingerprint();
  } catch {
    db = null;
    return;
  }
  if (!stale && !working && now === seen) return;
  seen = now;
  schedule();
}
setInterval(poll, pollMs);
