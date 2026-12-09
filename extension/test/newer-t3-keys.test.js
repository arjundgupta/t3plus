import assert from "node:assert/strict";
import { test } from "node:test";
import { STORAGE_KEYS, T3_ATTRS, T3_SELECTORS } from "../src/config.js";
import { createProfiles } from "../src/profiles.js";
import { readRowStatus } from "../src/statusView.js";
import { commandFor, labelFor, newerT3, NEWER_THREAD_RULES, parseShortcut, resolveRules } from "../src/threadShortcuts.js";
import { createDom, createFakeChromeStorage, settle, virtualClock } from "./helpers.js";

// T3's thread keys on the builds after 0.1.10-nightly.20261116.4800 (0.1.14, 0.1.15 nightlies),
// and as before on that one: the keys reach t3+ first from the loader's window listener, the
// key rules T3 added, drafts numbered first, the keys T3 holds (a confirmation, its shortcut
// recorder, t3+'s own sheet), send and go to the next thread, and rows in other languages.

const NEW = "0.1.15-nightly.20261206.5838";
const OLD = "0.1.10-nightly.20261116.4800";
const key = (code, k, mods = {}) => ({ code, key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods });
const DESKTOP = { isDesktop: true, isWeb: false, modelPickerOpen: false };

// ---------- The rules (threadShortcuts.js) ----------

test("which rules a T3 build follows: any build after 0.1.10-nightly.20261116.4800, by its version; null when it says nothing", () => {
  assert.equal(newerT3(OLD), false);
  assert.equal(newerT3("0.1.10-nightly.20261101.4700"), false, "an older nightly");
  assert.equal(newerT3("0.1.9"), false);
  assert.equal(newerT3(NEW), true);
  assert.equal(newerT3("0.1.10-nightly.20261117.4801"), true, "the next nightly");
  assert.equal(newerT3("0.1.14"), true, "a release");
  assert.equal(newerT3("v0.2.0"), true);
  for (const unknown of [null, undefined, "", "unknown", "nightly"]) assert.equal(newerT3(unknown), null, String(unknown));
});

test("the newer builds' key parser: no lone trailing +, no key with a space in it; the older read both as before", () => {
  assert.equal(parseShortcut("mod+").key, "+", "older: Cmd and the + key");
  assert.equal(parseShortcut("mod+", true), null);
  assert.equal(parseShortcut("mod+++", true), null);
  assert.equal(parseShortcut("mod++", true).key, "+");
  assert.equal(parseShortcut("+", true).key, "+");
  assert.equal(parseShortcut("mod+page up").key, "page up");
  assert.equal(parseShortcut("mod+page up", true), null);
  assert.deepEqual(parseShortcut(" mod + shift + [ ", true), parseShortcut("mod+shift+["));
  // A rule the newer builds reject does not replace T3's default.
  const r = resolveRules([{ key: "mod+", command: "thread.jump.1" }], true);
  assert.equal(commandFor(key("Digit1", "1", { metaKey: true }), r, true, DESKTOP), "thread.jump.1");
  assert.equal(commandFor(key("Equal", "+", { metaKey: true }), r, true, DESKTOP), null);
  const old = resolveRules([{ key: "mod+", command: "thread.jump.1" }]);
  assert.equal(commandFor(key("Equal", "+", { metaKey: true }), old, true, DESKTOP), "thread.jump.1", "the older build reads it as Cmd and +");
});

test("the newer builds read a `when` name from the context's own keys only", () => {
  const rules = (newer) => resolveRules([{ key: "mod+1", command: "thread.jump.1", when: "constructor" }], newer);
  const cmd1 = key("Digit1", "1", { metaKey: true });
  assert.equal(commandFor(cmd1, rules(false), true, DESKTOP), "thread.jump.1", "older: an inherited name counts");
  assert.equal(commandFor(cmd1, rules(true), true, DESKTOP), null);
  assert.equal(commandFor(cmd1, rules(true), true, () => ({ ...DESKTOP })), null, "read lazily too");
});

test("the newer builds' terminal keys: a focused terminal takes Cmd+Shift+[ and ] on a Mac, Ctrl+Alt+[ and ] elsewhere; everywhere else they step", () => {
  const r = resolveRules(null, true);
  assert.equal(r.length, NEWER_THREAD_RULES.length);
  const cmdShift = (code, k) => key(code, k, { metaKey: true, shiftKey: true });
  const mac = { ...DESKTOP, isMac: true };
  const pc = { ...DESKTOP, isMac: false };
  assert.equal(commandFor(cmdShift("BracketLeft", "{"), r, true, { ...mac, terminalFocus: true }), "terminal.previous");
  assert.equal(commandFor(cmdShift("BracketRight", "}"), r, true, { ...mac, terminalFocus: true }), "terminal.next");
  assert.equal(commandFor(cmdShift("BracketLeft", "{"), r, true, mac), "thread.previous");
  assert.equal(commandFor(cmdShift("BracketLeft", "{"), r, true, () => ({ ...mac, terminalFocus: true })), "terminal.previous", "read lazily");
  const ctrlShift = key("BracketLeft", "{", { ctrlKey: true, shiftKey: true });
  assert.equal(commandFor(ctrlShift, r, false, { ...pc, terminalFocus: true }), "thread.previous", "elsewhere the terminal has Ctrl+Alt");
  assert.equal(commandFor(key("BracketLeft", "[", { ctrlKey: true, altKey: true }), r, false, { ...pc, terminalFocus: true }), "terminal.previous");
  assert.equal(commandFor(key("BracketLeft", "[", { ctrlKey: true, altKey: true }), r, false, pc), null);
  // The older builds have no terminal keys: Cmd+Shift+[ steps from the terminal too.
  assert.equal(commandFor(cmdShift("BracketLeft", "{"), resolveRules(null), true, { ...DESKTOP, terminalFocus: true }), "thread.previous");
  // keybindings.json as the newer builds write it (T3's defaults backfilled, in its order).
  const file = NEWER_THREAD_RULES.map(({ key: k, command, when }) => ({ key: k, command, ...(when ? { when } : {}) }));
  assert.equal(commandFor(cmdShift("BracketLeft", "{"), resolveRules(file, true), true, { ...mac, terminalFocus: true }), "terminal.previous");
  // A user's own rule for thread.previous comes after T3's terminal default (T3's merge): it wins in the terminal.
  const own = resolveRules([{ key: "mod+shift+[", command: "thread.previous" }], true);
  assert.equal(commandFor(cmdShift("BracketLeft", "{"), own, true, { ...mac, terminalFocus: true }), "thread.previous");
});

