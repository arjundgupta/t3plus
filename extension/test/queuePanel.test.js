import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { clearBotDecoration } from "../src/bots.js";

const read = (file) => readFileSync(new URL("../../inject/queue/" + file, import.meta.url), "utf8");
const panel = read("panel.js").replace("__PANEL__", () => JSON.stringify(read("panel.html")));
function setup(t) {
  const dom = new JSDOM(`
    <div data-sidebar="group"><button aria-label="Projects"></button></div>
    <li data-thread-item="mac:one"><div data-sidebar-row="mac:one" data-t3plus-bot="idle" aria-label="Title, Idle, Project">
      <div data-t3plus-bot-top data-t3plus-bot-title-line><span dir="auto" data-t3plus-bot-title>Title</span><span data-t3plus-bot-status></span></div>
      <div data-t3plus-bot-hide><span>Project</span></div>
    </div></li>
    <div class="messages-timeline-scroll"></div>`,
    { url: "t3code://app/#/mac/one", runScripts: "outside-only", pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  t.after(() => win.close());
  const commands = [];
  const progress = [];
  const menu = async () => null;
  const receive = () => {};
  Object.assign(win.HTMLDialogElement.prototype, { showModal() { this.open = true; }, close() { this.open = false; } });
  win.__t3plusTell = (_, { command }) => commands.push(command);
  win.__t3plusApp = { jobProgress: (jobs) => progress.push(jobs), state: { settings: { general: {} } } };
  win.__t3plusReceive = receive;
  win.__t3plusShowContextMenu = menu;
  const frames = new Set();
  win.requestAnimationFrame = (fn) => { frames.add(fn); return fn; };
  win.cancelAnimationFrame = (fn) => frames.delete(fn);
  const flush = async () => {
    await Promise.resolve();
    for (const fn of [...frames]) {
      frames.delete(fn);
      fn();
    }
  };
  win.eval(panel);
  const root = doc.querySelector("#t3-job-queue").shadowRoot;
  const el = (id) => root.getElementById(id);
  const click = (id) => el(id).click();
  const type = (id, value) => {
    el(id).value = value;
    el(id).dispatchEvent(new win.Event("input"));
  };
  const snapshot = {
    jobs: [], threads: [], live: [], ac: true, env: "mac", connected: true, limit: 2,
    settings: { profile: "Interactive", slots: 2, browsers: 1, cpuLimit: 85, batteryFloor: 20 },
    projects: [{ id: "p", title: "<img src=x onerror=alert(1)>", model: { model: "Default" } }],
  };
  const send = (state) => win.__t3plusReceive({ kind: "jobQueue", state });
  send(snapshot);
  const open = () => doc.getElementById("t3-job-queue-button").click();
  return { win, doc, frames, flush, commands, progress, menu, receive, el, root, click, type, snapshot, send, open };
}

test("queue: a prompt survives a rejected submit, retries are idempotent and only the matching confirmation clears it", (t) => {
  const { commands, el, root, click, type, send, open } = setup(t);
  open();
  click("new");
  assert.equal(root.querySelector("select"), null);
  assert.equal(root.querySelector("img"), null, "project titles are text");
  assert.match(el("project").textContent, /<img/);
  type("prompt", "Try this");
  assert.ok(el("submit").disabled);
  el("project").querySelector("button").click();
  click("submit");
  const job = commands.at(-1);
  assert.equal(job.type, "new");
  assert.equal(job.project, "p");
  assert.equal(job.options.host, "local");
  assert.ok(job.requestId);
  click("submit");
  assert.equal(commands.at(-1), job);
  send({ requestId: "not-this-job", accepted: true });
  assert.equal(el("prompt").value, "Try this");
  send({ requestId: job.requestId, accepted: false, warning: "Try again" });
  assert.equal(el("submitError").textContent, "Try again");
  assert.equal(el("prompt").value, "Try this");
  click("submit");
  assert.equal(commands.at(-1).requestId, job.requestId);
  send({ requestId: job.requestId, accepted: true });
  assert.ok(el("compose").hidden);
  assert.equal(el("prompt").value, "");
  assert.equal(el("tabs").children[1].getAttribute("aria-pressed"), "true");
});

test("queue: pairing needs an explicit action and an unsolicited warning never takes focus", (t) => {
  const { win, root, el, click, type, commands, snapshot, send, open } = setup(t);
  send({ warning: "An error" });
  assert.equal(root.querySelector("dialog").open, false);
  open();
  click("policyToggle");
  type("remote", "test.local");
  el("remote").dispatchEvent(new win.Event("change"));
  el("remote").dispatchEvent(new win.Event("blur"));
  send(snapshot);
  assert.equal(el("remote").value, "test.local");
  assert.ok(!commands.some((c) => c.type === "remote"));
  click("pair");
  assert.deepEqual({ ...commands.at(-1) }, { type: "remote", host: "test.local" });
  send({ ...snapshot, remote: { host: "test.local", name: "Other" } });
  assert.ok(el("pair").disabled);
  click("unpair");
  assert.deepEqual({ ...commands.at(-1) }, { type: "remote", host: "" });
});

test("queue: a changed pairing requires a fresh choice without losing the prompt or redirecting finished links", (t) => {
  const { open, el, type, click, commands, send, snapshot } = setup(t);
  const remote = { name: "Other", env: "old", host: "fixture.local" };
  const jobs = [{ id: "previous", assignedHost: "remote", remoteEnv: remote.env, thread: "past", phase: "done", run: "run" }];
  send({ ...snapshot, remote, jobs });
  open();
  click("new");
  el("project").querySelector("button").click();
  type("prompt", "Try this");
  const chooseRemote = () => el("composeFields").querySelector('[data-option="host"] [data-value="remote"]').click();
  chooseRemote();
  assert.ok(!el("submit").disabled);
  click("submit");
  const first = commands.at(-1);
  assert.equal(first.remoteEnv, "old");
  send({ requestId: first.requestId, accepted: false, warning: "No confirmation" });
  send({ ...snapshot, remote: { ...remote, env: "replacement" }, jobs });
  assert.equal(el("prompt").value, "Try this");
  assert.ok(el("submit").disabled);
  assert.match(el("submitError").textContent, /paired Mac changed/);
  chooseRemote();
  click("submit");
  assert.equal(commands.at(-1).remoteEnv, "replacement");
  assert.notEqual(commands.at(-1).requestId, first.requestId);
  send({ requestId: commands.at(-1).requestId, accepted: true });
  el("tabs").children[2].click();
  assert.equal(el("list").querySelector(".card").dataset.key, "old:past");
});

test("queue: a cancelled process no longer marks its owner and uncertain exits show a valid status", async (t) => {
  const { doc, open, el, send, snapshot, flush } = setup(t);
  const j = { id: "task", owner: "one", phase: "review", kind: "process", reason: "Exit code unknown" };
  send({ ...snapshot, jobs: [j] });
  await flush();
  const mark = doc.querySelector(".t3q-mark");
  assert.equal(mark.dataset.managed, "true");
  open();
  el("tabs").children[1].click();
  assert.equal(el("list").querySelector(".status").textContent, "Check job");
  assert.match(el("list").textContent, /Stop tracking/);
  send({ ...snapshot, jobs: [{ ...j, phase: "cancelled", trackingOnly: true }] });
  el("tabs").children[2].click();
  assert.match(el("list").textContent, /Tracking stopped/);
  assert.doesNotMatch(el("list").textContent, /Retry/);
  await flush();
  assert.equal(mark.dataset.managed, "false");
});

test("queue: visible bot controls survive cleanup, disappear in screenshot or profiles-only mode, and dispose cleanly", async (t) => {
  const { win, doc, root, flush, open, menu, receive } = setup(t);
  const mark = () => doc.querySelector(".t3q-mark");
  assert.ok(mark().closest("[data-t3plus-bot-top]"));
  assert.ok(!mark().closest("[data-t3plus-bot-hide]"));
  const previous = mark();
  clearBotDecoration(doc.body);
  assert.equal(mark(), previous);
  open();
  doc.documentElement.setAttribute("data-t3plus-demo", "");
  await flush();
  assert.ok(!mark());
  assert.ok(!root.querySelector("dialog").open);
  doc.documentElement.removeAttribute("data-t3plus-demo");
  await flush();
  assert.ok(mark());
  win.__t3plusApp.state.settings.general.profilesOnly = true;
  doc.documentElement.toggleAttribute("data-t3plus-fast");
  await flush();
  assert.ok(!doc.querySelector("#t3-job-queue-button"));
  win.__t3QueueDispose();
  assert.equal(win.__t3plusReceive, receive);
  assert.equal(win.__t3plusShowContextMenu, menu);
  assert.ok(!doc.querySelector("#t3-job-queue"));
});

test("queue: streaming text and resource samples skip the sidebar, while job progress reaches the app", async (t) => {
  const { frames, flush, doc, snapshot, send, progress } = setup(t);
  await flush();
  const timeline = doc.querySelector(".messages-timeline-scroll");
  timeline.append(doc.createElement("p"));
  send({ ...snapshot, resources: { cpu: 60 } });
  await Promise.resolve();
  assert.equal(frames.size, 0);
  const jobs = [{ id: "j", thread: "one", phase: "running", ac: true }];
  send({ ...snapshot, jobs });
  assert.equal(progress.at(-1), jobs);
  await flush();
  assert.equal(doc.querySelector(".t3q-mark").dataset.managed, "true");
  send({ ...snapshot, jobs: [{ ...jobs[0], metrics: { cpu: 1 } }] });
  await Promise.resolve();
  assert.equal(frames.size, 0);
});
