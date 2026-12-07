import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { classifyBots, decorateBotBreadcrumb, decorateBotRows, noteBotRowChanges } from "../src/bots.js";
import { DEFAULT_BOT_MARKER, T3PLUS, T3_SELECTORS } from "../src/config.js";
import { createDemoMode } from "../src/demoMode.js";
import { projectInitials } from "../src/demoText.js";
import { threadProjectColor } from "../src/projectColor.js";
import { findSidebarInner, scanSidebar } from "../src/sidebar.js";
import { createDom, ruleBody } from "./helpers.js";

// Bot rows and screenshot mode on T3 0.1.14+ (SidebarThreadRow.tsx, threadRowLayout.ts: rows can
// be arranged), and as they were on 0.1.10.

const BOT = `${DEFAULT_BOT_MARKER} Ops`;
const badgeSrc = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#059669"/><text>AC</text></svg>').toString("base64")}`;

// The items as itemNode draws them.
const ITEM = {
  icon: `<img src="${badgeSrc}" alt="" class="size-3.5 shrink-0 rounded-[25%] object-contain size-4">`,
  project: '<span class="truncate font-normal text-secondary-label text-xs min-w-0 max-w-max basis-0 grow-[100]">acme</span>',
  title: (title = BOT) => `<span class="text-start text-sm transition-opacity min-w-12 basis-0 grow-[100] font-medium truncate text-foreground" dir="ltr">${title}</span>`,
  // The time's place: the time, or the status in it (its icon, word and working time).
  time: (inner = "2h") => `<span class="min-w-0 shrink-[0.01] truncate text-secondary-label text-xs tabular-nums [&_svg]:size-3.5">${inner}</span>`,
  working: '<span class="inline-flex items-center gap-1 font-medium text-info-foreground"><svg class="lucide lucide-circle-dashed size-4" aria-hidden="true"></svg>Working<span aria-hidden="true"><span class="tabular-nums">2m</span></span></span>',
  spacer: '<span class="min-w-0 flex-1"></span>',
  machine: '<span class="flex items-center gap-1.5 text-secondary-label text-xs"><svg class="lucide lucide-laptop size-3.5"></svg><span class="min-w-0 truncate">Studio</span></span>',
  agents: '<span aria-hidden="true" class="pointer-events-none inline-flex shrink-0 items-center gap-1"><svg class="size-3.5 opacity-60"></svg></span>',
};

/**
 * A NEW card row with these items on its lines (null: a line that folds). `slot`: what the
 * status slot shows, T3's time when the layout ends the top line with it, else nothing.
 */
function cardRow({ key = "env1:c1", title = BOT, label = `${title}, acme`, top, middle = null, bottom = null, slot = "" }) {
  const statusSlot = `<span class="group/sidebar-status-slot relative ml-auto flex h-5 shrink-0 items-stretch justify-end text-xs${slot ? " min-w-8" : ""}"><span class="pointer-events-none flex items-center self-center justify-self-end tabular-nums text-secondary-label">${slot}</span></span>`;
  return `<li data-thread-item="${key}" class="list-none py-0.5"><div role="button" tabindex="0" data-sidebar-row="${key}" aria-label="${label}" data-testid="sidebar-row-card" class="group/sidebar-row relative w-full">
    <div class="relative z-10 px-(--sidebar-row-content-inset) py-(--sidebar-content-inset) h-(--sidebar-card-height)">
      <div class="flex min-w-0 gap-1.5 h-5 items-center"><div class="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-clip -mr-0.75 pr-0.75">${top.join("")}</div>${statusSlot}</div>
      ${middle ? `<div class="mt-1 flex min-w-0 gap-1.5 overflow-hidden -mr-0.75 pr-0.75 h-5 items-center">${middle.join("")}</div>` : ""}
      ${bottom ? `<div class="mt-0.5 flex min-h-4 min-w-0 items-center gap-1.5 overflow-x-clip text-secondary-label text-xs -mr-0.75 pr-0.75">${bottom.join("")}</div>` : ""}
    </div></div></li>`;
}

/** A card row of T3 0.1.10: its lines hold their items themselves; the time is in the status slot. */
function oldCardRow({ key = "env1:o1", title = BOT }) {
  return `<li data-thread-item="${key}"><div role="button" data-sidebar-row="${key}" aria-label="${title}, Working, acme"><div class="relative z-10 h-[4.875rem]">
    <div class="flex h-5 min-w-0 items-center gap-1.5">${ITEM.icon}<span class="min-w-0 flex-1 truncate font-normal text-secondary-label text-xs">acme</span>
      <span class="group/sidebar-status-slot relative ml-auto flex h-5 min-w-8 shrink-0 items-stretch justify-end text-xs"><span class="flex items-center self-center justify-self-end tabular-nums text-secondary-label"><span class="inline-flex items-center gap-1 font-medium"><svg class="lucide lucide-circle-dashed size-4"></svg>Working<span aria-hidden="true"><span class="tabular-nums">4m</span></span></span></span></span></div>
    <div class="mt-1 flex min-w-0 items-center gap-1.5"><span class="min-w-0 flex-1 text-start text-sm font-medium truncate" dir="ltr">${title}</span></div>
    <div class="mt-0.5 flex min-w-0 items-center gap-1.5 text-secondary-label text-xs"><span class="flex min-w-0 flex-1">main</span>
      <a data-slot="inline-button" class="inline-flex shrink-0 items-center gap-0.5 font-medium"><span class="contents font-normal text-xs tabular-nums"><svg class="size-3"></svg><span>#412</span></span></a></div>
  </div></div></li>`;
}