test("the newer commands: kept on the newer builds (a rule for one shadows the key), dropped on the older (shadowing nothing)", () => {
  const file = [{ key: "mod+1", command: "terminal.next" }];
  const cmd1 = key("Digit1", "1", { metaKey: true });
  assert.equal(commandFor(cmd1, resolveRules(file), true, DESKTOP), "thread.jump.1", "older: an unknown command");
  assert.equal(commandFor(cmd1, resolveRules(file, true), true, { ...DESKTOP, isMac: true }), "terminal.next");
  const send = [{ key: "mod+shift+k", command: "composer.sendAndNextThread", when: "composerFocus" }];
  const cmdShiftK = key("KeyK", "K", { metaKey: true, shiftKey: true });
  assert.equal(commandFor(cmdShiftK, resolveRules(send), true, { ...DESKTOP, composerFocus: true }), null);
  assert.equal(commandFor(cmdShiftK, resolveRules(send, true), true, { ...DESKTOP, composerFocus: true }), "composer.sendAndNextThread");
});

test("send and go to the next thread: Cmd+Enter in a thread's composer with no turn running; Cmd+Shift+Enter where Enter makes a new line", () => {
  const r = resolveRules(null, true);
  const composer = { ...DESKTOP, isMac: true, composerFocus: true, editableFocus: true, draftThreadRoute: false, turnRunning: false, composerEmpty: false };
  const cmdEnter = key("Enter", "Enter", { metaKey: true });
  const cmdShiftEnter = key("Enter", "Enter", { metaKey: true, shiftKey: true });
  assert.equal(commandFor(cmdEnter, r, true, composer), "composer.sendAndNextThread");
  assert.equal(commandFor(cmdEnter, r, true, { ...composer, turnRunning: true }), "composer.sendAlternate");
  assert.equal(commandFor(cmdEnter, r, true, { ...composer, draftThreadRoute: true }), "composer.sendBackground");
  assert.equal(commandFor(cmdEnter, r, true, { ...composer, composerRequiresModifier: true }), null);
  assert.equal(commandFor(cmdShiftEnter, r, true, { ...composer, composerRequiresModifier: true }), "composer.sendAndNextThread");
  assert.equal(commandFor(cmdShiftEnter, r, true, () => ({ ...composer, composerRequiresModifier: true })), "composer.sendAndNextThread", "read lazily");
  assert.equal(commandFor(cmdShiftEnter, r, true, composer), "thread.steerQueuedMessage", "else Cmd+Shift+Enter steers");
  // Elsewhere Ctrl+Enter is the send; T3's steer on Ctrl+Enter needs an empty composer there.
  const pc = { ...composer, isMac: false };
  assert.equal(commandFor(key("Enter", "Enter", { ctrlKey: true }), r, false, pc), "composer.sendAndNextThread");
  assert.equal(commandFor(key("Enter", "Enter", { ctrlKey: true }), r, false, { ...pc, composerEmpty: true }), "thread.steerQueuedMessage");
  // Labels on the newer builds are still T3's.
  const labels = { ...DESKTOP, isMac: true, terminalFocus: false, editableFocus: false };
  assert.equal(labelFor("thread.jump.1", r, true, labels), "⌘1");
  assert.equal(labelFor("thread.jump.9", r, false, { ...labels, isMac: false }), "Ctrl+9");
  assert.equal(labelFor("thread.next", r, true, labels), "⇧⌘]");
});

// ---------- In the page (profiles.js) ----------

// T3's list: Work's project (p/b) first, then Main's (p/a); unsent drafts above them.
const folder = (k) => `<li data-testid="sidebar-project-folder"><button data-sidebar-row="folder:${k}" aria-expanded="true"><span class="truncate">${k}</span></button></li>`;
const hintKbd = (hint) => (hint ? `<kbd class="kbd" data-jump-hint aria-hidden="true">${hint}</kbd>` : "");
const thread = (k, parent, { hint = "", age = "1d", label = k, extra = "", slot = "relative ml-auto min-w-8 shrink-0" } = {}) =>
  `<li data-thread-item="${k}"><div role="button" data-sidebar-row="${k}" data-sidebar-parent="${parent}" aria-label="${label}"><span dir="auto">${k}</span>${extra}<span class="${slot}"><span>${age}</span>${hintKbd(hint)}</span></div></li>`;
const draft = (id, hint = "") => `<li class="list-none py-0.5"><div role="button" data-sidebar-row="draft:${id}" aria-label="Draft ${id}"><span class="ml-auto flex h-5 min-w-5 shrink-0">${hintKbd(hint)}</span></div></li>`;
const PROFILES = { active: "main", list: [{ id: "main", name: "Main" }, { id: "work", name: "Work" }], projects: { "p/a": "main", "p/b": "work" }, adopted: true };
const LIST = folder("p/b") + thread("env:b1", "folder:p/b") + thread("env:b2", "folder:p/b") + folder("p/a") + thread("env:a1", "folder:p/a") + thread("env:a2", "folder:p/a") + thread("env:a3", "folder:p/a");

/**
 * T3's own key listeners as each build adds them, each skipping a key already handled: the
 * newer step at the window in the capture phase (stopping the key there; inside a confirmation
 * it holds the key instead) and jump in the bubble phase; the older do both in the bubble phase.
 */
function t3Listeners(win, build, ran) {
  const isStep = (e) => e.shiftKey && (e.ctrlKey || e.metaKey) && (e.code === "BracketLeft" || e.code === "BracketRight");
  const isJump = (e) => !e.shiftKey && (e.ctrlKey || e.metaKey) && /^Digit[1-9]$/.test(e.code);
  const held = (e) => build === "new" && e.target?.closest?.('[role="alertdialog"]');
  if (build === "new") {
    win.addEventListener(
      "keydown",
      (e) => {
        if (e.defaultPrevented || !isStep(e)) return;
        e.preventDefault();
        if (held(e)) return void ran.push("held");
        ran.push("step");
        e.stopPropagation();
      },
      true,
    );
  }
  win.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || !(isJump(e) || (build === "old" && isStep(e)))) return;
    if (held(e)) return void (e.preventDefault(), ran.push("held"));
    ran.push(isJump(e) ? "jump" : "step");
  });
}

