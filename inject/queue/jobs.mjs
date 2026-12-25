import fs from "node:fs";
import path from "node:path";
import { terminal, active, options, upgrade, threadJob } from "./policy.mjs";
import {
  startProcess,
  inspectProcess,
  cancelProcess,
  pauseProcess,
  registerProcess,
  readLog,
} from "./processes.mjs";
import { pack } from "./transfer.mjs";
import { cli, jobPath } from "./home.mjs";
import { availableThread, dispatch, pendingRequest } from "./t3.mjs";

export function publicJob(j) {
  const { argv, env, text, relative, rev, ...view } = j;
  if (view.activity) {
    const { tool, ...activity } = view.activity;
    view.activity = activity;
  }
  if (view.metrics) {
    const { failedByRun, lastAt, lastPhase, lastKind, lastChildren, samples, ...metrics } = view.metrics;
    view.metrics = metrics;
  }
  return view;
}
function validateOwner(db, id) {
  if (id && !availableThread(db, id))
    throw Error("Unknown or closed owning thread");
}
export function graph(state, items, db) {
  if (!Array.isArray(items) || !items.length || items.length > 100)
    throw Error("Expected 1–100 jobs");
  const map = new Map();
  const jobs = items.map((m) => {
    const id = crypto.randomUUID();
    if (m.key != null && (typeof m.key !== "string" || !m.key.trim()))
      throw Error("Expected a job key");
    if (m.key) {
      if (map.has(m.key) || state.jobs.some((j) => j.key === m.key))
        throw Error("Duplicate job key");
      map.set(m.key, id);
    }
    validateOwner(db, m.owner);
    if (
      !Array.isArray(m.argv) ||
      !m.argv.length || !m.argv[0] ||
      m.argv.some((a) => typeof a !== "string" || a.includes("\0"))
    )
      throw Error("Provide argv as a string array");
    if (m.ac != null && typeof m.ac !== "boolean") throw Error("Expected a boolean power setting");
    const cwd = fs.realpathSync(m.cwd || process.cwd());
    if (!fs.statSync(cwd).isDirectory()) throw Error("Invalid workspace");
    if (m.sync) pack(cwd, m.sync);
    if (m.checkpoint && (typeof m.checkpoint !== "string" || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(m.checkpoint)))
      throw Error("Checkpoint must be a relative filename");
    return {
      id,
      key: m.key,
      kind: "process",
      phase: "ready",
      argv: m.argv,
      cwd,
      title: String(m.title || path.basename(m.argv[0])),
      createdAt: Date.now(),
      owner: m.owner || null,
      ac: m.ac === true,
      readOnly: m.readOnly === true,
      sync: m.sync,
      checkpoint: m.checkpoint,
      attempt: 1,
      retries: 0,
    };
  });
  const draft = { jobs: [...state.jobs, ...jobs] };
  for (const [i, j] of jobs.entries()) {
    const opts = items[i].options || {};
    const deps = (opts.dependsOn || []).map((x) => map.get(x) || x);
    Object.assign(j, options(draft, j, { ...opts, dependsOn: deps }));
    if (
      j.workload === "monitor" &&
      draft.jobs.some(
        (k) =>
          k !== j &&
          !terminal(k) &&
          k.cwd === j.cwd &&
          JSON.stringify(k.argv) === JSON.stringify(j.argv),
      )
    )
      throw Error("Already monitoring this command");
    if (j.migration && (!j.sync || !j.checkpoint))
      throw Error("Migration needs --sync and --checkpoint");
  }
  state.jobs.push(...jobs);
  upgrade(state);
  return jobs;
}
export async function register(state, m, db, dir) {
  validateOwner(db, m.owner);
  if (!!m.pid === !!m.remoteId) throw Error("Choose one PID or external ID");
  if (m.remoteId && (typeof m.remoteId !== "string" || !m.remoteId.trim()))
    throw Error("Expected an external ID");
  const old = state.jobs.find((j) =>
    m.remoteId
      ? j.remoteId === m.remoteId && j.phase !== "cancelled"
      : j.assignedHost !== "remote" && j.process?.pid === m.pid && !terminal(j),
  );
  if (old) {
    if (m.remoteId && old.kind === "external" && old.owner === m.owner) return old;
    throw Error("Already tracked as " + old.id);
  }
  const j = {
    id: crypto.randomUUID(),
    attempt: 1,
    registered: true,
    kind: m.pid ? "process" : "external",
    owner: m.owner,
    title: String(m.title || m.remoteId || "PID " + m.pid),
    remoteId: m.remoteId,
    assignedHost: "local",
    phase: "running",
    startedAt: Date.now(),
    createdAt: Date.now(),
    ac: false,
    readOnly: true,
  };
  // The engine serializes registration. A prior tracking record may have
  // been cancelled and even removed while its process is still alive.
  if (m.pid) j.process = await registerProcess(dir, j, m.pid,
    (id) => !state.jobs.some((k) => k.id === id && !terminal(k)));
  state.jobs.push(j);
  upgrade(state);
  return j;
}
export function requestPath(dir, j) {
  return path.join(dir, "request-" + j.id + "-" + j.attempt);
}
export function migrate(dir, j, peer) {
  if (
    !j.migration ||
    !j.sync ||
    !j.checkpoint ||
    j.registered ||
    j.assignedHost !== "local" ||
    j.kind !== "process" ||
    j.phase !== "running"
  )
    throw Error(
      "Requires opt-in local process with a portable workspace and cooperative checkpoint",
    );
  fs.writeFileSync(requestPath(dir, j), "checkpoint", { mode: 0o600 });
  j.migrationRequestedAt ??= Date.now();
  j.migrationEnv ??= peer?.config?.id;
  j.reason = "Waiting for checkpoint and exit 75";
}
export function progress(j, m) {
  if (threadJob(j) || !active(j)) throw Error("Job is not active");
  if (m.percent != null) {
    if (!Number.isFinite(m.percent) || m.percent < 0 || m.percent > 100)
      throw Error("Expected 0–100");
    j.progress = m.percent;
    if (m.percent > 0 && j.startedAt)
      j.eta = j.startedAt + ((Date.now() - j.startedAt) * 100) / m.percent;
  }
  if (Number.isFinite(m.eta)) j.eta = m.eta;
  if (m.output)
    j.outputs = [...new Set([...(j.outputs || []), String(m.output)])];
  j.lastReportAt = Date.now();
}
export function finish(j, code) {
  if (!Number.isInteger(code)) throw Error("An exit code is required");
  j.exitCode = code;
  j.finishedAt = Date.now();
  j.phase = code === 0 ? "done" : "failed";
  if (!code) j.progress = 100;
  j.reason = code === 0 ? "Completed" : "Exit " + code;
}
export async function processAction(dir, j, op, peer, table) {
  const remote = j.assignedHost === "remote";
  const key = { id: j.id, attempt: j.attempt };
  if (remote)
    return peer.request(
      op,
      j,
      op === "start" && j.sync
        ? pack(j.cwd, j.transferred ? [...j.sync, j.checkpoint] : j.sync)
        : undefined,
    );
  switch (op) {
    case "inspect":
      return inspectProcess(dir, key, table);
    case "start":
      return startProcess(dir, {
        ...j,
        env: {
          HOME: process.env.HOME,
          USER: process.env.USER,
          LANG: "en_US.UTF-8",
          PATH: jobPath,
          T3_QUEUE_ID: j.id,
          T3_QUEUE_REQUEST: requestPath(dir, j),
          T3_QUEUE_CHECKPOINT: j.checkpoint || "",
        },
      });
    case "pause":
    case "resume":
      return pauseProcess(dir, key, op === "pause");
    case "cancel":
      return cancelProcess(dir, key);
    case "log":
      return readLog((await inspectProcess(dir, key)).log);
  }
}
export async function collect(dir, j, peer, save, table) {
  if (j.kind === "external") {
    j.activity = { kind: "remote" };
    if (Date.now() - (j.lastReportAt || j.startedAt) > 600000)
      j.reason = "No progress report for 10 minutes";
    return;
  }
  if (!active(j) && j.phase !== "suspended") return;
  const op = j.phase === "cancelling" ? "cancel" : "inspect";
  // Never start a local ps scan for a remote or cancelling job.
  const p = await processAction(dir, j, op, peer,
    op === "inspect" && j.assignedHost !== "remote" ? table?.() : undefined);
  j.process = p;
  j.disconnected = false;
  j.peakMB = Math.max(j.peakMB || 0, p.rssMB || 0);
  j.activity = {
    kind: j.workload === "monitor" ? "remote" : "compute",
    liveProcesses: 1,
  };
  if (p.status === "lost") {
    j.phase = "review";
    j.reason = "Process identity lost · " + p.reason;
    return;
  }
  if (p.status === "cancelled" ||
      (op === "cancel" && ["completed", "failed"].includes(p.status))) {
    j.phase = "cancelled";
    j.finishedAt = Date.now();
    j.reason = "Cancelled";
    return;
  }
  if (op === "cancel" || p.cancelRequested) {
    j.phase = "cancelling";
    j.reason = "Waiting for the process to stop";
    return;
  }
  if (p.status === "starting") {
    j.phase = "starting";
    return;
  }
  if (["completed", "failed"].includes(p.status)) {
    if (p.exitCode === 75 && j.migrationRequestedAt && !j.transferred) {
      if (j.phase !== "migrating") {
        j.phase = "migrating";
        save();
      }
      if (!peer.health.online) {
        j.reason = "Checkpoint saved · waiting for the remote Mac";
        return;
      }
      if (j.migrationEnv && j.migrationEnv !== peer.config?.id) {
        j.reason = "Checkpoint saved · reconnect the original Mac";
        return;
      }
      const target = { ...j, attempt: j.attempt + 1 };
      if (!fs.existsSync(path.join(j.cwd, j.checkpoint))) {
        j.phase = "review";
        j.reason = "Checkpoint missing · verify before restarting";
        return;
      }
      try {
        const files = pack(j.cwd, [...j.sync, j.checkpoint]);
        await peer.request("prepare", target, files);
        j.previousAttempt = j.attempt;
        j.assignedHost = "remote";
        j.remoteEnv = peer.config?.id;
        j.attempt = target.attempt;
        j.transferred = true;
        j.phase = "ready";
        j.remoteId = j.id + "." + j.attempt;
        j.reason = "Checkpoint verified on the remote Mac";
        delete j.process;
      } catch (e) {
        if (!e.rejected && e.message.includes("Disconnected")) throw e;
        j.rollback = "Migration rolled back · " + e.message;
        j.reason = j.rollback;
        j.phase = "ready";
        j.attempt++;
        j.migration = false;
        delete j.migrationRequestedAt;
        delete j.migrationEnv;
        delete j.process;
      }
      save();
      return;
    }
    if (p.status === "failed" && p.signal) {
      j.phase = "failed";
      j.finishedAt = Date.now();
      j.reason = "Terminated by " + p.signal;
      return;
    }
    if (p.exitCode === null) {
      j.phase = "review";
      j.reason = "Exit code unknown · " + p.reason;
      return;
    }
    finish(j, p.exitCode);
    return;
  }
  j.phase = p.paused && !j.registered ? "suspended" : "running";
  if (p.orphaned) j.reason = "Runner lost · tracking verified child";
  else if (p.stalled) j.reason = "Possible stall · no output or CPU";
  else if (j.migrationRequestedAt && !j.transferred)
    j.reason = "Waiting for checkpoint and exit 75";
  else j.reason = p.paused ? "Suspended" : j.rollback || "";
}
export async function deliver(db, j, save, send = dispatch, allowed = () => true) {
  if (
    !j.owner ||
    j.phase === "cancelled" ||
    !terminal(j) ||
    j.deliveredAttempt === j.attempt
  )
    return;
  const mid = "job-result:" + j.id + ":" + j.attempt;
  const receipt = db.query(
    "select run_id from orchestration_v2_projection_messages where thread_id=? and message_id=?",
  );
  if (receipt.get(j.owner, mid)) {
    j.delivery = "Delivered";
    j.deliveredAttempt = j.attempt;
    save();
    return;
  }
  const available = () =>
    allowed() && availableThread(db, j.owner) &&
    !receipt.get(j.owner, mid) &&
    !db
      .query(
        "select 1 from orchestration_v2_projection_runs where thread_id=? and status in ('queued','running','waiting','starting','preparing')",
      )
      .get(j.owner) &&
    !pendingRequest(db, j.owner);
  if (!available()) {
    j.delivery = "Waiting for idle owner";
    return;
  }
  j.delivery = "Delivering";
  save();
  const text =
    "Background job " +
    j.id +
    " " +
    j.phase +
    (j.process?.signal ? ". Terminated by " + j.process.signal : ". Exit code " + (j.exitCode ?? "unknown")) +
    ". Use " +
    cli +
    " status " +
    j.id +
    " to inspect results before continuing.";
  const accepted = await send(
    {
      type: "message.dispatch",
      threadId: j.owner,
      commandId: mid,
      messageId: mid,
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
    },
    available,
  );
  if (accepted !== false) {
    j.deliveredAttempt = j.attempt;
    j.delivery = "Delivered";
    j.deliveredAt = Date.now();
    save();
  } else j.delivery = "Waiting for idle owner";
}