const sidebar = (rows) => createDom("/", `<div data-slot="sidebar-inner"><ul>${rows.join("")}</ul></div>`);

/** Decorates every bot of the sidebar `dom` (as the DOM watcher would after T3 changed a row). */
function decorate(dom) {
  const doc = dom.window.document;
  for (const row of doc.querySelectorAll("[data-sidebar-row]")) noteBotRowChanges([{ target: row }]);
  const scan = scanSidebar(findSidebarInner(doc));
  const bots = classifyBots(scan, DEFAULT_BOT_MARKER);
  decorateBotRows(doc, scan, bots, {}, () => "Deployed the fix.");
  return bots;
}

/** Whether `el` shows: no hide mark on it or on any container up to its row. */
function shows(el) {
  for (let up = el; up && !up.hasAttribute("data-sidebar-row"); up = up.parentElement) if (up.hasAttribute("data-t3plus-bot-hide")) return false;
  return true;
}

const timeOf = (doc) => doc.querySelector(T3_SELECTORS.rowTimeItem);
const linesOf = (doc) => [...doc.querySelector(".relative.z-10").children];

test("T3's time item is the only part of a row, in either build, with both of its classes", () => {
  const dom = createDom("/", `<ul>${cardRow({ top: [ITEM.icon, ITEM.time(ITEM.working), ITEM.project], middle: [ITEM.title()], slot: "" })}${oldCardRow({})}
    <li><div role="button" data-sidebar-row="env1:f1" class="flex h-9"><span dir="ltr">Folder row</span><span class="relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end"><span class="inline-flex justify-end tabular-nums text-secondary-label"><span class="inline-flex items-center gap-1 text-xs text-info-foreground tabular-nums">9:00</span></span></span></div></li></ul>`);
  const found = [...dom.window.document.querySelectorAll(T3_SELECTORS.rowTimeItem)];
  assert.equal(found.length, 1);
  assert.ok(found[0].classList.contains("shrink-[0.01]"), "NEW's time item, not a slot's time, a working time or a pull request's number");
});

test("a bot keeps T3's time beside its title where a layout puts it there (title on the bottom or middle line)", () => {
  for (const [name, layout] of [
    ["title on the bottom line", { top: [ITEM.icon, ITEM.project], middle: [ITEM.machine], bottom: [ITEM.title(), ITEM.spacer, ITEM.time(ITEM.working), ITEM.agents] }],
    ["title on the middle line", { top: [ITEM.icon, ITEM.project], middle: [ITEM.title(), ITEM.spacer, ITEM.time()], bottom: [ITEM.machine] }],
  ]) {
    const dom = sidebar([cardRow(layout)]);
    const doc = dom.window.document;
    assert.equal(decorate(dom).length, 1, name);
    const time = timeOf(doc);
    const titleLine = doc.querySelector("[data-t3plus-bot-title-line]");
    assert.ok(titleLine.contains(time), name);
    assert.ok(shows(time), `${name}: the time shows`);
    assert.equal(time.hasAttribute("data-t3plus-bot-time"), true, `${name}: marked as T3's time`);
    assert.equal(shows(doc.querySelector("[dir]")), true, `${name}: the title`);
    assert.deepEqual([...titleLine.children].filter((c) => c !== time && !c.hasAttribute("dir")).map(shows), name.includes("bottom") ? [false, false] : [false], `${name}: the spacer and provider icons do not`);
    // The status slot stays the row's status (t3+'s jump hints go in the first one: profiles.js).
    assert.equal(doc.querySelector("[data-t3plus-bot-status]"), doc.querySelector(T3_SELECTORS.rowStatusSlot), name);
    assert.equal(doc.querySelectorAll("[data-t3plus-bot-time]").length, 1, name);
  }
});

