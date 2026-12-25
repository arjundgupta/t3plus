export const active = ["starting", "running", "preparing", "waiting", "queued"];
export const continuation =
  "Continue the interrupted task in this thread. Check current progress and any side effects first. Resume only unfinished work. If a previous action has an uncertain outcome, ask before repeating it.";
export function add(state, item) {
  if (state.jobs.some((j) => j.thread === item.thread && !["done","cancelled"].includes(j.phase)))
    throw Error("Already in the queue");
  state.jobs.push({
    id: crypto.randomUUID(),
    phase: item.run ? "running" : "base" in item ? "armed" : "ready",
    retries: 0,
    ...item,
  });
}
export function arm(j, r, live) {
  if (!r || r.id === j.base) return;
  if (!r.user && !j.target) {
    j.base = r.id;
    return;
  }
  if (j.target && r.id !== j.target) {
    j.phase = "review";
    j.note = "Thread changed in T3";
    return;
  }
  j.target = r.id;
  if (active.includes(r.status)) {
    j.status = r.status;
    if (r.status !== "running" || r.asking || live !== 1) return;
    j.run = r.id;
    j.phase = "running";
    delete j.base;
    delete j.target;
    return;
  }
  j.phase = r.status === "completed" ? "done" : "review";
  j.note = r.status === "completed" ? "Completed" : r.status;
}
export function reconcile(j, r, now, live = 0) {
  if (j.phase === "armed") arm(j, r, live);
  if (["done", "review", "armed"].includes(j.phase)) return;
  // T3 can acknowledge dispatch before the projection exposes its run.
  // Keep the same message ID while we wait. Never send a second prompt to
  // find out whether the first arrived.
  if (j.phase === "sending" && j.mid && now - j.sentAt < 30000 &&
      (!r || (r.id === j.run && r.mid !== j.mid))) return;
  if (!r) {
    if (j.run || j.phase === "sending") {
      j.phase = "review";
      j.note = "Check delivery in T3";
    }
    return;
  }
  if (j.phase === "sending" && j.mid && r.mid === j.mid) {
    if (j.run) {
      j.retries++;
      delete j.sleepUntil;
      delete j.sleepAt;
    }
    j.run = r.id;
    j.phase = "running";
    delete j.mid;
    delete j.sentAt;
  }
  if (j.run !== r.id) {
    j.phase = "review";
    j.note = "Thread changed in T3";
    return;
  }
  if (active.includes(r.status)) {
    j.status = r.asking ? "waiting" : r.status;
    if (j.phase === "sending") {
      j.phase = "review";
      j.note = "Check delivery in T3";
    }
    if (j.sleepUntil && now > j.sleepUntil) delete j.sleepUntil;
    return;
  }
  if (r.status === "completed") {
    j.phase = "done";
    j.note = "Completed";
    return;
  }
  if (j.phase === "ready") return;
  if (j.phase === "sending") {
    j.phase = "review";
    j.note = "Check delivery in T3";
    return;
  }
  const slept =
    j.sleepUntil &&
    r.status !== "cancelled" &&
    Date.parse(r.end) >= j.sleepAt - 5000 &&
    Date.parse(r.end) <= j.sleepUntil;
  if (
    (j.phase === "stopping" || slept) &&
    ["failed", "interrupted", "cancelled"].includes(r.status) &&
    j.retries < 4
  ) {
    j.phase = "ready";
    j.note = "Resume";
    delete j.sleepUntil;
  } else {
    j.phase = "review";
    j.note = r.status;
  }
}
export function launch(j, modelSelection) {
  const base = { threadId: j.thread, createdBy: "user", creationSource: "web" };
  return [
    {
      ...base,
      type: "thread.create",
      commandId: j.id,
      projectId: j.project,
      title: j.title,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    },
    {
      ...base,
      type: "message.dispatch",
      commandId: j.mid,
      messageId: j.mid,
      text: j.run ? continuation : j.text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    },
  ];
}
export function track(j, r, now, rows) {
  if (
    r?.olderThanBase &&
    !j.run &&
    j.base &&
    (j.phase === "armed" || (j.phase === "review" && j.target === r.id))
  ) {
    j.phase = "armed";
    j.base = r.id;
    delete j.target;
    delete j.note;
  }
  const executing = rows.filter((row) => row.status !== "queued");
  const pending = rows
    .filter((row) => row.status === "queued")
    .map((row) => row.run);
  if (executing.length > 1) {
    j.phase = "review";
    j.note = "Multiple active turns";
    return;
  }
  if (
    j.phase !== "review" &&
    j.phase !== "done" &&
    j.followUps?.includes(r?.id) &&
    j.run !== r.id
  ) {
    j.run = r.id;
    j.phase = "running";
    j.retries = 0;
    delete j.sleepUntil;
    delete j.sleepAt;
    delete j.mid;
    delete j.note;
  }
  if (pending.length || j.followUps?.length) j.followUps = pending;
  // A continuation normally releases T3's hold. If T3 leaves the messages
  // held, stay out of the user's queue and make the required action visible.
  const held = !executing.length && pending.length && rows.every((row) => row.held);
  if (j.phase === "draining") {
    if (r?.id !== j.run) {
      j.phase = "review";
      j.note = "Thread changed in T3";
    } else if (held) {
      j.phase = "review";
      j.note = "Follow-ups are held. Resume them in T3.";
    } else if (!pending.length) j.phase = "done";
    return;
  }
  reconcile(j, r, now, executing.length);
  if (j.phase === "done" && pending.length) {
    j.phase = held ? "review" : "draining";
    if (held) j.note = "Follow-ups are held. Resume them in T3.";
  }
}
export function interrupt(j, cancelling = false) {
  return {
    type: "run.interrupt",
    threadId: j.thread,
    runId: j.run,
    ...(!cancelling && j.followUps?.length ? { holdQueue: true } : {}),
    commandId: crypto.randomUUID(),
    reason: cancelling ? "Cancelled in the job queue" : "T3 Queue • waiting for external power",
  };
}
