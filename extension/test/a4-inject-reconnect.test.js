import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ROOT, FIXTURE, sleep, SENTINEL, OLD_WIRE, NEW_WIRE, scratch, fuses, until, fakeBundle, world, freePort, startApp, openApp, cli, cliAlong, autostart, signalled, page, hostFile, alive } from "./devtools-world.mjs";

// A host whose DevTools connection drops while T3 runs on (the Mac asleep), and autostart's
// watch over a host that went away. Stand-ins only (see devtools-world.mjs).

test("a DevTools connection that drops while T3 runs (the Mac asleep) gets a new host, and t3+ stays; a host that keeps losing it stops", async (t) => {
  const w = world(t);
  await startApp(w, { port: await freePort() });
  assert.equal(cli(w, ["on"]).status, 0);
  const backendPort = () => readFileSync(join(w.dir, `backend.${readFileSync(join(w.dir, "app.pid"), "utf8")}`), "utf8");
  const drop = () => fetch(`http://127.0.0.1:${backendPort()}/test/drop-devtools`);
  let host = hostFile(w);
  for (let i = 1; i <= 3; i += 1) {
    await drop();
    const before = host.pid;
    assert.ok(await until(() => { const h = hostFile(w); return h?.pid && h.pid !== before && h.injected?.length ? (host = h) : false; }, 10_000), `a new host after drop ${i}`);
    assert.equal(alive(before), false);
    assert.ok(alive(host.pid));
    assert.equal(page(w, "window.__t3plusInjected"), true);
  }
  const log = () => readFileSync(join(w.t3plus, "state", "cdp-host.log"), "utf8");
  assert.match(log(), /host ends: the DevTools connection closed while T3 runs; a new host takes over/);
  // A fourth time within a minute of the last: it stops, and says how to start it again.
  await drop();
  assert.ok(await until(() => !alive(host.pid), 10_000), "the host ended");
  await sleep(1000);
  assert.equal(hostFile(w).pid, null, "no new host");
  assert.equal(hostFile(w).gaveUp, true, "said in its last host file, for autostart's watch");
  assert.match(log(), /host ends: the DevTools connection keeps closing; run on to load t3\+ again/);
  assert.equal(signalled(w), false);
});

test("a dropped connection while the port is slow to come back: a new host once it does; `off` meanwhile takes t3+ out, and no host comes back until `on`", async (t) => {
  const w = world(t);
  await startApp(w, { port: await freePort() });
  assert.equal(cli(w, ["on"]).status, 0);
  const backendPort = () => readFileSync(join(w.dir, `backend.${readFileSync(join(w.dir, "app.pid"), "utf8")}`), "utf8");
  const first = hostFile(w);
  await fetch(`http://127.0.0.1:${backendPort()}/test/drop-devtools?3000`);
  assert.ok(await until(() => { const h = hostFile(w); return h?.pid && h.pid !== first.pid && h.injected?.length; }, 15_000), "a new host after the port came back");
  assert.equal(page(w, "window.__t3plusInjected"), true);
  // Dropped again, and `off` while the host waits for the port: t3+ out, no host after it.
  const second = hostFile(w);
  await fetch(`http://127.0.0.1:${backendPort()}/test/drop-devtools?3000`);
  await sleep(300);
  assert.ok(alive(second.pid), "the host waits for the port");
  // `off` now, its port not answering yet: it ends the waiting host, then cleans the page once it can.
  const off = cli(w, ["off"]);
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, "disposed\n");
  assert.ok(await until(() => { const s = page(w, "[window.__t3plusInjected ?? null, document.getElementById('t3plus-css') === null]"); return s[0] === null && s[1]; }, 5000), "a clean page");
  await sleep(2500);
  assert.equal(hostFile(w).pid, null, "no host came back");
  assert.equal(page(w, "window.__t3plusInjected ?? null"), null);
  // A host taking over after an `off`, however late, stays out; one that `on` starts loads t3+ again.
  const app = Number(readFileSync(join(w.dir, "app.pid"), "utf8"));
  const late = spawnSync(process.execPath, [join(w.t3plus, "inject", "cdp-host.mjs"), "--pid", String(app), "--port", String(second.port), "--again", "1"], { encoding: "utf8", env: w.env, timeout: 20_000 });
  assert.equal(late.status, 0, late.stderr);
  assert.equal(page(w, "window.__t3plusInjected ?? null"), null);
  const on = cli(w, ["on"]);
  assert.equal(on.status, 0, on.stderr);
  assert.equal(on.stdout, "app origin: devtools -> 1:injected\n");
  assert.equal(existsSync(join(w.t3plus, "state", "off-asked")), false);
});