test("a bot keeps T3's time on its top line where a layout puts it before other items there", () => {
  const dom = sidebar([cardRow({ top: [ITEM.icon, ITEM.time(ITEM.working), ITEM.project], middle: [ITEM.title()], bottom: [ITEM.machine] })]);
  const doc = dom.window.document;
  decorate(dom);
  const [top, middle, meta] = linesOf(doc);
  const [wrapper, slot] = top.children;
  const time = timeOf(doc);
  assert.equal(shows(time), true, "the time shows");
  assert.equal(wrapper.hasAttribute("data-t3plus-bot-hide"), false, "its part of the line stays");
  assert.equal(wrapper.hasAttribute("data-t3plus-bot-time"), true, "marked (content.css keeps it at its own width)");
  assert.equal(wrapper.hasAttribute("data-t3plus-bot-status"), false, "not as the status slot");
  assert.deepEqual([...wrapper.children].map(shows), [false, true, false], "only the time shows in it");
  assert.equal(slot.hasAttribute("data-t3plus-bot-status"), true);
  assert.equal(doc.querySelector("[data-t3plus-bot-status]"), slot, "the first status mark is still the slot's");
  assert.deepEqual([shows(middle), shows(meta)], [true, false]);

  // T3 moves the time to the meta line: that line shows it alone, and the top line's marks go.
  meta.append(time);
  decorate(dom);
  assert.equal(wrapper.hasAttribute("data-t3plus-bot-hide"), true, "the top line's items are hidden again");
  assert.equal(wrapper.hasAttribute("data-t3plus-bot-time"), false);
  assert.equal(time.hasAttribute("data-t3plus-bot-time"), true);
  assert.equal(shows(time), true, "the time still shows");
  assert.equal(meta.hasAttribute("data-t3plus-bot-time-line"), true);
  assert.deepEqual([...meta.children].map(shows), [false, true], "beside the machine, which does not");
  assert.deepEqual([shows(middle), shows(meta)], [true, true]);

  // And back to the top line: the meta line is hidden again, with no time mark left on it.
  wrapper.insertBefore(time, wrapper.lastElementChild);
  decorate(dom);
  assert.deepEqual([...wrapper.children].map(shows), [false, true, false]);
  assert.equal(wrapper.hasAttribute("data-t3plus-bot-time"), true);
  assert.equal(meta.hasAttribute("data-t3plus-bot-time-line"), false);
  assert.deepEqual([shows(middle), shows(meta)], [true, false]);
  assert.equal(doc.querySelectorAll("[data-t3plus-bot-time-line]").length, 0);
});

test("a bot shows T3's time where a layout puts it on a line of its own: that line shows it alone", () => {
  for (const [name, layout, timeLineAt] of [
    // The layout the finding names: the time at the end of the bottom line.
    ["time ending the bottom line", { top: [ITEM.icon, ITEM.project], middle: [ITEM.title()], bottom: [ITEM.machine, ITEM.spacer, ITEM.agents, ITEM.time()] }, 2],
    ["the status in the time's place on the bottom line", { top: [ITEM.icon, ITEM.project], middle: [ITEM.title()], bottom: [ITEM.time(ITEM.working), ITEM.machine] }, 2],
    ["the time on the middle line, the title on the bottom one", { top: [ITEM.icon, ITEM.project], middle: [ITEM.machine, ITEM.spacer, ITEM.time()], bottom: [ITEM.title(), ITEM.agents] }, 1],
    ["the title on the top line, the time on the bottom one", { top: [ITEM.icon, ITEM.title(), ITEM.project], bottom: [ITEM.machine, ITEM.time()] }, 1],
    ["the title on the top line, the time on the middle one, the bottom line hidden", { top: [ITEM.icon, ITEM.title(), ITEM.project], middle: [ITEM.time()], bottom: [ITEM.machine] }, 1],
  ]) {
    const dom = sidebar([cardRow(layout)]);
    const doc = dom.window.document;
    assert.equal(decorate(dom).length, 1, name);
    const lines = linesOf(doc);
    const time = timeOf(doc);
    const timeLine = lines[timeLineAt];
    assert.ok(timeLine.contains(time), name);
    assert.deepEqual([...doc.querySelectorAll("[data-t3plus-bot-time-line]")], [timeLine], `${name}: the time's line, and only it`);
    assert.equal(shows(timeLine), true, `${name}: that line shows`);
    assert.equal(timeLine.hasAttribute("data-t3plus-bot-title-line"), false, name);
    assert.deepEqual([...timeLine.children].filter(shows), [time], `${name}: the time alone`);
    assert.equal(time.hasAttribute("data-t3plus-bot-time"), true, `${name}: marked as T3's time (its status icon is hidden)`);
    assert.equal(shows(doc.querySelector("[dir]")), true, `${name}: the title`);
    // The status slot stays the row's status (t3+'s jump hints go in the first one: profiles.js).
    assert.equal(doc.querySelector("[data-t3plus-bot-status]"), doc.querySelector(T3_SELECTORS.rowStatusSlot), name);
    // Any other line that is neither the top nor the title's is hidden as before.
    const others = lines.filter((line) => line !== timeLine && !line.hasAttribute("data-t3plus-bot-top") && !line.hasAttribute("data-t3plus-bot-title-line"));
    assert.deepEqual(others.map(shows), name.includes("bottom line hidden") ? [false] : [], name);
  }
});