async function setup({ version = NEW, keysFirst = version !== OLD, t3 = version === OLD ? "old" : "new", drafts = [], hints = false, list = LIST, stored = PROFILES, mac = false, path = "/env/a1", extra = "", router = false } = {}) {
  const draftRows = drafts.map((id, i) => draft(id, hints ? `T${i + 1}` : "")).join("");
  const dom = createDom(path, `<div data-slot="sidebar-inner"><ul id="list">${draftRows}${list}</ul><div data-slot="sidebar-footer"></div></div>${extra}`);
  const win = dom.window;
  if (mac) Object.defineProperty(win.navigator, "platform", { value: "MacIntel", configurable: true });
  const doc = win.document;
  const opened = [];
  const t3Ran = [];
  // The loader's own listener (inject/frontend-boot.js), added before any of T3's.
  if (keysFirst) {
    win.__t3plusKeysFirst = (e) => {
      const f = win.__t3plusKeydown;
      if (typeof f === "function") f(e);
    };
    win.addEventListener("keydown", win.__t3plusKeysFirst, true);
  }
  if (t3) t3Listeners(win, t3, t3Ran);
  // T3 opens a clicked row (a thread or a draft) and marks it as the open one.
  const mark = (k) => {
    for (const el of doc.querySelectorAll('[aria-current="page"]')) el.removeAttribute("aria-current");
    doc.querySelector(`[data-sidebar-row="${k}"]`)?.setAttribute("aria-current", "page");
  };
  // With `router`, T3's router as the newer builds expose it (window.__TSR_ROUTER__): each push
  // asks every blocker first, and is not made when one holds it back.
  const held = { blockers: [], blocks: 0, pushed: [] };
  if (router) {
    win.__TSR_ROUTER__ = {
      history: {
        block(blocker) {
          held.blocks += 1;
          held.blockers.push(blocker);
          return () => held.blockers.includes(blocker) && held.blockers.splice(held.blockers.indexOf(blocker), 1);
        },
      },
    };
  }
  const push = (to) => {
    const move = { action: "PUSH", currentLocation: { pathname: win.location.pathname }, nextLocation: { pathname: to } };
    if ([...held.blockers].some((b) => b.blockerFn(move))) return false;
    held.pushed.push(to);
    win.history.pushState({}, "", to);
    mark(to.slice(1).replace("/", ":"));
    return true;
  };
  doc.addEventListener("click", (e) => {
    const row = e.target.closest?.('[data-thread-item] [data-sidebar-row], [data-sidebar-row^="draft:"]');
    if (!row) return;
    const k = row.getAttribute("data-sidebar-row");
    opened.push(k);
    push(k.startsWith("draft:") ? `/draft/${k.slice(6)}` : `/${k.replace(":", "/")}`);
  });
  mark(path.slice(1).replace("/", ":"));
  const storage = createFakeChromeStorage();
  storage.area.data.set(STORAGE_KEYS.profiles, stored);
  const profiles = createProfiles({ win, doc, area: storage.area, changedEvent: storage.onChanged, t3Version: () => version });
  await profiles.start();
  await settle();
  const mod = mac ? { metaKey: true } : { ctrlKey: true };
  const press = (code, k, mods = {}, target = doc.body) => {
    const ev = new win.KeyboardEvent("keydown", { code, key: k, bubbles: true, cancelable: true, ...mod, ...mods });
    target.dispatchEvent(ev);
    return ev;
  };
  const next = (target) => press("BracketRight", "}", { shiftKey: true }, target);
  const previous = (target) => press("BracketLeft", "{", { shiftKey: true }, target);
  // T3 (or a notification, a link) opens `to`; then t3+'s check of the page.
  const go = (to) => {
    push(to);
    profiles.sync();
  };
  return { win, doc, profiles, opened, t3Ran, press, next, previous, go, mark, held, route: () => win.location.pathname };
}

/** Runs `fn` with the clock `ms` ahead. */
async function later(ms, fn) {
  const now = Date.now;
  Date.now = () => now() + ms;
  try {
    return await fn();
  } finally {
    Date.now = now;
  }
}

test("newer builds: the keys come to t3+ first from the loader's listener; a step stays in the open profile before T3's capture handler, runs once, and T3's is skipped", async () => {
  const t = await setup();
  assert.equal(typeof t.win.__t3plusKeydown, "function", "handed to the loader's listener");
  const ev = t.next();
  assert.equal(ev.defaultPrevented, true);
  assert.deepEqual(t.opened, ["env:a2"], "Main's next thread, once (twice would be a3)");
  assert.deepEqual(t.t3Ran, [], "T3's capture handler skipped the key");
  t.next();
  t.next();
  assert.deepEqual(t.opened, ["env:a2", "env:a3"], "past Main's last: nowhere");
  assert.deepEqual(t.t3Ran, [], "and T3 did not step into Work's");
  t.previous();
  assert.deepEqual(t.opened, ["env:a2", "env:a3", "env:a2"]);
  // The jumps: T3 runs them in the bubble phase, t3+ in the document's capture phase.
  t.press("Digit1", "1");
  assert.deepEqual(t.opened.at(-1), "env:a1");
  assert.deepEqual(t.t3Ran, []);
  // Stopped: the hook is cleared, and T3 has its keys back.
  t.profiles.stop();
  assert.equal(t.win.__t3plusKeydown, null);
  t.next();
  assert.deepEqual(t.t3Ran, ["step"]);
});

test("newer builds: stopping clears only t3+'s own hook (another copy's set since stays), and every other key still reaches the document", async () => {
  const t = await setup();
  const other = () => {};
  t.win.__t3plusKeydown = other;
  t.profiles.stop();
  assert.equal(t.win.__t3plusKeydown, other);
  const u = await setup();
  let heard = 0;
  u.doc.addEventListener("keydown", () => (heard += 1));
  u.press("KeyK", "k");
  u.press("Digit1", "1");
  assert.equal(heard, 2);
  assert.deepEqual(u.t3Ran, []);
  u.profiles.stop();
});

test("older builds (no listener from the loader): nothing is set on the window, and both keys run in the document's capture phase as before", async () => {
  const t = await setup({ version: OLD });
  assert.equal(t.win.__t3plusKeydown, undefined);
  t.next();
  assert.deepEqual(t.opened, ["env:a2"]);
  t.press("Digit3", "3");
  assert.deepEqual(t.opened, ["env:a2", "env:a3"]);
  t.press("Digit4", "4");
  assert.deepEqual(t.opened, ["env:a2", "env:a3"], "past Main's last thread: nowhere");
  assert.deepEqual(t.t3Ran, [], "T3's bubble handler skipped them all");
  t.profiles.stop();
});

