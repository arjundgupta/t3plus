import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyBots, decorateBotBreadcrumb, decorateBotRows, noteBotRowChanges, parseRowProject, parseRowStatus } from "../src/bots.js";
import { DEFAULT_BOT_MARKER, STORAGE_KEYS, T3_SELECTORS, T3PLUS } from "../src/config.js";
import { createDemoMode } from "../src/demoMode.js";
import { findSidebarInner, readRowTitle, scanSidebar } from "../src/sidebar.js";
import { buildStatusModel, createViewStore, isRowStatusWord, parseThreadsFeedText, readRowStatus, rowStatus, rowStatusWord } from "../src/statusView.js";
import { createApp, createDom, createFakeChromeStorage, settle } from "./helpers.js";

// T3 0.1.14+ (SidebarThreadRow.tsx): status words in the row's label are translated, and the
// status shows as a lucide icon in a medium-weight label (TOP_STATUS_ICONS).
const icon = (name) => `<svg class="lucide lucide-${name} shrink-0 size-4" aria-hidden="true"></svg>`;
const STATUS_HTML = {
  working: `<span class="inline-flex items-center gap-1 font-medium text-info-foreground">${icon("circle-dashed")}Arbeitet<span aria-hidden="true"><span class="tabular-nums">4m</span></span></span>`,
  waiting: `<span class="inline-flex items-center gap-1 font-medium text-muted-foreground">${icon("circle-dot-dashed")}Wartet</span>`,
  approval: `<span class="inline-flex items-center gap-1 font-medium text-warning-foreground">${icon("shield-question-mark")}Freigabe</span>`,
  input: `<span class="inline-flex items-center gap-1 font-medium text-indigo-600 dark:text-indigo-300">${icon("message-circle-question-mark")}Eingabe</span>`,
  request: `<span class="inline-flex items-center gap-1 font-medium text-guest-foreground">${icon("user-round")}Anfrage</span>`,
  limited: `<span class="inline-flex items-center gap-1 font-medium text-warning-foreground">${icon("circle-alert")}Limit</span>`,
  failed: `<span class="inline-flex items-center gap-1 font-medium text-error-foreground">${icon("circle-alert")}Fehler</span>`,
  done: `<span class="inline-flex items-center gap-1 font-medium text-success-foreground">${icon("circle-check")}Fertig</span>`,
  woke: `<button type="button" aria-label="Benachrichtigung schließen" class="inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium outline-none text-warning-foreground">${icon("alarm-clock")}<span role="status">Geweckt</span></button>`,
  connection: `<span class="inline-flex items-center gap-1 font-medium text-muted-foreground">${icon("unplug")}Getrennt</span>`,
  // Pending: a plain span, no icon.
  pending: "<span>Ausstehend</span>",
  // A drag's drop badge sits in the slot too: not a status.
  drop: `<span role="status" class="pointer-events-none ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-sm text-2xs font-medium text-primary">${icon("circle-check")}Erledigen</span>`,
  unknown: `<span class="inline-flex items-center gap-1 font-medium text-info-foreground">${icon("sparkles")}Neu</span>`,
};

/** A card row of T3 0.1.14+ (the default layout unless `lines` says otherwise). */
function cardRow({ key, title, word = "", project = "acme", slot = "5m", parent = null, lines = null }) {
  const label = [title, word, project].filter(Boolean).join(", ");
  const titleSpan = `<span class="min-w-0 text-start text-sm min-w-12 basis-0 grow-[100] font-medium truncate text-foreground" dir="ltr">${title}</span>`;
  const statusSlot = `<span class="group/sidebar-status-slot relative ml-auto flex h-5 shrink-0 items-stretch justify-end text-xs min-w-8"><span class="flex items-center self-center justify-self-end tabular-nums text-secondary-label">${slot}</span></span>`;
  const top = (items) => `<div class="flex min-w-0 gap-1.5 h-5 items-center"><div class="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-clip">${items}</div>${statusSlot}</div>`;
  const middle = (items) => `<div class="mt-1 flex min-w-0 gap-1.5 overflow-hidden h-5 items-center">${items}</div>`;
  const bottom = (items) => `<div class="mt-0.5 flex min-h-4 min-w-0 items-center gap-1.5 overflow-x-clip text-secondary-label text-xs">${items}</div>`;
  const projectIcon = '<img alt="" class="size-4 shrink-0">';
  const projectName = `<span class="truncate font-normal text-secondary-label text-xs">${project}</span>`;
  const machine = '<span class="flex items-center gap-1.5 text-secondary-label text-xs"><svg class="lucide lucide-laptop"></svg><span class="min-w-0 truncate">Studio</span></span>';
  const agents = '<span aria-hidden="true" class="pointer-events-none inline-flex shrink-0 items-center gap-1"><img alt=""></span>';
  const body = (lines ?? "default") === "default"
    ? top(`${projectIcon}${projectName}<span class="min-w-0 flex-1"></span>`) + middle(titleSpan) + bottom(machine + agents)
    : lines === "title-top"
      ? top(`${projectIcon}${titleSpan}${projectName}`) + bottom(machine + agents) // the middle line folded
      : top(`${projectIcon}${projectName}`) + middle(machine) + bottom(`${titleSpan}${agents}`); // "title-bottom"
  return `<li data-thread-item="${key}" class="list-none py-0.5"><div role="button" tabindex="0" data-sidebar-row="${key}"${parent ? ` data-sidebar-parent="${parent}"` : ""}
    aria-label="${label}" data-testid="sidebar-row-card" class="group/sidebar-row relative w-full"><div class="relative z-10 px-2 py-2 h-(--sidebar-card-height)">${body}</div></div></li>`;
}

/** A row inside a project folder (one line: the status takes the time's slot). */
function folderRow({ key, title, word = "", folder, project = "API", slot = '<span class="text-xs">5m</span>' }) {
  const label = [title, word, project].filter(Boolean).join(", ");
  return `<li data-thread-item="${key}" class="list-none"><div role="button" tabindex="0" data-sidebar-row="${key}" data-sidebar-parent="folder:${folder}" aria-label="${label}" data-testid="sidebar-row-folder" class="flex h-9 items-center gap-2.5 px-2.5 ps-9">
    <div class="contents"><span class="min-w-0 text-start text-sm font-medium truncate" dir="ltr">${title}</span>
      <span class="relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end"><span class="inline-flex justify-end tabular-nums text-secondary-label transition-opacity">${slot}</span></span></div></div></li>`;
}

const sidebar = (rows) => createDom("/", `<div data-slot="sidebar-inner"><ul>${rows.join("")}</ul></div>`);
const scanOf = (dom) => scanSidebar(findSidebarInner(dom.window.document));