test("autostart's watch: a host ended while T3 runs on is started again, not after `off`; a host has no agent session's environment", async (t) => {
  const w = world(t);
  await openApp(w);
  assert.equal(autostart(w).status, 0); // restarted with the port, t3+ loaded, this launch marked
  const runtime = join(w.t3Home, "userdata", "server-runtime.json");
  const old = () => utimesSync(runtime, new Date(Date.now() - 10 * 60_000), new Date(Date.now() - 10 * 60_000));
  old();
  // Something ends the host (no word from it), and T3 reloads its page: t3+ is gone until the watch.
  const first = hostFile(w);
  process.kill(first.pid, "SIGKILL");
  assert.ok(await until(() => !alive(first.pid), 5000));
  const began = Date.now();
  const watch = autostart(w);
  assert.equal(watch.status, 0, watch.stderr);
  assert.ok(Date.now() - began < 20_000, `took ${Date.now() - began} ms`);
  let second = hostFile(w);
  assert.ok(second.pid && second.pid !== first.pid && alive(second.pid), "a new host");
  assert.equal(page(w, "window.__t3plusInjected"), true);
  assert.match(readFileSync(join(w.t3plus, "state", "autostart.log"), "utf8"), /its t3\+ host was gone; started again: app origin: devtools -> 1:(re-)?injected/);
  // A host that stopped on purpose (its connection kept closing): the watch leaves that to `on`.
  const third = hostFile(w);
  process.kill(third.pid, "SIGKILL");
  assert.ok(await until(() => !alive(third.pid), 5000));
  writeFileSync(join(w.t3plus, "state", "cdp-host.json"), JSON.stringify({ ...third, pid: null, gaveUp: true }));
  assert.equal(autostart(w).status, 0);
  assert.equal(hostFile(w).pid, null, "not started by the watch");
  assert.equal(cli(w, ["on"]).status, 0);
  // With a host running, the watch leaves it be.
  second = hostFile(w);
  assert.equal(autostart(w).status, 0);
  assert.equal(hostFile(w).pid, second.pid);
  // After `off`, nothing comes back: not from the watch, nor from `on --unless-off`.
  assert.equal(cli(w, ["off"]).stdout, "disposed\n");
  old();
  assert.equal(autostart(w).status, 0);
  assert.equal(cli(w, ["on", "--unless-off"]).stdout, "app origin: devtools -> off\n");
  await sleep(500);
  assert.equal(hostFile(w).pid, null);
  assert.equal(page(w, "window.__t3plusInjected ?? null"), null);
  // `on` typed in an agent's shell: its host keeps none of that session's marks (it outlives it).
  const on = cli(w, ["on"], { CLAUDE_PID: "1", CLAUDECODE: "1", T3CODE_THREAD_ID: "thread-x", KEEP_ME: "yes" });
  assert.equal(on.status, 0, on.stderr);
  const env = spawnSync("ps", ["-E", "-ww", "-o", "command=", "-p", String(hostFile(w).pid)], { encoding: "utf8" }).stdout;
  assert.match(env, /KEEP_ME=yes/);
  assert.doesNotMatch(env, /CLAUDE_PID=|CLAUDECODE=|T3CODE_THREAD_ID=/);
});


test("autostart: a launch t3+ could not load into is said once, not tried again on the job's timer", async (t) => {
  const w = world(t);
  await startApp(w, { port: await freePort() });
  rmSync(join(w.t3plus, "dist", "content.js")); // t3+'s built files missing
  const first = autostart(w);
  assert.equal(first.status, 1);
  const log = () => readFileSync(join(w.t3plus, "state", "autostart.log"), "utf8");
  assert.match(log(), /could not load t3\+ after 1 attempts: t3\+'s built files are missing/);
  const said = log();
  // The timer, 20 s on (T3's runtime file still fresh): nothing tried, nothing said.
  const again = autostart(w);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(log(), said);
});