test("content.css: a time line sits beside the name and the other lines under them; OLD's and NEW's default rows stay as they were", () => {
  const BODY = "[data-t3plus-bot-body]:has(> [data-t3plus-bot-time-line])";
  const TIME_LINE = "[data-t3plus-bot-body] > [data-t3plus-bot-time-line]";
  // By what they are, not as a bare :not() (filed so: a1-switch-app.test.js): a title line under the top one, t3+'s strip.
  const UNDER = [`${BODY} > [data-t3plus-bot-title-line]:not([data-t3plus-bot-top])`, `${BODY} > .t3plus-bot-subs`];
  assert.match(ruleBody(BODY), /display: grid !important;[\s\S]*grid-template-columns: minmax\(0, 1fr\) auto;[\s\S]*column-gap: 0\.5rem;/);
  assert.match(ruleBody(TIME_LINE), /grid-area: 1 \/ 2;[\s\S]*height: 1\.25rem;[\s\S]*margin-block: 0 !important;/);
  // T3's -mr-0.75 (with its pr-0.75) stays, so the time ends where the slot's does.
  assert.doesNotMatch(ruleBody(TIME_LINE), /margin(-right|-inline)?:/);
  assert.match(ruleBody(UNDER.join(",\n")), /grid-column: 1 \/ -1;/);

  const dom = sidebar([
    cardRow({ key: "env1:t1", top: [ITEM.icon, ITEM.project], middle: [ITEM.title()], bottom: [ITEM.machine, ITEM.spacer, ITEM.agents, ITEM.time()] }),
    oldCardRow({ key: "env1:o1", title: `${DEFAULT_BOT_MARKER} Old` }),
    cardRow({ key: "env1:n1", title: `${DEFAULT_BOT_MARKER} New`, top: [ITEM.icon, ITEM.project, ITEM.spacer], middle: [ITEM.title(`${DEFAULT_BOT_MARKER} New`)], bottom: [ITEM.machine, ITEM.spacer, ITEM.agents], slot: "2h" }),
  ]);
  const doc = dom.window.document;
  // The strip of a bot running subagents is t3+'s line in the body: under the two lines too.
  const scan = scanSidebar(findSidebarInner(doc));
  const subagents = [{ title: "Scout", status: "running" }];
  decorateBotRows(doc, scan, classifyBots(scan, DEFAULT_BOT_MARKER), {}, () => "Deployed the fix.", (key) => (key === "env1:t1" ? subagents : []));
  const body = (key) => doc.querySelector(`[data-sidebar-row="${key}"] [data-t3plus-bot-body]`);
  assert.deepEqual([...doc.querySelectorAll(BODY)], [body("env1:t1")], "only the row with a time line is a grid");
  const [, middle, bottom, strip] = body("env1:t1").children;
  assert.equal(strip.className, "t3plus-bot-subs");
  assert.deepEqual([...doc.querySelectorAll(TIME_LINE)], [bottom]);
  assert.deepEqual([...doc.querySelectorAll(UNDER.join(", "))], [middle, strip], "the message's line and the strip, across both columns");
  // With the title on the top line, that line keeps to the name's column: nothing else spans.
  const shared = sidebar([cardRow({ top: [ITEM.icon, ITEM.title(), ITEM.project], bottom: [ITEM.machine, ITEM.time()] })]);
  decorate(shared);
  const sharedDoc = shared.window.document;
  assert.equal(sharedDoc.querySelectorAll(BODY).length, 1);
  assert.equal(sharedDoc.querySelectorAll(UNDER.join(", ")).length, 0);
});

test("a time line's mark goes with the bot: a row that is no bot any more keeps none of it", () => {
  const dom = sidebar([cardRow({ top: [ITEM.icon, ITEM.project], middle: [ITEM.title()], bottom: [ITEM.machine, ITEM.time()] })]);
  const doc = dom.window.document;
  decorate(dom);
  assert.equal(doc.querySelectorAll("[data-t3plus-bot-time-line]").length, 1);
  // The marker taken off the title: T3's own row again.
  doc.querySelector("[dir]").textContent = "Ops";
  doc.querySelector("[data-sidebar-row]").setAttribute("aria-label", "Ops, acme");
  assert.equal(decorate(dom).length, 0);
  assert.equal(doc.querySelectorAll("[data-t3plus-bot-time-line], [data-t3plus-bot-time], [data-t3plus-bot-hide]").length, 0);
});

test("a bot with its title and T3's time on the top line keeps both on the message's part of it", () => {
  const dom = sidebar([cardRow({ top: [ITEM.icon, ITEM.title(), ITEM.time(), ITEM.project], bottom: [ITEM.machine] })]);
  const doc = dom.window.document;
  decorate(dom);
  const top = linesOf(doc)[0];
  const [wrapper, slot] = top.children;
  assert.equal(top.hasAttribute("data-t3plus-bot-title-line"), true);
  // content.css lays the shared line out by these: the status beside the name, the rest under them.
  assert.deepEqual([...doc.querySelectorAll("[data-t3plus-bot-top][data-t3plus-bot-title-line] > [data-t3plus-bot-status]")], [slot]);
  assert.deepEqual([...doc.querySelectorAll("[data-t3plus-bot-top][data-t3plus-bot-title-line] > :not([data-t3plus-bot-hide], [data-t3plus-bot-status])")], [wrapper]);
  assert.equal(wrapper.hasAttribute("data-t3plus-bot-time"), false, "the title's part is no time part");
  assert.deepEqual([...wrapper.children].map(shows), [false, true, true, false], "the title and the time show, the icon and project do not");
});

