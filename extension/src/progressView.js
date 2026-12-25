import { PROGRESS_LIMITS, T3PLUS } from "./config.js";
import { botBadge } from "./botArt.js";
import { createBuilder, setText } from "./dom.js";
import { createTooltip } from "./homeTooltip.js";
import { BAR_ROWS, DRIFT_FPS, TWINKLE_MS, barMoves, createBarPainter } from "./progressBar.js";
import {
  barModel,
  endedAnnouncement,
  finishedSubagentTask,
  metaText,
  orderTasks,
  progressValue,
  progressValueText,
  rowState,
  stepText,
  tooltipContent,
} from "./progress.js";

// The progress strip: one glass card hung on T3's composer stack, above the
// composer, with a row per task (progress.js is the model, progressBar.js the
// painter). It owns its DOM, its timers and the composer overlay's padding while
// it shows. Timers run only while something on screen changes and the page is
// visible: a 1 s clock for the elapsed times, and a frame clock for the bar's
// drift (12 fps) or twinkle (every 480 ms). With motion off, only the clock.

const EASE_MS = 260;
const WALK_MS = 300;
const WALK_CELLS = 8;
const GAP_PX = 8; // the strip's distance from the composer (0.5rem)

const BADGE = { running: "working", done: "done", failed: "failed", stale: "waiting" };
const X_ICON = '<svg viewBox="0 0 9 9" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M1.5 1.5l6 6M7.5 1.5l-6 6"/></svg>';

const attr = (el, name, value) => {
  if (value === null || value === false || value === undefined) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else {
    const v = value === true ? "" : String(value);
    if (el.getAttribute(name) !== v) el.setAttribute(name, v);
  }
};

/**
 * @param {{
 *   doc: Document, win?: Window,
 *   onEnded?(key: string, updatedAt: number): void,    a finished task held its 4 s (its file can go)
 *   onDismiss?(key: string, updatedAt: number): void,  the x on a failed or stale task
 *   now?(): number, reducedMotion?(): boolean,
 *   frozen?: boolean,                paint one moment and run no timers (the harness's screenshots)
 * }} o
 */
