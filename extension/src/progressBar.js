import { DITHER_CELL_CSS } from "./backdropRenderer.js";
import { LOOK, lookValue } from "./composer.js";
import { ditherOn } from "./ditherChart.js";
import { layoutSegments } from "./progress.js";

// The progress strip's bar: square cells on the same grid as the glow and the
// usage charts (the Dither size setting's cell, whole device pixels), three cells tall.
// Done work is solid; the leading edge dissolves through the ordered Bayer
// dither; an unknown length is a band with dithered tails that drifts along.
// barCells() is the pure part (tested); createBarPainter() puts it on a canvas.

export const BAR_ROWS = 3;
/** The dithered edge, centered on the value, at most this many cells wide. */
const FADE_MAX = 16;
/** The drifting band (a solid core with dithered tails), at most this many cells wide. */
const BAND_MAX = 64;
/** One pass of the band across its track. */
export const SWEEP_MS = 2400;
/** The band moves in steps, like the bots' sprites. */
export const DRIFT_FPS = 12;
/** The dithered edge's Bayer phase moves one cell this often: the "still alive" signal. */
export const TWINKLE_MS = 480;
/** An unknown length with motion off: a still, even dither at this density. */
const STILL_DENSITY = 0.34;

/** Palette slots in a cell map. */
export const CELL = Object.freeze({ track: 0, fill: 1, dim: 2, danger: 3, staleDim: 4, gap: 255 });

/**
 * Which slot each cell takes: Uint8Array(cols * BAR_ROWS), row by row.
 * @param {{ cols: number, bar: object, still?: boolean, now?: number }} o  bar: progress.js barModel()
 */
export function barCells({ cols, bar, still = false, now = 0 }) {
  // The one-cell gaps between segments stay clear (the page shows through).
  const out = new Uint8Array(Math.max(0, cols) * BAR_ROWS).fill(CELL.gap);
  if (cols < 4) return out;
  const state = bar.state ?? "running";
  const stale = state === "stale";
  const moving = !still && state === "running";
  const sweep = moving ? ((Math.floor((now / 1000) * DRIFT_FPS) / DRIFT_FPS) * 1000 % SWEEP_MS) / SWEEP_MS : 0;
  const twinkle = moving ? Math.floor(now / TWINKLE_MS) : 0;
  const parts = bar.kind === "parts" ? bar.parts : null;
  const segs = bar.kind === "steps" ? layoutSegments(cols, bar.weights) : parts ? layoutSegments(cols, parts.map(() => 1)) : [{ x: 0, w: cols }];
  const set = (x, y, slot) => {
    if (x >= 0 && x < cols) out[y * cols + x] = slot;
  };
  segs.forEach((seg, i) => {
    let mode; // "solid" | "empty" | "edge" | "wave" | "even"
    let slot = CELL.fill;
    let frac = 0;
    if (state === "done") mode = "solid";
    else if (parts) {
      const part = parts[i].state;
      mode = part === "done" || part === "failed" ? "solid" : part === "todo" ? "empty" : stale || still ? "even" : "wave";
      if (part === "failed") slot = CELL.danger;
    } else if (bar.kind === "steps" && i < bar.current) {
      mode = "solid";
      if (state === "failed") slot = CELL.dim;
    } else if (bar.kind === "steps" && i > bar.current) mode = "empty";
    else if (state === "failed") {
      mode = "solid";
      slot = CELL.danger;
    } else if (typeof bar.frac === "number") {
      mode = "edge";
      frac = bar.frac;
    } else mode = stale || still ? "even" : "wave";

    const fade = Math.min(FADE_MAX, Math.max(4, Math.round(seg.w / 4)));
    const band = Math.min(BAND_MAX, Math.max(10, Math.round(seg.w * 0.45)));
    for (let x = 0; x < seg.w; x += 1) {
      for (let y = 0; y < BAR_ROWS; y += 1) {
        let on = false;
        if (mode === "solid") on = true;
        else if (mode === "edge") {
          const head = frac * seg.w;
          const density = frac <= 0 ? 0 : frac >= 1 ? 1 : Math.max(0, Math.min(1, (head + fade / 2 - (x + 0.5)) / fade));
          on = density >= 1 || ditherOn(seg.x + x + twinkle, y + twinkle, density);
        } else if (mode === "wave") {
          // The band enters from the left edge and leaves past the right one.
          const center = -band / 2 + sweep * (seg.w + band);
          const d = Math.abs(x + 0.5 - center) / (band / 2); // 0 at the core, 1 at the tail's end
          on = d < 0.3 || ditherOn(seg.x + x, y, Math.max(0, 1 - (d - 0.3) / 0.7) ** 1.3);
        } else if (mode === "even") on = ditherOn(seg.x + x, y, STILL_DENSITY);
        set(seg.x + x, y, on ? slot : stale && mode !== "empty" ? CELL.staleDim : CELL.track);
      }
    }
  });
  return out;
}