test("T3's newer words: Connecting, Reconnecting and Offline are a run still under way; Pending says nothing of the status", () => {
  for (const word of ["Connecting", "Reconnecting", "Offline"]) {
    assert.equal(rowStatus(`Sync, ${word}, acme`, "Sync"), "working", word);
    assert.equal(parseRowStatus(`Sync, ${word}, acme`, "Sync"), "working", word);
    assert.equal(rowStatusWord(`Sync, ${word}, acme`, "Sync"), word);
  }
  assert.equal(isRowStatusWord("Pending"), true);
  assert.equal(rowStatusWord("Sync, Pending, acme", "Sync"), "Pending");
  assert.equal(rowStatus("Sync, Pending, acme", "Sync"), "idle", "the label alone: no status");
  // The project after them, as after the older words (screenshot mode reads it so).
  assert.equal(parseRowProject("Sync, Offline, acme", "Sync"), "acme");
  assert.equal(parseRowProject("Sync, Pending, acme, inc", "Sync"), "acme, inc");
  assert.equal(parseRowProject("Sync, Working, acme", "Sync"), "acme");
  // With nothing after it, a newer word is a project of that name: an idle thread in "Offline"
  // read as before. The older words read as before too (a thread with no project).
  for (const word of ["Connecting", "Reconnecting", "Offline", "Pending"]) {
    assert.equal(rowStatusWord(`Sync, ${word}`, "Sync"), "", word);
    assert.equal(rowStatus(`Sync, ${word}`, "Sync"), "idle", word);
    assert.equal(parseRowProject(`Sync, ${word}`, "Sync"), word, word);
  }
  assert.equal(rowStatusWord("Sync, Done", "Sync"), "Done");
  assert.equal(parseRowProject("Sync, Done", "Sync"), "");
});

test("a thread with no project shows a newer word last: read by its icon; a project of that name is no status", () => {
  const scan = scanOf(sidebar([
    cardRow({ key: "env1:n1", title: "Sync", word: "Offline", project: "", slot: STATUS_HTML.connection }),
    cardRow({ key: "env1:n2", title: "Plan", project: "Pending" }),
  ]));
  const [offline, inPending] = scan.threads;
  assert.equal(offline.ariaLabel, "Sync, Offline");
  assert.equal(readRowStatus(offline), "working");
  // Not held at the status it showed before: its project's name says nothing of the status.
  assert.equal(readRowStatus({ ...inPending, ariaLabel: "Plan, Working, Pending" }), "working");
  assert.equal(inPending.ariaLabel, "Plan, Pending");
  assert.equal(readRowStatus(inPending), "idle");
  assert.equal(classifyBots(scan, DEFAULT_BOT_MARKER, { "env1:n2": true }).find((b) => b.key === "env1:n2").status, "idle");
});

test("a row in another language: its status icon says what its word does not, the same in every language", () => {
  const rows = Object.entries(STATUS_HTML).map(([name, slot]) => cardRow({ key: `env1:i-${name}`, title: `T ${name}`, word: name === "drop" ? "" : "Wort", slot }));
  rows.push(cardRow({ key: "env1:i-time", title: "T time" })); // no status: its time
  const scan = scanOf(sidebar(rows));
  const read = Object.fromEntries(scan.threads.map((t) => [t.key.slice(7), readRowStatus(t)]));
  assert.deepEqual(read, {
    working: "working",
    waiting: "waiting",
    approval: "approval",
    input: "input",
    request: "request",
    limited: "limited",
    failed: "failed",
    done: "done",
    woke: "woke",
    connection: "working",
    pending: "idle", // no icon and a word t3+ does not know: no feed, nothing seen before
    drop: "idle", // the drag's badge is no status
    unknown: "idle", // an icon t3+ does not know: no feed, nothing seen before
    time: "idle",
  });
  // The feed tells a run setting up or after a goal from one working (one icon for the three).
  const working = scan.threads.find((t) => t.key === "env1:i-working");
  assert.equal(readRowStatus(working, "goal"), "goal");
  assert.equal(readRowStatus(working, "preparing"), "preparing");
  assert.equal(readRowStatus(working, "done"), "working", "the row is the latest");
  // An icon t3+ does not know keeps the feed's status.
  assert.equal(readRowStatus(scan.threads.find((t) => t.key === "env1:i-unknown"), "input"), "input");
  // English rows read as before: by their word, never their icon.
  const english = scanOf(sidebar([cardRow({ key: "env1:e1", title: "Fix", word: "Done", slot: STATUS_HTML.working })]));
  assert.equal(readRowStatus(english.threads[0]), "done");
});

test("a row in another language reuses its status until T3 relabels it or updates the icon", () => {
  const dom = sidebar([cardRow({ key: "env1:c1", title: "Cache", word: "Arbeitet", slot: STATUS_HTML.working })]);
  const scan = scanOf(dom);
  const thread = scan.threads[0];
  let queries = 0;
  const query = thread.row.querySelectorAll.bind(thread.row);
  thread.row.querySelectorAll = (selector) => {
    queries += 1;
    return query(selector);
  };
  assert.equal(readRowStatus(thread), "working");
  assert.equal(readRowStatus(thread), "working");
  assert.equal(queries, 1);
  // T3 relabels it (it finished): read again.
  thread.row.querySelector(".group\\/sidebar-status-slot > span").innerHTML = STATUS_HTML.done;
  assert.equal(readRowStatus({ ...thread, ariaLabel: "Cache, Fertig, acme" }), "done");
  assert.equal(queries, 2);
  // The label can arrive before the icon. Its late replacement must not
  // leave the old status cached until the next run.
  const slot = thread.row.querySelector(".group\\/sidebar-status-slot > span");
  const next = { ...thread, ariaLabel: "Cache, Eingabe, acme" };
  assert.equal(readRowStatus(next), "done");
  slot.innerHTML = STATUS_HTML.input;
  noteBotRowChanges([{ target: slot, type: "childList" }]);
  assert.equal(readRowStatus(next), "input");
  assert.equal(readRowStatus(next), "input");
  assert.equal(queries, 4);
});

test("Pending keeps the feed's status, else the one the row showed before it", () => {
  const dom = sidebar([cardRow({ key: "env1:p1", title: "Ship", word: "Offline" }), cardRow({ key: "env1:p2", title: "Docs", word: "Approval" })]);
  const scan = scanOf(dom);
  const [p1, p2] = scan.threads;
  assert.equal(readRowStatus(p1), "working");
  assert.equal(readRowStatus(p2), "approval");
  // A change made offline waits to sync: T3 shows Pending in the status's place.
  const pending = (t) => ({ ...t, ariaLabel: `${t.title}, Pending, acme` });
  assert.equal(readRowStatus(pending(p1)), "working", "as it showed before");
  assert.equal(readRowStatus(pending(p2), "done"), "done", "the feed's first");
  assert.equal(readRowStatus({ ...pending(p1), key: "env1:never-seen" }), "idle");
  // The same in another language, where the status was read from the icon.
  const de = scanOf(sidebar([cardRow({ key: "env1:p3", title: "Plan", word: "Eingabe", slot: STATUS_HTML.input })]));
  assert.equal(readRowStatus(de.threads[0]), "input");
  assert.equal(readRowStatus({ ...de.threads[0], ariaLabel: "Plan, Pending, acme" }), "input");
});

