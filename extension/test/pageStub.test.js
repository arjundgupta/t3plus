import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { STORAGE_KEYS } from "../src/config.js";
import { createImageStore } from "../src/imageStore.js";
import { createSettingsStore } from "../src/settings.js";
import { fakeImageRecord } from "./helpers.js";

// The desktop build's stand-in for chrome.storage (inject/page-stub.js), in T3's own localStorage.
function loadStub() {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://app.t3.codes/", runScripts: "outside-only" });
  dom.window.eval(readFileSync(new URL("../../inject/page-stub.js", import.meta.url), "utf8"));
  return dom.window;
}

test("desktop storage stub: like chrome.storage, only changed keys are reported, and a write that does not fit is undone", async () => {
  const win = loadStub();
  const local = win.chrome.storage.local;
  const events = [];
  win.chrome.storage.onChanged.addListener((changes) => events.push(changes));
  await local.set({ a: 1, b: { x: 1 } });
  await local.set({ a: 1 });
  await local.set({ a: 2, b: { x: 1 } });
  await local.remove("missing");
  assert.deepEqual(events.map((c) => Object.keys(c)), [["a", "b"], ["a"]]);
  assert.equal(JSON.stringify(events[1].a), '{"oldValue":1,"newValue":2}'); // objects of the page's realm

  const setItem = win.Storage.prototype.setItem;
  win.Storage.prototype.setItem = function (key, value) {
    if (key.endsWith(":big")) throw new win.DOMException("full", "QuotaExceededError");
    return setItem.call(this, key, value);
  };
  await assert.rejects(local.set({ b: { x: 2 }, big: "x" }), /Not enough room/);
  assert.equal(JSON.stringify((await local.get("b")).b), '{"x":1}', "the part that fitted was undone");
  assert.equal(events.length, 2, "and nothing was reported");
});

/** Counts JSON.parse calls in the page (the stub's own parsing). */
function countParses(win) {
  const parse = win.JSON.parse;
  const counter = { n: 0 };
  win.JSON.parse = function (...args) {
    counter.n += 1;
    return parse.apply(this, args);
  };
  return counter;
}

test("desktop storage stub: a change's values are parsed only when a listener reads them, once", async () => {
  const win = loadStub();
  const local = win.chrome.storage.local;
  const seen = [];
  win.chrome.storage.onChanged.addListener((changes) => {
    if (changes.settings) seen.push([changes.settings.newValue, changes.settings.newValue]);
  });
  const parses = countParses(win);
  await local.set({ "t3plus.botFeed.cache.v1": { text: "x".repeat(10_000) } });
  await local.set({ "t3plus.botFeed.cache.v1": { text: "y".repeat(10_000) } });
  assert.equal(parses.n, 0, "a feed cache nobody listens to is not parsed back (old or new)");
  await local.set({ settings: { glow: true } });
  assert.equal(parses.n, 1, "the one value read, once, though read twice");
  assert.equal(seen[0][0], seen[0][1], "the same object both times");
  assert.equal(JSON.stringify(seen[0][0]), '{"glow":true}');
});

test("desktop storage stub: what a key held before a change is parsed only for the stores that compare it (the settings), not for the image", async () => {
  const win = loadStub();
  const { local, onChanged } = win.chrome.storage;
  const images = [];
  const settings = [];
  createImageStore(local, onChanged).subscribe((record) => images.push(record?.name));
  createSettingsStore(local, onChanged).subscribe((next, before) => settings.push([before.glass.enabled, next.glass.enabled]));
  await local.set({ [STORAGE_KEYS.image]: fakeImageRecord("one.png") });
  const parses = countParses(win);
  await local.set({ [STORAGE_KEYS.image]: fakeImageRecord("two.png") });
  assert.deepEqual(images, ["one.png", "two.png"]);
  assert.equal(parses.n, 1, "the new image only: the old one is never parsed back");
  await local.set({ [STORAGE_KEYS.settings]: { glass: { enabled: false } } });
  await local.set({ [STORAGE_KEYS.settings]: { glass: { enabled: true } } });
  assert.deepEqual(settings, [[true, false], [false, true]], "the settings hear what they were before, as stored (nothing stored: the defaults)");
});

test("desktop storage stub: a stored value that no longer parses can still be removed", async () => {
  const win = loadStub();
  win.localStorage.setItem("t3plus-ext:broken", "{not json");
  const events = [];
  win.chrome.storage.onChanged.addListener((changes) => events.push(changes));
  await win.chrome.storage.local.remove(["broken", "missing"]);
  assert.equal(win.localStorage.getItem("t3plus-ext:broken"), null);
  assert.deepEqual(events.map((c) => Object.keys(c)), [["broken"]]);
  assert.equal(events[0].broken.oldValue, undefined);
  assert.equal(events[0].broken.newValue, undefined);
});

