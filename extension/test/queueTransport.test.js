import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bridge from "../../inject/queue/bridge.cjs";
import { connectPeer } from "../../inject/queue/remote.mjs";
import { call, serve } from "../../inject/queue/rpc.mjs";
import { pack, unpack } from "../../inject/queue/transfer.mjs";

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3q-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("queue transport: a second worker cannot replace a live socket or a regular file", async (t) => {
  const file = join(folder(t), "worker.sock");
  writeFileSync(file, "keep");
  assert.throws(() => serve(file, () => {}), /occupied/);
  assert.equal(readFileSync(file, "utf8"), "keep");
  rmSync(file);
  const worker = serve(file, ({ value }) => value + 1);
  t.after(() => worker.close());
  await once(worker, "listening");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const [err] = await once(serve(file, () => null), "error");
  assert.match(err.message, /already running/);
  await assert.rejects(call(file, { value: 1n }), /BigInt/i);
  assert.equal(await call(file, { value: 1 }), 2);
});

test("queue transport: use only a validated paired host and never a command from disk", async (t) => {
  const dir = folder(t);
  const file = join(dir, "peer.json");
  const valid = { id: "two", host: "second.local", name: "Second", socket: "/home/me/queue-peer/worker.sock" };
  writeFileSync(file, JSON.stringify({ ...valid, command: ["other"] }));
  const peer = connectPeer(dir, true);
  t.after(() => peer.close());
  assert.deepEqual(peer.config, valid);
  const occupied = join(dir, "peer.sock");
  writeFileSync(occupied, "keep");
  await peer.refresh(false);
  assert.equal(readFileSync(occupied, "utf8"), "keep");
  await assert.rejects(async () => peer.request("start", {}), /not connected/);
  for (const invalid of [{ host: "-o" }, { host: "a b" }, { socket: "elsewhere" }])
    assert.throws(() => peer.use({ ...valid, ...invalid }), /Invalid/);
  peer.use(null);
  assert.equal(connectPeer(dir, true).config, null);
});

test("queue transport: only the CLI can run commands and the page cannot issue lifecycle messages", () => {
  const valid = { type: "new", text: "Summarize", project: "p", ac: false };
  assert.equal(bridge.allowed(valid), true);
  for (const forbidden of [{ argv: [] }, { cwd: "." }, { text: "x".repeat(16001) }, { type: "prepareStop" }, { type: "resumeQueue" }, { type: "remote", host: "-o" }])
    assert.equal(bridge.allowed({ ...valid, ...forbidden }), false);
});

test("queue transport: protect private files and bound incoming transfers too", (t) => {
  const dir = folder(t);
  const job = { id: crypto.randomUUID(), attempt: 1 };
  for (const name of ["credentials.json", "folder/secret.txt", "file.pfx", "a\\b"])
    assert.throws(() => pack(dir, [name]), /workspace files/);
  assert.throws(() => unpack(dir, job, []), /1–200/);
  assert.throws(() => unpack(dir, job, Array(201).fill({})), /1–200/);
});