test("OLD's rows and NEW's default layout get no time mark (their time is in the status slot)", () => {
  const dom = sidebar([
    oldCardRow({ key: "env1:o1", title: `${DEFAULT_BOT_MARKER} Old` }),
    cardRow({ key: "env1:n1", title: `${DEFAULT_BOT_MARKER} New`, top: [ITEM.icon, ITEM.project, ITEM.spacer], middle: [ITEM.title(`${DEFAULT_BOT_MARKER} New`)], bottom: [ITEM.machine, ITEM.spacer, ITEM.agents], slot: "2h" }),
  ]);
  const doc = dom.window.document;
  assert.equal(decorate(dom).length, 2);
  assert.equal(doc.querySelectorAll("[data-t3plus-bot-time]").length, 0);
  const marks = (el) => el.getAttributeNames().filter((name) => name.startsWith("data-t3plus-bot-")).sort().join(" ");
  for (const key of ["env1:o1", "env1:n1"]) {
    const lines = [...doc.querySelector(`[data-sidebar-row="${key}"] .relative.z-10`).children];
    assert.deepEqual(lines.map(marks), ["data-t3plus-bot-name data-t3plus-bot-top", "data-t3plus-bot-title-line", "data-t3plus-bot-hide"], key);
    assert.deepEqual([...lines[0].children].map(marks), key === "env1:o1" ? ["data-t3plus-bot-hide", "data-t3plus-bot-hide", "data-t3plus-bot-status"] : ["data-t3plus-bot-hide", "data-t3plus-bot-status"], key);
  }
});

test("content.css: the shared top line's grid, T3's time kept at its width, and a bottom title line as far down as a middle one", () => {
  const css = readFileSync(new URL("../src/styles/content.css", import.meta.url), "utf8");
  const slimTitle = '[data-t3plus-bot-body="slim"] > [data-t3plus-bot-top] > [data-t3plus-bot-title] {\n  grid-area: 2 / 1 / 3 / 3;\n}\n\n';
  const shared = css.indexOf(`${slimTitle}/* A title on the top line (newer builds let rows be arranged)`);
  assert.ok(shared > 0, "the shared top line's rules follow the slim row's title");
  assert.ok(css.indexOf("}\n\n/* Line 3, only while a bot runs subagents", shared) > shared, "and come before line 3");
  assert.match(ruleBody("[data-t3plus-bot-top][data-t3plus-bot-title-line]"), /display: grid !important;[\s\S]*grid-template-rows: 1\.25rem 1\.25rem;[\s\S]*gap: 0\.25rem 0\.5rem;/);
  assert.match(ruleBody("[data-t3plus-bot-top][data-t3plus-bot-title-line] > [data-t3plus-bot-status]"), /grid-area: 1 \/ 2;/);
  assert.match(ruleBody("[data-t3plus-bot-top][data-t3plus-bot-title-line] > :not([data-t3plus-bot-hide], [data-t3plus-bot-status])"), /grid-area: 2 \/ 1 \/ 3 \/ 3;/);
  // The message's flex basis is its text, so T3's slight shrink on the time cut it to "2…".
  assert.match(ruleBody("[data-t3plus-bot-time]"), /flex: none;/);
  assert.match(ruleBody("[data-t3plus-bot-time] svg:not(button svg)"), /display: none !important;/);
  // T3 caps a title sharing its line with a spacer (max-w-max). The spacer is hidden in a bot
  // row, so the message fills the line and the time stays at its end.
  assert.match(ruleBody("[data-t3plus-bot-title]"), /max-width: none;[\s\S]*flex: 1 1 auto !important;/);
  // T3's middle line is mt-1 (var(--spacing)): the same margin, so a middle title line (and OLD's) does not move.
  const bottomTitle = "[data-t3plus-bot-body] > [data-t3plus-bot-title-line]:not([data-t3plus-bot-top])";
  assert.match(ruleBody(bottomTitle), /margin-top: var\(--spacing, 0\.25rem\);/);
  const dom = sidebar([
    cardRow({ key: "env1:b1", top: [ITEM.icon, ITEM.project], middle: [ITEM.machine], bottom: [ITEM.title()] }),
    cardRow({ key: "env1:t1", title: `${DEFAULT_BOT_MARKER} Top`, top: [ITEM.icon, ITEM.title(`${DEFAULT_BOT_MARKER} Top`)], bottom: [ITEM.machine], slot: "2h" }),
  ]);
  decorate(dom);
  const doc = dom.window.document;
  assert.deepEqual([...doc.querySelectorAll(bottomTitle)].map((line) => line.className.split(" ")[0]), ["mt-0.5"], "the bottom title line, not a shared top line");
});

