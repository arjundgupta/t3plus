import { realpathSync } from "node:fs";
export const defaults = {
  profile: "Interactive",
  slots: 2,
  browsers: 1,
  cpuLimit: 85,
  batteryFloor: 20,
  adaptive: true,
};
const profiles = [
  "Interactive",
  "Battery saver",
  "Plugged in",
  "Overnight",
  "Remote only",
  "Deadline",
];
const workloads = [
  "auto",
  "interactive",
  "browser",
  "build",
  "ml",
  "render",
  "monitor",
  "apple",
];
export const terminal = (j) =>
  ["done", "cancelled", "failed"].includes(j.phase);
export const active = (j) =>
  [
    "running",
    "sending",
    "stopping",
    "starting",
    "migrating",
    "cancelling",
  ].includes(j.phase);
export const threadJob = (j) => !j.kind || j.kind === "thread";
function validate(input, rules) {
  const output = {};
  for (const [key, v] of Object.entries(input ?? {})) {
    if (!Object.hasOwn(rules, key) || !rules[key](v))
      throw Error("Invalid " + key);
    output[key] = v;
  }
  return output;
}
const integer = (lo, hi) => (n) =>
  Number.isSafeInteger(n) && n >= lo && n <= hi;
const bool = (b) => typeof b === "boolean";
export function settings(input) {
  return validate(input, {
    slots: integer(1, 32),
    browsers: integer(1, 16),
    batteryFloor: integer(0, 100),
    cpuLimit: integer(10, 100),
    adaptive: bool,
    profile: (x) => profiles.includes(x),
  });
}
export function options(state, j, input) {
  const opts = validate(input, {
    host: (x) => ["local", "remote", "auto"].includes(x),
    workload: (x) => workloads.includes(x),
    priority: integer(0, 10),
    deadline: (x) => x === null || integer(1, Number.MAX_SAFE_INTEGER)(x),
    estimateMs: (x) => x === null || integer(1, Number.MAX_SAFE_INTEGER)(x),
    exclusive: bool,
    migration: bool,
    dependsOn: (x) =>
      Array.isArray(x) &&
      x.every((i) => typeof i === "string") &&
      new Set(x).size === x.length,
  });
  if (
    opts.host &&
    opts.host !== j.host &&
    (j.assignedHost || j.run || j.phase !== "ready")
  )
    throw Error("Host is pinned after dispatch");
  if (opts.dependsOn) {
    if (
      j.phase !== "ready" &&
      JSON.stringify(opts.dependsOn) !== JSON.stringify(j.dependsOn || [])
    )
      throw Error("Only queued work can change prerequisites");
    const index = new Map(state.jobs.map((job) => [job.id, job]));
    const visited = new Set();
    function check(id) {
      if (id === j.id) throw Error("Dependency cycle");
      if (visited.has(id)) return;
      const job = index.get(id);
      if (!job) throw Error("Missing prerequisite " + id);
      visited.add(id);
      job.dependsOn?.forEach(check);
    }
    opts.dependsOn.forEach(check);
  }
  return opts;
}
export function upgrade(state, now = Date.now()) {
  state.settings = { ...defaults, slots: state.limit, ...state.settings };
  state.version = 2;
  for (const j of state.jobs) {
    j.createdAt ??= now;
    j.kind ??= "thread";
    j.host ??= "local";
    j.priority ??= 5;
    j.workload ??= "auto";
    j.dependsOn ??= [];
    j.attempt ??= 1;
    if (j.run || j.phase === "armed") j.assignedHost ??= "local";
  }
  return state;
}
function workload(j) {
  const observed = j.activity?.kind;
  if (["browser", "build", "ml", "render"].includes(observed)) return observed;
  if (j.workload && j.workload !== "auto") return j.workload;
  const text = [j.title, ...(j.argv || [])].join(" ");
  if (/\b(playwright|puppeteer|chrome|chromium)\b/i.test(text))
    return "browser";
  if (/\b(xnu|xcodebuild|make|bazel|ninja)\b/i.test(text)) return "build";
  if (/\b(mlx|train|pytorch|ml)\b/i.test(text)) return "ml";
  if (/\b(blender|render|ffmpeg)\b/i.test(text)) return "render";
  return "interactive";
}
export function demand(j) {
  const type = workload(j);
  const waiting =
    ["remote", "approval", "model"].includes(j.activity?.kind) ||
    j.status === "waiting";
  const children =
    j.activity?.childActivity?.filter(
      (c) =>
        c.liveProcesses || !["approval", "model", "remote"].includes(c.kind),
    ).length ??
    j.activity?.children ??
    0;
  const reserved = !!(
    j.activity?.liveProcesses ||
    children ||
    j.process?.status === "running"
  );
  const inactive = waiting && !reserved && active(j);
  const heavy = ["build", "ml", "render"].includes(type);
  return {
    type,
    slots: inactive
      ? 0
      : Math.max(
          heavy ? 2 : 1,
          Math.ceil((j.process?.cpu || 0) / 100),
          children,
          j.activity?.liveProcesses || 0,
        ),
    browsers: inactive
      ? 0
      : Math.max(j.activity?.browsers || 0, type === "browser" ? 1 : 0),
    gpu: !inactive && type === "ml",
    heavy,
    exclusive: !inactive && !!j.exclusive,
  };
}
function estimate(j, history) {
  const samples = history
    .filter(
      (a) =>
        a.finishedAt > a.startedAt &&
        a.phase === "done" &&
        a.kind === j.kind &&
        workload(a) === workload(j),
    )
    .slice(-24);
  const durations = samples
    .map((a) => a.finishedAt - a.startedAt)
    .sort((a, b) => a - b);
  j.predictedMs =
    j.estimateMs ||
    durations[Math.floor(durations.length * 0.75)] ||
    { build: 1800000, ml: 3600000, render: 1200000, browser: 300000 }[
      workload(j)
    ] ||
    600000;
  j.estimateSource = j.estimateMs
    ? "manual"
    : samples.length
      ? "history"
      : "default";
  j.expectedMB = Math.max(0, ...samples.map((a) => a.peakMB || 0));
}
function writable(j) {
  if (j.readOnly || j.kind === "external") return null;
  const root = j.cwd || j.workspace;
  if (!root) return null;
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}
function fits(j, host, state, live, resources, ac) {
  const cfg = state.settings,
    d = demand(j),
    remote = host === "remote";
  if (remote && !resources.online) return resources.reason || "Remote Mac offline";
  if (remote && j.remoteEnv && j.remoteEnv !== resources.env)
    return "Reconnect the original Mac or choose a different host";
  if (remote && d.type === "apple") return "Requires Apple Silicon";
  if (remote && resources.compatible !== true)
    return j.incompatibleReason || "Workspace unavailable on the remote Mac";
  if (!remote && cfg.profile === "Remote only") return "Remote only profile";
  if (!ac && (j.ac || cfg.profile === "Plugged in")) return "Waiting for power";
  if (!ac && cfg.profile === "Battery saver" && d.heavy)
    return "Battery saver defers heavy work";
  if (!ac && resources.battery != null && resources.battery <= cfg.batteryFloor)
    return "Low battery";
  const peers = live.filter(
    (k) => (k.assignedHost || "local") === host && k !== j,
  );
  const used = peers.map(demand);
  const root = writable(j);
  if (
    root &&
    [
      ...peers,
      ...state.jobs.filter(
        (k) => k !== j && k.phase === "suspended" && k.assignedHost === host,
      ),
    ].some((k) => {
      const other = writable(k);
      return (
        other &&
        (root === other ||
          root.startsWith(other + "/") ||
          other.startsWith(root + "/"))
      );
    })
  )
    return "Workspace in use";
  if (
    used.some((r) => r.exclusive) ||
    (d.exclusive && used.some((r) => r.slots))
  )
    return "Exclusive job";
  if (d.browsers && used.reduce((n, r) => n + r.browsers, 0) + d.browsers > cfg.browsers)
    return "Browser limit";
  if (d.gpu && (resources.gpu === true || used.some((r) => r.gpu)))
    return "GPU unavailable";
  if (resources.thermal === "critical" || resources.memory === "critical")
    return "Critical host pressure";
  if (cfg.adaptive) {
    if (resources.cpu >= cfg.cpuLimit) return "CPU above limit";
    if (resources.thermal === "serious" || resources.memory === "warning")
      return "Thermal or memory pressure";
    if (
      !remote &&
      resources.freeMB > 0 &&
      resources.freeMB < Math.max(j.expectedMB, d.heavy ? 3072 : 512)
    )
      return "Memory reservation";
  }
  let cap = cfg.slots;
  if (cfg.profile === "Battery saver") cap = 1;
  if (cfg.adaptive && resources.cpu > cfg.cpuLimit - 15)
    cap = Math.max(1, cap - 1);
  const cost = used.reduce(
    (n, r) => n + (cfg.adaptive ? r.slots : Math.max(1, r.slots)),
    0,
  );
  if (cost + Math.min(cap, d.slots) > cap) return "Compute slots occupied";
  return "";
}
export function plan(state, ac, resources = {}, remote = {}, now = Date.now()) {
  const live = state.jobs.filter(active);
  const stop = live.find(
    (j) =>
      j.phase === "running" &&
      j.status !== "waiting" &&
      !j.activity?.approvals &&
      (j.ac || state.settings.profile === "Plugged in") &&
      !(j.assignedHost === "remote" ? remote.ac !== false : ac) &&
      !j.registered &&
      !j.disconnected,
  );
  if (stop) return { job: stop, action: "stop" };
  for (const host of ["local", "remote"]) {
    const res = host === "local" ? resources : remote;
    const running = live.filter((j) => (j.assignedHost || "local") === host);
    const victim = running
      .filter(
        (j) =>
          j.kind === "process" &&
          !j.registered &&
          j.phase === "running" &&
          !j.disconnected &&
          !j.migrationRequestedAt,
      )
      .sort((a, b) => a.priority - b.priority)[0];
    if (
      victim &&
      (res.memory === "critical" ||
        res.thermal === "critical" ||
        (state.settings.adaptive &&
          running.length > 1 &&
          running.reduce((n, k) => n + demand(k).slots, 0) >
            state.settings.slots))
    )
      return { job: victim, action: "yield" };
  }
  const cfg = state.settings;
  const candidates = state.jobs.filter((j) =>
    ["ready", "suspended"].includes(j.phase),
  );
  const reservedHosts = new Set();
  const byId = new Map(state.jobs.map((j) => [j.id, j]));
  for (const j of candidates) {
    estimate(j, state.jobs);
    j.score =
      (j.priority ?? 5) + Math.floor(Math.max(0, now - j.createdAt) / 300000);
    if (j.deadline)
      j.score +=
        Math.max(
          0,
          Math.min(
            30,
            Math.ceil((now + j.predictedMs - j.deadline) / 60000) + 5,
          ),
        ) * (cfg.profile === "Deadline" ? 2 : 1);
  }
  let chosen;
  for (const j of candidates.sort((a, b) => b.score - a.score)) {
    if (threadJob(j) && resources.connected === false) {
      j.reason = "Waiting for T3";
      continue;
    }
    if (j.disconnected) {
      j.reason = "Connection lost · verifying ownership";
      continue;
    }
    const dep = j.dependsOn
      ?.map((id) => byId.get(id))
      .find((k) => k?.phase !== "done");
    const unmet = j.dependsOn?.some((id) => byId.get(id)?.phase !== "done");
    j.reason = state.paused
      ? "Starts paused"
      : unmet
        ? dep?.phase === "failed" || dep?.phase === "cancelled"
          ? "Prerequisite " + dep.phase
          : "Waiting for prerequisite"
        : threadJob(j) && live.filter(threadJob).length >= state.limit
          ? "Active thread limit"
          : "";
    if (j.reason) continue;
    const type = workload(j);
    const prefer =
      cfg.profile === "Remote only" ||
      type === "monitor" ||
      cfg.profile === "Overnight" ||
      (!ac && j.ac) ||
      (type === "browser" && remote.cpu < resources.cpu);
    const hosts = j.assignedHost
      ? [j.assignedHost]
      : j.host === "auto"
        ? prefer
          ? ["remote", "local"]
          : ["local", "remote"]
        : [j.host || "local"];
    const reasons = [];
    for (const host of hosts) {
      const reason = fits(
        j,
        host,
        state,
        live,
        host === "remote" ? { ...remote, compatible: j.compatible } : resources,
        host === "remote" ? remote.ac : ac,
      );
      if (
        reason === "Compute slots occupied" &&
        now - j.createdAt >= 300000 &&
        demand(j).heavy
      )
        reservedHosts.add(host);
      if (!reason && reservedHosts.has(host) && j.phase === "ready") {
        reasons.push("Capacity reserved for older job");
        continue;
      }
      if (reason) {
        reasons.push(reason);
        continue;
      }
      if (!chosen) chosen = { job: j, action: "start", host };
      else j.reason = "Waiting for dispatch";
      j.placement = host;
      break;
    }
    if (reasons.length === hosts.length) j.reason = reasons.join(" · ");
  }
  return chosen;
}