test("the Status view in another language: rows by their icons, not all idle over the feed", () => {
  const feed = parseThreadsFeedText(JSON.stringify({
    version: 1,
    environmentId: "env1",
    projects: { papi: { title: "API", keys: ["github.com/acme/api"] } },
    threads: [
      { id: "s1", project: "papi", title: "Build", status: "working", goal: true, at: "2026-12-01T10:00:00Z" },
      { id: "s2", project: "papi", title: "Deploy", status: "input", at: "2026-12-01T10:00:00Z" },
      { id: "s3", project: "papi", title: "Notes", status: "done", at: "2026-12-01T10:00:00Z" },
      { id: "s4", project: "papi", title: "Sync", status: "approval", at: "2026-12-01T10:00:00Z" },
    ],
  }));
  const folder = "github.com/acme/api";
  const dom = sidebar([
    `<li data-testid="sidebar-project-folder"><button type="button" data-sidebar-row="folder:${folder}"><span class="truncate">API</span></button></li>`,
    folderRow({ key: "env1:s1", title: "Build", word: "Ziel", folder, slot: STATUS_HTML.working.replace("Arbeitet", "Ziel") }),
    folderRow({ key: "env1:s2", title: "Deploy", word: "Eingabe", folder, slot: STATUS_HTML.input }),
    folderRow({ key: "env1:s3", title: "Notes", folder }), // seen since: T3 shows its age
    folderRow({ key: "env1:s4", title: "Sync", word: "Pending", folder, slot: STATUS_HTML.pending }),
  ]);
  const groups = buildStatusModel({ scan: scanOf(dom), feed, folderTitles: new Map([[folder, "API"]]) });
  const shape = Object.fromEntries(groups.map((g) => [g.id, g.rows.map((r) => `${r.title}:${r.status}`)]));
  assert.deepEqual(shape, {
    needs: ["Sync:approval", "Deploy:input"],
    working: ["Build:goal"],
    idle: ["Notes:idle"],
  });
});

test("Pending in another language (a word t3+ does not know, no icon) keeps the feed's status, else the one shown before", () => {
  const folder = "github.com/acme/api";
  const [de, card, bare] = scanOf(sidebar([
    folderRow({ key: "env1:g1", title: "Sync", word: "Ausstehend", folder, slot: STATUS_HTML.pending }),
    cardRow({ key: "env1:g2", title: "Plan", word: "Eingabe", slot: STATUS_HTML.input }),
    cardRow({ key: "env1:g3", title: "Ship", word: "Ausstehend", project: "", slot: STATUS_HTML.pending }),
  ])).threads;
  // A folder's row names its project in its label only: the folder's name tells the word from it.
  assert.equal(readRowStatus(de, "approval", "API"), "approval");
  assert.equal(readRowStatus(de, null, "API"), "idle", "no feed, nothing seen before");
  assert.equal(readRowStatus(de, "approval"), "idle", "the project unknown: a word or a project's name, no status either way (as before)");
  // A card shows its project's name itself. Read as Eingabe first, then waiting to sync.
  assert.equal(readRowStatus(card), "input");
  card.row.querySelector(".group\\/sidebar-status-slot > span").innerHTML = STATUS_HTML.pending;
  assert.equal(readRowStatus({ ...card, ariaLabel: "Plan, Ausstehend, acme" }), "input");
  assert.equal(readRowStatus({ ...card, ariaLabel: "Plan, Ausstehend, acme" }, "done"), "done", "the feed's first");
  // No project: the word is last, as a project's name would be (as before).
  assert.equal(bare.ariaLabel, "Ship, Ausstehend");
  assert.equal(readRowStatus(bare, "approval"), "idle");
});

test("a row with no status is no Pending: its label after the title is its project's name, a comma in it or not", () => {
  const folder = "github.com/acme/api";
  const [inFolder, card, comma] = scanOf(sidebar([
    folderRow({ key: "env1:n1", title: "Notes", folder }),
    cardRow({ key: "env1:n2", title: "Notes", project: "Acme, Inc" }),
    folderRow({ key: "env1:n3", title: "Plan", folder, project: "Acme, Inc" }),
  ])).threads;
  assert.equal(readRowStatus(inFolder, "done", "API"), "idle", "T3's row is the latest");
  assert.equal(readRowStatus(card, "done"), "idle");
  assert.equal(readRowStatus(comma, "done", "Acme, Inc"), "idle");
  // English: by the word, as before.
  assert.equal(readRowStatus({ ...inFolder, ariaLabel: "Notes, Pending, API" }, "done", "API"), "done");
});

test("the Status view in another language keeps a Pending folder row at the feed's status", () => {
  const feed = parseThreadsFeedText(JSON.stringify({
    version: 1,
    environmentId: "env1",
    projects: { papi: { title: "API", keys: ["github.com/acme/api"] } },
    threads: [
      { id: "q1", project: "papi", title: "Sync", status: "approval", at: "2026-12-01T10:00:00Z" },
      { id: "q2", project: "papi", title: "Notes", status: "done", at: "2026-12-01T10:00:00Z" },
    ],
  }));
  const folder = "github.com/acme/api";
  const dom = sidebar([
    `<li data-testid="sidebar-project-folder"><button type="button" data-sidebar-row="folder:${folder}"><span class="truncate">API</span></button></li>`,
    folderRow({ key: "env1:q1", title: "Sync", word: "Ausstehend", folder, slot: STATUS_HTML.pending }),
    folderRow({ key: "env1:q2", title: "Notes", folder }), // seen since: T3 shows its age
  ]);
  const groups = buildStatusModel({ scan: scanOf(dom), feed, folderTitles: new Map([[folder, "API"]]) });
  assert.deepEqual(Object.fromEntries(groups.map((g) => [g.id, g.rows.map((r) => `${r.title}:${r.status}`)])), { needs: ["Sync:approval"], idle: ["Notes:idle"] });
});

test("a row being dragged shows where it would go in its status's place: read again once its status is back", () => {
  const dom = sidebar([cardRow({ key: "env1:d1", title: "Cache", word: "Arbeitet", slot: STATUS_HTML.drop })]);
  const thread = scanOf(dom).threads[0];
  const slot = thread.row.querySelector(".group\\/sidebar-status-slot > span");
  assert.equal(readRowStatus(thread), "idle", "dragged before it was ever read: nothing to read");
  // Dropped: T3 puts the status back, the label as it was.
  slot.innerHTML = STATUS_HTML.working;
  assert.equal(readRowStatus(thread), "working");
  // Dragged again: what it showed is kept.
  slot.innerHTML = STATUS_HTML.drop;
  assert.equal(readRowStatus(thread), "working");
});

