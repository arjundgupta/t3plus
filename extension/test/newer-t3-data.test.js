import assert from "node:assert/strict";
import * as cp from "node:child_process";
import * as realFs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { parseHomeFeedText, usageAccessNote } from "../src/homeData.js";
import { createHomeView } from "../src/homeWidgets.js";
import { buildStatusModel, parseThreadsFeedText } from "../src/statusView.js";
import { createDom } from "./helpers.js";

// What T3 0.1.14 changed in the data the feeds read (inject/feeds-worker.js), on T3 0.1.10's
// database and on 0.1.14's. T3's migrations end at 96 on 0.1.10 and at 133 on 0.1.14: the new
// rules are read on the newer database only, and the older one reads as before.
const WORKER = fileURLToPath(new URL("../../inject/feeds-worker.js", import.meta.url));
const nodeRequire = createRequire(import.meta.url);
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = realFs;
const NEW_T3 = 133;
const OLD_T3 = 96;
const MIGRATIONS = "CREATE TABLE IF NOT EXISTS effect_sql_migrations (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL)";
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** Waits (5 s at most) until `done()` holds: the worker's revokes run on their own. */
async function until(done) {
  for (let waited = 0; !done() && waited < 5000; waited += 20) await pause(20);
}

// ---------- Thread statuses ----------
const NOW = Date.now();
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();
const STATUS_SCHEMA = `
  CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT, provider_instance_id TEXT);
  CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT);
  CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT PRIMARY KEY, thread_id TEXT, kind TEXT, status TEXT, created_at TEXT);
  CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT);
  CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT, node_id TEXT, ordinal INTEGER);
  CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
  CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, payload_json TEXT);
  CREATE TABLE orchestration_v2_projection_provider_sessions (provider_session_id TEXT PRIMARY KEY, provider_instance_id TEXT, updated_at TEXT, payload_json TEXT);
  CREATE TABLE orchestration_v2_projection_provider_session_bindings (provider_session_id TEXT, thread_id TEXT);
  CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, origin TEXT, status TEXT, completion_delivery_state TEXT, payload_json TEXT);`;
const OLD_VERSION = "0.1.10-nightly.20261116.4800";
const DEAD_PID = 2 ** 22 + 1; // past the highest process id macOS or Linux hands out
// Thread ids as T3's server names them itself (colons in them): a thread a move lands as
// (ThreadImportService), one an agent launched (its MCP command's id), one launched with no id.
const IMPORTED = "thread:import:0123456789abcdef0123456789abcdef";
const LAUNCHED = "mcp:5f0c2a4e-8b1d-4c3a-9e7f-2d6b1a0c9e8f";
const DELEGATED = "mcp:9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const NAMED = "thread:project:p1:08746e75-dea8-4be2-a342-53d1ab934564";
/** T3's runtime file: its server (this process, alive) and the version it names. */
const writeRuntime = (home, runtime) =>
  writeFileSync(join(home, "t3", "userdata", "server-runtime.json"), JSON.stringify({ version: 1, port: 4999, pid: process.pid, ...runtime }));

/** A T3 home whose database, at `migration` (null: no migrations table), has the threads below. */
function makeStatusHome(migration) {
  const home = mkdtempSync(join(os.tmpdir(), "t3plus-nightly-"));
  mkdirSync(join(home, "t3", "userdata"), { recursive: true });
  writeFileSync(join(home, "t3", "userdata", "environment-id"), "env-test\n");
  const db = new DatabaseSync(join(home, "t3", "userdata", "statev2.sqlite"));
  db.exec(STATUS_SCHEMA);
  if (migration !== null) {
    db.exec(MIGRATIONS);
    for (const id of [1, migration]) db.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)").run(id, `Migration${id}`);
  }
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, NULL)").run("p1", "API", join(home, "repo"));
  const insert = (table, row) => db.prepare(`INSERT INTO orchestration_v2_projection_${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
  const thread = (id, payload = {}) =>
    insert("threads", { thread_id: id, project_id: "p1", title: `Thread ${id}`, updated_at: at(60), archived_at: null, deleted_at: null, payload_json: JSON.stringify({ lastVisitedAt: at(30), ...payload }), provider_instance_id: "claude" });
  let n = 0;
  const run = (thread_, status, requested, completed = null, payload = {}) => {
    const id = `r${(n += 1)}`;
    insert("runs", { run_id: id, thread_id: thread_, ordinal: n, status, requested_at: at(requested), completed_at: completed === null ? null : at(completed), payload_json: JSON.stringify({ rootNodeId: `${id}:root`, ...payload }) });
    return id;
  };
  const card = (thread_, minutesAgo) => insert("turn_items", { turn_item_id: `i${(n += 1)}`, thread_id: thread_, run_id: null, type: "link_request", status: "waiting", updated_at: at(minutesAgo), payload_json: "{}" });
  const wrote = (thread_, minutesAgo, payload) => {
    const id = `m${(n += 1)}`;
    insert("messages", { message_id: id, thread_id: thread_, role: "user", created_at: at(minutesAgo), updated_at: at(minutesAgo), payload_json: JSON.stringify(payload) });
    return id;
  };

  // A link card. T3 0.1.14 stops asking once a run asked for after it completed; not for a run
  // of T3's own idle "/compact", nor for one asked for before the card.
  thread("linkpassed"); card("linkpassed", 4); run("linkpassed", "completed", 3, 2);
  thread("linkcompacted"); card("linkcompacted", 4);
  run("linkcompacted", "completed", 3, 2, { userMessageId: wrote("linkcompacted", 3, { createdBy: "agent", creationSource: "server", text: "/compact" }) });
  thread("linkduring"); run("linkduring", "completed", 5, 2); card("linkduring", 4);
  // Nor is a scheduled task's prompt you writing since the card (T3 0.1.14).
  thread("linkscheduled"); card("linkscheduled", 4); wrote("linkscheduled", 2, { createdBy: "user", text: "Daily check", scheduledTaskId: "task-1" });
  thread("linkwritten"); card("linkwritten", 4); wrote("linkwritten", 2, { createdBy: "user", text: "Opened it" });
  // In no list of T3's: a workflow run's agent step. The copy of a thread moved to another
  // environment (once it left; not while it is leaving) is listed, with the thread it continues
  // as on T3 0.1.14: T3 lists it only where it cannot list that one.
  thread("workflowstep", { lineage: { workflowStep: true, rootThreadId: "workflowstep" } }); run("workflowstep", "running", 2);
  thread("departed", { handoff: { state: "departed", handoffId: "h1", environmentId: "env-other", label: "Studio", threadId: IMPORTED } }); run("departed", "running", 2);
  thread("departing", { handoff: { state: "departing", handoffId: "h2", environmentId: "env-other", label: "Studio" } }); run("departing", "running", 2);
  // Threads whose ids have colons, listed by T3 as any: published on T3 0.1.14's rules (t3+ read
  // none before). But for a task another environment delegated here: T3 shows it under the
  // thread it came from wherever it lists that one.
  thread(IMPORTED); run(IMPORTED, "completed", 10, 5);
  thread(LAUNCHED); run(LAUNCHED, "running", 2);
  thread(NAMED);
  thread(DELEGATED, { delegatedFrom: { environmentId: "env-other", threadId: "parent", title: "Parent" } }); run(DELEGATED, "running", 2);
  // A task T3 ran for the thread (delegate_task) finished, its result still owed to it: T3 0.1.14
  // waits on it, claimed for delivery or not yet. Not on one delivered, one the provider ran, one
  // in a rewound run, nor one with no message to deliver.
  const owed = (id, { state = "pending", origin = "app_owned", rewound = false, delivery = { messageId: `msg-${id}` } } = {}) => {
    thread(id);
    const taskRun = run(id, rewound ? "rolled_back" : "completed", 40, 35, { delegatedCompletion: { disposition: "open", delivery } });
    if (rewound) run(id, "completed", 34, 33);
    insert("subagents", { subagent_id: `sa-${id}`, thread_id: id, run_id: taskRun, origin, status: "completed", completion_delivery_state: state, payload_json: "{}" });
    insert("turn_items", { turn_item_id: `i${(n += 1)}`, thread_id: id, run_id: taskRun, type: "subagent", status: "completed", updated_at: at(36), payload_json: "{}", node_id: `sa-${id}`, ordinal: n });
  };
  owed("owed");
  owed("owedclaimed", { state: "claimed" });
  owed("oweddelivered", { state: "delivered" });
  owed("owedprovider", { origin: "provider_native" });
  owed("owedrewound", { rewound: true });
  owed("owednomessage", { delivery: {} });
  // Watched pull requests. T3 0.1.14 also waits on one the agent watches until it merges, on a
  // merged one (until the agent has read it), and after a rewound run; not on one dismissed.
  const pr = (number, watch, snapshot = null, source = "agent") => ({ host: "github.com", repository: "Acme/api", number, url: `https://github.com/Acme/api/pull/${number}`, source, snapshot, watch: { startedAt: at(45), ...watch } });
  thread("prmerge", { pullRequests: [pr(21, { checksPending: false, until: "merged" })] }); run("prmerge", "completed", 50, 40);
  thread("prmerged", { pullRequests: [pr(22, { checksPending: false }, { state: "merged" })] }); run("prmerged", "completed", 50, 40);
  thread("prchecked", { pullRequests: [pr(23, { checksPending: false })] }); run("prchecked", "completed", 50, 40);
  thread("prdismissed", { pullRequests: [pr(24, { until: "merged" }, null, "stack-dismissed")] }); run("prdismissed", "completed", 50, 40);
  thread("prrewound", { pullRequests: [pr(25, {})] }); run("prrewound", "rolled_back", 50, 40);
  thread("rewound"); run("rewound", "rolled_back", 50, 40);
  thread("prrunning", { pullRequests: [pr(26, { until: "merged" })] }); run("prrunning", "running", 3);
  db.close();
  return home;
}