test("a T3 version that says nothing: the newer rules with the loader's first listener (it loads only the newer builds), the older without", async () => {
  for (const version of [null, "unknown"]) {
    const n = await setup({ version, keysFirst: true, t3: "new", drafts: ["d1"] });
    n.press("Digit1", "1");
    assert.deepEqual(n.opened, ["draft:d1"], `${version}: drafts numbered first`);
    n.profiles.stop();
    const o = await setup({ version, keysFirst: false, t3: "old", drafts: ["d1"] });
    o.press("Digit1", "1");
    assert.deepEqual(o.opened, ["env:a1"], `${version}: threads only`);
    o.profiles.stop();
  }
  // A known older version keeps the older rules even with the listener there.
  const k = await setup({ version: OLD, keysFirst: true, t3: "old", drafts: ["d1"] });
  k.press("Digit1", "1");
  k.next();
  assert.deepEqual(k.opened, ["env:a1", "env:a2"], "threads only, each key once");
  k.profiles.stop();
});

test("newer builds number unsent drafts first: the keys reach them, a step from a draft goes on to the open profile's threads, and the hints count them", async () => {
  const t = await setup({ drafts: ["d1", "d2"] });
  t.press("Digit1", "1");
  assert.deepEqual(t.opened, ["draft:d1"]);
  assert.equal(t.route(), "/draft/d1");
  t.next();
  t.next();
  assert.deepEqual(t.opened, ["draft:d1", "draft:d2", "env:a1"], "from the last draft to Main's first thread, not Work's");
  t.previous();
  assert.deepEqual(t.opened.at(-1), "draft:d2");
  t.press("Digit3", "3");
  assert.deepEqual(t.opened.at(-1), "env:a1", "two drafts, then Main's threads");
  assert.deepEqual(t.t3Ran, []);
  t.profiles.stop();

  // The hints: T3's are numbered the same way (drafts first), over every profile's rows.
  const h = await setup({ drafts: ["d1"], hints: true, list: folder("p/b") + thread("env:b1", "folder:p/b", { hint: "T2" }) + folder("p/a") + thread("env:a1", "folder:p/a", { hint: "T3" }) });
  h.press("ControlLeft", "Control");
  await new Promise((r) => setTimeout(r, 180));
  const ours = (k) => h.doc.querySelector(`[data-sidebar-row="${k}"] .t3plus-jump-hint`)?.textContent ?? null;
  assert.equal(ours("draft:d1"), "Ctrl+1");
  assert.equal(ours("env:a1"), "Ctrl+2", "T3 said 3: Work's thread came first");
  assert.equal(ours("env:b1"), null);
  h.profiles.stop();

  // While T3's search shows its results, the drafts are not listed and drop out.
  const s = await setup({ drafts: ["d1"] });
  s.profiles.sync();
  s.doc.querySelector("#list").outerHTML = '<div id="sidebar-thread-search-results"><div role="option">env:b1</div></div>';
  s.press("Digit1", "1");
  assert.equal(s.route(), "/env/a1", "Main's first thread, by its address");
  s.profiles.stop();
});

test("older builds number threads only, as before: drafts are passed over", async () => {
  const t = await setup({ version: OLD, drafts: ["d1"], path: "/draft/d1" });
  t.mark("draft:d1");
  t.press("Digit1", "1");
  assert.deepEqual(t.opened, ["env:a1"]);
  t.profiles.stop();
  const u = await setup({ version: OLD, drafts: ["d1"], path: "/draft/d1" });
  u.mark("draft:d1");
  u.next();
  assert.deepEqual(u.opened, ["env:a1"], "from no thread: the first one");
  u.profiles.stop();
});

test("a key from inside a confirmation: newer builds leave it to T3, which holds it, and switch no profile from one; older ones still step in the open profile and switch, as before", async () => {
  const extra = '<div role="alertdialog" aria-modal="true"><button id="ok">Delete</button></div>';
  const t = await setup({ extra });
  const ok = t.doc.getElementById("ok");
  t.next(ok);
  t.press("Digit2", "2", {}, ok);
  assert.deepEqual(t.opened, []);
  assert.deepEqual(t.t3Ran, ["held", "held"]);
  t.press("Digit2", "@", { shiftKey: true }, ok);
  assert.equal(t.profiles.state.active, "main");
  t.press("Digit2", "@", { shiftKey: true });
  assert.equal(t.profiles.state.active, "work", "from outside it, as before");
  t.profiles.stop();

  const o = await setup({ version: OLD, extra });
  const okOld = o.doc.getElementById("ok");
  o.next(okOld);
  assert.deepEqual(o.opened, ["env:a2"], "the older T3 steps from one too: in the open profile");
  assert.deepEqual(o.t3Ran, []);
  o.press("Digit2", "@", { shiftKey: true }, okOld);
  assert.equal(o.profiles.state.active, "work", "the older T3 runs its own shortcuts there too");
  o.profiles.stop();
});

test("behind t3+'s own What's New sheet neither the thread keys nor Ctrl+Shift+digit do anything", async () => {
  for (const version of [NEW, OLD]) {
    const t = await setup({ version, t3: null, extra: '<div data-t3plus-owned role="alertdialog" aria-modal="true" class="t3plus-whatsnew"></div>' });
    const step = t.next();
    const jump = t.press("Digit1", "1");
    t.press("Digit2", "@", { shiftKey: true });
    assert.deepEqual(t.opened, [], version);
    assert.equal(step.defaultPrevented || jump.defaultPrevented, false);
    assert.equal(t.profiles.state.active, "main");
    t.profiles.stop();
  }
});

test("in T3's shortcut recorder every key is the one being recorded", { skip: !T3_SELECTORS.keybindingCapture && "config.js lists no keybindingCapture yet" }, async () => {
  for (const version of [NEW, OLD]) {
    const t = await setup({ version, t3: null, extra: '<div data-keybinding-capture=""><input id="rec"></div>' });
    const rec = t.doc.getElementById("rec");
    const ev = t.next(rec);
    t.press("Digit1", "1", {}, rec);
    t.press("Digit2", "@", { shiftKey: true }, rec);
    assert.deepEqual(t.opened, [], version);
    assert.equal(ev.defaultPrevented, false);
    assert.equal(t.profiles.state.active, "main");
    t.profiles.stop();
  }
});

test("on a Mac, Cmd+Shift+[ in a focused terminal is the terminal's on the newer builds (its tabs), a step on the older", async () => {
  const extra = '<div class="xterm"><textarea id="term"></textarea></div>';
  const t = await setup({ mac: true, t3: null, path: "/env/a2", extra });
  const term = t.doc.getElementById("term");
  const ev = t.previous(term);
  assert.equal(ev.defaultPrevented, false);
  assert.deepEqual(t.opened, []);
  t.previous();
  assert.deepEqual(t.opened, ["env:a1"], "outside the terminal: a step");
  t.profiles.stop();
  const o = await setup({ version: OLD, mac: true, t3: null, path: "/env/a2", extra });
  o.previous(o.doc.getElementById("term"));
  assert.deepEqual(o.opened, ["env:a1"]);
  o.profiles.stop();
});