test("bots read their status as the Status view does: by icon in another language, kept through Pending", () => {
  const marked = (title) => `${DEFAULT_BOT_MARKER} ${title}`;
  const dom = sidebar([
    cardRow({ key: "env1:b1", title: marked("Ops"), word: "Arbeitet", slot: STATUS_HTML.working }),
    cardRow({ key: "env1:b2", title: marked("Docs"), word: "Freigabe", slot: STATUS_HTML.approval }),
    cardRow({ key: "env1:b3", title: marked("Ship"), word: "Reconnecting" }),
  ]);
  const doc = dom.window.document;
  let bots = classifyBots(scanOf(dom), DEFAULT_BOT_MARKER);
  assert.deepEqual(bots.map((b) => [b.titleLabel, b.status, b.statusLabel]), [
    ["Ops", "working", "Working"],
    ["Docs", "attention", "Approval"],
    ["Ship", "working", "Working"],
  ]);
  decorateBotRows(doc, scanOf(dom), bots, {});
  assert.equal(doc.querySelector('[data-sidebar-row="env1:b1"]').getAttribute(T3PLUS.botAttr), "working");
  // A change to the approval waits to sync: still wants you.
  const row = doc.querySelector('[data-sidebar-row="env1:b2"]');
  row.setAttribute("aria-label", `${marked("Docs")}, Pending, acme`);
  row.querySelector(".group\\/sidebar-status-slot > span").innerHTML = STATUS_HTML.pending;
  bots = classifyBots(scanOf(dom), DEFAULT_BOT_MARKER);
  assert.deepEqual([bots[1].status, bots[1].statusLabel], ["attention", "Approval"]);
});

// T3 0.1.14+ (SidebarThreadRow.tsx, TimelineRowParts.tsx ActivityShimmerOverlay): while T3
// writes a new title it lays a shimmering copy of it in the title span.
const shimmer = (title) => `<span aria-hidden="true" class="live-activity-focus pointer-events-none absolute inset-y-0 select-none"><span class="live-activity-focus-counter block"><span class="live-activity-focus-aligned block text-foreground truncate">${title}</span></span></span>`;

test("a title T3 is writing anew: the title span itself, its own text, not the shimmering copy in it", () => {
  const dom = createDom("/", `<div id="r1" role="button" aria-label="Fix login, Working, acme"><div class="mt-1 flex"><span id="t1" class="relative truncate text-muted-foreground" dir="ltr">Fix login${shimmer("Fix login")}</span><span role="status" class="sr-only">Regenerating title</span></div></div>
    <div id="r2" role="button" aria-label="2025, acme"><div class="mt-1 flex"><span id="t2" class="relative truncate text-muted-foreground">2025${shimmer("2025")}</span></div></div>
    <div id="r3" role="button" aria-label="Fix login, acme"><span id="t3" dir="ltr">Fix login<span class="badge">x</span></span></div>`);
  const doc = dom.window.document;
  const r1 = readRowTitle(doc.getElementById("r1"));
  assert.equal(r1.title, "Fix login");
  assert.equal(r1.titleEl, doc.getElementById("t1"));
  // A title with no letter has no dir: found by the row's label, still not the copy.
  const r2 = readRowTitle(doc.getElementById("r2"));
  assert.equal(r2.title, "2025");
  assert.equal(r2.titleEl, doc.getElementById("t2"));
  // Screenshot mode reads text through its stand-ins: the copy's text taken off the same way.
  const realText = (el) => el.textContent.replaceAll("Fix login", "Real title");
  assert.deepEqual(readRowTitle(doc.getElementById("r1"), realText), { title: "Real title", titleEl: doc.getElementById("t1") });
  // A span with a visible element in it is no title span.
  assert.notEqual(readRowTitle(doc.getElementById("r3")).titleEl, doc.getElementById("t3"));
});

// T3 0.1.17+ cards: the project's name ([dir], small) on the top line, the title ([dir]) under it.
test("a card with its project's name above the title: the title is the [dir] span the label starts with", () => {
  const dom = createDom("/", `<div id="r1" role="button" aria-label="Release prep, No project"><div><span id="p1" class="text-xs" dir="ltr">No project</span><span>1d</span></div><div><span id="t1" class="text-sm" dir="ltr">Release prep</span><span dir="ltr">laptop</span></div></div>
    <div id="r2" role="button" aria-label="Fix login, Working, acme"><span id="p2" dir="ltr">acme</span><span id="t2" dir="ltr">Fix login</span></div>
    <div id="r3" role="button" aria-label="acme, launch plan, Working, acme"><span dir="ltr">acme</span><span id="t3" dir="ltr">acme, launch plan</span></div>`);
  const doc = dom.window.document;
  assert.deepEqual(readRowTitle(doc.getElementById("r1")), { title: "Release prep", titleEl: doc.getElementById("t1") });
  assert.deepEqual(readRowTitle(doc.getElementById("r2")), { title: "Fix login", titleEl: doc.getElementById("t2") });
  assert.deepEqual(readRowTitle(doc.getElementById("r3")), { title: "acme, launch plan", titleEl: doc.getElementById("t3") });
});

test("a project's name matching the title or its first part is never the bot's title element", () => {
  for (const [project, title] of [["Release", "Release"], ["2026", "2026, 🌊"]]) {
    const { document } = sidebar([cardRow({ key: "env1:r", title, project })
      .replace('text-secondary-label text-xs">', 'text-secondary-label text-xs" dir="ltr">')
      .replace('dir="ltr">2026, 🌊', '>2026, 🌊')]).window;
    const row = document.querySelector("[data-sidebar-row]");
    assert.deepEqual(readRowTitle(row), { title, titleEl: row.querySelector(".text-sm") });
  }
});

test("screenshot mode masks the actual title and project on cards with a direction on both", () => {
  const { document } = sidebar([cardRow({ key: "env1:r", title: "Private launch", project: "Private roadmap" })
    .replace('text-secondary-label text-xs">', 'text-secondary-label text-xs" dir="ltr">')]).window;
  const row = document.querySelector("[data-sidebar-row]");
  const mode = createDemoMode(document);
  for (let i = 0; i < 2; i++) {
    mode.apply({ sidebarInner: findSidebarInner(document) });
    assert.equal(row.querySelector(".text-sm").textContent, mode.label("title", "Private launch"));
    assert.equal(row.querySelector(T3_SELECTORS.rowItemProject).textContent, mode.label("project", "Private roadmap"));
  }
  mode.restore();
  assert.equal(row.querySelector(".text-sm").textContent, "Private launch");
  assert.equal(row.querySelector(T3_SELECTORS.rowItemProject).textContent, "Private roadmap");
});

test("a project's direction span does not win over an emoji or numeric title", () => {
  for (const title of ["2026", "🌊"]) {
    const { document } = createDom("/", `<div aria-label="${title}, Working, acme"><span dir="ltr">acme</span><span id="title">${title}${shimmer(title)}</span></div>`).window;
    assert.deepEqual(readRowTitle(document.querySelector("div")), { title, titleEl: document.getElementById("title") });
  }
});

test("a letterless title with an accessible copy uses the visible text, and never the copy during rename", () => {
  const { document } = createDom("/", `<div aria-label="2026, Working, acme"><span class="sr-only">2026</span><span dir="ltr">acme</span><span id="title">2026</span></div>`).window;
  const row = document.querySelector("div");
  const titleEl = document.getElementById("title");
  assert.deepEqual(readRowTitle(row), { title: "2026", titleEl });
  titleEl.remove();
  assert.deepEqual(readRowTitle(row), { title: "2026", titleEl: null });
});