test("desktop storage stub: loaded again into the same page (t3+ re-injected), it replaces the first copy", async () => {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://app.t3.codes/", runScripts: "outside-only" });
  const win = dom.window;
  const source = readFileSync(new URL("../../inject/page-stub.js", import.meta.url), "utf8");
  win.eval(source);
  const first = win.chrome.storage;
  win.__t3plusBoot = { feeds: { threads: "{}" } };
  win.eval(source);
  assert.notEqual(win.chrome.storage, first, "the new copy's storage");
  assert.equal(win.__t3plusFeeds.threads, "{}", "and the feeds it was handed");
  const events = [];
  win.chrome.storage.onChanged.addListener((changes) => events.push(changes));
  first.onChanged.addListener((changes) => events.push(changes));
  win.dispatchEvent(new win.StorageEvent("storage", { key: "t3plus-ext:view", oldValue: null, newValue: '{"view":"status"}', storageArea: win.localStorage }));
  assert.equal(events.length, 1, "another window's save is relayed once, by the new copy only");
  assert.equal(JSON.stringify(events[0].view.newValue), '{"view":"status"}');
});

test("desktop stub: the sample image and its light version come from the loader's boot data; nothing else resolves", () => {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://app.t3.codes/", runScripts: "outside-only" });
  dom.window.__t3plusBoot = { sampleUrl: "data:image/svg+xml;base64,DARK", sampleLightUrl: "data:image/svg+xml;base64,LIGHT" };
  dom.window.eval(readFileSync(new URL("../../inject/page-stub.js", import.meta.url), "utf8"));
  const { getURL } = dom.window.chrome.runtime;
  assert.equal(getURL("assets/sample-spectrum.svg"), "data:image/svg+xml;base64,DARK");
  assert.equal(getURL("assets/sample-spectrum-light.svg"), "data:image/svg+xml;base64,LIGHT");
  assert.equal(getURL("assets/other.png"), "");
});

test("desktop stub: what the loader hands the page later (window.__t3plusReceive) lands on the boot object it has now, and t3+ hears of it", () => {
  const win = loadStub();
  // Before t3+'s boot object and app exist (a late message): nothing set, nothing thrown.
  win.__t3plusReceive({ kind: "keybindings", rules: [] });
  win.__t3plusReceive({ kind: "update", info: { latest: "1.0.0", url: null } });
  win.__t3plusReceive({ kind: "environment", env: { id: "env" } });
  assert.equal(win.__t3plusBoot, undefined);

  const heard = [];
  win.__t3plusBoot = { keybindings: null }; // a re-injection's new one
  win.__t3plusApp = { feedsUpdated: (kinds) => heard.push(["feeds", [...kinds]]), updateInfo: (info) => heard.push(["update", info]) };
  win.__t3plusFeeds = { home: "old home", threads: "old threads" };
  win.__t3plusReceive({ kind: "feeds", feeds: { threads: "new threads" } });
  assert.deepEqual({ ...win.__t3plusFeeds }, { home: "old home", threads: "new threads" }, "merged into what the page holds");
  const rules = [{ key: "mod+1", command: "thread.jump.1" }];
  win.__t3plusReceive({ kind: "keybindings", rules });
  assert.equal(win.__t3plusBoot.keybindings, rules);
  win.__t3plusReceive({ kind: "update", info: { latest: "1.0.0", url: null } });
  assert.deepEqual(win.__t3plusBoot.update, { latest: "1.0.0", url: null });
  win.__t3plusReceive({ kind: "environment", env: { id: "env", label: "Mac", machine: "arm64" } });
  assert.deepEqual(win.__t3plusBoot.environment, { id: "env", label: "Mac", machine: "arm64" });
  assert.deepEqual(heard, [["feeds", ["threads"]], ["update", { latest: "1.0.0", url: null }]]);

  delete win.__t3plusFeeds;
  win.__t3plusApp = { feedsUpdated: () => { throw new Error("t3+ broke"); } };
  win.__t3plusReceive({ kind: "feeds", feeds: { bots: "bots" } });
  assert.deepEqual({ ...win.__t3plusFeeds }, { bots: "bots" }, "made again when gone; t3+'s error stays in t3+");
  win.__t3plusReceive({ kind: "unknown" });
  win.__t3plusReceive(null);
  assert.deepEqual(Object.keys(win.__t3plusBoot), ["keybindings", "update", "environment"], "anything else is ignored");
});

test("desktop stub: notes go over the service's socket while one is open, else to the console as before", () => {
  const win = loadStub();
  const logged = [];
  win.console.debug = (text) => logged.push(text);
  const ask = () => win.chrome.runtime.sendMessage({ url: "https://feeds/t3plus-home.json" }, () => {});
  const note = '[t3plus]{"what":"ask","kind":"home","hidden":false}';
  ask();
  assert.deepEqual(logged, [note], "no socket: a console line (the inspector route)");

  const sent = [];
  win.__t3plusSocket = { readyState: 1, send: (frame) => sent.push(frame) }; // set by the boot script, after the stub ran
  ask();
  win.__t3plusTell("health", { problems: [] });
  assert.deepEqual(sent.map((f) => JSON.parse(f)), [{ type: "note", text: note }, { type: "note", text: '[t3plus]{"what":"health","problems":[]}' }]);
  assert.equal(logged.length, 1, "and nothing in the console then");

  for (const readyState of [0, 2, 3]) {
    win.__t3plusSocket.readyState = readyState;
    ask();
  }
  assert.equal(sent.length, 2, "a socket that is not open gets nothing");
  assert.deepEqual(logged, [note, note, note, note]);

  win.__t3plusSocket = { readyState: 1, send: () => { throw new Error("closing"); } };
  assert.doesNotThrow(ask, "a failed send never reaches t3+");
});