/** Whether a bar changes over time with motion on (so the frame timer must run). */
export function barMoves(bar) {
  if (bar.state !== "running") return false;
  if (bar.kind === "unknown") return "drift";
  if (bar.kind === "parts") return bar.parts.some((p) => p.state === "running") ? "drift" : false;
  if (bar.kind === "steps" && typeof bar.frac !== "number") return "drift";
  return "twinkle";
}

/**
 * A painter on one canvas inside `slot` (the grid cell that sets the bar's
 * width). Sized in whole cells of whole device pixels, so nothing blurs.
 */
export function createBarPainter(doc, slot, canvas) {
  const win = doc.defaultView;
  let colors = null;
  let colorsKey = "";
  let last = null;

  function readColors() {
    const root = doc.documentElement;
    const key = `${root.className}|${root.getAttribute("data-theme") ?? ""}|${root.getAttribute("data-theme-id") ?? ""}|${lookValue(doc, LOOK.progress, "--t3plus-accent")}`;
    if (colors && key === colorsKey) return colors;
    colorsKey = key;
    const read = (value) => {
      canvas.style.color = value;
      return win.getComputedStyle(canvas).color;
    };
    colors = {
      accent: read("var(--t3plus-accent, var(--primary))"),
      accentDim: read("color-mix(in oklab, var(--t3plus-accent, var(--primary)) 45%, transparent)"),
      track: read("color-mix(in srgb, var(--foreground) 10%, transparent)"),
      success: read("var(--success)"),
      danger: read("var(--destructive)"),
      stale: read("color-mix(in srgb, var(--muted-foreground) 62%, transparent)"),
      staleDim: read("color-mix(in srgb, var(--muted-foreground) 34%, transparent)"),
      forced: win.matchMedia?.("(forced-colors: active)").matches === true,
    };
    canvas.style.color = "";
    if (colors.forced) Object.assign(colors, { accent: "Highlight", success: "Highlight", stale: "GrayText", track: "GrayText", staleDim: "GrayText", accentDim: "Highlight", danger: "Highlight" });
    return colors;
  }

  return {
    /** Paints the bar for this moment. Returns false when there is nothing to paint on yet. */
    /** `cell`: the backdrop's dither cell in CSS px (the Dither size setting); the default when not given. */
    paint(bar, { still = false, now = 0, cell = null } = {}) {
      if (!canvas.isConnected || !win) return false;
      const width = slot.clientWidth;
      const dpr = win.devicePixelRatio || 1;
      const cellCss = Number.isFinite(cell) && cell > 0 ? cell : DITHER_CELL_CSS.medium;
      const cellDev = Math.max(2, Math.round(cellCss * dpr)); // whole device px, the backdrop's rule
      const cols = Math.floor((width * dpr) / cellDev);
      if (cols < 4) {
        if (!canvas.style.display) canvas.style.display = "none";
        return false;
      }
      if (canvas.style.display === "none") canvas.style.removeProperty("display");
      const c = readColors();
      const cells = barCells({ cols, bar, still, now });
      // A completed 100% bar has the same cells as the running one but a
      // different color. Include both state and profile in the paint cache.
      if (last && last.colors === c && last.state === bar.state && last.dpr === dpr && last.cellDev === cellDev &&
          last.cells.length === cells.length && cells.every((value, i) => value === last.cells[i])) return true;
      if (canvas.width !== cols) canvas.width = cols;
      if (canvas.height !== BAR_ROWS) canvas.height = BAR_ROWS;
      const cssW = `${(cols * cellDev) / dpr}px`;
      const cssH = `${(BAR_ROWS * cellDev) / dpr}px`;
      if (canvas.style.width !== cssW) canvas.style.width = cssW;
      if (canvas.style.height !== cssH) canvas.style.height = cssH;
      const ctx = canvas.getContext?.("2d");
      if (!ctx) return false;
      last = { colors: c, state: bar.state, dpr, cellDev, cells };
      const fill = bar.state === "stale" ? c.stale : bar.state === "done" ? c.success : c.accent;
      const palette = [c.track, fill, c.accentDim, c.danger, c.staleDim];
      ctx.clearRect(0, 0, cols, BAR_ROWS);
      for (let y = 0; y < BAR_ROWS; y += 1) {
        const offset = y * cols;
        for (let x = 0; x < cols;) {
          const start = x;
          const ink = cells[offset + x++];
          while (x < cols && cells[offset + x] === ink) x += 1;
          if (ink === CELL.gap) continue;
          ctx.fillStyle = palette[ink];
          ctx.fillRect(start, y, x - start, 1);
        }
      }
      return true;
    },
    /** Forget what was painted (a theme change the key cannot see). */
    reset() {
      last = null;
      colors = null;
    },
  };
}