test("a bot whose title T3 is writing anew keeps its message on the title span, not on the copy", () => {
  const title = `${DEFAULT_BOT_MARKER} Ops`;
  const dom = sidebar([cardRow({ key: "env1:r1", title, word: "Working" }).replace(`dir="ltr">${title}</span>`, `dir="ltr">${title}${shimmer(title)}</span>`)]);
  const doc = dom.window.document;
  const scan = scanOf(dom);
  assert.equal(scan.threads[0].title, title);
  const bots = classifyBots(scan, DEFAULT_BOT_MARKER);
  assert.equal(bots[0].titleLabel, "Ops");
  decorateBotRows(doc, scan, bots, {}, () => "Deployed.");
  const marked = doc.querySelector(`[${T3PLUS.botTitleAttr}]`);
  assert.equal(marked.getAttribute("dir"), "ltr", "the title span");
  assert.equal(doc.querySelector(".live-activity-focus [data-t3plus-bot-title]"), null);
});

test("bot rows of an arranged layout: lines by what they hold, the title kept wherever it sits", () => {
  const title = `${DEFAULT_BOT_MARKER} Ops`;
  const lay = (lines) => {
    const dom = sidebar([cardRow({ key: "env1:l1", title, word: "Working", lines })]);
    const doc = dom.window.document;
    const scan = scanOf(dom);
    decorateBotRows(doc, scan, classifyBots(scan, DEFAULT_BOT_MARKER), {}, () => "Ran.");
    const body = doc.querySelector(".relative.z-10");
    return { doc, body, lines: [...body.children], titleEl: doc.querySelector("[dir]") };
  };
  const hidden = (el) => el.hasAttribute("data-t3plus-bot-hide");

  // As T3 lays a card out by default: top, title, then the meta line.
  let r = lay("default");
  assert.deepEqual(r.lines.map((l) => [l.hasAttribute("data-t3plus-bot-top"), l.hasAttribute("data-t3plus-bot-title-line"), hidden(l)]), [[true, false, false], [false, true, false], [false, false, true]]);
  assert.equal(hidden(r.lines[0].children[0]), true, "the top line's items");
  assert.equal(r.lines[0].children[1].hasAttribute("data-t3plus-bot-status"), true, "the status slot");
  assert.equal(r.body.getAttribute("data-t3plus-bot-lines"), "3");

  // The title on the top line, the middle line folded: the title and its wrapper stay.
  r = lay("title-top");
  const [top, meta] = r.lines;
  assert.equal(top.hasAttribute("data-t3plus-bot-top"), true);
  assert.equal(top.hasAttribute("data-t3plus-bot-title-line"), true);
  const wrapper = top.children[0];
  assert.equal(hidden(wrapper), false, "the title's wrapper is not hidden");
  assert.equal(hidden(r.titleEl), false);
  assert.equal(r.titleEl.getAttribute(T3PLUS.botTitleAttr), "Ran.");
  assert.deepEqual([...wrapper.children].filter((c) => c !== r.titleEl).map(hidden), [true, true], "its icon and project name are");
  assert.equal(top.children[1].hasAttribute("data-t3plus-bot-status"), true);
  assert.equal(hidden(meta), true, "the meta line");
  assert.equal(r.body.getAttribute("data-t3plus-bot-lines"), "3");

  // The title on the bottom line: the middle line is the one hidden.
  r = lay("title-bottom");
  assert.deepEqual(r.lines.map(hidden), [false, true, false]);
  assert.equal(r.lines[2].hasAttribute("data-t3plus-bot-title-line"), true);
  assert.deepEqual([...r.lines[2].children].map(hidden), [false, true], "the title, its provider icons hidden");
});

test("a bot row's lines follow a new arrangement both ways", () => {
  const title = `${DEFAULT_BOT_MARKER} Ops`;
  const dom = sidebar([cardRow({ key: "env1:m1", title, word: "Working", lines: "title-bottom" })]);
  const doc = dom.window.document;
  const decorate = () => {
    const scan = scanOf(dom);
    decorateBotRows(doc, scan, classifyBots(scan, DEFAULT_BOT_MARKER), {}, () => "Ran.");
  };
  decorate();
  const [, middle, bottom] = doc.querySelector(".relative.z-10").children;
  assert.equal(middle.hasAttribute("data-t3plus-bot-hide"), true);
  // T3 moves the title up to the middle line (the same elements, as React keeps them).
  const titleEl = bottom.querySelector("[dir]");
  middle.replaceChildren(titleEl);
  bottom.replaceChildren(dom.window.document.createElement("span"));
  // The watcher's records would mark the row for a fresh decoration: a new status does as well here.
  doc.querySelector('[data-sidebar-row="env1:m1"]').setAttribute("aria-label", `${title}, Waiting, acme`);
  decorate();
  assert.equal(middle.hasAttribute("data-t3plus-bot-hide"), false, "the title's new line shows");
  assert.equal(middle.hasAttribute("data-t3plus-bot-title-line"), true);
  assert.equal(bottom.hasAttribute("data-t3plus-bot-hide"), true, "its old line is hidden");
  assert.equal(bottom.hasAttribute("data-t3plus-bot-title-line"), false);
});

// content.css makes a top line the title shares into the two lines by both marks on it. Its
// selectors: that line, T3's status beside the name, and the one part under them.
const SHARED_TOP = "[data-t3plus-bot-top][data-t3plus-bot-title-line]";
const SHARED_TOP_STATUS = `${SHARED_TOP} > [data-t3plus-bot-status]`;
const SHARED_TOP_MESSAGE = `${SHARED_TOP} > :not([data-t3plus-bot-hide], [data-t3plus-bot-status])`;

/** A card row of T3 0.1.10: the top line holds its items itself, and the title has a line of its own. */
function oldCardRow({ key, title, word = "", project = "acme" }) {
  const label = [title, word, project].filter(Boolean).join(", ");
  const top = `<div class="flex h-5 min-w-0 items-center gap-1.5"><img alt="" class="size-4 shrink-0"><span class="min-w-0 flex-1 truncate font-normal text-secondary-label text-xs">${project}</span><span class="group/sidebar-status-slot relative ml-auto flex h-5 min-w-8 shrink-0 items-stretch justify-end text-xs"><span class="flex items-center tabular-nums text-secondary-label">5m</span></span></div>`;
  const titleLine = `<div class="mt-1 flex min-w-0 items-center gap-1.5"><span class="min-w-0 flex-1 text-start text-sm font-medium truncate text-foreground" dir="ltr">${title}</span></div>`;
  const meta = '<div class="mt-0.5 flex min-w-0 items-center gap-1.5 text-secondary-label text-xs"><span class="flex min-w-0 flex-1">main</span></div>';
  return `<li data-thread-item="${key}" class="list-none py-0.5"><div role="button" tabindex="0" data-sidebar-row="${key}" aria-label="${label}" data-testid="sidebar-row-card" class="group/sidebar-row relative w-full"><div class="relative z-10 h-[4.875rem] px-2 py-2">${top}${titleLine}${meta}</div></div></li>`;
}