test("content.css: a bot's title line is one line where T3 keeps two for a wrapping title, and folds with no message to show", () => {
  const LINE = "[data-t3plus-bot-body] > [data-t3plus-bot-title-line]:not([data-t3plus-bot-top])";
  const WRAPPED = `${LINE}.h-10`;
  const FOLDS = `${LINE}:has(> [data-t3plus-bot-title=""]):not(:has([data-t3plus-bot-time]))`;
  assert.match(ruleBody(WRAPPED), /height: 1\.25rem !important;/);
  assert.match(ruleBody(FOLDS), /height: auto !important;[\s\S]*min-height: 0 !important;/);
  // NEW (SidebarThreadRow.tsx 1709-1716, 2150-2160): a wrapping title's line is h-10 where rows
  // keep one height, min-h-5 where they fit it; else h-5.
  const named = (n) => `${DEFAULT_BOT_MARKER} ${n}`;
  const wrap = (html, cls) => html.replace("pr-0.75 h-5 items-center", `pr-0.75 ${cls}`);
  const dom = sidebar([
    wrap(cardRow({ key: "env1:w1", title: named("Keep"), top: [ITEM.icon, ITEM.project], middle: [ITEM.title(named("Keep"))], bottom: [ITEM.machine], slot: "2h" }), "h-10 items-start"),
    wrap(cardRow({ key: "env1:w2", title: named("Fit"), top: [ITEM.icon, ITEM.project], middle: [ITEM.title(named("Fit"))], bottom: [ITEM.machine], slot: "2h" }), "min-h-5 items-start"),
    cardRow({ key: "env1:w3", title: named("One"), top: [ITEM.icon, ITEM.project], middle: [ITEM.title(named("One"))], bottom: [ITEM.machine], slot: "2h" }),
    cardRow({ key: "env1:w4", title: named("Time"), top: [ITEM.icon, ITEM.project], middle: [ITEM.machine], bottom: [ITEM.title(named("Time")), ITEM.time()] }),
    // A wrapping title on a shared top line is h-10 too: no title line of its own.
    cardRow({ key: "env1:w5", title: named("Top"), top: [ITEM.icon, ITEM.title(named("Top"))], bottom: [ITEM.machine], slot: "2h" }).replace("gap-1.5 h-5 items-center", "gap-1.5 h-10 items-start"),
    oldCardRow({ key: "env1:w6", title: named("Old") }),
    // A title on the top line with T3's time beside it.
    cardRow({ key: "env1:w7", title: named("TopTime"), top: [ITEM.icon, ITEM.title(named("TopTime")), ITEM.time(), ITEM.spacer], bottom: [ITEM.machine] }),
  ]);
  const doc = dom.window.document;
  const lineOf = (key) => doc.querySelector(`[data-sidebar-row="${key}"] [data-t3plus-bot-title]`).closest("[data-t3plus-bot-title-line]");
  const decorateWith = (preview) => {
    for (const row of doc.querySelectorAll("[data-sidebar-row]")) noteBotRowChanges([{ target: row }]);
    const scan = scanSidebar(findSidebarInner(doc));
    decorateBotRows(doc, scan, classifyBots(scan, DEFAULT_BOT_MARKER), {}, () => preview);
  };
  decorateWith("Deployed the fix.");
  assert.deepEqual([...doc.querySelectorAll(WRAPPED)], [lineOf("env1:w1")], "only a wrapping title's own line kept at two lines");
  assert.equal(doc.querySelectorAll(FOLDS).length, 0, "a message shows: no line folds");
  // No message yet (no feed entry for the bot): the empty lines fold, as OLD's does by itself.
  decorateWith("");
  assert.deepEqual([...doc.querySelectorAll(FOLDS)], ["env1:w1", "env1:w2", "env1:w3", "env1:w6"].map(lineOf));
  assert.equal(lineOf("env1:w4").querySelector("[data-t3plus-bot-time]")?.textContent, "2h", "T3's time beside the title keeps its line");
  // OLD's title line has no height of its own: the rule changes nothing there.
  assert.doesNotMatch(lineOf("env1:w6").className, /(^| )(min-)?h-/);
  // A title on the top line (NEW): the message's row of that line folds, as a title line of
  // its own does, unless T3's time shows on it. OLD has no such line.
  const TOP_FOLDS = '[data-t3plus-bot-top][data-t3plus-bot-title-line]:has([data-t3plus-bot-title=""]):not(:has([data-t3plus-bot-time]))';
  assert.match(ruleBody(TOP_FOLDS), /grid-template-rows: 1\.25rem 0;/);
  assert.deepEqual([...doc.querySelectorAll(TOP_FOLDS)], [lineOf("env1:w5")]);
  assert.equal(lineOf("env1:w7").querySelector("[data-t3plus-bot-time]")?.textContent, "2h", "T3's time beside a top title keeps the message's row");
  decorateWith("Deployed the fix.");
  assert.equal(doc.querySelectorAll(TOP_FOLDS).length, 0, "a message shows: the top line keeps its two rows");
});