test("send and go to the next thread (newer builds): T3's move into another profile opens the open profile's next thread instead; past its last, the thread sent from", async () => {
  // Main: p/a (a1, a2) and p/c (c1); Work: p/b (b1) and p/d (d1), in between.
  const list = folder("p/a") + thread("env:a1", "folder:p/a") + thread("env:a2", "folder:p/a") + folder("p/b") + thread("env:b1", "folder:p/b") + folder("p/c") + thread("env:c1", "folder:p/c") + folder("p/d") + thread("env:d1", "folder:p/d");
  const stored = { ...PROFILES, projects: { "p/a": "main", "p/b": "work", "p/c": "main", "p/d": "work" } };
  const extra = '<div data-workspace-area="composer"><div data-testid="composer-editor" contenteditable="true" id="ed"></div></div>';
  const send = (t) => t.press("Enter", "Enter", {}, t.doc.getElementById("ed"));

  const t = await setup({ list, stored, extra, path: "/env/a2" });
  send(t);
  t.go("/env/b1"); // T3's next thread in its whole list: Work's
  assert.equal(t.route(), "/env/c1", "Main's next thread instead");
  assert.deepEqual(t.opened, ["env:c1"]);
  assert.equal(t.profiles.state.active, "main");
  t.profiles.sync();
  send(t);
  t.go("/env/d1"); // from Main's last thread
  assert.equal(t.route(), "/env/c1", "past Main's last: back to the thread sent from");
  assert.equal(t.profiles.state.active, "main");
  t.profiles.stop();

  // No send, a key or a click since, or too long ago: T3's move switches profiles, as before.
  const cases = [
    ["no send", () => {}],
    ["a key since", (u) => (send(u), u.press("KeyA", "a", { ctrlKey: false }, u.doc.getElementById("ed")))],
    [
      "a key since that T3 stops at the window (its navigation.back)",
      (u) => {
        u.win.addEventListener("keydown", (e) => e.code === "BracketLeft" && !e.shiftKey && e.stopPropagation(), true);
        send(u);
        u.press("BracketLeft", "[");
      },
    ],
    ["a click since", (u) => (send(u), u.doc.body.dispatchEvent(new u.win.MouseEvent("pointerdown", { bubbles: true })))],
    [
      "too long ago",
      (u) => {
        send(u);
        const now = Date.now;
        Date.now = () => now() + 31000;
        u.restore = () => (Date.now = now);
      },
    ],
  ];
  for (const [name, before] of cases) {
    const u = await setup({ list, stored, extra, path: "/env/a2" });
    before(u);
    u.go("/env/b1");
    u.restore?.();
    assert.equal(u.profiles.state.active, "work", name);
    assert.equal(u.route(), "/env/b1", name);
    u.profiles.stop();
  }

  // The older builds have no such key: their move is followed as before.
  const o = await setup({ version: OLD, list, stored, extra, path: "/env/a2" });
  send(o);
  o.go("/env/b1");
  assert.equal(o.profiles.state.active, "work");
  o.profiles.stop();
});

test("send and go to the next thread: the open profile's next thread is read when the key is pressed, as T3 reads its own, since the send moves the thread to the top of its folder before T3 moves", async () => {
  // Main: p/a and p/c; Work: p/b, between them. T3 lists a folder's threads by the last message
  // sent, newest first (Sidebar.tsx sortActiveBySend), and picks its next thread before the turn starts.
  const stored = { ...PROFILES, projects: { "p/a": "main", "p/b": "work", "p/c": "main" } };
  const extra = '<div data-workspace-area="composer"><div data-testid="composer-editor" contenteditable="true" id="ed"></div></div>';
  const rows = (k, ids, parent = `folder:${k}`) => ids.map((id) => thread(`env:${id}`, parent)).join("");
  const listOf = (a, c, { shelf = "", head = folder } = {}) => head("p/a") + rows("p/a", a) + folder("p/b") + rows("p/b", ["b1"]) + folder("p/c") + rows("p/c", c) + shelf;
  // Ctrl+Enter in `from`'s composer; T3 redraws the list as `after`, then opens Work's b1 (its next).
  const run = async ({ version = NEW, before, from, after }) => {
    const t = await setup({ version, list: before, stored, extra, path: `/env/${from}` });
    const made = [];
    t.doc.addEventListener("click", (e) => {
      const button = e.target.closest?.(`[${T3_ATTRS.sidebarActionFor}]`);
      if (button) made.push(button.getAttribute(T3_ATTRS.sidebarActionFor));
    });
    t.press("Enter", "Enter", {}, t.doc.getElementById("ed"));
    t.doc.getElementById("list").innerHTML = after;
    t.mark(`env:${from}`);
    t.profiles.sync(); // the redraw, seen before T3 moves
    t.go("/env/b1");
    const result = { route: t.route(), opened: t.opened, made, active: t.profiles.state.active };
    t.profiles.stop();
    return result;
  };

  // From the last of a folder's threads: Main's next is c1, not the thread now below the one sent from.
  let r = await run({ before: listOf(["a1", "a2"], ["c1"]), from: "a2", after: listOf(["a2", "a1"], ["c1"]) });
  assert.deepEqual([r.route, r.opened, r.active], ["/env/c1", ["env:c1"], "main"]);
  r = await run({ before: listOf(["a1", "a2", "a3"], ["c1"]), from: "a3", after: listOf(["a3", "a1", "a2"], ["c1"]) });
  assert.deepEqual([r.route, r.opened], ["/env/c1", ["env:c1"]]);

  // A row noted then is passed over once settled, snoozed or gone, as T3 checks its own again;
  // a thread listed only since is not one T3 had in mind either.
  const before = listOf(["a1", "a2"], ["c1", "c2"]);
  for (const [name, after, want] of [
    ["settled since", listOf(["a2", "a1"], ["c2"], { shelf: rows("", ["c1"], "shelf:settled") }), "/env/c2"],
    ["snoozed since", listOf(["a2", "a1"], ["c2"], { shelf: rows("", ["c1"], "shelf:snoozed") }), "/env/c2"],
    ["gone since", listOf(["a2", "a1"], ["c2"]), "/env/c2"],
    ["a thread new since", listOf(["a2", "a1"], ["c0", "c1", "c2"]), "/env/c1"],
  ]) {
    r = await run({ before, from: "a2", after });
    assert.equal(r.route, want, name);
    assert.equal(r.active, "main", name);
  }

  // None left: past the profile's last, a new thread in the sent thread's folder (its button),
  // else back to the thread sent from. Never the thread now below it in its folder.
  const withNew = (k) => folder(k).replace("</li>", `<button ${T3_ATTRS.sidebarActionFor}="folder:${k}" aria-label="New thread"></button></li>`);
  const settled = { shelf: rows("", ["c1"], "shelf:settled") };
  r = await run({ before: listOf(["a1", "a2"], ["c1"], { head: withNew }), from: "a2", after: listOf(["a2", "a1"], [], { ...settled, head: withNew }) });
  assert.deepEqual([r.made, r.opened, r.active], [["folder:p/a"], [], "main"]);
  r = await run({ before: listOf(["a1", "a2"], ["c1"]), from: "a2", after: listOf(["a2", "a1"], [], settled) });
  assert.deepEqual([r.route, r.opened, r.active], ["/env/a2", ["env:a2"], "main"]);

  // Nor is a row that was settled or snoozed when the key was pressed, though it is back in its
  // folder when T3 moves: T3 leaves those out when it plans its move.
  const snoozed = { shelf: rows("", ["c1"], "shelf:snoozed"), head: withNew };
  r = await run({ before: listOf(["a1", "a2"], [], snoozed), from: "a2", after: listOf(["a2", "a1"], ["c1"], { head: withNew }) });
  assert.deepEqual([r.made, r.opened, r.active], [["folder:p/a"], [], "main"]);

  // The older builds have no such key: their move is followed as before, redrawn or not.
  r = await run({ version: OLD, before: listOf(["a1", "a2"], ["c1"]), from: "a2", after: listOf(["a2", "a1"], ["c1"]) });
  assert.deepEqual([r.route, r.opened, r.active], ["/env/b1", [], "work"]);
});