test("a bot whose title is on the top line: that line carries both marks content.css makes it two lines by", () => {
  const title = `${DEFAULT_BOT_MARKER} Ops`;
  const dom = sidebar([cardRow({ key: "env1:g1", title, word: "Working", lines: "title-top" })]);
  const doc = dom.window.document;
  const scan = scanOf(dom);
  decorateBotRows(doc, scan, classifyBots(scan, DEFAULT_BOT_MARKER), {}, () => "Ran.");
  const top = doc.querySelector(".relative.z-10").firstElementChild;
  const [wrapper, slot] = top.children;
  assert.deepEqual([...doc.querySelectorAll(SHARED_TOP)], [top], "the top line, and only it");
  assert.equal(top.getAttribute("data-t3plus-bot-name"), "Ops", "the name first (its ::before)");
  assert.deepEqual([...doc.querySelectorAll(SHARED_TOP_STATUS)], [slot], "T3's status beside the name");
  assert.deepEqual([...doc.querySelectorAll(SHARED_TOP_MESSAGE)], [wrapper], "under them the title's part of the line, alone");
  assert.equal(wrapper.querySelector(`[${T3PLUS.botTitleAttr}]`)?.getAttribute(T3PLUS.botTitleAttr), "Ran.", "the message on its title");
});

test("no other bot row has a line with both marks: OLD's cards, NEW's other arrangements and slim rows stay as they were", () => {
  const folder = "github.com/acme/api";
  const marked = (n) => `${DEFAULT_BOT_MARKER} Bot ${n}`;
  const dom = sidebar([
    oldCardRow({ key: "env1:k1", title: marked(1), word: "Working" }),
    cardRow({ key: "env1:k2", title: marked(2), word: "Working" }),
    cardRow({ key: "env1:k3", title: marked(3), word: "Working", lines: "title-bottom" }),
    `<li data-testid="sidebar-project-folder"><button type="button" data-sidebar-row="folder:${folder}"><span class="truncate">API</span></button></li>`,
    folderRow({ key: "env1:k4", title: marked(4), word: "Working", folder }),
  ]);
  const doc = dom.window.document;
  const scan = scanOf(dom);
  const bots = classifyBots(scan, DEFAULT_BOT_MARKER);
  assert.equal(bots.length, 4);
  decorateBotRows(doc, scan, bots, {}, () => "Ran.");
  assert.equal(doc.querySelectorAll("[data-t3plus-bot-top]").length, 4, "each has its top line");
  assert.equal(doc.querySelectorAll(`${SHARED_TOP}, ${SHARED_TOP} > *`).length, 0);
  // OLD's card as before: the name and status on top, the title on a line of its own, the branch hidden.
  const marks = (el) => el.getAttributeNames().filter((name) => name.startsWith("data-t3plus-bot-")).sort().join(" ");
  const old = [...doc.querySelector('[data-sidebar-row="env1:k1"] .relative.z-10').children];
  assert.deepEqual(old.map(marks), ["data-t3plus-bot-name data-t3plus-bot-top", "data-t3plus-bot-title-line", "data-t3plus-bot-hide"]);
  assert.deepEqual([...old[0].children].map(marks), ["data-t3plus-bot-hide", "data-t3plus-bot-hide", "data-t3plus-bot-status"]);
});

test("a bot row whose title moves up to the top line and back: both marks come and go with it", () => {
  const title = `${DEFAULT_BOT_MARKER} Ops`;
  const dom = sidebar([cardRow({ key: "env1:u1", title, word: "Working" })]);
  const doc = dom.window.document;
  const row = doc.querySelector('[data-sidebar-row="env1:u1"]');
  const decorate = () => {
    // As the DOM watcher reports T3's changes in the row: decorated afresh.
    noteBotRowChanges([{ target: row }]);
    const scan = scanOf(dom);
    decorateBotRows(doc, scan, classifyBots(scan, DEFAULT_BOT_MARKER), {}, () => "Ran.");
  };
  decorate();
  const [top, middle] = row.querySelector(".relative.z-10").children;
  const wrapper = top.firstElementChild;
  const titleEl = middle.querySelector("[dir]");
  assert.equal(doc.querySelectorAll(SHARED_TOP).length, 0);
  assert.equal(wrapper.hasAttribute("data-t3plus-bot-hide"), true);

  // Arranged with the title on top: T3 moves it into the top line, and the middle line folds.
  wrapper.append(titleEl);
  middle.remove();
  decorate();
  assert.deepEqual([...doc.querySelectorAll(SHARED_TOP)], [top]);
  assert.deepEqual([...doc.querySelectorAll(SHARED_TOP_MESSAGE)], [wrapper]);
  assert.equal(titleEl.getAttribute(T3PLUS.botTitleAttr), "Ran.");

  // And back: the title on a line of its own again.
  top.after(middle);
  middle.append(titleEl);
  decorate();
  assert.equal(doc.querySelectorAll(SHARED_TOP).length, 0);
  assert.equal(middle.hasAttribute("data-t3plus-bot-title-line"), true);
  assert.equal(wrapper.hasAttribute("data-t3plus-bot-hide"), true, "the top line's items are hidden again");
});

test("the breadcrumb's actions button in another language: found by its chevron, T3's words kept around the bot's name", () => {
  const MARKED = `${DEFAULT_BOT_MARKER} Ops`;
  const header = (label) => `<header data-chat-header><nav aria-label="Thread breadcrumb"><button type="button" aria-label="${label}" aria-haspopup="menu"><h2 dir="ltr">${MARKED}</h2><svg data-thread-title-chevron aria-hidden="true"></svg></button></nav></header>`;
  const dom = createDom("/", header(`Thread-Aktionen für ${MARKED}`));
  const doc = dom.window.document;
  const button = doc.querySelector("button");
  const h2 = doc.querySelector("h2");
  const bot = { key: "env1:a", titleLabel: "Ops", status: "idle", thread: { title: MARKED }, prefs: {} };
  decorateBotBreadcrumb(doc, bot);
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Ops");
  decorateBotBreadcrumb(doc, bot);
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Ops", "unchanged on the next check");
  // The bot's name changes while t3+'s label is on (screenshot mode's stand-in): made anew from T3's own words.
  decorateBotBreadcrumb(doc, { ...bot, titleLabel: "Atlas" });
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Atlas");
  decorateBotBreadcrumb(doc, bot);
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Ops");
  // The bot renamed in T3: T3 writes its heading and its label anew.
  const RENAMED = `${DEFAULT_BOT_MARKER} Deploy`;
  h2.textContent = RENAMED;
  button.setAttribute("aria-label", `Thread-Aktionen für ${RENAMED}`);
  decorateBotBreadcrumb(doc, { ...bot, titleLabel: "Deploy", thread: { title: RENAMED } });
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Deploy");
  decorateBotBreadcrumb(doc, { ...bot, titleLabel: "Atlas", thread: { title: RENAMED } });
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Atlas", "and its name changes again");
  // And back, as before the rename.
  h2.textContent = MARKED;
  button.setAttribute("aria-label", `Thread-Aktionen für ${MARKED}`);
  decorateBotBreadcrumb(doc, bot);
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Ops");
  // Bots turned off: T3's label is back.
  decorateBotBreadcrumb(doc, null);
  assert.equal(button.getAttribute("aria-label"), `Thread-Aktionen für ${MARKED}`);
  assert.deepEqual(button.getAttributeNames(), ["type", "aria-label", "aria-haspopup"], "nothing of t3+'s left");

  // The marker taken off the title in T3: T3's new label is t3+'s words; the marked one stays gone.
  decorateBotBreadcrumb(doc, bot);
  button.setAttribute("aria-label", "Thread-Aktionen für Ops");
  h2.textContent = "Ops";
  decorateBotBreadcrumb(doc, null);
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Ops");

  // A language that puts the title first; a name with "$&" in it is written as it is.
  const ja = createDom("/", header(`${MARKED} のスレッド操作`));
  decorateBotBreadcrumb(ja.window.document, { ...bot, titleLabel: "A$&B" });
  assert.equal(ja.window.document.querySelector("button").getAttribute("aria-label"), "A$&B のスレッド操作");
  // English as before.
  const en = createDom("/", header(`Thread actions for ${MARKED}`));
  decorateBotBreadcrumb(en.window.document, bot);
  assert.equal(en.window.document.querySelector("button").getAttribute("aria-label"), "Thread actions for Ops");
});