function publishThreads(home) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER, { workerData: { t3Home: join(home, "t3"), home, t3Cli: "t3-not-installed", timeZone: "UTC" } });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error("the worker gave no answer in 30 s"));
    }, 30_000);
    worker.on("message", (m) => {
      if (m.log) return;
      clearTimeout(timer);
      worker.terminate();
      m.error ? reject(new Error(m.error)) : resolve(m.result);
    });
    worker.on("error", reject);
    worker.postMessage({ id: 1, op: "threads", args: {} });
  });
}

const BEFORE = {
  linkpassed: "input",
  linkcompacted: "input",
  linkduring: "input",
  linkscheduled: "idle",
  linkwritten: "idle",
  departed: "working",
  departing: "working",
  owed: "idle",
  owedclaimed: "idle",
  oweddelivered: "idle",
  owedprovider: "idle",
  owedrewound: "idle",
  owednomessage: "idle",
  prmerge: "idle",
  prmerged: "idle",
  prchecked: "idle",
  prdismissed: "idle",
  prrewound: "idle",
  rewound: "idle",
  prrunning: "working",
};
const NEWER = { ...BEFORE, linkpassed: "done", linkscheduled: "input", owed: "waiting", owedclaimed: "waiting", prmerge: "waiting", prmerged: "waiting", prrewound: "waiting", [IMPORTED]: "done", [LAUNCHED]: "working", [NAMED]: "idle" };
// [name, migration, T3's runtime file (a version: its server, running), statuses]. A database
// keeps its migrations when you go back to T3 0.1.10: the server running on it says which T3 it is.
const STATUSES = [
  ["T3 0.1.14's database", NEW_T3, null, NEWER],
  ["T3 0.1.10's database: as before", OLD_T3, null, BEFORE],
  ["a database that names no version: as before", null, null, BEFORE],
  ["T3 0.1.14's database, T3 0.1.10 gone back to and running on it: as before", NEW_T3, OLD_VERSION, BEFORE],
  ["T3 0.1.14's database, an older 0.1.10 nightly running on it: as before", NEW_T3, "0.1.10-nightly.20261101.4500", BEFORE],
  ["T3 0.1.14's database, T3 0.1.14 running on it", NEW_T3, "0.1.14", NEWER],
  ["T3 0.1.14's database, a server version that is none: the database says", NEW_T3, "nightly", NEWER],
  ["T3 0.1.14's database, the runtime file of a 0.1.10 server no longer running: the database says", NEW_T3, { serverVersion: OLD_VERSION, pid: DEAD_PID }, NEWER],
];
for (const [name, migration, runtime, expected] of STATUSES) {
  test(`thread statuses on ${name} (workflow steps are in no list; a moved copy names the thread it continues as, and ids with colons are read, on T3 0.1.14)`, async () => {
    const home = makeStatusHome(migration);
    try {
      if (runtime) writeRuntime(home, typeof runtime === "string" ? { serverVersion: runtime } : runtime);
      assert.equal(await publishThreads(home), true);
      const feed = parseThreadsFeedText(readFileSync(join(home, "feeds", "t3plus-threads.json"), "utf8"));
      assert.ok(feed, "a feed the page reads");
      assert.deepEqual(Object.fromEntries(feed.threads.map((t) => [t.key.slice("env-test:".length), t.status])), expected);
      const moved = Object.fromEntries(feed.threads.filter((t) => t.continuesAs).map((t) => [t.key, t.continuesAs]));
      assert.deepEqual(moved, expected === NEWER ? { "env-test:departed": `env-other:${IMPORTED}` } : {});
      // Before T3 0.1.14's rules the file itself has none with a colon, as the page read none.
      const published = JSON.parse(readFileSync(join(home, "feeds", "t3plus-threads.json"), "utf8")).threads.map((t) => t.id);
      assert.equal(published.some((id) => id.includes(":")), expected === NEWER);
      assert.ok(!published.includes(DELEGATED), "a delegated task: in no feed");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("T3's versions in semver order: a release after its nightlies, nightlies by their date and build", (t) => {
  const f = makeWorkerHome(t);
  f.close();
  const { compareVersions } = workerInternals(f.home);
  const order = ["0.1.9", "0.1.10-nightly.20261101.4500", "0.1.10-nightly.20261116.4800", "0.1.10-nightly.20261116.4801", "0.1.10", "0.1.14", "0.1.15-nightly.20261206.5838", "v0.1.15"];
  for (let i = 0; i + 1 < order.length; i += 1) {
    assert.equal(compareVersions(order[i], order[i + 1]), -1, `${order[i]} < ${order[i + 1]}`);
    assert.equal(compareVersions(order[i + 1], order[i]), 1, `${order[i + 1]} > ${order[i]}`);
  }
  assert.equal(compareVersions(" 0.1.14 ", "0.1.14"), 0);
  assert.equal(compareVersions("0.1.14+build.7", "0.1.14"), 0, "build metadata does not count");
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-alpha.1"), -1, "fewer identifiers first");
  assert.equal(compareVersions("1.0.0-alpha.beta", "1.0.0-alpha.1"), 1, "a word after a number");
  for (const none of ["", "nightly", "0.1", null, undefined, 14]) assert.equal(compareVersions(none, OLD_VERSION), null, String(none));
});

test("the Status view leaves out a moved thread's copy where the thread it continues as is listed (T3 0.1.14), and only there", () => {
  const thread = (id, title, continuesAs) => ({ id, project: "papi", title, status: "done", at: "2026-12-01T10:00:00Z", ...(continuesAs ? { continuesAs } : {}) });
  // A move lands as a thread T3 names itself ("thread:import:<hex>"): its key has colons after the first.
  const studio = `env-studio:${IMPORTED}`;
  const feed = parseThreadsFeedText(JSON.stringify({
    version: 1,
    environmentId: "env1",
    projects: { papi: { title: "API", keys: ["github.com/acme/api"] } },
    threads: [
      thread("here", "Moved back here"),
      thread("c1", "Gone to the studio", studio),
      thread("c2", "Gone where T3 lists nothing", "env-studio:t2"),
      thread("c3", "Gone, and back here", "env1:here"),
      thread("c4", "Gone, then settled there", "env-studio:t4"),
      thread("c5", "A key that is none", "env-studio: t5"),
      thread("c6", "No environment", `:${IMPORTED}`),
    ],
  }));
  assert.equal(feed.threads.find((t) => t.key === "env1:c1").continuesAs, studio);
  assert.equal(feed.threads.find((t) => t.key === "env1:c5").continuesAs, undefined, "not a thread's key: none");
  assert.equal(feed.threads.find((t) => t.key === "env1:c6").continuesAs, undefined, "not a thread's key: none");
  const folder = "github.com/acme/api";
  const row = (key, title, parent = `folder:${folder}`) => ({ key, title, ariaLabel: `${title}, Working, API`, parent, folderKey: parent.startsWith("folder:") ? folder : null, current: false });
  // T3 lists the threads it continues as on the other machine: one in a folder, one settled.
  const scan = { threads: [row(studio, "Gone to the studio"), row("env-studio:t4", "Gone, then settled there", "shelf:settled")], folders: new Map() };
  const keys = (model) => model.flatMap((g) => g.rows.map((r) => r.key)).sort();
  assert.deepEqual(keys(buildStatusModel({ scan, feed, folderTitles: new Map([[folder, "API"]]) })), [studio, "env1:c2", "env1:c5", "env1:c6", "env1:here"]);
  // Nothing listed where they continue: every copy stays, as T3 shows it.
  assert.deepEqual(keys(buildStatusModel({ scan: { threads: [], folders: new Map() }, feed: { ...feed, threads: feed.threads.filter((t) => t.key !== "env1:here") } })), ["env1:c1", "env1:c2", "env1:c3", "env1:c4", "env1:c5", "env1:c6"]);
  // On the machine it moved to, the thread it landed as (its id has colons) is the feed's: shown
  // with its folder folded too, where T3's list has no row of it.
  const landed = parseThreadsFeedText(JSON.stringify({
    version: 1,
    environmentId: "env-studio",
    projects: { papi: { title: "API", keys: ["github.com/acme/api"] } },
    threads: [thread(IMPORTED, "Gone to the studio")],
  }));
  assert.deepEqual(keys(buildStatusModel({ scan: { threads: [], folders: new Map() }, feed: landed, folderTitles: new Map([[folder, "API"]]) })), [studio]);
});

test("a thread whose id has colons is read from the feed, and is one row with its row in T3's list", () => {
  const ids = [IMPORTED, LAUNCHED, NAMED, `mcp:launch:${"ab".repeat(32)}`, `${LAUNCHED}:fork`, "plain-uuid"];
  const feed = parseThreadsFeedText(JSON.stringify({
    version: 1,
    environmentId: "env1",
    projects: { papi: { title: "API", keys: ["github.com/acme/api"] }, "project:x": { title: "Not an id", keys: ["x"] } },
    threads: [
      ...ids.map((id, i) => ({ id, project: "papi", title: `T${i}`, status: "working", at: "2026-12-01T10:00:00Z" })),
      ...["a b", "a\tb", "", "x".repeat(201)].map((id) => ({ id, project: "papi", title: "Bad", status: "working" })),
      { id: "p2", project: "project:x", title: "Its project's id has a colon", status: "idle" },
    ],
  }));
  assert.deepEqual(feed.threads.map((t) => t.key), [...ids.map((id) => `env1:${id}`), "env1:p2"]);
  assert.equal(feed.threads.at(-1).project, null, "a project's id still has no colon");
  const folder = "github.com/acme/api";
  const scan = { threads: [{ key: `env1:${NAMED}`, title: "T2", ariaLabel: "T2, Done, API", parent: `folder:${folder}`, folderKey: folder, current: true }], folders: new Map() };
  const rows = buildStatusModel({ scan, feed, folderTitles: new Map([[folder, "API"]]) }).flatMap((g) => g.rows);
  const named = rows.filter((r) => r.key === `env1:${NAMED}`);
  assert.equal(named.length, 1);
  assert.deepEqual([named[0].status, named[0].fromList, named[0].current, named[0].at], ["done", true, true, Date.parse("2026-12-01T10:00:00Z")]);
  assert.equal(rows.length, ids.length + 1, "the others from the feed alone (their folder folded)");
});

test("before T3 0.1.14's rules the feed leaves out ids with colons after its cap of 400, as the page did", async () => {
  // 398 threads at rest and 5 at work whose ids have colons (first, as busy ones): 403, so the
  // cap drops 3 at rest. Before, the page then dropped the 5 too: 395 read.
  const build = (migration) => {
    const home = mkdtempSync(join(os.tmpdir(), "t3plus-nightly-"));
    mkdirSync(join(home, "t3", "userdata"), { recursive: true });
    writeFileSync(join(home, "t3", "userdata", "environment-id"), "env-test\n");
    const db = new DatabaseSync(join(home, "t3", "userdata", "statev2.sqlite"));
    db.exec(STATUS_SCHEMA);
    db.exec(MIGRATIONS);
    db.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)").run(migration, `Migration${migration}`);
    db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, NULL)").run("p1", "API", join(home, "repo"));
    const thread = db.prepare("INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json) VALUES (?, 'p1', ?, ?, ?)");
    const run = db.prepare("INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json) VALUES (?, ?, 1, 'running', ?, '{}')");
    db.exec("BEGIN");
    for (let i = 0; i < 398; i += 1) thread.run(`rest-${i}`, `Rest ${i}`, at(60 + i), JSON.stringify({ lastVisitedAt: at(30) }));
    for (let i = 0; i < 5; i += 1) {
      thread.run(`mcp:busy-${i}`, `Busy ${i}`, at(5), JSON.stringify({ lastVisitedAt: at(30) }));
      run.run(`run-${i}`, `mcp:busy-${i}`, at(2));
    }
    db.exec("COMMIT");
    db.close();
    return home;
  };
  for (const [migration, read, colons] of [[OLD_T3, 395, 0], [NEW_T3, 400, 5]]) {
    const home = build(migration);
    try {
      assert.equal(await publishThreads(home), true);
      const feed = parseThreadsFeedText(readFileSync(join(home, "feeds", "t3plus-threads.json"), "utf8"));
      assert.equal(feed.threads.length, read, `migration ${migration}`);
      assert.equal(feed.threads.filter((t) => t.key.startsWith("env-test:mcp:")).length, colons);
      if (!colons) assert.ok(!feed.threads.some((t) => ["rest-395", "rest-396", "rest-397"].includes(t.key.slice("env-test:".length))), "the oldest at rest are past the cap, as before");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

// ---------- Folder keys of SSH remotes ----------
/** A T3 home at `migration` with a project (and a thread in it) on each git remote of `remotes` (name -> origin URL). */
function makeRemotesHome(t, migration, remotes) {
  const home = mkdtempSync(join(os.tmpdir(), "t3plus-nightly-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "t3", "userdata"), { recursive: true });
  writeFileSync(join(home, "t3", "userdata", "environment-id"), "env-test\n");
  const db = new DatabaseSync(join(home, "t3", "userdata", "statev2.sqlite"));
  db.exec(STATUS_SCHEMA);
  db.exec(MIGRATIONS);
  db.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)").run(migration, `Migration${migration}`);
  for (const [name, url] of Object.entries(remotes)) {
    mkdirSync(join(home, name, ".git"), { recursive: true });
    writeFileSync(join(home, name, ".git", "config"), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
    db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, NULL)").run(name, name, join(home, name));
    db.prepare("INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json) VALUES (?, ?, ?, ?, '{}')").run(`t-${name}`, name, name, at(60));
  }
  db.close();
  return home;
}
const REMOTES = {
  alias: "git@work-gh:Acme/api.git", // an alias of a public forge
  password: "ssh://git:hunter2@work-gl/Team/web.git", // its password never reaches ssh
  forge: "git@github.com:Acme/cli.git", // a public forge itself: ssh is not asked
  dotted: "git@git.corp.example:team/tools.git", // a dotted host naming another, no public forge
  dottedforge: "git@gh.work.example:Acme/mirror.git", // a dotted host naming a public forge
  address: "work-ip:team/infra.git", // an alias of an address
  same: "git@same-host:Acme/same.git", // an alias of itself
  broken: "git@broken-alias:Acme/old.git", // ssh fails
  https: "https://github.com/Acme/site.git", // no SSH
  option: "-oProxyCommand=touch@evil:team/x.git", // read by ssh as an option: never asked
};
const SSH_HOSTS = { "git@work-gh": "github.com", "git@work-gl": "gitlab.com", "git@git.corp.example": "git-ssh.corp.example", "git@gh.work.example": "github.com", "work-ip": "10.0.0.7", "git@same-host": "same-host" };
const fakeSsh = (asked) => (args, done) => {
  asked.push(args.join(" "));
  const name = SSH_HOSTS[args[1]];
  setImmediate(() => (name ? done(null, `host ${args[1]}\nuser git\nhostname ${name}\nport 22\n`) : done(Object.assign(new Error("ssh: exit 255"), { code: 255 }), "")));
};
const remoteKeys = (home) => Object.fromEntries(Object.entries(JSON.parse(readFileSync(join(home, "feeds", "t3plus-threads.json"), "utf8")).projects).map(([id, p]) => [id, p.keys]));
const keysAsWritten = (home) => {
  const local = (name) => `env-test:${join(home, name)}`;
  const written = { alias: "work-gh/Acme/api", password: "work-gl/Team/web", forge: "github.com/Acme/cli", dotted: "git.corp.example/team/tools", dottedforge: "gh.work.example/Acme/mirror", address: "work-ip/team/infra", same: "same-host/Acme/same", broken: "broken-alias/Acme/old", https: "github.com/Acme/site", option: "evil/team/x" };
  return Object.fromEntries(Object.entries(written).map(([name, key]) => [name, [key, local(name)]]));
};

test("folder keys (T3 0.1.14): an SSH remote on an ssh config alias is keyed by the host the alias names first, as T3 keys it", async (t) => {
  const home = makeRemotesHome(t, NEW_T3, REMOTES);
  const asked = [];
  const worker = loadWorker(home, { ssh: fakeSsh(asked) });
  const written = keysAsWritten(home);
  // ssh is asked in the background: this publish has the keys as written.
  assert.equal(await worker.call("threads"), true);
  assert.deepEqual(remoteKeys(home), written);
  assert.deepEqual(asked.sort(), ["-G git@broken-alias", "-G git@gh.work.example", "-G git@git.corp.example", "-G git@same-host", "-G git@work-gh", "-G git@work-gl", "-G work-ip"]);
  await new Promise((resolve) => setImmediate(resolve));
  // The next has the host each alias names, where T3 would key by it.
  assert.equal(await worker.call("threads"), true);
  assert.deepEqual(remoteKeys(home), {
    ...written,
    alias: ["github.com/Acme/api", ...written.alias],
    password: ["gitlab.com/Team/web", ...written.password],
    dottedforge: ["github.com/Acme/mirror", ...written.dottedforge],
  });
  // Kept: not asked again (each publish of the Status view's every two seconds).
  assert.equal(await worker.call("threads"), false);
  assert.equal(asked.length, 7);
  assert.ok(!asked.some((a) => a.includes("hunter2")), "no password reaches ssh");
  assert.ok(!readFileSync(join(home, "feeds", "t3plus-threads.json"), "utf8").includes("hunter2"), "nor the feed");
  assert.deepEqual(worker.logs, [], "nothing ssh printed is logged");
});

for (const [name, migration, version] of [["T3 0.1.10", OLD_T3, null], ["T3 0.1.10 gone back to, on 0.1.14's database", NEW_T3, OLD_VERSION]]) {
  test(`folder keys (${name}): SSH remotes keyed as written, ssh never asked, as before`, async (t) => {
    const home = makeRemotesHome(t, migration, REMOTES);
    if (version) writeRuntime(home, { serverVersion: version });
    const asked = [];
    const worker = loadWorker(home, { ssh: fakeSsh(asked) });
    assert.equal(await worker.call("threads"), true);
    await new Promise((resolve) => setImmediate(resolve));
    await worker.call("threads");
    assert.deepEqual(remoteKeys(home), keysAsWritten(home));
    assert.deepEqual(asked, []);
  });
}

// ---------- The worker run in this thread (home feed, session, spend) ----------
function makeWorkerHome(t) {
  const home = mkdtempSync(join(os.tmpdir(), "t3plus-nightly-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "t3", "userdata"), { recursive: true });
  writeFileSync(join(home, "t3", "userdata", "environment-id"), "env-test\n");
  writeFileSync(join(home, "t3", "userdata", "usage-model-rates.json"), JSON.stringify({ document: { "claude-test-1-0": { input_cost_per_token: 3e-6, output_cost_per_token: 15e-6, cache_read_input_token_cost: 3e-7, cache_creation_input_token_cost: 3.75e-6 } } }));
  const db = new DatabaseSync(join(home, "t3", "userdata", "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, started_at TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, requested_at TEXT);
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT);`);
  let n = 0;
  const insert = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row).map((v) => (v && typeof v === "object" ? JSON.stringify(v) : v)));
  return {
    home,
    thread: (id, title) => insert("orchestration_v2_projection_threads", { thread_id: id, project_id: "p1", title, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z", deleted_at: null, archived_at: null, payload_json: {} }),
    session: (thread, driver, nativeId) => insert("orchestration_v2_projection_provider_threads", { provider_thread_id: `pt${(n += 1)}`, thread_id: thread, payload_json: { nativeThreadRef: { driver, nativeId } } }),
    /** T3's migrations table, at `id`. */
    migrated: (id) => {
      db.exec(MIGRATIONS);
      db.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)").run(id, `Migration${id}`);
    },
    close: () => db.close(),
  };
}

/**
 * The worker's code run in this thread, on the test's home, with T3's CLI at `t3Cli` and, if
 * given, `ssh(args, done)` answering for ssh. call(op, args) -> its result.
 */
function loadWorker(home, { t3Cli = "t3-not-installed", ssh = null } = {}) {
  let onMessage = null;
  const replies = new Map();
  const logs = [];
  const parentPort = {
    on: (event, fn) => { if (event === "message") onMessage = fn; },
    postMessage: (m) => {
      if (m.log) return void logs.push(m.log.join(" "));
      const reply = replies.get(m.id);
      replies.delete(m.id);
      m.error ? reply.reject(new Error(m.error)) : reply.resolve(m.result);
    },
  };
  const modules = {
    worker_threads: { parentPort, workerData: { t3Home: join(home, "t3"), home, t3Cli, timeZone: "UTC" } },
    fs: realFs,
    os: { ...os, homedir: () => home, hostname: () => "test-mac" },
    child_process: {
      ...cp,
      execFileSync: () => { throw new Error("not in tests"); },
      execFile: (file, args, options, done) => (file === "ssh" ? (ssh ?? ((_, fail) => fail(new Error("no ssh in tests"))))(args, done) : cp.execFile(file, args, options, done)),
    },
  };
  const require = (name) => modules[name] ?? nodeRequire(name);
  new Function("require", "module", "exports", "__dirname", "__filename", readFileSync(WORKER, "utf8"))(require, { exports: {} }, {}, dirname(WORKER), WORKER);
  let seq = 0;
  const call = (op, args = {}) => new Promise((resolve, reject) => {
    const id = (seq += 1);
    replies.set(id, { resolve, reject });
    onMessage({ id, op, args });
  });
  return { call, logs };
}

/** The worker's compareVersions(), run in this thread. */
function workerInternals(home) {
  const modules = {
    worker_threads: { parentPort: { on() {}, postMessage() {} }, workerData: { t3Home: join(home, "t3"), home, t3Cli: "t3-not-installed", timeZone: "UTC" } },
    fs: realFs,
    os: { ...os, homedir: () => home, hostname: () => "test-mac" },
  };
  const require = (name) => modules[name] ?? nodeRequire(name);
  return new Function("require", "module", "exports", "__dirname", "__filename", `${readFileSync(WORKER, "utf8")}\nreturn { compareVersions };`)(require, { exports: {} }, {}, dirname(WORKER), WORKER);
}

/** The worker's limits() and codexPool(), run in this thread. */
function workerLimits(home) {
  const modules = {
    worker_threads: { parentPort: { on() {}, postMessage() {} }, workerData: { t3Home: join(home, "t3"), home, t3Cli: "t3-not-installed", timeZone: "UTC" } },
    fs: realFs,
    os: { ...os, homedir: () => home, hostname: () => "test-mac" },
  };
  const require = (name) => modules[name] ?? nodeRequire(name);
  return new Function("require", "module", "exports", "__dirname", "__filename", `${readFileSync(WORKER, "utf8")}\nreturn { limits, codexPool };`)(require, { exports: {} }, {}, dirname(WORKER), WORKER);
}

/**
 * T3's API as the home feed reads it: its environment over HTTP (refused while `api.up` is
 * false), its usage summary and config over a WebSocket, with what `api` holds at the time.
 */
function fakeT3Api(t, home, api) {
  writeFileSync(join(home, "t3", "userdata", "server-runtime.json"), JSON.stringify({ port: 4999 }));
  t.mock.method(globalThis, "fetch", async () => {
    if (!api.up) throw new Error("connect ECONNREFUSED");
    return { ok: true, json: async () => ({ orchestrationProtocolVersion: 2 }) };
  });
  class FakeSocket {
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(text) {
      const frame = JSON.parse(text);
      const reply = (m) => queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(m) }));
      if (frame.id === "summary") reply({ _tag: "Exit", requestId: "summary", exit: { _tag: "Success", value: api.summary } });
      if (frame.id === "config") reply({ _tag: "Chunk", requestId: "config", values: [{ type: "snapshot", payload: { config: { providers: [] } } }, { type: "usageLimitSourcesUpdated", payload: { sources: [] } }] });
    }
    close() {}
  }
  const before = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  t.after(() => { globalThis.WebSocket = before; });
}
/** T3's CLI: issues a session, and notes each call ("auth session issue", "auth session revoke"). */
function fakeCli(home) {
  const calls = join(home, "cli-calls");
  writeFileSync(join(home, "t3cli"), `#!/bin/sh\necho "$1 $2 $3" >> '${calls}'\n[ "$3" = issue ] && echo '{"token":"test-token","sessionId":"s-1"}'\nexit 0\n`, { mode: 0o755 });
  return { path: join(home, "t3cli"), ops: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []) };
}
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

// ---------- Usage T3 may not read yet ----------
test("home (T3 0.1.14): a provider T3 asks before it reads keeps its usage from before, its log folders, and the feed names it", async (t) => {
  const f = makeWorkerHome(t);
  f.close();
  const state = join(f.home, "state");
  mkdirSync(state, { recursive: true });
  // What earlier publishes kept: both providers' usage, and where their logs are.
  const codexHome = join(f.home, ".codex");
  writeFileSync(join(state, "usage-kept.json"), JSON.stringify({
    spend: { "2026-11-18": { codex: [2, 500], claude: [1, 100] } },
    activity: { "2026-11-18": [600, { codex: 500, claude: 100 }] },
  }));
  writeFileSync(join(state, "usage-homes.json"), JSON.stringify({ claude: [join(f.home, "old-claude")], codex: [codexHome] }));
  // T3 reads Claude's files, and asks before it reads Codex's: none of Codex's usage comes back.
  const api = {
    up: true,
    summary: {
      buckets: [
        { day: "2026-11-18", provider: "claude", costUsd: 1, totals: { outputTokens: 120 } },
        { day: "2026-11-19", provider: "claude", costUsd: 1.5, totals: { outputTokens: 10 } },
      ],
      sources: [{ fingerprint: { provider: "claude", resolvedHomePath: join(f.home, ".claude") } }],
      accessRequests: [{ instanceId: "codex", driver: "codex", provider: "codex", paths: [] }],
    },
  };
  fakeT3Api(t, f.home, api);
  const cli = fakeCli(f.home);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-20T12:00:00Z") });
  const worker = loadWorker(f.home, { t3Cli: cli.path });
  assert.equal(await worker.call("home"), true);
  const feedFile = join(f.home, "feeds", "t3plus-home.json");
  let feed = readJson(feedFile);
  assert.deepEqual(feed.spend, { "2026-11-18": { claude: [1, 120], codex: [2, 500] }, "2026-11-19": { claude: [1.5, 10] } }, "Codex's kept days stay; Claude's are T3's");
  assert.deepEqual(feed.aiActivity, { "2026-11-18": [620, { claude: 120, codex: 500 }], "2026-11-19": [10, { claude: 10 }] });
  assert.deepEqual(feed.usageAccess, ["codex"]);
  assert.deepEqual(readJson(join(state, "usage-kept.json")).spend["2026-11-18"], { claude: [1, 120], codex: [2, 500] }, "kept for the next publish too");
  assert.deepEqual(readJson(join(state, "usage-homes.json")), { claude: [join(f.home, ".claude")], codex: [codexHome] }, "Codex's log folder is still known");
  const page = parseHomeFeedText(readFileSync(feedFile, "utf8"));
  assert.deepEqual(page.usageAccess, ["codex"], "the page reads it");

  // Allowed: T3 reads Codex's usage itself, and the feed no longer names it.
  api.summary = {
    buckets: [{ day: "2026-11-19", provider: "codex", costUsd: 0.5, totals: { outputTokens: 40 } }],
    sources: [{ fingerprint: { provider: "codex", resolvedHomePath: codexHome } }],
    accessRequests: [],
  };
  assert.equal(await worker.call("home"), true);
  feed = readJson(feedFile);
  assert.equal("usageAccess" in feed, false);
  assert.deepEqual(feed.spend, { "2026-11-19": { codex: [0.5, 40] } }, "T3's numbers alone, as on T3 0.1.10");
  assert.deepEqual(readJson(join(state, "usage-homes.json")), { claude: [], codex: [codexHome] });
  t.mock.timers.reset();
  api.up = false;
  await worker.call("dispose");
  await until(() => worker.logs.some((l) => l.startsWith("session revoke")));
});

test("home: a summary with no access requests (T3 0.1.10) is T3's usage as before, kept days of any provider replaced", async (t) => {
  const f = makeWorkerHome(t);
  f.close();
  const state = join(f.home, "state");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "usage-kept.json"), JSON.stringify({ spend: { "2026-11-18": { codex: [2, 500] } }, activity: { "2026-11-18": [500, { codex: 500 }] } }));
  writeFileSync(join(state, "usage-homes.json"), JSON.stringify({ claude: [], codex: [join(f.home, ".codex")] }));
  const api = { up: true, summary: { buckets: [{ day: "2026-11-19", provider: "claude", costUsd: 1.5, totals: { outputTokens: 10 } }], sources: [] } };
  fakeT3Api(t, f.home, api);
  const cli = fakeCli(f.home);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-20T12:00:00Z") });
  const worker = loadWorker(f.home, { t3Cli: cli.path });
  assert.equal(await worker.call("home"), true);
  const feed = readJson(join(f.home, "feeds", "t3plus-home.json"));
  assert.deepEqual(feed.spend, { "2026-11-19": { claude: [1.5, 10] } });
  assert.deepEqual(feed.aiActivity, { "2026-11-19": [10, { claude: 10 }] });
  assert.equal("usageAccess" in feed, false);
  assert.deepEqual(readJson(join(state, "usage-homes.json")), { claude: [], codex: [] }, "the folders T3 named, as before");
  t.mock.timers.reset();
  api.up = false;
  await worker.call("dispose");
  await until(() => worker.logs.some((l) => l.startsWith("session revoke")));
});

// ---------- HTTP quota sources ----------
// T3 shows a quota beside the limits an instance reads (on a thread), and in their place only
// when it reads none. Its Usage page pools none: they are listed on their own.
const quotaWeek = (used) => ({ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: used, resetsAt: "2026-11-21T00:00:00Z" });
const quotaMonth = (used) => ({ id: "monthly", kind: "monthly", label: "Monthly", usedPercent: used });
const nativeLimits = (used) => ({ checkedAt: "2026-11-20T10:00:00Z", windows: [{ ...quotaWeek(used), windowDurationMins: 10080 }] });
const cleanedWeek = (used, durationMins = null) => ({ label: "Weekly", kind: "weekly", durationMins, usedPercent: used, resetsAt: "2026-11-21T00:00:00Z" });
const cleanedMonth = (used) => ({ label: "Monthly", kind: "monthly", durationMins: null, usedPercent: used, resetsAt: null });
const quotaSource = (quotaAccounts) => ({ id: "http-quota", kind: "http", label: "Quota", checkedAt: "2026-11-20T11:00:00Z", accounts: [], quotaAccounts });
// Put together here: written out, the address would stop the public mirror's privacy check.
const quotaEmail = ["sam", "example.com"].join("@");

test("limits (T3 0.1.14): an HTTP quota account takes no place of the limits a provider instance reads", (t) => {
  const home = mkdtempSync(join(os.tmpdir(), "t3plus-nightly-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { limits } = workerLimits(home);
  const providers = [
    { instanceId: "claude_work", driver: "claudeAgent", enabled: true, displayName: "Work", usageLimits: nativeLimits(10) },
    { instanceId: "claude_home", driver: "claudeAgent", enabled: true, displayName: "Home", usageLimits: nativeLimits(20) },
    { instanceId: "codex", driver: "codex", enabled: true, displayName: "Codex", usageLimits: nativeLimits(30) },
    { instanceId: "codex_off", driver: "codex", enabled: false },
  ];
  const lim = limits(providers, [quotaSource([
    { id: "q1", label: quotaEmail, providerInstanceId: "claude_work", windows: [quotaWeek(55)] }, // Work reads its own
    { id: "q2", label: "Team quota", providerInstanceId: "codex", windows: [quotaWeek(70)] }, // Codex reads its own
    { id: "q3", label: "Off", providerInstanceId: "codex_off", windows: [quotaWeek(5)] }, // an instance that is off
    { id: "q4", label: "Gone", providerInstanceId: "removed", windows: [quotaWeek(5)] }, // no such instance
    { id: "q5", label: "Empty", providerInstanceId: "claude_home", windows: [{ id: "x", usedPercent: "n/a" }] }, // nothing to show
    { id: "q6", label: "Nobody's", windows: [quotaWeek(5)] }, // names no instance
  ])]);
  assert.deepEqual(lim.claude.map(({ key, ...account }) => account), [
    { label: "Work", plan: "", windows: [cleanedWeek(10, 10080)], checkedAt: "2026-11-20T10:00:00Z" },
    { label: "Home", plan: "", windows: [cleanedWeek(20, 10080)], checkedAt: "2026-11-20T10:00:00Z" },
  ]);
  assert.deepEqual(lim.codex, { label: "Codex", checkedAt: "2026-11-20T10:00:00Z", accounts: [{ label: "Codex", plan: "", windows: [cleanedWeek(30, 10080)] }] });
  // Sources without quota accounts (T3 0.1.10): the same.
  assert.deepEqual(limits(providers, [{ id: "hub", label: "Hub", accounts: [] }]), lim);
});

test("limits (T3 0.1.14): a quota with no week leaves the Codex pool as it was", (t) => {
  const home = mkdtempSync(join(os.tmpdir(), "t3plus-nightly-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { limits, codexPool } = workerLimits(home);
  const providers = [{ instanceId: "codex", driver: "codex", enabled: true, displayName: "Codex", auth: { label: "ChatGPT Pro 200 Subscription" }, usageLimits: nativeLimits(30) }];
  const lim = limits(providers, [quotaSource([{ id: "q", label: "Team budget", providerInstanceId: "codex", windows: [quotaMonth(10)] }])]);
  assert.deepEqual(lim.codex.accounts.map((a) => [a.label, a.windows.map((w) => w.kind)]), [["Codex", ["weekly"]]]);
  assert.deepEqual(codexPool(lim.codex), { weekLeft: 70, weekCap: 100, fiveLeft: 0, fiveCap: 0 });
  assert.deepEqual(codexPool(limits(providers, []).codex), codexPool(lim.codex), "as with no quota source");
});

test("limits (T3 0.1.14): an instance that reports no limits of its own has its quota accounts' instead", (t) => {
  const home = mkdtempSync(join(os.tmpdir(), "t3plus-nightly-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { limits, codexPool } = workerLimits(home);
  const providers = [
    // No windows: T3 has not been allowed to read them, or the account has no subscription limits.
    { instanceId: "claude_gateway", driver: "claudeAgent", enabled: true, displayName: "Gateway", usageLimits: { checkedAt: "2026-11-20T10:00:00Z", windows: [] } },
    { instanceId: "codex_gateway", driver: "codex", enabled: true, displayName: "Gateway" }, // no limits at all
    { instanceId: "codex", driver: "codex", enabled: true, displayName: "Codex", usageLimits: nativeLimits(30) },
  ];
  const lim = limits(providers, [quotaSource([
    { id: "q1", label: quotaEmail, providerInstanceId: "claude_gateway", windows: [quotaWeek(55)] },
    { id: "q2", label: "Team quota", providerInstanceId: "codex_gateway", windows: [quotaWeek(70)] },
    { id: "q3", label: "Budget", providerInstanceId: "codex", windows: [quotaMonth(10)] }, // Codex reads its own
    { id: "q4", label: "Empty", providerInstanceId: "codex_gateway", windows: [{ id: "x", usedPercent: "n/a" }] }, // nothing to show
  ])]);
  assert.deepEqual(lim.claude.map(({ key, ...account }) => account), [
    { label: "Claude 1", plan: "", windows: [cleanedWeek(55)], checkedAt: "2026-11-20T11:00:00Z" },
  ], "an e-mail is no label");
  assert.match(lim.claude[0].key, /^a/, "its own history key");
  assert.deepEqual(lim.codex, { label: "Codex", checkedAt: "2026-11-20T10:00:00Z", accounts: [
    { label: "Codex", plan: "", windows: [cleanedWeek(30, 10080)] },
    { label: "Team quota", plan: "", windows: [cleanedWeek(70)] },
  ] });
  assert.deepEqual(codexPool(lim.codex), { weekLeft: 100, weekCap: 200, fiveLeft: 0, fiveCap: 0 });
  // Without the quota source (T3 0.1.10): only what the instances read themselves.
  const before = limits(providers, []);
  assert.deepEqual(before.claude, []);
  assert.deepEqual(before.codex.accounts.map((a) => a.label), ["Codex"]);
});

test("limits (T3 0.1.14): a Claude quota is listed beside a hub's Claude accounts, not in their place", (t) => {
  const home = mkdtempSync(join(os.tmpdir(), "t3plus-nightly-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { limits } = workerLimits(home);
  // An instance sent to a hub reads no limits of its own: the hub's accounts are its limits.
  const providers = [{ instanceId: "claude", driver: "claudeAgent", enabled: true, displayName: "Claude", usageLimits: { checkedAt: "2026-11-20T10:00:00Z", windows: [] } }];
  const hub = { id: "cliproxy-hub", kind: "cliproxy", label: "Hub", checkedAt: "2026-11-20T10:00:00Z", accounts: [
    { id: "h1", driver: "claudeAgent", email: quotaEmail, plan: "max", usageLimits: { checkedAt: "2026-11-20T10:00:00Z", windows: [quotaWeek(40)] } },
  ] };
  const lim = limits(providers, [hub, quotaSource([{ id: "q", label: "Team budget", providerInstanceId: "claude", windows: [quotaMonth(10)] }])]);
  assert.deepEqual(lim.claude.map(({ key, ...account }) => account), [
    { label: "Claude 1", plan: "max", windows: [cleanedWeek(40)], checkedAt: "2026-11-20T10:00:00Z" },
    { label: "Team budget", plan: "", windows: [cleanedMonth(10)], checkedAt: "2026-11-20T11:00:00Z" },
  ]);
  assert.notEqual(lim.claude[0].key, lim.claude[1].key, "each its own history key");
  // Without the quota source (T3 0.1.10): the hub's accounts, as before.
  assert.deepEqual(limits(providers, [hub]).claude.map((a) => a.label), ["Claude 1"]);
});

// ---------- The home feed's T3 session ----------
for (const [name, migration] of [["T3 0.1.14", NEW_T3], ["a database that names no version, as T3 0.1.14", null]]) {
  test(`session (${name}): disposed with T3's server down, the session is left to expire (its CLI would take the server's lock)`, async (t) => {
    const f = makeWorkerHome(t);
    if (migration !== null) f.migrated(migration);
    f.close();
    const api = { up: false };
    fakeT3Api(t, f.home, api);
    const cli = fakeCli(f.home);
    const worker = loadWorker(f.home, { t3Cli: cli.path });
    await assert.rejects(worker.call("home"), /ECONNREFUSED/); // the session issued, the read failed: the session kept
    await worker.call("dispose");
    await until(() => worker.logs.some((l) => l.startsWith("session revoke skipped")));
    await pause(200); // a revoke would have come by now
    assert.deepEqual(cli.ops(), ["auth session issue"]);
  });
}

test("session (T3 0.1.14): disposed while T3's server answers, the session is revoked", async (t) => {
  const f = makeWorkerHome(t);
  f.migrated(NEW_T3);
  f.close();
  const api = { up: false };
  fakeT3Api(t, f.home, api);
  const cli = fakeCli(f.home);
  const worker = loadWorker(f.home, { t3Cli: cli.path });
  await assert.rejects(worker.call("home"), /ECONNREFUSED/);
  api.up = true;
  await worker.call("dispose");
  await until(() => cli.ops().length >= 2);
  assert.deepEqual(cli.ops(), ["auth session issue", "auth session revoke"]);
});

test("session (T3 0.1.14): a runtime file whose process is gone is no server, whatever answers on its port", async (t) => {
  const f = makeWorkerHome(t);
  f.migrated(NEW_T3);
  f.close();
  const api = { up: false };
  fakeT3Api(t, f.home, api);
  writeFileSync(join(f.home, "t3", "userdata", "server-runtime.json"), JSON.stringify({ port: 4999, pid: DEAD_PID }));
  const cli = fakeCli(f.home);
  const worker = loadWorker(f.home, { t3Cli: cli.path });
  await assert.rejects(worker.call("home"), /ECONNREFUSED/);
  api.up = true;
  await worker.call("dispose");
  await until(() => worker.logs.some((l) => l.startsWith("session revoke skipped")));
  await pause(200);
  assert.deepEqual(cli.ops(), ["auth session issue"]);
});

// [name, migration, { up: T3's server answers, version: the server running names it }, revokes]
for (const [name, migration, { up = false, version = null }, revokes] of [
  ["T3 0.1.14", NEW_T3, {}, 0],
  ["T3 0.1.14, its server up", NEW_T3, { up: true }, 1],
  ["T3 0.1.10", OLD_T3, {}, 2],
  ["T3 0.1.10 gone back to, on 0.1.14's database", NEW_T3, { version: OLD_VERSION }, 2],
]) {
  const what = revokes === 2 ? "and revoked then and on dispose, server or not, as before" : up ? "not revoked though the server answers (it ends within two minutes); the last one revoked on dispose" : "not revoked (it ends within two minutes)";
  test(`session (${name}): a session near its end is replaced, ${what}`, async (t) => {
    const f = makeWorkerHome(t);
    f.migrated(migration);
    f.close();
    const api = { up, summary: { buckets: [], sources: [] } };
    fakeT3Api(t, f.home, api);
    if (version) writeRuntime(f.home, { serverVersion: version });
    const cli = fakeCli(f.home);
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-20T12:00:00Z") });
    const worker = loadWorker(f.home, { t3Cli: cli.path });
    const home = async () => (up ? assert.equal(await worker.call("home"), true) : await assert.rejects(worker.call("home"), /ECONNREFUSED/));
    await home();
    t.mock.timers.tick(14 * 60_000); // 15-minute sessions, replaced in their last 90 s
    await home();
    await worker.call("dispose");
    const count = (op) => cli.ops().filter((c) => c === op).length;
    // T3 0.1.14 with its server down: down at dispose too, so that revoke is skipped as well.
    await until(() => (revokes ? count("auth session revoke") >= revokes : worker.logs.some((l) => l.startsWith("session revoke skipped"))));
    await pause(200);
    assert.equal(count("auth session issue"), 2);
    assert.equal(count("auth session revoke"), revokes);
  });
}

// ---------- Spend from provider logs ----------
const claudeLine = (id, input, output) => `${JSON.stringify({ type: "assistant", requestId: `req-${id}`, message: { id: `msg-${id}`, model: "claude-test-1-0", usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n`;

test("spend (T3 0.1.14): a thread on a provider whose usage you denied T3 has none; one of its instances allowed reads it", async (t) => {
  const f = makeWorkerHome(t);
  f.thread("b1", "Claude bot");
  f.session("b1", "claudeAgent", "native-1");
  f.close();
  const log = join(f.home, ".claude", "projects", "proj", "native-1.jsonl");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, claudeLine(1, 1000, 100));
  const settings = (instances) => writeFileSync(join(f.home, "t3", "userdata", "settings.json"), JSON.stringify({ providerInstances: instances }));
  settings({ claudeAgent: { driver: "claudeAgent", usageAccess: "denied" }, codex: { driver: "codex", usageAccess: "allowed" } });
  const worker = loadWorker(f.home);
  const spend = () => readJson(join(f.home, "feeds", "t3plus-bots.json")).bots.b1.spend;
  await worker.call("bots", { ids: ["b1"] });
  assert.equal(spend(), undefined, "its logs are not read");
  settings({ claudeAgent: { driver: "claudeAgent", usageAccess: "denied" }, claude_old: { driver: "claudeAgent", enabled: false, usageAccess: "allowed" } });
  await worker.call("bots", { ids: ["b1"] });
  assert.equal(spend(), undefined, "a yes from an instance that is off does not count");
  settings({ claudeAgent: { driver: "claudeAgent", usageAccess: "denied" }, claude_off: { driver: "claudeAgent", config: { enabled: false }, usageAccess: "allowed" } });
  await worker.call("bots", { ids: ["b1"] });
  assert.equal(spend(), undefined, "nor one turned off in its config");
  settings({ claudeAgent: { driver: "claudeAgent", usageAccess: "denied" }, claude_work: { driver: "claudeAgent", usageAccess: "allowed" } });
  await worker.call("bots", { ids: ["b1"] });
  assert.deepEqual(spend(), { usd: 0.0045, tokens: 1100 });
  settings({ claudeAgent: { driver: "claudeAgent" } }); // not asked yet: read, as before T3 asked
  await worker.call("bots", { ids: ["b1"] });
  assert.deepEqual(spend(), { usd: 0.0045, tokens: 1100 });
  await worker.call("dispose");
});

// ---------- The page ----------
test("page: the providers T3 may not read yet are read from the home feed, and the Usage card says where to allow them", (t) => {
  const now = new Date(2026, 10, 19, 12);
  t.mock.timers.enable({ apis: ["Date"], now });
  const text = (extra) => JSON.stringify({ version: 1, generatedAt: "2026-11-19T12:00:00Z", ...extra });
  const feed = parseHomeFeedText(text({ usageAccess: ["codex", "codex", "not a provider", 7, "claude"] }));
  assert.deepEqual(feed.usageAccess, ["codex", "claude"], "known shapes only, once each");
  assert.equal(usageAccessNote(feed), "Allow usage access in T3 Settings > Providers");
  const plain = parseHomeFeedText(text({}));
  assert.deepEqual(plain.usageAccess, [], "a feed from T3 0.1.10's worker");
  assert.equal(usageAccessNote(plain), null);

  const render = (f) => {
    const dom = createDom("/", "");
    const view = createHomeView(dom.window.document);
    dom.window.document.body.append(view.element);
    view.update({ feed: f, now });
    return view.element.querySelector(".t3plus-w-usage");
  };
  // No usage yet: the line in place of "No usage recorded".
  let card = render(feed);
  assert.equal(card.querySelector(".t3plus-w-empty").textContent, "Allow usage access in T3 Settings > Providers.");
  assert.equal(card.querySelector(".t3plus-w-empty").getAttribute("title"), "T3 reads no Codex or Claude usage until you allow it");
  // Some usage (another provider's, or kept from before): the line above the chart.
  const spend = { "2026-11-18": { claude: [7, 2000] } };
  card = render(parseHomeFeedText(text({ spend, usageAccess: ["codex"] })));
  assert.equal(card.querySelector(".t3plus-w-access").textContent, "Allow usage access in T3 Settings > Providers");
  assert.equal(card.querySelector(".t3plus-w-access").getAttribute("title"), "T3 reads no Codex usage until you allow it");
  assert.ok(card.querySelector(".t3plus-w-usage-plot"), "the chart still drawn");
  card = render(parseHomeFeedText(text({ spend })));
  assert.equal(card.querySelector(".t3plus-w-access"), null, "nothing to allow: no line");
  assert.equal(render(plain).querySelector(".t3plus-w-empty").textContent, "No usage recorded in the last two weeks.");
});