test("a bot row being renamed is no bot until its title is back: T3's input shows, nothing of t3+'s hides it", () => {
  const dom = sidebar([cardRow({ top: [ITEM.icon, ITEM.project], middle: [ITEM.title()], bottom: [ITEM.machine], slot: "2h" })]);
  const doc = dom.window.document;
  decorate(dom);
  const row = doc.querySelector("[data-sidebar-row]");
  assert.equal(row.hasAttribute(T3PLUS.botAttr), true);
  // T3 swaps the title span for its rename input (ThreadRenameInput): the title cannot be read.
  const span = doc.querySelector("[dir]");
  const input = doc.createElement("input");
  input.setAttribute("dir", "auto");
  input.value = BOT;
  span.replaceWith(input);
  assert.equal(decorate(dom).length, 0);
  assert.equal(row.hasAttribute(T3PLUS.botAttr), false, "T3's own row while renaming");
  assert.equal(shows(input), true);
  assert.equal(doc.querySelectorAll("[data-t3plus-bot-hide]").length, 0);
  // The rename done: a bot again.
  input.replaceWith(span);
  assert.equal(decorate(dom).length, 1);
  assert.equal(row.hasAttribute(T3PLUS.botAttr), true);
});

test("the actions label t3+ puts back is T3's latest, also once T3 wrote t3+'s words itself", () => {
  const dom = createDom("/", `<header data-chat-header><nav aria-label="Thread breadcrumb"><button type="button" aria-label="Thread-Aktionen für ${BOT}" aria-haspopup="menu"><h2 dir="ltr">${BOT}</h2><svg data-thread-title-chevron aria-hidden="true"></svg></button></nav></header>`);
  const doc = dom.window.document;
  const button = doc.querySelector("button");
  const bot = { key: "env1:a", titleLabel: "Ops", status: "idle", thread: { title: BOT }, prefs: {} };
  decorateBotBreadcrumb(doc, bot);
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Ops");
  // The marker taken off in T3, the thread still a bot (every thread is one by default): T3's label is t3+'s words.
  doc.querySelector("h2").textContent = "Ops";
  button.setAttribute("aria-label", "Thread-Aktionen für Ops");
  // Screenshot mode names it: made from that label, which is kept as T3's.
  decorateBotBreadcrumb(doc, { ...bot, titleLabel: "Atlas", thread: { title: "Ops" } });
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Atlas");
  decorateBotBreadcrumb(doc, null);
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Ops", "T3's latest label, not the marked one from before");
});

// ---------- Screenshot mode ----------

/** A slim row (settled or snoozed, outside a folder): its project only in its badge and label. */
const slimRow = ({ key = "env1:s1", title = "Fix login", label, titleHtml = null }) => `
  <li data-thread-item="${key}"><div role="button" tabindex="0" data-sidebar-row="${key}" data-sidebar-parent="shelf:settled" aria-label="${label}" data-testid="sidebar-row-slim" class="flex h-9 items-center gap-2.5 px-2.5">
    <div class="contents"><span class="flex shrink-0 items-center transition-opacity opacity-40 grayscale">${ITEM.icon}</span>
      ${titleHtml ?? `<span class="min-w-0 text-start text-sm truncate" dir="ltr">${title}</span>`}
      <span class="relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end"><span class="inline-flex justify-end tabular-nums text-secondary-label"><span class="text-xs">2d</span></span></span>
    </div></div></li>`;

/** The letters screenshot mode drew on the slim row's badge (its --t3plus-demo-badge SVG). */
function badgeLetters(img) {
  const value = decodeURIComponent(img.style.getPropertyValue("--t3plus-demo-badge"));
  return /<text[^>]*>([^<]*)<\/text>/.exec(value)?.[1] ?? null;
}

function demoOn(rows) {
  const doc = sidebar(rows).window.document;
  const demo = createDemoMode(doc);
  demo.apply({ sidebarInner: doc.querySelector(T3_SELECTORS.sidebarInner) });
  return { doc, demo };
}

test("screenshot mode reads a slim row's project past a status word in another language", () => {
  const { doc, demo } = demoOn([slimRow({ label: "Fix login, Arbeitet, acme" })]);
  const img = doc.querySelector("img");
  assert.equal(img.getAttribute("data-t3plus-demo-badge"), "");
  assert.equal(badgeLetters(img), projectInitials(demo.label("project", "acme")), "the project's stand-in, not one for \"Arbeitet, acme\"");
  // In English, as before.
  const en = demoOn([slimRow({ label: "Fix login, Working, acme" })]);
  assert.equal(badgeLetters(en.doc.querySelector("img")), projectInitials(en.demo.label("project", "acme")));
});

test("screenshot mode reads a slim row's title as the sidebar does, not with the copy T3 shimmers over it", () => {
  const shimmering = '<span class="min-w-0 text-start text-sm relative truncate text-muted-foreground" dir="ltr">Fix login<span aria-hidden="true" class="live-activity-focus pointer-events-none absolute inset-y-0 select-none"><span class="live-activity-focus-counter block"><span class="live-activity-focus-aligned block truncate">Fix login</span></span></span></span>';
  const { doc, demo } = demoOn([slimRow({ label: "Fix login, Working, acme", titleHtml: shimmering })]);
  const img = doc.querySelector("img");
  assert.equal(img.getAttribute("data-t3plus-demo-badge"), "", "the badge is covered");
  assert.equal(badgeLetters(img), projectInitials(demo.label("project", "acme")));
  assert.notEqual(doc.querySelector("[dir]").firstChild.nodeValue, "Fix login", "the title has its stand-in");
});

