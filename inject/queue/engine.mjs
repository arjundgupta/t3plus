import { spawn } from "node:child_process";
import { once } from "node:events";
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
import { availableThread, canInterrupt, canSend, home, database, dataVersion, dispatch, latest, locate, online, snapshot, thread } from "./t3.mjs";
import { add, track, launch, interrupt } from "./queue.mjs";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  rmSync,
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
const desktop = process.argv.includes("--desktop");
const api = desktop || process.argv.includes("--api");
// Claim the queue before reading it. Otherwise a duplicate engine can wake
// sleeping jobs or overwrite a live engine's newer state on its way out.
if (api) await once(serve(dir + "/cli.sock", cliCommand), "listening");
const state = existsSync(file)
  ? JSON.parse(readFileSync(file))
  : { jobs: [], limit: 2, paused: false };
upgrade(state);
let ready = false;
const peer = connectPeer(dir, desktop || process.argv.includes("--peer"), () => wakeUp());
// A named remote picked by the user stays put even while a job is waiting
// for power or dependencies. Auto placement stays flexible until dispatch.
function bindPeer(job) {
  if (job.assignedHost === "remote" || (!job.assignedHost && job.host === "remote"))
    job.remoteEnv ??= peer.config?.id;
  if (job.migrationRequestedAt && !job.transferred) job.migrationEnv ??= peer.config?.id;
}
for (const job of state.jobs) bindPeer(job);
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
  const tmp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  saved = content;
  savedAt = Date.now();
}
// A rejected submission must not run later on a poll or power change.
function saveSubmission(previousCount) {
  try {
    upgrade(state);
    for (const job of state.jobs.slice(previousCount)) bindPeer(job);
    save();
  } catch (error) {
    state.jobs.length = previousCount;
    throw error;
  }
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
  quiescing = false,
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
  if (m.type === "prepareStop") {
    // Serialized with commands, ticks and starts. After a positive answer no
    // command, poll or power event may launch work before the bridge exits.
    quiescing = !state.jobs.some((j) => !j.registered &&
      (active(j) || j.phase === "suspended" || j.phase === "draining"));
    process.stdout.write(JSON.stringify({ type: "readyToStop", safe: quiescing }) + "\n");
    return;
  }
  if (m.type === "resumeQueue") {
    quiescing = false;
    return;
  }
  if (quiescing && !["sleep", "wake", "power", "resources"].includes(m.type))
    throw Error("The queue is stopping");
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
      "remove",
      "toggle",
      "first",
    ].includes(m.type)
  )
    throw Error("Missing job ID");
  if (m.id && !state.jobs.some((j) => j.id === m.id))
    throw Error("Job not found");
  const j = state.jobs.find((j) => j.id === m.id);
  const previousCount = state.jobs.length;
  if (m.options?.host === "remote" && m.remoteEnv != null && m.remoteEnv !== peer.config?.id)
    throw Error("The paired Mac changed. Select a host again.");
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
      if (opts.host && !j.assignedHost) {
        delete j.remoteEnv;
        bindPeer(j);
      }
      break;
    }
    case "run":
    case "graph": {
      const jobs = graph(state, m.type === "graph" ? m.jobs : [m], db);
      saveSubmission(previousCount);
      return m.type === "graph" ? jobs.map(publicJob) : publicJob(jobs[0]);
    }
    case "register": {
      const job = await register(state, m, db, dir);
      saveSubmission(previousCount);
      return publicJob(job);
    }
    case "migrate":
      migrate(dir, j, peer);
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
        if (j.assignedHost === "remote") await peer.request("cancelThread", j);
        else if (
          (await dispatch(
            interrupt(j, true),
            () => canInterrupt(db, j),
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
      // A lost process cannot be signalled. Stopping tracking must not
      // turn it into a confirmed cancellation eligible for automatic retry.
      if (j.kind === "process" && j.phase === "review") j.trackingOnly = true;
      j.phase = "cancelled";
      j.finishedAt = Date.now();
      j.reason = j.registered || j.trackingOnly ? "Stopped tracking" : "Cancelled";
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
      if (typeof m.text !== "string" || typeof m.ac !== "boolean" ||
          typeof m.project !== "string" ||
          !db.query("select 1 from projection_projects where project_id=? and archived_at is null and deleted_at is null").get(m.project))
        throw Error("Select an open project");
      if (!m.text.trim()) throw Error("Enter a prompt");
      if (m.text.length > 16000) throw Error("Keep the prompt within 16,000 characters");
      if (m.requestId != null && (typeof m.requestId !== "string" || !m.requestId || m.requestId.length > 100))
        throw Error("Invalid request ID");
      if (m.requestId && state.jobs.some((k) => k.requestId === m.requestId)) return;
      if (m.options?.migration)
        throw Error(
          "T3 threads stay on their original host. Only command-line jobs can move.",
        );
      const opts = options(state, { phase: "ready" }, m.options);
      add(state, {
        host: "local",
        ...opts,
        requestId: m.requestId,
        thread: crypto.randomUUID(),
        title: m.text.trim().split("\n")[0].slice(0, 90),
        text: m.text.trim(),
        project: m.project,
        ac: m.ac,
      });
      return saveSubmission(previousCount);
    case "watch": {
      if (typeof m.thread !== "string" || typeof m.ac !== "boolean")
        throw Error("Select a thread and power setting");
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
        if (rows.every((r) => r.held))
          throw Error("Resume the held messages in T3 first");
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
      if (j.registered) throw Error("Registered jobs are only tracked");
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
        if (j.registered || j.trackingOnly || !["failed", "cancelled"].includes(j.phase))
          throw Error(
            "Verify the original process before starting another attempt",
          );
        if (j.assignedHost === "remote" && (!j.remoteEnv || j.remoteEnv !== peer.config?.id))
          throw Error("Reconnect the original Mac before retrying this job");
        j.phase = "ready";
        j.attempt++;
        j.retries++;
        delete j.metrics;
        for (const k of [
          "process",
          "exitCode",
          "finishedAt",
          "startedAt",
          "progress",
          "eta",
          "delivery",
          "deliveredAt",
          "nextDeliveryAt",
          "agentResumedAt",
          "agentFinishedAt",
          "migrationRequestedAt",
          "migrationEnv",
          "outputs",
        ])
          delete j[k];
        break;
      }
      if (["review", "cancelled"].includes(j.phase)) {
        if (state.jobs.some((k) => k !== j && k.thread === j.thread && !terminal(k)))
          throw Error("Already in the queue");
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
          (j.run && !r) || r?.asking ||
          (r && (!["failed", "cancelled", "interrupted"].includes(r.status) ||
            r.id !== j.run))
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

  if (m.type === "watch") return saveSubmission(previousCount);
  if (["resources", "power"].includes(m.type)) return;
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
  if (remote && j.remoteEnv && j.remoteEnv !== peer.config?.id) {
    j.disconnected = true;
    j.reason = "Reconnect the original Mac to manage this job";
    return;
  }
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
    const found = availableThread(db, j.thread);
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
  if (j.remoteEnv && j.remoteEnv !== peer.config?.id) return;
  if (j.sync) {
    j.compatible = true;
    return;
  }
  if (!peer.health.online || j.probeAt > Date.now() - 60000) return;
  j.probeAt = Date.now();
  // A failed git probe must invalidate the old checkout rather than silently
  // reusing its previously compatible revision.
  const { relative, rev } = await descriptor(j);
  j.relative = relative;
  j.rev = rev;
  delete j.incompatibleReason;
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
async function notify(j, connected, version) {
  if (j.phase === "cancelled") return;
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
      await deliver(db, j, save, dispatch, () => version === generation);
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
  if (host === "remote") j.remoteEnv ??= peer.config.id;
  const remoteJob = () => ({ ...j, ac: j.ac || state.settings.profile === "Plugged in" });
  if (action !== "start") {
    if (!threadJob(j)) {
      if (
        action === "stop" &&
        j.migration &&
        j.assignedHost === "local" &&
        !j.transferred &&
        peer.health.online &&
        Date.now() - (j.migrationRequestedAt || Date.now()) < 30000
      ) {
        migrate(dir, j, peer);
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
            (j.ac || state.settings.profile === "Plugged in") &&
            !ac &&
            !asleep &&
            canInterrupt(db, j),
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
        host === "remote" ? remoteJob() : j,
        resume ? "resume" : "start",
        peer,
      );
    } catch (e) {
      if (resume) {
        // A refusal to resume (e.g. the other Mac unplugged) still leaves a
        // live, suspended process. Never lose ownership of it.
        j.phase = "suspended";
        j.reason = e.message;
      } else if (e.rejected || host === "local") {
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
    // If an earlier attempt timed out before its receipt was visible, retry
    // the same T3 command. A confirmed run clears mid during reconciliation.
    j.mid ??= crypto.randomUUID();
    j.sentAt = Date.now();
    j.phase = "sending";
    save();
    if (host === "remote") {
      j.remoteId = j.thread;
      const { r, rows } = await peer.request("thread", remoteJob());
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
      const allowed = () => version === generation && !asleep && !state.paused &&
        (!j.ac || ac) && canSend(db, j);
      if (!allowed() || (await dispatch(send, allowed)) === false)
        j.phase = "ready";
    }
  }
  record(j);
  save();
}
async function tick() {
  if (quiescing || asleep || ac === null) return;
  const version = generation;
  db ??= database();
  const snapshotData = snapshot(db);
  const env = environmentId();
  if (desktop && !ready) {
    ready = true;
    emit({ type: "ready" });
  }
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
      await notify(j, connected, version);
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
  ) {
    const previousPhase = work.job.phase;
    await execute(work, projects, version);
    // Display the transition and fill any remaining slots without waiting
    // for the next poll. Only successful transitions trigger another pass.
    if (work.job.phase !== previousPhase) setImmediate(wakeUp);
  }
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
  if (["sleep", "pause", "power", "wake", "prepareStop", "cancel", "remove", "toggle", "configure", "settings", "limit"].includes(m.type))
    generation++;
  if (m.type !== "remote") return serialize(() => command(m));
  const found = m.host ? await pair(m.host, environmentId()) : null;
  return serialize(() => {
    if (quiescing) throw Error("The queue is stopping");
    if (state.jobs.some((j) => j.assignedHost === "remote" && !terminal(j) &&
      (!found || j.remoteEnv !== found.id)))
      throw Error("Wait for the jobs on the other Mac to finish first");
    save();
    peer.use(found);
    for (const j of state.jobs) {
      bindPeer(j);
      delete j.compatible;
      delete j.probeAt;
    }
    save();
    return remoteView();
  });
}
function receive(line) {
  try {
    const m = JSON.parse(line);
    const reply = (accepted, warning) => {
      if (m?.type === "new" && typeof m.requestId === "string")
        process.stdout.write(JSON.stringify({ requestId: m.requestId, accepted, warning }) + "\n");
    };
    run(m)
      .then(() => reply(true), (e) => {
        reply(false, e.message.slice(0, 180));
        warn(e.message);
      })
      .finally(wakeUp);
  } catch (e) {
    warn(e.message);
  }
}
async function cliCommand(m) {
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
}
if (api) {
  mkdirSync(dir + "/processes", { recursive: true });
  watch(dir + "/processes", { recursive: true }, (_, name) => {
    // A just-spawned command may still be starting when the first inspection
    // returns. Observe its child immediately so power policy can suspend it.
    if (name?.endsWith("child.json") || name?.endsWith("exit.json")) wakeUp();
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
  if (quiescing || asleep) return;
  const working = state.jobs.some((j) => active(j) || j.phase === "suspended" || j.phase === "draining" ||
    (j.nextDeliveryAt && j.nextDeliveryAt <= Date.now()));
  peer.refresh(working);
  locate();
  if (scheduled) return;
  let now;
  try {
    now = fingerprint();
  } catch {
    db?.close();
    db = null;
    return;
  }
  if (!stale && !working && now === seen) return;
  seen = now;
  schedule();
}
setInterval(poll, pollMs);