// T3 0.1.15 (ChatHeader.tsx): the actions button's label is gt`Thread actions for ${title}`,
// the heading's title in a span of its own.
const crumb = (label, title) => `<header data-chat-header><nav aria-label="Thread-Pfad"><ol><li aria-current="page"><button type="button" aria-label="${label}" aria-haspopup="menu"><h2 dir="ltr"><span data-slot="workspace-breadcrumb-text">${title}</span></h2><svg data-thread-title-chevron aria-hidden="true"></svg></button></li></ol></nav></header>`;

test("the breadcrumb's actions label in another language stays the same over checks when the bot's name holds its title", () => {
  // A chosen bot's name is its whole title, and screenshot mode's stand-in for it can hold it.
  for (const [title, name] of [["Docs", "Docs Gardener"], ["Bot", "Triage Bot"]]) {
    const doc = createDom("/", crumb(`Thread-Aktionen für ${title}`, title)).window.document;
    const button = doc.querySelector("button");
    const bot = { key: "env1:a", titleLabel: name, status: "idle", thread: { title }, prefs: {} };
    const seen = [];
    for (let i = 0; i < 4; i += 1) {
      decorateBotBreadcrumb(doc, bot);
      seen.push(button.getAttribute("aria-label"));
    }
    assert.deepEqual(seen, Array(4).fill(`Thread-Aktionen für ${name}`), title);
    // Screenshot mode off: the name is the title again.
    decorateBotBreadcrumb(doc, { ...bot, titleLabel: title });
    assert.equal(button.getAttribute("aria-label"), `Thread-Aktionen für ${title}`);
    // Bots off: T3's label, nothing of t3+'s left.
    decorateBotBreadcrumb(doc, null);
    assert.equal(button.getAttribute("aria-label"), `Thread-Aktionen für ${title}`);
    assert.deepEqual(button.getAttributeNames(), ["type", "aria-label", "aria-haspopup"]);
  }
  // A title that is also one of T3's words: no place for the name, T3's label left as it is.
  const doc = createDom("/", crumb("Thread-Aktionen für Thread", "Thread")).window.document;
  const button = doc.querySelector("button");
  const bot = { key: "env1:a", titleLabel: "Atlas", status: "idle", thread: { title: "Thread" }, prefs: {} };
  for (let i = 0; i < 3; i += 1) decorateBotBreadcrumb(doc, bot);
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Thread");
  decorateBotBreadcrumb(doc, null);
  assert.equal(button.getAttribute("aria-label"), "Thread-Aktionen für Thread");
  assert.deepEqual(button.getAttributeNames(), ["type", "aria-label", "aria-haspopup"]);
  // English as before: T3's words first, the rest the title; no title kept beside them.
  const en = createDom("/", crumb("Thread actions for Docs", "Docs")).window.document;
  const enButton = en.querySelector("button");
  for (let i = 0; i < 4; i += 1) decorateBotBreadcrumb(en, { ...bot, titleLabel: "Docs Gardener", thread: { title: "Docs" } });
  assert.equal(enButton.getAttribute("aria-label"), "Thread actions for Docs Gardener");
  assert.equal(enButton.hasAttribute("data-t3plus-raw-title"), false);
  decorateBotBreadcrumb(en, null);
  assert.equal(enButton.getAttribute("aria-label"), "Thread actions for Docs");
});

test("the breadcrumb's actions label in another language: the same on every check of the app in screenshot mode", async () => {
  const storage = createFakeChromeStorage();
  storage.area.data.set(STORAGE_KEYS.settings, { demo: { enabled: true }, sidebar: { bots: true, botsDefault: true } });
  const row = folderRow({ key: "env1:h1", title: "Docs", word: "Fertig", folder: "github.com/acme/ops", project: "Ops", slot: STATUS_HTML.done }).replace('data-sidebar-row="env1:h1"', 'data-sidebar-row="env1:h1" aria-current="page"');
  const dom = createDom("/env1/h1", crumb("Thread-Aktionen für Docs", "Docs") + `<div data-slot="sidebar-inner"><ul>${row}</ul></div>`);
  const doc = dom.window.document;
  const { app } = createApp(dom, storage);
  await app.start();
  await settle();
  const button = doc.querySelector("button[aria-haspopup]");
  const seen = [];
  for (let i = 0; i < 5; i += 1) {
    app.watcher.flush();
    seen.push(button.getAttribute("aria-label"));
  }
  const name = doc.querySelector("h2").getAttribute("data-t3plus-bot-breadcrumb-label");
  assert.ok(name);
  assert.deepEqual(seen, Array(5).fill(`Thread-Aktionen für ${name}`));
});

test("bots read a folder's name only for a row its label tells apart, and keep a Pending folder row's status as the Status view does", () => {
  const folder = "github.com/acme/api";
  const dom = sidebar([
    `<li data-testid="sidebar-project-folder"><button type="button" data-sidebar-row="folder:${folder}"><span class="truncate">API</span></button></li>`,
    folderRow({ key: "env1:f1", title: "Sync", word: "Freigabe", folder, slot: STATUS_HTML.approval }),
    folderRow({ key: "env1:f2", title: "Notes", folder }), // no status: its age
    folderRow({ key: "env1:f3", title: "Ship", word: "Working", folder }),
    cardRow({ key: "env1:f4", title: "Plan", word: "Eingabe", slot: STATUS_HTML.input }),
  ]);
  const asked = [];
  const folderTitle = (key) => {
    asked.push(key);
    return "API";
  };
  let bots = classifyBots(scanOf(dom), DEFAULT_BOT_MARKER, {}, true, folderTitle);
  assert.deepEqual(bots.map((b) => b.status), ["attention", "idle", "working", "attention"]);
  assert.deepEqual(asked, [], "no row needed it");
  // The approval waits to sync: T3 shows its word for Pending in the status's place, no icon.
  const row = dom.window.document.querySelector('[data-sidebar-row="env1:f1"]');
  row.setAttribute("aria-label", "Sync, Ausstehend, API");
  row.querySelector(".tabular-nums").innerHTML = STATUS_HTML.pending;
  const scan = scanOf(dom);
  bots = classifyBots(scan, DEFAULT_BOT_MARKER, {}, true, folderTitle);
  assert.equal(bots[0].status, "attention", "still wants you");
  assert.deepEqual(asked, [scan.threads[0].folderKey], "read for that row alone");
  // What the bots read is what the Status view falls back on: approval, not idle.
  assert.equal(readRowStatus(scan.threads[0], null, "API"), "approval");
});