// Main: p/a (a1, a2) and p/c (c1); Work: p/b (b1, b2), between them. After a2, T3's next thread
// in its whole list is Work's b1.
const SEND_LIST = folder("p/a") + thread("env:a1", "folder:p/a") + thread("env:a2", "folder:p/a") + folder("p/b") + thread("env:b1", "folder:p/b") + thread("env:b2", "folder:p/b") + folder("p/c") + thread("env:c1", "folder:p/c");
const SEND_STORED = { ...PROFILES, projects: { "p/a": "main", "p/b": "work", "p/c": "main" } };
const COMPOSER = '<div data-workspace-area="composer"><div data-testid="composer-editor" contenteditable="true" id="ed"></div></div>';
const sendSetup = (more = {}) => setup({ list: SEND_LIST, stored: SEND_STORED, extra: COMPOSER, path: "/env/a2", ...more });
/** Ctrl+Enter in the thread's composer (`mods`: more of the key). */
const sendKey = (t, mods = {}) => t.press("Enter", "Enter", mods, t.doc.getElementById("ed"));
const where = (t) => ({ route: t.route(), active: t.profiles.state.active });
const tick = () => new Promise((r) => setTimeout(r, 5));

test("send and go to the next thread: the send key held down (its repeats, which T3 ignores) keeps the note, and T3's move still counts half a minute after the key", async () => {
  const t = await sendSetup();
  sendKey(t);
  sendKey(t, { repeat: true });
  t.go("/env/b1");
  assert.deepEqual(where(t), { route: "/env/c1", active: "main" }, "held down");
  t.profiles.stop();

  // T3 moves once the send's uploads and round trips are done: 6 s after the key here.
  const u = await sendSetup();
  sendKey(u);
  await later(6000, () => u.go("/env/b1"));
  assert.deepEqual(where(u), { route: "/env/c1", active: "main" }, "6 s later");
  u.profiles.stop();
});

test("send and go to the next thread: only T3's own move counts; a route to a thread T3 did not pick, one opened after the window was left (a notification), and back or forward are followed", async () => {
  for (const [name, before, to] of [
    ["not T3's pick", () => {}, "/env/b2"],
    ["the window left since", (u) => u.win.dispatchEvent(new u.win.Event("blur")), "/env/b1"],
  ]) {
    for (const router of [false, true]) {
      const u = await sendSetup({ router });
      sendKey(u);
      before(u);
      await later(2000, () => u.go(to));
      await tick();
      assert.deepEqual(where(u), { route: to, active: "work" }, `${name}${router ? ", with T3's router" : ""}`);
      u.profiles.stop();
    }
  }
  // Back or forward (T3's swipe on the trackpad): never T3's move after a send.
  const p = await sendSetup();
  sendKey(p);
  p.win.history.pushState({}, "", "/env/b1");
  p.mark("env:b1");
  p.win.dispatchEvent(new p.win.PopStateEvent("popstate", { state: {} }));
  p.profiles.sync();
  assert.deepEqual(where(p), { route: "/env/b1", active: "work" }, "back or forward");
  p.profiles.stop();
});

test("send and go to the next thread while T3's search shows in the list's place (opening a result keeps it): T3 still moves by its whole list, and its move into another profile is still taken back", async () => {
  // T3's own pick is not known then: its move in time counts, with nothing pressed or clicked since.
  for (const [name, shown, want] of [
    // The open profile's threads as last listed: Main's next one opens.
    ["its results", '<ul id="sidebar-thread-search-results" role="listbox"><li role="option">env:a2</li></ul>', "/env/c1"],
    // No list at all: the open profile's next thread is not known either, so the thread sent from shows.
    ["no result", '<p role="status">No threads found</p>', "/env/a2"],
  ]) {
    for (const router of [false, true]) {
      const t = await sendSetup({ router });
      t.profiles.sync(); // the list, as last drawn
      t.doc.getElementById("list").outerHTML = shown;
      sendKey(t);
      t.go("/env/b1"); // T3's next thread in its whole list: Work's
      await tick();
      assert.deepEqual(where(t), { route: want, active: "main" }, `${name}${router ? ", with T3's router" : ""}`);
      if (router) assert.deepEqual(t.held.pushed, [], `${name}: b1 was never opened`);
      t.profiles.stop();
    }
  }
});