test("screenshot mode keeps a project named with a comma whole when the sidebar has shown it", () => {
  const card = cardRow({ key: "env1:c1", title: "Plan launch", label: "Plan launch, Acme, Inc.", top: [ITEM.icon, ITEM.project.replace("acme", "Acme, Inc.")], middle: [ITEM.title("Plan launch")], slot: "2h" });
  const { doc, demo } = demoOn([card, slimRow({ label: "Fix login, Arbeitet, Acme, Inc." })]);
  const img = doc.querySelector('[data-sidebar-row="env1:s1"] img');
  assert.equal(badgeLetters(img), projectInitials(demo.label("project", "Acme, Inc.")));
  // English: the known word goes, the rest is the project, commas and all.
  const en = demoOn([slimRow({ label: "Fix login, Working, Acme, Inc." })]);
  assert.equal(badgeLetters(en.doc.querySelector("img")), projectInitials(en.demo.label("project", "Acme, Inc.")));
});

test("screenshot mode on builds up to 2026-11-16 reads the rest of a slim row's label as its project, commas and all (they word every status in English)", () => {
  const cases = [["0.1.10-nightly.20261116.4800", "Acme, Inc."], ["0.1.15-nightly.20261206.5838", "Inc."], ["unknown", "Inc."], [null, "Inc."], [undefined, "Inc."]];
  for (const [version, project] of cases) {
    const dom = sidebar([slimRow({ label: "Fix login, Acme, Inc." })]);
    if (version !== undefined) dom.window.__t3plusBoot = { t3Version: version };
    const doc = dom.window.document;
    const demo = createDemoMode(doc);
    demo.apply({ sidebarInner: doc.querySelector(T3_SELECTORS.sidebarInner) });
    // Newer builds word a status in the page's language: there the project not yet seen is the label's last part.
    assert.equal(badgeLetters(doc.querySelector("img")), projectInitials(demo.label("project", project)), String(version));
  }
});

test("screenshot mode leaves the composer's permissions control as it is, in any language; the machine is still covered", () => {
  const control = (attrs, icon, text) => `<button type="button" class="relative inline-flex shrink-0 ms-auto min-w-0" ${attrs} data-composer-context-control aria-haspopup="menu"><svg class="lucide lucide-${icon} size-3" aria-hidden="true"></svg><span data-composer-label class="min-w-0"><span data-composer-label-motion class="block w-full min-w-0 truncate">${text}</span></span></button>`;
  for (const [lang, permissions] of [
    ["English", control('aria-label="Permissions: Full access"', "shield-off", "Full access")],
    ["German", control('aria-label="Berechtigungen: Vollzugriff"', "shield-off", "Vollzugriff")],
    ["German, supervised", control('aria-label="Berechtigungen: Überwacht"', "lock", "Überwacht")],
  ]) {
    const dom = createDom("/", `<div data-chat-composer-overlay="true"><div data-chat-composer-surface="true"></div>
      <div class="flex"><button type="button" data-composer-context-control data-composer-shortcut="composer.host" aria-label="Run on studio-mac"><svg class="lucide lucide-laptop"></svg><span data-composer-label><span data-composer-label-motion>studio-mac</span></span></button>${permissions}</div></div>`);
    const doc = dom.window.document;
    const [machine, perms] = doc.querySelectorAll("[data-composer-label-motion]");
    const before = perms.textContent;
    const demo = createDemoMode(doc);
    demo.apply({});
    assert.equal(perms.textContent, before, `${lang}: T3's word for the mode stays`);
    assert.notEqual(machine.textContent, "studio-mac", `${lang}: the machine has its stand-in`);
    demo.restore();
    assert.equal(machine.textContent, "studio-mac");
  }
});

// ---------- Project color ----------

test("a bot takes its project's color from the badge on another line of an arranged card (NEW); OLD's top line as before", () => {
  const scan = { folders: new Map() };
  const colorOf = (html) => threadProjectColor(scan, { folderKey: null, row: createDom("/", `<ul>${html}</ul>`).window.document.querySelector("[data-sidebar-row]") });
  assert.equal(colorOf(cardRow({ top: [ITEM.project], middle: [ITEM.icon, ITEM.title()] })), "#059669", "the icon on the middle line");
  assert.equal(colorOf(cardRow({ top: [ITEM.project], middle: [ITEM.title()], bottom: [ITEM.icon, ITEM.machine] })), "#059669", "on the meta line");
  assert.equal(colorOf(cardRow({ top: [ITEM.icon, ITEM.project], middle: [ITEM.title()] })), "#059669", "on the top line");
  assert.equal(colorOf(cardRow({ top: [ITEM.project], middle: [ITEM.title()], bottom: [ITEM.machine] })), null, "no badge shown: no color");
  // A project icon still loading (a hidden <img>) is not its badge.
  assert.equal(colorOf(cardRow({ top: [ITEM.project], middle: [ITEM.icon.replace("<img ", "<img hidden "), ITEM.title()] })), null);
  assert.equal(colorOf(oldCardRow({})), "#059669", "OLD's badge on its top line");
});