export function createProgressView({ doc, win = doc.defaultView, onEnded = () => {}, onDismiss = () => {}, now = () => Date.now(), reducedMotion = null, frozen = false, suffix = "" }) {
  const h = createBuilder(doc);
  // suffix: a side chat's strip ("-side-2"), so its ids differ from the open thread's.
  const element = h("div", { id: `${T3PLUS.progressId}${suffix}`, class: "t3plus-prog", role: "group", "aria-label": "Background work", [T3PLUS.ownedAttr]: true });
  // The rows and their "2 more", in one list: compact rows share its columns (a subgrid), so the
  // bars line up whatever each row holds (a close button, a longer count).
  const rowsEl = h("div", { class: "t3plus-prog-list" });
  const live = h("span", { class: "t3plus-sr-only", "aria-live": "polite" });
  const more = h("button", { type: "button", class: "t3plus-prog-more" });
  more.addEventListener("click", () => {
    expanded = !expanded;
    render();
  });
  const tip = createTooltip(doc, `t3plus-prog-tip${suffix}`);
  const rows = new Map(); // key -> row
  const dismissed = new Map(); // key -> updatedAt dismissed at (a newer update shows again)
  const ended = new Map(); // key -> updatedAt of a done task that held and left
  const held = new Map(); // key -> a finished subagent row, held as done
  let tasks = [];
  let failure = null;
  const plain = (kind, s) => s;
  let mask = plain;
  let cell = null; // the backdrop's dither cell in CSS px (the Dither size setting); null: the default
  let expanded = false;
  let mounted = null; // { stack, overlay }
  let basePad = null; // the overlay's own padding-top, before the strip's room
  let wrotePad = null; // the padding-top the strip last wrote
  let savedPad = ""; // and any inline value it had, put back when the strip leaves
  let threadId = null;
  let leaving = null;
  let clockTimer = null;
  let frameTimer = null;
  let frameDue = Infinity;
  let hovered = null;
  let lastPaint = 0;

  const still = () => {
    if (reducedMotion) return reducedMotion();
    try {
      return win?.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    } catch {
      return false;
    }
  };
  const hidden = () => doc.visibilityState === "hidden" || element.hasAttribute("data-muted");
  const onVisibility = () => {
    if (!mounted || !element.isConnected) return;
    if (hidden()) schedule();
    else render();
  };
  doc.addEventListener("visibilitychange", onVisibility);
  // A pane can change width with no feed or DOM change. Static bars (failed,
  // stale, reduced motion) have no frame clock to pick up the new width.
  let resize = null;
  function onResize() {
    if (!mounted || !element.isConnected || hidden() || leaving !== null) return;
    const t = now();
    for (const row of rows.values()) paintRow(row, t);
  }

  // ---------- Rows ----------

  function makeRow(task) {
    const badge = h("span", { class: "t3plus-prog-badge", "aria-hidden": "true" });
    const title = h("span", { class: "t3plus-prog-title" });
    const step = h("span", { class: "t3plus-prog-step" });
    const metaNode = doc.createTextNode("");
    const meta = h("span", { class: "t3plus-prog-meta" }, [metaNode]);
    const canvas = h("canvas", { "aria-hidden": "true" });
    const bar = h("div", { class: "t3plus-prog-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" }, [canvas]);
    const el = h("div", { class: "t3plus-prog-row", "data-key": task.key }, [badge, h("div", { class: "t3plus-prog-text" }, [title, step]), meta, bar]);
    const row = { key: task.key, el, badge, title, step, meta, metaNode, bar, canvas, painter: createBarPainter(doc, bar, canvas), close: null, note: null, task, state: null, doneAt: null, hold: null, walk: null, shownFrac: null, badgeKey: "" };
    el.addEventListener("pointerenter", (e) => showTip(row, e));
    el.addEventListener("pointermove", (e) => showTip(row, e));
    el.addEventListener("pointerleave", () => {
      if (hovered === row) hovered = null;
      tip.hide();
    });
    return row;
  }

  function showTip(row, event) {
    hovered = row;
    hovered.pointerX = event?.clientX ?? null;
    refreshTip();
  }
  function refreshTip() {
    if (!hovered || !hovered.el.isConnected) return;
    const r = hovered.el.getBoundingClientRect();
    tip.show({ x: hovered.pointerX ?? r.left + r.width / 2, top: r.top, bottom: r.bottom }, tooltipContent(hovered.task, now(), mask));
  }

  function setClose(row, on) {
    if (on && !row.close) {
      row.close = h("button", { type: "button", class: "t3plus-prog-close", "aria-label": "Dismiss" });
      row.close.innerHTML = X_ICON;
      const go = () => dismiss(row);
      row.close.addEventListener("click", go);
      row.close.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          go();
        }
      });
      row.meta.after(row.close);
    } else if (!on && row.close) {
      row.close.remove();
      row.close = null;
    }
  }

  function setNote(row, text) {
    if (text && !row.note) {
      row.note = h("div", { class: "t3plus-prog-note" });
      row.bar.after(row.note);
    } else if (!text && row.note) {
      row.note.remove();
      row.note = null;
    }
    if (row.note) setText(row.note, text);
  }

  function dismiss(row) {
    dismissed.set(row.key, row.task.updatedAt);
    if (row.task.source !== "subagents") onDismiss(row.key, row.task.updatedAt);
    else held.delete(row.key);
    if (hovered === row) {
      hovered = null;
      tip.hide();
    }
    render();
  }

  function setBadge(row, state) {
    const status = BADGE[state];
    const art = botBadge(status);
    const moving = art.frames > 1 && !still() && !frozen;
    const key = `${status}|${moving}`;
    if (row.badgeKey === key) return;
    row.badgeKey = key;
    row.badge.style.setProperty("--t3plus-prog-badge", art.url);
    row.badge.style.setProperty("--t3plus-prog-badge-frames", String(art.frames));
    // The working badge ticks through its three dots (1.2 s); with motion off it rests.
    row.badge.style.setProperty("--t3plus-badge-x", art.frames > 1 ? (moving ? "0%" : "100%") : "0%");
    row.ticking = moving ? { frames: art.frames, ms: (art.duration * 1000) / art.frames } : null;
  }

  function tickBadge(row, t) {
    if (!row.ticking) return;
    const index = Math.floor(t / row.ticking.ms) % row.ticking.frames;
    const x = `${((index / (row.ticking.frames - 1)) * 100).toFixed(3)}%`;
    if (row.badge.style.getPropertyValue("--t3plus-badge-x") !== x) row.badge.style.setProperty("--t3plus-badge-x", x);
  }

  /** The bar for this moment: a percent that jumped more than 8 cells walks there in cell steps. */
  function barFor(row, t) {
    const bar = barModel(row.task, t);
    if (typeof bar.frac !== "number" || bar.state !== "running") {
      row.walk = null;
      row.shownFrac = typeof bar.frac === "number" ? bar.frac : null;
      return bar;
    }
    const target = bar.frac;
    const cells = Math.max(1, row.bar.clientWidth / 2);
    const same = row.walkKind === `${bar.kind}|${bar.current ?? ""}`;
    row.walkKind = `${bar.kind}|${bar.current ?? ""}`;
    // Estimates change a little on every frame. Restarting a walk on each
    // change would freeze it at its first cell after a long pause.
    if (!same || row.task.percent === null || row.shownFrac === null || still() || frozen) {
      row.walk = null;
      row.shownFrac = target;
    } else if (row.walk ? row.walk.to !== target : Math.abs(target - row.shownFrac) * cells > WALK_CELLS) {
      row.walk = { from: row.shownFrac, to: target, at: t };
    } else if (!row.walk) row.shownFrac = target;
    if (row.walk) {
      const k = Math.max(0, Math.min(1, (t - row.walk.at) / WALK_MS));
      row.shownFrac = row.walk.from + (row.walk.to - row.walk.from) * k;
      if (k >= 1) row.walk = null;
    }
    return { ...bar, frac: row.shownFrac };
  }

  function paintRow(row, t) {
    tickBadge(row, t);
    row.painter.paint(barFor(row, t), { still: still(), now: t, cell });
  }

  function textRow(row, t) {
    const task = row.task;
    const state = rowState(task);
    attr(row.el, "data-state", state);
    setBadge(row, state);
    const title = mask("title", task.title);
    setText(row.title, title);
    attr(row.bar, "aria-label", title);
    setText(row.step, stepText(task, t, mask));
    const meta = metaText(task, t);
    // The elapsed time changes the text node in place: a characterData change, which
    // t3+'s DOM watcher does not observe, so the clock never triggers a check.
    if (row.metaNode.nodeValue !== meta) row.metaNode.nodeValue = meta;
    setClose(row, state === "failed" || state === "stale");
    setNote(row, state === "failed" && task.message ? mask("note", task.message) : "");
    const value = progressValue(task, t);
    attr(row.bar, "aria-valuenow", value === null ? null : value);
    attr(row.bar, "aria-valuetext", progressValueText(task, t, mask));
  }

  // ---------- The list ----------

  function visibleTasks(t) {
    const list = [];
    const keys = new Set();
    for (const task of tasks) {
      keys.add(task.key);
      if (dismissed.has(task.key) && task.updatedAt <= dismissed.get(task.key)) continue;
      if (ended.has(task.key) && task.updatedAt <= ended.get(task.key)) continue;
      dismissed.delete(task.key);
      ended.delete(task.key);
      list.push(task);
    }
    // A subagent row the feed dropped (all of them finished) holds as done, like a task.
    for (const [key, row] of rows) {
      if (keys.has(key) || row.task.source !== "subagents" || ended.has(key) || dismissed.has(key)) continue;
      if (!held.has(key)) held.set(key, finishedSubagentTask(row.task, t, failure));
    }
    for (const [key, task] of held) {
      if (keys.has(key) || ended.has(key)) held.delete(key);
      else list.push(task);
    }
    // Remember a departing row through the fade. A feed refresh in that
    // window must not recreate an already dismissed subagent result.
    for (const map of [dismissed, ended]) for (const key of map.keys()) if (!keys.has(key) && !held.has(key) && !rows.has(key)) map.delete(key);
    return orderTasks(list);
  }

  function armHold(row, t) {
    if (row.hold !== null || frozen) return;
    if (row.doneAt === null) row.doneAt = t;
    const wait = Math.max(0, PROGRESS_LIMITS.doneHoldMs - (t - row.doneAt));
    row.hold = win.setTimeout(() => {
      row.hold = null;
      leaveRow(row);
    }, wait);
  }

  function leaveRow(row) {
    const finish = () => {
      if (rows.get(row.key) !== row || row.state !== "done") return;
      ended.set(row.key, row.task.updatedAt);
      held.delete(row.key);
      if (row.task.source !== "subagents") onEnded(row.key, row.task.updatedAt);
      render();
    };
    if (still() || rows.size <= 1) {
      finish();
      return;
    }
    attr(row.el, "data-leaving", true);
    row.hold = win.setTimeout(finish, EASE_MS);
  }

  function render() {
    if (!mounted) return;
    const t = now();
    const list = visibleTasks(t);
    if (!list.length) {
      leave();
      return;
    }
    if (leaving !== null) {
      win.clearTimeout(leaving);
      leaving = null;
      attr(element, "data-leaving", null);
    }
    const compact = list.length >= 2;
    const shown = expanded || list.length <= PROGRESS_LIMITS.visibleRows ? list : list.slice(0, PROGRESS_LIMITS.visibleRows);
    if (list.length <= PROGRESS_LIMITS.visibleRows) expanded = false;
    const wanted = new Set(shown.map((task) => task.key));
    for (const [key, row] of rows) {
      if (wanted.has(key)) continue;
      if (row.hold !== null) win.clearTimeout(row.hold);
      if (hovered === row) {
        hovered = null;
        tip.hide();
      }
      row.el.remove();
      rows.delete(key);
    }
    const order = [];
    for (const task of shown) {
      let row = rows.get(task.key);
      if (!row) rows.set(task.key, (row = makeRow(task)));
      const before = row.state;
      const restarted = row.task.updatedAt !== task.updatedAt;
      row.task = task;
      row.state = rowState(task);
      // Spoken once, when a task ends while it is on screen.
      if (before === "running" && (row.state === "done" || row.state === "failed")) live.textContent = endedAnnouncement(task, mask);
      if (row.state !== "done" || restarted) {
        row.doneAt = null;
        if (row.hold !== null) win.clearTimeout(row.hold);
        row.hold = null;
        attr(row.el, "data-leaving", null);
      }
      textRow(row, t);
      order.push(row.el);
    }
    attr(element, "data-compact", compact);
    attr(element, "data-expanded", expanded);
    const rest = list.length - shown.length;
    attr(more, "aria-expanded", String(expanded));
    setText(more, expanded ? "Show fewer" : `${rest} more`);
    const items = [...order, ...(list.length > PROGRESS_LIMITS.visibleRows ? [more] : [])];
    if (items.length !== rowsEl.children.length || items.some((c, i) => rowsEl.children[i] !== c)) rowsEl.replaceChildren(...items);
    if (element.children.length !== 2 || element.firstElementChild !== rowsEl || element.lastElementChild !== live) element.replaceChildren(rowsEl, live);
    mount();
    for (const row of rows.values()) {
      paintRow(row, t);
      if (row.state === "done" && !hidden()) armHold(row, t);
    }
    pad();
    refreshTip();
    schedule();
  }

  // ---------- Place, room and leaving ----------

  function mount() {
    const { stack } = mounted;
    if (element.parentElement === stack) return;
    stack.append(element);
    if (!frozen && typeof win?.ResizeObserver === "function") {
      resize ??= new win.ResizeObserver(onResize);
      resize.observe(element);
    }
    if (still() || frozen) return;
    // Appear: fade in and rise 4px (content.css), from the state set here.
    attr(element, "data-entering", true);
    void element.offsetWidth;
    attr(element, "data-entering", null);
  }

  /** Room for the strip: T3 insets the timeline (and its scroll-to-end button) by the overlay's padding. */
  function pad() {
    const overlay = mounted?.overlay;
    if (!overlay || !element.isConnected) return;
    if (basePad === null) {
      savedPad = overlay.style.getPropertyValue("padding-top");
      basePad = parseFloat(win.getComputedStyle(overlay).paddingTop) || 0;
    }
    const value = `${Math.round(basePad + element.offsetHeight + GAP_PX)}px`;
    if (overlay.style.getPropertyValue("padding-top") !== value) overlay.style.setProperty("padding-top", value);
    wrotePad = value;
  }

  /** Give the overlay its padding back, unless someone else (t3+'s home hero, T3) has set it since. */
  function unpad() {
    const overlay = mounted?.overlay;
    if (overlay && basePad !== null && overlay.style.getPropertyValue("padding-top") === wrotePad) {
      if (savedPad) overlay.style.setProperty("padding-top", savedPad);
      else overlay.style.removeProperty("padding-top");
    }
    basePad = null;
    savedPad = "";
    wrotePad = null;
  }

  function leave() {
    stopTimers();
    if (leaving !== null) return;
    if (!element.parentElement && !rows.size) return;
    hovered = null;
    tip.hide();
    const done = () => {
      leaving = null;
      resize?.disconnect();
      element.remove();
      attr(element, "data-leaving", null);
      unpad();
      for (const row of rows.values()) if (row.hold !== null) win.clearTimeout(row.hold);
      rows.clear();
      rowsEl.replaceChildren();
      element.replaceChildren();
    };
    if (!element.isConnected || still() || frozen) {
      done();
      return;
    }
    attr(element, "data-leaving", true);
    leaving = win.setTimeout(done, EASE_MS);
  }

  // ---------- Timers ----------

  function stopTimers() {
    if (clockTimer !== null) win.clearTimeout(clockTimer);
    if (frameTimer !== null) win.clearTimeout(frameTimer);
    clockTimer = null;
    frameTimer = null;
    frameDue = Infinity;
  }

  function schedule() {
    if (frozen || !element.isConnected) return;
    if (hidden()) {
      stopTimers();
      for (const row of rows.values()) {
        if (row.hold !== null) win.clearTimeout(row.hold);
        // Re-armed in full once the page shows again: a finished task still gets its 4 s.
        row.hold = null;
        row.doneAt = null;
        attr(row.el, "data-leaving", null);
      }
      return;
    }
    const t = now();
    const running = [...rows.values()].some((r) => r.state === "running" || r.task.stale === "quiet");
    if (running && clockTimer === null) clockTimer = win.setTimeout(onClock, 1000 - (t % 1000) + 5);
    let frame = null;
    if (!still()) {
      for (const row of rows.values()) {
        const moves = barMoves(barModel(row.task, t));
        const wants = [row.walk ? 30 : null, moves === "drift" ? 1000 / DRIFT_FPS : moves === "twinkle" ? TWINKLE_MS : null, row.ticking ? row.ticking.ms : null].filter((v) => v !== null);
        if (wants.length) frame = Math.min(frame ?? Infinity, ...wants);
      }
    }
    // A walk needs to preempt a slower drift/twinkle timer. Otherwise its
    // first frame may arrive after the whole transition has elapsed.
    const due = frame === null ? Infinity : t + Math.max(16, frame - ((t - lastPaint) % frame));
    if (due < frameDue || frame === null) {
      if (frameTimer !== null) win.clearTimeout(frameTimer);
      frameDue = due;
      frameTimer = frame === null ? null : win.setTimeout(onFrame, due - t);
    }
  }

  function onClock() {
    clockTimer = null;
    if (!element.isConnected) return;
    const t = now();
    for (const row of rows.values()) {
      textRow(row, t);
      if (still() && row.task.steps) paintRow(row, t);
    }
    pad();
    refreshTip();
    schedule();
  }

  function onFrame() {
    frameTimer = null;
    frameDue = Infinity;
    if (!element.isConnected) return;
    const t = now();
    lastPaint = t;
    for (const row of rows.values()) if (row.state === "running" || row.ticking) paintRow(row, t);
    schedule();
  }

  return {
    element,
    tooltip: tip,
    /**
     * Brings the strip in step: mounted on `stack` (T3's composer stack) with the
     * room taken from `overlay`, showing `tasks` (already the open thread's).
     * Without a stack (no thread, the new-thread page, turned off) it leaves.
     * @param {{ stack: Element | null, overlay?: Element | null, threadId?: string | null, tasks: object[], solid?: boolean, muted?: boolean, mask?: Function, cell?: number | null }} o
     *   cell: the backdrop's dither cell in CSS px (the Dither size setting), as the usage charts get it.
     */
    sync({ stack, overlay = null, threadId: thread = null, tasks: next = [], subagentFailure = null, solid = false, muted = false, mask: nextMask = null, cell: nextCell = null }) {
      failure = subagentFailure;
      if (mask !== (nextMask ?? plain)) {
        live.textContent = "";
        tip.remove();
      }
      mask = nextMask ?? plain;
      cell = Number.isFinite(nextCell) && nextCell > 0 ? nextCell : null;
      tasks = next;
      if (thread !== threadId) {
        // Another thread: its own rows from scratch (a held subagent row stays with its thread).
        threadId = thread;
        for (const row of rows.values()) if (row.hold !== null) win.clearTimeout(row.hold);
        rows.clear();
        held.clear();
        live.textContent = "";
        rowsEl.replaceChildren();
        expanded = false;
        hovered = null;
        tip.remove();
      }
      if (!stack) {
        if (mounted) {
          leave();
          unpad();
          mounted = null;
        }
        return;
      }
      if (mounted && (mounted.stack !== stack || mounted.overlay !== overlay)) {
        // T3 rendered a new composer (another thread): move over at once.
        stopTimers();
        unpad();
        element.remove();
      }
      mounted = { stack, overlay };
      attr(element, "data-solid", solid);
      // T3's dictation pill owns that spot while it is up.
      attr(element, "data-muted", muted);
      attr(element, "inert", muted);
      if (muted) {
        hovered = null;
        tip.hide();
      }
      render();
    },
    /** Paint and recount right now (tests, the harness). */
    refresh() {
      render();
    },
    /** The strip's height with its gap, or 0 when it is not shown. */
    height: () => (element.isConnected ? element.offsetHeight + GAP_PX : 0),
    destroy() {
      doc.removeEventListener("visibilitychange", onVisibility);
      resize?.disconnect();
      stopTimers();
      if (leaving !== null) win.clearTimeout(leaving);
      leaving = null;
      for (const row of rows.values()) if (row.hold !== null) win.clearTimeout(row.hold);
      rows.clear();
      held.clear();
      element.remove();
      rowsEl.replaceChildren();
      element.replaceChildren();
      unpad();
      mounted = null;
      tip.remove();
    },
  };
}