test("send and go to the next thread while dictating: T3 sends from its own listener at the window and stops the key there, and the send is still noted (first, and once)", async () => {
  const t = await sendSetup();
  // T3's listener while dictation has the send (useDictationSubmissionShortcut): at the window in
  // the capture phase, added after the loader's.
  const sent = [];
  t.win.addEventListener(
    "keydown",
    (e) => {
      if (e.defaultPrevented || e.repeat || e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.shiftKey) return;
      if (!(e.target === t.doc.body || e.target.closest?.('[data-testid="composer-editor"]'))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      sent.push("next");
    },
    true,
  );
  sendKey(t);
  assert.deepEqual(sent, ["next"], "T3's listener had the key");
  t.go("/env/b1"); // T3's move, once the transcription is sent
  assert.deepEqual(where(t), { route: "/env/c1", active: "main" });
  t.profiles.stop();

  // Without dictation the document hears the key too: it is noted once (T3's router asked once).
  const u = await sendSetup({ router: true });
  sendKey(u);
  assert.equal(u.held.blocks, 1);
  u.profiles.stop();
});

test("send and go to the next thread with T3's router (newer builds): T3's move into another profile is held back before it is made (the thread is never opened, so never marked seen), and the open profile's next thread opens instead", async () => {
  // Main: p/a (a1, a2) and p/c (c1); Work: p/b (b1) and p/d (d1), in between.
  const list = folder("p/a") + thread("env:a1", "folder:p/a") + thread("env:a2", "folder:p/a") + folder("p/b") + thread("env:b1", "folder:p/b") + folder("p/c") + thread("env:c1", "folder:p/c") + folder("p/d") + thread("env:d1", "folder:p/d");
  const stored = { ...PROFILES, projects: { "p/a": "main", "p/b": "work", "p/c": "main", "p/d": "work" } };
  const t = await setup({ list, stored, extra: COMPOSER, path: "/env/a2", router: true });
  sendKey(t);
  assert.equal(t.held.blockers.length, 1, "held while the note lasts");
  // T3's router holds up a quit or a reload while a blocker asks it to: this one never does.
  assert.equal(t.held.blockers[0].enableBeforeUnload, false);
  t.go("/env/b1"); // T3's next thread in its whole list: Work's
  assert.equal(t.route(), "/env/a2", "not made");
  await tick();
  assert.deepEqual(where(t), { route: "/env/c1", active: "main" });
  assert.deepEqual(t.opened, ["env:c1"]);
  assert.deepEqual(t.held.pushed, ["/env/c1"], "b1 was never opened");
  assert.equal(t.held.blockers.length, 0, "the hold went with the note");
  // From Main's last thread: past it, the thread sent from, which is still open (nothing to open).
  t.profiles.sync();
  sendKey(t);
  t.go("/env/d1");
  await tick();
  assert.deepEqual(where(t), { route: "/env/c1", active: "main" });
  assert.deepEqual(t.opened, ["env:c1"], "nothing clicked");
  assert.deepEqual(t.held.pushed, ["/env/c1"]);
  assert.equal(t.held.blockers.length, 0);
  t.profiles.stop();

  // Where the router is held, only the hold takes a move back: T3 replacing the address (a
  // redirect, never its move after a send) is neither held back nor taken back after it.
  const r = await setup({ list, stored, extra: COMPOSER, path: "/env/a2", router: true });
  sendKey(r);
  assert.equal(r.held.blockers[0].blockerFn({ action: "REPLACE", currentLocation: { pathname: "/env/a2" }, nextLocation: { pathname: "/env/b1" } }), false);
  r.win.history.replaceState({}, "", "/env/b1");
  r.mark("env:b1");
  r.profiles.sync();
  assert.deepEqual(where(r), { route: "/env/b1", active: "work" }, "a replace");
  assert.equal(r.held.blockers.length, 0, "the route followed used the note up, and its hold");
  r.profiles.stop();

  // The older builds have no such key: nothing is held, and their move is followed as before.
  const o = await setup({ version: OLD, list, stored, extra: COMPOSER, path: "/env/a2", router: true });
  sendKey(o);
  assert.equal(o.held.blocks, 0);
  o.go("/env/b1");
  assert.deepEqual(where(o), { route: "/env/b1", active: "work" });
  o.profiles.stop();
});

test("with T3's router the hold goes with the note (a key, a click, the window left, back or forward, stop()), and a hold that fails lets T3's move through, taken back after it as without a router; one that cannot be lifted still opens the next thread", async () => {
  for (const [name, act] of [
    ["a key", (t) => t.press("KeyA", "a", { ctrlKey: false }, t.doc.getElementById("ed"))],
    ["a click", (t) => t.doc.body.dispatchEvent(new t.win.MouseEvent("pointerdown", { bubbles: true }))],
    ["the window left", (t) => t.win.dispatchEvent(new t.win.Event("blur"))],
    ["back or forward", (t) => t.win.dispatchEvent(new t.win.PopStateEvent("popstate", { state: {} }))],
    ["stop()", (t) => t.profiles.stop()],
  ]) {
    const t = await sendSetup({ router: true });
    sendKey(t);
    assert.equal(t.held.blockers.length, 1, name);
    act(t);
    assert.equal(t.held.blockers.length, 0, name);
    if (name !== "stop()") t.profiles.stop();
  }
  // T3 drops a move whose blocker throws: this one holds nothing back then, and lets go.
  const t = await sendSetup({ router: true });
  sendKey(t);
  const move = {
    action: "PUSH",
    get nextLocation() {
      throw new Error("unreadable");
    },
  };
  assert.equal(t.held.blockers[0].blockerFn(move), false);
  assert.equal(t.held.blockers.length, 0);
  t.go("/env/b1");
  assert.deepEqual(where(t), { route: "/env/c1", active: "main" });
  t.profiles.stop();
  // A router that cannot be asked holds nothing back, and the key goes on as without one.
  const f = await sendSetup({ router: true });
  const errors = [];
  f.win.addEventListener("error", (e) => errors.push(e.error));
  f.win.__TSR_ROUTER__.history.block = () => {
    throw new Error("unavailable");
  };
  sendKey(f);
  f.go("/env/b1");
  assert.deepEqual(where(f), { route: "/env/c1", active: "main" }, "a router that cannot be asked");
  assert.deepEqual(errors, []);
  f.profiles.stop();
  // A hold that cannot be lifted: the open profile's next thread still opens.
  const g = await sendSetup({ router: true });
  const block = g.win.__TSR_ROUTER__.history.block;
  g.win.__TSR_ROUTER__.history.block = (blocker) => {
    block(blocker);
    return () => {
      throw new Error("unavailable");
    };
  };
  sendKey(g);
  g.go("/env/b1"); // held
  await tick();
  assert.deepEqual(where(g), { route: "/env/c1", active: "main" }, "a hold that cannot be lifted");
  assert.deepEqual(g.held.pushed, ["/env/c1"]);
  g.profiles.stop();

  // Too old to count: the note goes, and the hold with it. (Last: the clock is virtual from here.)
  const old = await sendSetup({ router: true });
  const clock = virtualClock();
  sendKey(old);
  await clock.advance(29_000);
  assert.equal(old.held.blockers.length, 1, "within half a minute");
  await clock.advance(1_000);
  assert.equal(old.held.blockers.length, 0, "past it");
  old.profiles.stop();
});

test("with T3's router, a move held at the very end of the half minute is still followed: judged as at the move, however late its follow runs", async () => {
  const t = await sendSetup({ router: true });
  const u = await sendSetup({ router: true });
  const clock = virtualClock();
  sendKey(t);
  await clock.advance(29_990);
  t.go("/env/b1"); // held, 29.99 s after the key
  clock.stall(20); // the main thread busy: the follow runs at 30.01 s
  await clock.advance(0);
  assert.deepEqual(where(t), { route: "/env/c1", active: "main" }, "followed late");
  assert.deepEqual(t.held.pushed, ["/env/c1"]);
  t.profiles.stop();

  // Held at 30 s exactly, when the note is due to go: the note waits for its follow.
  sendKey(u);
  clock.stall(30_000);
  u.go("/env/b1");
  await clock.advance(0);
  assert.deepEqual(where(u), { route: "/env/c1", active: "main" }, "held as the note ran out");
  assert.deepEqual(u.held.pushed, ["/env/c1"]);
  assert.equal(u.held.blockers.length, 0, "the hold went with the note");
  u.profiles.stop();
});

test("with T3's router, t3+'s own switch made while the note lasts (a swipe: no key, no click) is never held back", async () => {
  // Work's thread to open is the one T3 would move to after a2 (b1).
  const t = await sendSetup({ router: true, stored: { ...SEND_STORED, last: { work: "env:b1" } } });
  sendKey(t);
  t.profiles.switchTo("work"); // as a swipe does
  await tick();
  t.profiles.sync();
  assert.deepEqual(where(t), { route: "/env/b1", active: "work" });
  assert.deepEqual(t.held.pushed, ["/env/b1"]);
  t.profiles.stop();
});

test("a profile's most recent thread, with T3 in another language: its ages in that language, a status shown by its icon; an age or word t3+ does not know counts for nothing", async () => {
  const two = { ...PROFILES, projects: { "p/a": "main", "p/b": "work" } };
  const open = async (rows) => {
    const t = await setup({ version: NEW, t3: null, list: folder("p/a") + thread("env:a1", "folder:p/a") + folder("p/b") + rows, stored: two });
    t.profiles.switchTo("work");
    const route = t.route();
    t.profiles.stop();
    return route;
  };
  assert.equal(await open(thread("env:b1", "folder:p/b", { age: "3 Std." }) + thread("env:b2", "folder:p/b", { age: "20 Min." }) + thread("env:b3", "folder:p/b", { age: "2 T." })), "/env/b2");
  assert.equal(await open(thread("env:b1", "folder:p/b", { age: "3時間" }) + thread("env:b2", "folder:p/b", { age: "2 д" })), "/env/b1");
  assert.equal(await open(thread("env:b1", "folder:p/b", { age: "3 xyz" }) + thread("env:b2", "folder:p/b", { age: "2d" })), "/env/b2", "an unknown unit is no age");
  const working = (icon) => thread("env:b2", "folder:p/b", { age: "", label: "env:b2, Arbeitet", extra: `<span class="font-medium">${icon}Arbeitet</span>` });
  assert.equal(await open(thread("env:b1", "folder:p/b", { age: "5 Min." }) + working('<svg class="lucide lucide-circle-dashed"></svg>')), "/env/b2", "at work, by its icon");
  assert.equal(await open(thread("env:b1", "folder:p/b", { age: "5 Min." }) + working("")), "/env/b1", "an unknown word is no status");
});

test("a profile's most recent thread is read without changing the status the Status view keeps for a Pending row", async () => {
  const icon = '<span class="font-medium"><svg class="lucide lucide-circle-dashed"></svg>Arbeitet</span>';
  const pending = {
    "in another language": thread("env:b1", "folder:p/b", { age: "", label: "env:b1, Ausstehend, p/b" }),
    // Screenshot mode: the row shows a stand-in title, its label stays T3's.
    "in screenshot mode": '<li data-thread-item="env:b1"><div role="button" data-sidebar-row="env:b1" data-sidebar-parent="folder:p/b" aria-label="env:b1, Pending, p/b"><span dir="auto">Thread 2</span><span class="relative ml-auto min-w-8 shrink-0"><span></span></span></div></li>',
  };
  for (const [name, row] of Object.entries(pending)) {
    const list = folder("p/a") + thread("env:a1", "folder:p/a") + folder("p/b") + thread("env:b1", "folder:p/b", { age: "", label: "env:b1, Arbeitet, p/b", extra: icon });
    const t = await setup({ list });
    const rowEl = () => t.doc.querySelector('[data-sidebar-row="env:b1"]');
    // As the Status view reads the row: by its folder's name, with no status from the feed.
    const view = () => readRowStatus({ key: "env:b1", row: rowEl(), ariaLabel: rowEl().getAttribute("aria-label"), title: "env:b1" }, null, "p/b");
    assert.equal(view(), "working");
    t.doc.querySelector('[data-thread-item="env:b1"]').outerHTML = row;
    assert.equal(view(), "working", "Pending: the status it showed before");
    t.profiles.switchTo("work"); // no thread kept for Work: its most recent one is read from its rows
    await settle();
    const after = view();
    t.profiles.stop();
    assert.equal(after, "working", name);
  }
});

test("the hint slot T3 gives a row is found with a list of selectors (newer builds' rows too)", async (t) => {
  const slot = "ml-auto flex shrink-0 group/sidebar-status-slot";
  const probe = createDom("/", `<span class="${slot}"></span>`).window.document.querySelector("span");
  if (!probe.matches([].concat(T3_SELECTORS.rowStatusSlot).join(", "))) return t.skip("config.js has no selector for the newer rows' slot");
  const list = folder("p/b") + thread("env:b1", "folder:p/b", { hint: "T1" }) + folder("p/a") + thread("env:a1", "folder:p/a", { slot });
  const u = await setup({ list });
  u.press("ControlLeft", "Control");
  await new Promise((r) => setTimeout(r, 180));
  const hint = u.doc.querySelector('[data-thread-item="env:a1"] .t3plus-jump-hint');
  assert.equal(hint?.textContent, "Ctrl+1", "T3 showed none on it: placed in its slot");
  assert.ok(hint.parentElement.matches('[class~="group/sidebar-status-slot"]'));
  u.profiles.stop();
});
