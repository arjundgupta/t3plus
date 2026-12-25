export const kinds = [
  "compute",
  "model",
  "remote",
  "approval",
  "unknown",
  "browser",
  "build",
  "ml",
  "render",
];
const liveRun = ["preparing", "starting", "running", "waiting"];
const liveChild = "('pending','starting','running','waiting')";
const finished = ["done", "review", "failed", "cancelled"];
const working = ["running", "sending", "stopping", "draining"];
const gapMs = 300000;
const commandKinds = [
  [
    "ml",
    /\b(mlx_lm|ollama|llama[-.]?cpp|torchrun|accelerate launch)\b|\b(python3?|uv run)\b.*\b(train|finetune|fine_tune|torch|mlx|transformers|diffusers)\b/,
  ],
  ["render", /\b(ffmpeg|blender|remotion|magick|ffprobe|render)\b/],
  [
    "build",
    /\b(xcodebuild|swiftc|swift (build|test)|cargo (build|test|run)|make|cmake|ninja|gradlew?|tsc|(vite|next|bun) build|(npm|pnpm|yarn|bun) (run )?(build|test)|bun test|go (build|test)|pytest|jest|vitest)\b/,
  ],
  [
    "browser",
    /\b(playwright|puppeteer|chromium|agent-browser|chrome-devtools)\b/,
  ],
  ["remote", /\b(curl|wget|ssh|scp|rsync|gh|git (push|pull|fetch|clone))\b/],
];
const toolKinds = [
  ["browser", /preview_|browser|chrome|playwright|computer|device_/],
  ["render", /html_render|render|ffmpeg/],
  ["model", /delegate_task|thread_wait|task_status|agent/],
];
const priority = [
  "approval",
  "ml",
  "render",
  "build",
  "browser",
  "compute",
  "remote",
  "model",
];
export function classify(item) {
  if (item.type === "command_execution") {
    const text = String(item.input ?? "");
    return (
      commandKinds.find(([, pattern]) => pattern.test(text))?.[0] ?? "compute"
    );
  }
  if (item.type === "dynamic_tool") {
    const name = String(item.tool ?? "");
    return toolKinds.find(([, pattern]) => pattern.test(name))?.[0] ?? "remote";
  }
  return "model";
}
const statements = new WeakMap();
function prepare(db) {
  let cached = statements.get(db);
  if (cached) return cached;
  const items =
    "select type,json_extract(payload_json,'$.input') input,json_extract(payload_json,'$.toolName') tool,json_extract(payload_json,'$.startedAt') since from orchestration_v2_projection_turn_items where thread_id=? and type in ('command_execution','dynamic_tool','subagent') and status in ('pending','running','waiting')";
  cached = {
    run: db.query(
      "select status,json_extract(payload_json,'$.startedAt') startedAt from orchestration_v2_projection_runs where run_id=? and thread_id=?",
    ),
    latest: db.query(
      "select run_id,status,json_extract(payload_json,'$.startedAt') startedAt from orchestration_v2_projection_runs where thread_id=? order by ordinal desc limit 1",
    ),
    approvals: db.query(
      "select count(*) n from orchestration_v2_projection_runtime_requests where thread_id=? and status='pending'",
    ),
    children: db.query(
      "select child_thread_id thread,status in " +
        liveChild +
        " live from orchestration_v2_projection_subagents where thread_id=? and run_id=?",
    ),
    parentItems: db.query(items + " and run_id=?"),
    childItems: db.query(items),
    failed: db.query(
      "select count(*) n from orchestration_v2_projection_turn_items where thread_id=? and run_id=? and type in ('command_execution','dynamic_tool') and status='failed'",
    ),
  };
  statements.set(db, cached);
  return cached;
}
export function activity(db, j) {
  const q = prepare(db);
  const run = j.run ? q.run.get(j.run, j.thread) : q.latest.get(j.thread);
  const runId = j.run ?? run?.run_id;
  const result = {
    kind: "unknown",
    status: run?.status ?? null,
    children: 0,
    childrenTotal: 0,
    failedTools: 0,
    liveProcesses: 0,
    approvals: 0,
    tool: null,
    since: null,
  };
  if (!run || !runId) return result;
  result.failedTools = q.failed.get(j.thread, runId).n;
  const children = q.children.all(j.thread, runId);
  result.childrenTotal = children.length;
  const live = children.filter((c) => c.live);
  result.children = live.length;
  if (!liveRun.includes(run.status)) return result;
  const threads = [j.thread, ...live.map((c) => c.thread).filter(Boolean)];
  result.approvals = threads.reduce((n, t) => n + q.approvals.get(t).n, 0);
  const childItems = live.map((c) =>
    c.thread ? q.childItems.all(c.thread) : [],
  );
  result.childActivity = live.map((c, i) => {
    const items = childItems[i].filter((item) => item.type !== "subagent");
    const kinds = items
      .map(classify)
      .sort((a, b) => priority.indexOf(a) - priority.indexOf(b));
    const approval = c.thread && q.approvals.get(c.thread).n;
    return {
      thread: c.thread,
      kind: approval
        ? "approval"
        : kinds[0] || (c.thread ? "model" : "unknown"),
      liveProcesses: items.filter((item) => item.type === "command_execution")
        .length,
    };
  });
  const items = [
    ...q.parentItems.all(j.thread, runId),
    ...childItems.flat(),
  ].filter((i) => i.type !== "subagent");
  result.liveProcesses = items.filter(
    (i) => i.type === "command_execution",
  ).length;
  result.browsers = items.filter((i) => classify(i) === "browser").length;
  const found = items.map((i) => ({ ...i, kind: classify(i) }));
  if (result.approvals) found.push({ kind: "approval" });
  const top = found.sort(
    (a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind),
  )[0];
  result.kind = top?.kind ?? "model";
  result.tool =
    top?.tool ?? (top?.input ? String(top.input).slice(0, 120) : null);
  result.since = top?.since ? Date.parse(top.since) : null;
  return result;
}
function fresh(j) {
  return {
    createdAt: j.createdAt ?? null,
    queueMs: null,
    firstRunAt: null,
    lastAt: null,
    lastPhase: null,
    lastKind: null,
    lastChildren: 0,
    activeMs: 0,
    childMs: 0,
    suspendedMs: 0,
    gaps: 0,
    kinds: {},
    retries: 0,
    interruptions: 0,
    resumes: 0,
    finishes: 0,
    failedByRun: {},
    failedTools: 0,
    peakChildren: 0,
    cpu: { peak: 0, sum: 0, samples: 0 },
    peakMemMB: 0,
    samples: 0,
    finishedAt: null,
    outcome: null,
  };
}
export function measure(j, a, now) {
  const m = (j.metrics ??= fresh(j));
  m.createdAt ??= j.createdAt ?? now;
  const was = m.lastPhase;
  const dt = m.lastAt == null ? 0 : Math.max(0, now - m.lastAt);
  if (dt > gapMs) m.gaps++;
  else if (working.includes(was)) {
    m.activeMs += dt;
    m.childMs += dt * m.lastChildren;
    const kind = m.lastKind ?? "unknown";
    m.kinds[kind] = (m.kinds[kind] ?? 0) + dt;
  } else if (was === "suspended") m.suspendedMs += dt;
  const phase = j.phase;
  if (working.includes(phase)) {
    m.firstRunAt ??= j.startedAt ?? now;
    m.queueMs ??= Math.max(0, m.firstRunAt - m.createdAt);
    if (was === "suspended" || finished.includes(was)) m.resumes++;
    if (finished.includes(was)) m.finishedAt = m.outcome = null;
  }
  if (phase === "suspended" && working.includes(was)) m.interruptions++;
  if (finished.includes(phase) && !m.finishedAt) {
    m.finishedAt = j.finishedAt ?? now;
    m.outcome = phase === "done" ? "completed" : phase;
    m.finishes++;
  }
  m.retries = Math.max(m.retries, j.retries ?? 0);
  if (a && j.run)
    m.failedByRun[j.run] = Math.max(
      m.failedByRun[j.run] ?? 0,
      a.failedTools ?? 0,
    );
  m.failedTools = Object.values(m.failedByRun).reduce((s, n) => s + n, 0);
  const live = working.includes(phase);
  m.lastKind = live
    ? phase === "running"
      ? (a?.kind ?? "unknown")
      : "unknown"
    : null;
  m.lastChildren = live ? (a?.children ?? 0) : 0;
  m.peakChildren = Math.max(m.peakChildren, m.lastChildren);
  const cpu = live ? j.process?.cpu : undefined;
  if (Number.isFinite(cpu)) {
    m.cpu.peak = Math.max(m.cpu.peak, cpu);
    m.cpu.sum += cpu;
    m.cpu.samples++;
  }
  const rss = live ? j.process?.rssMB : undefined;
  if (Number.isFinite(rss)) m.peakMemMB = Math.max(m.peakMemMB, rss);
  m.lastPhase = phase;
  m.lastAt = now;
  m.samples++;
  return m;
}
function interval(j, now) {
  const m = j.metrics;
  const start = j.startedAt ?? m?.firstRunAt;
  if (start == null) return null;
  const end =
    j.finishedAt ??
    m?.finishedAt ??
    (working.includes(j.phase) ? now : (m?.lastAt ?? null));
  if (end == null || end < start) return null;
  return [start, end];
}
function union(spans) {
  let total = 0;
  let cursor = -Infinity;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    const from = Math.max(start, cursor);
    if (end > from) total += end - from;
    cursor = Math.max(cursor, end);
  }
  return total;
}
const hours = (ms) => Math.round((ms / 3600000) * 1000) / 1000;
export function summary(jobs, now = Date.now()) {
  const spans = [];
  const kindMs = {};
  let measuredMs = 0;
  let estimatedMs = 0;
  let childMs = 0;
  let queueSum = 0;
  let queued = 0;
  const totals = {
    jobs: jobs.length,
    measured: 0,
    estimated: 0,
    unknown: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    review: 0,
    retries: 0,
    interruptions: 0,
    resumes: 0,
    failedTools: 0,
    peakCpu: 0,
    peakMemMB: 0,
    peakChildren: 0,
  };
  for (const j of jobs) {
    const m = j.metrics;
    const span = interval(j, now);
    if (span) spans.push(span);
    if (m?.samples > 1 && m.activeMs + m.childMs > 0) {
      totals.measured++;
      const tail =
        working.includes(j.phase) && m.lastAt != null && now - m.lastAt <= gapMs
          ? now - m.lastAt
          : 0;
      measuredMs += m.activeMs + tail;
      childMs += m.childMs + tail * m.lastChildren;
      for (const [kind, ms] of Object.entries(m.kinds))
        kindMs[kind] = (kindMs[kind] ?? 0) + ms;
    } else if (span) {
      totals.estimated++;
      estimatedMs += span[1] - span[0];
    } else totals.unknown++;
    if (m?.queueMs != null) {
      queueSum += m.queueMs;
      queued++;
    }
    const outcome = m?.outcome ?? (j.phase === "done" ? "completed" : j.phase);
    if (outcome in totals) totals[outcome]++;
    totals.retries += m?.retries ?? j.retries ?? 0;
    totals.interruptions += m?.interruptions ?? 0;
    totals.resumes += m?.resumes ?? 0;
    totals.failedTools += m?.failedTools ?? 0;
    totals.peakCpu = Math.max(totals.peakCpu, m?.cpu.peak ?? 0);
    totals.peakMemMB = Math.max(totals.peakMemMB, m?.peakMemMB ?? 0);
    totals.peakChildren = Math.max(totals.peakChildren, m?.peakChildren ?? 0);
  }
  const agentMs = measuredMs + childMs + estimatedMs;
  const elapsedMs = union(spans);
  const kindHours = {};
  for (const [kind, ms] of Object.entries(kindMs)) kindHours[kind] = hours(ms);
  return {
    ...totals,
    agentHours: hours(agentMs),
    measuredAgentHours: hours(measuredMs + childMs),
    estimatedAgentHours: hours(estimatedMs),
    childHours: hours(childMs),
    elapsedHours: hours(elapsedMs),
    estimatedSavedHours: hours(Math.max(0, agentMs - elapsedMs)),
    savedIsEstimate: totals.estimated > 0 || totals.unknown > 0,
    queueDelayMinutes: queued
      ? Math.round(queueSum / queued / 600) / 100
      : null,
    kindHours,
  };
}