test("the app keeps a Pending folder row in another language at its status, for its bot and in the Status view, with no feed", async () => {
  const folder = "github.com/acme/api";
  const storage = createFakeChromeStorage();
  storage.area.data.set(STORAGE_KEYS.settings, { sidebar: { bots: true, botsDefault: true } });
  storage.area.data.set(STORAGE_KEYS.sidebarView, { view: "status" });
  const dom = createDom("/env1/zz", `<div data-slot="sidebar-inner"><div data-slot="sidebar-content"><ul>
    <li data-testid="sidebar-project-folder"><button type="button" data-sidebar-row="folder:${folder}"><span class="truncate">API</span></button></li>
    ${folderRow({ key: "env1:f5", title: "Sync", word: "Freigabe", folder, slot: STATUS_HTML.approval })}</ul></div><div data-slot="sidebar-footer"></div></div>`);
  const doc = dom.window.document;
  const { app } = createApp(dom, storage, { viewStore: createViewStore(storage.area, storage.onChanged), threadsFeed: { load: async () => null } });
  await app.start();
  await settle();
  app.watcher.flush();
  const group = () => doc.querySelector('.t3plus-status-view [data-thread="env1:f5"]')?.closest(".t3plus-status-group")?.dataset.group ?? null;
  const bot = () => app.state.bots.find((b) => b.key === "env1:f5")?.status;
  assert.deepEqual([bot(), group()], ["attention", "needs"]);
  const row = doc.querySelector('[data-sidebar-row="env1:f5"]');
  row.setAttribute("aria-label", "Sync, Ausstehend, API");
  row.querySelector(".tabular-nums").innerHTML = STATUS_HTML.pending;
  app.watcher.flush();
  assert.deepEqual([bot(), group()], ["attention", "needs"]);
});

test("on builds up to 2026-11-16 a newer word starts a project's name, as before: those builds never show one", () => {
  const OLD = "0.1.10-nightly.20261116.4800";
  const was = Object.getOwnPropertyDescriptor(globalThis, "__t3plusBoot");
  try {
    for (const version of [OLD, "0.1.15-nightly.20261206.5838", "unknown", null]) {
      globalThis.__t3plusBoot = { t3Version: version };
      const newer = version !== OLD;
      const at = String(version);
      assert.equal(rowStatus("Fix login, Offline, Inc", "Fix login"), newer ? "working" : "idle", at);
      assert.equal(parseRowProject("Fix login, Offline, Inc", "Fix login"), newer ? "Inc" : "Offline, Inc", at);
      assert.equal(rowStatusWord("Ship, Pending, Co", "Ship"), newer ? "Pending" : "", at);
      // The older words as before, on every build.
      assert.equal(rowStatus("Fix login, Working, Offline, Inc", "Fix login"), "working", at);
      // A run in a project named "Pending, Co" ends: idle there, not the run kept as for Pending.
      const thread = { key: `env1:v-${at}`, title: "Ship", ariaLabel: "Ship, Working, Pending, Co" };
      assert.equal(readRowStatus(thread), "working", at);
      assert.equal(readRowStatus({ ...thread, ariaLabel: "Ship, Pending, Co" }), newer ? "working" : "idle", at);
    }
    // No word from the loader: the newer rules.
    delete globalThis.__t3plusBoot;
    assert.equal(rowStatus("Fix login, Offline, Inc", "Fix login"), "working");
  } finally {
    if (was) Object.defineProperty(globalThis, "__t3plusBoot", was);
    else delete globalThis.__t3plusBoot;
  }
});

test("a receding slim row's title is no project name: a settled bot with no status reads idle (OLD and NEW markup)", () => {
  const slim = (key, label, titleClass) => `<li data-thread-item="${key}"><div role="button" tabindex="0" data-sidebar-row="${key}" data-sidebar-parent="shelf:settled" aria-label="${label}" class="flex h-9 items-center gap-2.5 px-2.5">
    <div class="contents"><span class="flex shrink-0 items-center"></span><span class="${titleClass}" dir="auto">Inc</span>
    <span class="relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end"><span class="inline-flex justify-end tabular-nums text-secondary-label"><span class="text-xs">2d</span></span></span></div></div></li>`;
  // OLD SidebarThreadRow.tsx 1051-1068 and NEW 1238-1259: a receding slim title.
  const titles = {
    "env1:x1": "min-w-0 flex-1 text-start text-sm transition-opacity font-normal truncate group-hover/sidebar-row:text-foreground text-secondary-label",
    "env1:x2": "min-w-0 text-start text-sm transition-opacity flex-1 font-normal truncate group-focus-within/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground text-secondary-label",
  };
  for (const [key, titleClass] of Object.entries(titles)) {
    const dom = sidebar([slim(key, "Inc, Working, Acme, Inc", titleClass)]);
    const doc = dom.window.document;
    assert.equal(doc.querySelector("[dir]").matches(T3_SELECTORS.rowItemProject), false, key);
    const read = () => classifyBots(scanOf(dom), DEFAULT_BOT_MARKER, {}, true)[0].status;
    assert.equal(read(), "working", key);
    // The run ends: no status, the project "Acme, Inc" (its name ends with the title).
    doc.querySelector("[data-sidebar-row]").setAttribute("aria-label", "Inc, Acme, Inc");
    assert.equal(read(), "idle", key);
  }
  // A card's project name still matches, on either build.
  const card = scanOf(sidebar([cardRow({ key: "env1:x3", title: "Plan" })])).threads[0];
  assert.equal(card.row.querySelector(T3_SELECTORS.rowItemProject)?.textContent, "acme");
  const old = sidebar([oldCardRow({ key: "env1:x4", title: "Plan" })]).window.document;
  assert.equal(old.querySelector(T3_SELECTORS.rowItemProject)?.textContent, "acme");
});

test("a status read that is not noted changes nothing a later read of the row falls back on", () => {
  const thread = { key: "env1:w1", title: "Plan", ariaLabel: "Plan, Input, acme" };
  assert.equal(readRowStatus(thread), "input");
  assert.equal(readRowStatus({ ...thread, ariaLabel: "Plan, Done, acme" }, null, null, false), "done");
  assert.equal(readRowStatus({ ...thread, ariaLabel: "Plan, Pending, acme" }), "input", "the status it was last read with, noted");
  // Noted, the default: Pending falls back on it.
  assert.equal(readRowStatus({ ...thread, ariaLabel: "Plan, Done, acme" }), "done");
  assert.equal(readRowStatus({ ...thread, ariaLabel: "Plan, Pending, acme" }), "done");
});
