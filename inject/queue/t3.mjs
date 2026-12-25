import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { home } from "./home.mjs";
export { home };
const read = (name) =>
  JSON.parse(readFileSync(home + "/userdata/" + name, "utf8"));
let token,
  expires = 0;
const usualPort = 3773;
const recheckMs = 30000;
let found = { port: null, at: 0 };
function recordedPort() {
  try {
    const { pid, port } = read("server-runtime.json");
    process.kill(pid, 0);
    return port;
  } catch {
    return null;
  }
}
export const online = () => (recordedPort() ?? found.port) !== null;
export async function locate() {
  const recorded = recordedPort();
  if (recorded || Date.now() - found.at < recheckMs) return recorded ?? found.port;
  found = { port: found.port, at: Date.now() };
  let port = null;
  try {
    const response = await fetch("http://127.0.0.1:" + usualPort + "/.well-known/t3/environment", {
      signal: AbortSignal.timeout(2000),
    });
    const { environmentId } = await response.json();
    const own = readFileSync(home + "/userdata/environment-id", "utf8").trim();
    if (environmentId === own) port = usualPort;
  } catch {}
  found.port = port;
  return port;
}
export async function dispatch(payload, allowed = () => true) {
  if (Date.now() > expires) {
    const result = await promisify(execFile)(
      process.env.T3_CLI || home + "/bin/t3",
      [
        "auth",
        "session",
        "issue",
        "--base-dir",
        home,
        "--scope",
        "orchestration:read",
        "--scope",
        "orchestration:operate",
        "--ttl",
        "15m",
        "--label",
        "T3 Queue",
        "--token-only",
      ],
      { timeout: 30000 },
    );
    token = result.stdout.trim();
    expires = Date.now() + 800000;
  }
  const port = await locate();
  if (!port) throw Error("T3 is not running");
  const response = await fetch(
    "http://127.0.0.1:" + port + "/api/auth/websocket-ticket/rpc",
    {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!response.ok) {
    expires = 0;
    throw Error("T3 session unavailable");
  }
  const { ticket } = await response.json();
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      "ws://127.0.0.1:" +
        port +
        "/ws?orchestrationProtocol=2&wsTicket=" +
        encodeURIComponent(ticket),
    );
    const timer = setTimeout(() => finish(Error("T3 timed out")), 12000);
    function finish(error, value) {
      clearTimeout(timer);
      socket.onerror = socket.onclose = null;
      socket.close();
      if (error) reject(error);
      else resolve(value);
    }
    socket.onopen = () => {
      if (!allowed()) return finish(null, false);
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: "orchestration.dispatchCommand",
          payload,
          headers: [],
        }),
      );
    };
    socket.onmessage = ({ data }) => {
      const { exit } = JSON.parse(data);
      if (!exit) return;
      if (exit._tag === "Success") finish(null, exit.value);
      else finish(Error(JSON.stringify(exit.cause).slice(0, 350)));
    };
    socket.onerror = socket.onclose = () =>
      finish(Error("T3 connection closed"));
  });
}
export class Database extends DatabaseSync {
  #statements = new Map();
  query(sql) {
    let statement = this.#statements.get(sql);
    if (!statement) this.#statements.set(sql, (statement = this.prepare(sql)));
    return statement;
  }
}
export function database() {
  return new Database(home + "/userdata/statev2.sqlite", { readOnly: true });
}
export function dataVersion(db) {
  return db.query("pragma data_version").get().data_version;
}
export function snapshot(db) {
  const projects = db
    .query(
      "select project_id id,title,default_model_selection_json model from projection_projects where archived_at is null and deleted_at is null order by title collate nocase",
    )
    .all();
  let fallback;
  try {
    fallback = read("settings.json").defaultModelSelection;
  } catch {}
  for (const p of projects) p.model = p.model ? JSON.parse(p.model) : fallback;
  const live = db
    .query(
      "select r.thread_id thread,r.run_id run,t.title,t.project_id project,r.status,exists(select 1 from orchestration_v2_projection_runtime_requests q where q.thread_id=r.thread_id and q.status='pending') asking,json_extract(t.payload_json,'$.lineage.relationshipToParent')='subagent' subagent,json_extract(r.payload_json,'$.queueHeld') held from orchestration_v2_projection_runs r join orchestration_v2_projection_threads t using(thread_id) where r.status in ('queued','preparing','starting','running','waiting') and t.archived_at is null and t.deleted_at is null order by r.requested_at desc",
    )
    .all();
  const children = db
    .query(
      `select a.child_thread_id thread,a.thread_id parent,a.origin,t.title,t.project_id project,a.status
    from orchestration_v2_projection_runs r
    join orchestration_v2_projection_subagents a on a.thread_id=r.thread_id and a.run_id=r.run_id
    join orchestration_v2_projection_threads t on t.thread_id=a.child_thread_id
    where r.status in ('queued','preparing','starting','running','waiting') and r.status<>'queued'
    and a.status not in ('completed','failed','cancelled','interrupted','idle')
    and t.deleted_at is null and t.archived_at is null`,
    )
    .all();
  return {
    projects,
    live,
    children,
    threads: threads(db),
    connected: online(),
  };
}
const field = (path) =>
  "case when json_valid(payload_json) then json_extract(payload_json,'$." +
  path +
  "') end";
const open =
  "deleted_at is null and archived_at is null and coalesce(" +
  field("settledOverride") +
  ",'')<>'settled' and (" +
  field("settledAt") +
  " is null or " +
  field("settledOverride") +
  " is 'active') and " +
  field("lineage.relationshipToParent") +
  " is not 'subagent' and " +
  field("lineage.sideChat") +
  " is not 1 and json_extract(payload_json,'$.lineage.workflowStep') is not 1 and json_extract(payload_json,'$.delegatedFrom') is null and json_extract(payload_json,'$.handoff.state') is not 'departed'";
export function threads(db) {
  return db
    .query(
      "select thread_id thread,title,project_id project from orchestration_v2_projection_threads where " +
        open +
        " order by updated_at desc limit 200",
    )
    .all();
}
export function thread(db, id) {
  return db
    .query(
      "select thread_id thread,title,project_id project from orchestration_v2_projection_threads where thread_id=? and " +
        open,
    )
    .get(id);
}
export function latest(db, id, base = null) {
  return db
    .query(
      "select exists(select 1 from orchestration_v2_projection_runs b where b.run_id=? and b.thread_id=r.thread_id and b.ordinal>r.ordinal and b.status='cancelled' and json_extract(b.payload_json,'$.startedAt') is null) olderThanBase,r.run_id id,r.status,r.completed_at as 'end',json_extract(r.payload_json,'$.userMessageId') mid,coalesce((select m.role='user' and json_extract(m.payload_json,'$.createdBy')='user' and json_extract(m.payload_json,'$.scheduledTaskId') is null from orchestration_v2_projection_messages m where m.message_id=json_extract(r.payload_json,'$.userMessageId')),0) user,exists(select 1 from orchestration_v2_projection_runtime_requests q where q.thread_id=r.thread_id and q.status='pending') asking from orchestration_v2_projection_runs r where r.thread_id=? and r.status<>'queued' and not (r.status='cancelled' and json_extract(r.payload_json,'$.startedAt') is null) order by r.ordinal desc limit 1",
    )
    .get(base, id);
}
