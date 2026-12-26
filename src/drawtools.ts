// ────────────────────────────────────────────────────────────────────────────
// drawtools.ts — drawing layer shared by every ChartPane.
// Shapes are anchored to (timeMs, price) pairs, exactly like TradingView:
// they survive panning, zooming and timeframe changes.
// Persisted per symbol (NOT per timeframe) in localStorage, and mirrored live
// to every open pane showing the same symbol.
// ────────────────────────────────────────────────────────────────────────────

import { palette } from "./theme.js";

export type ToolId =
  | "cross"      // default cursor (no drawing)
  | "dot"
  | "arrow"
  | "trend"
  | "ray"
  | "path"       // multi-point connected path
  | "hline"
  | "hray"       // horizontal ray: starts at the click, extends right
  | "vline"
  | "measure"
  | "rect"
  | "ellipse"
  | "circle"
  | "fib"
  | "fibext"     // 3-point fibonacci extension
  | "channel"    // 3-point parallel channel
  | "pitchfork"  // 3-point Andrews pitchfork
  | "volprofile" // 2-point fixed range volume profile
  | "position"   // 3-point long/short position tool
  | "brush"      // freehand
  | "text"
  | "alert"      // not a shape: click creates a price alert
  | "eraser"
  | "line"       // 2-point straight line (dotted or solid)
  | "magnet"     // snap to grid/price

export interface Anchor { t: number; p: number }

export interface Shape {
  id: string;
  kind: ToolId;
  a: Anchor;      // first anchor
  b?: Anchor;     // second anchor (2-point shapes)
  pts?: Anchor[]; // all anchors for multi-point shapes (brush/channel/pitchfork/fibext/position)
  text?: string;
  color: string;
  width: number;
  /** creation time (ms) — lets undo pick the newest drawing vs price alert */
  createdAt?: number;
  /** lock state — when true, drawing cannot be moved, resized, or deleted */
  locked?: boolean;
  /** volprofile only: number of price rows (higher = thinner bars). */
  rows?: number;
  profileUpColor?: string;
  profileDownColor?: string;
  pocColor?: string;
  vahColor?: string;
  valColor?: string;
  /** extendLeft/right: stretch the line past its anchors */
  extendLeft?: boolean;
  extendRight?: boolean;
  /** line style — solid, dotted, dashed, dashdot */
  lineStyle?: "solid" | "dashed" | "dotted" | "dashdot";
  /** fibonacci properties */
  fibLevels?: number[];
  fibColors?: string[];
  fibWidths?: number[];
  fibLabels?: boolean;
  fibReverse?: boolean;
  /** extend the level lines left of the drawing (TradingView "Extend left") */
  fibExtendLeft?: boolean;
  /** extend the level lines right of the drawing (TradingView "Extend right") */
  fibExtendRight?: boolean;
  /** custom right edge (time ms) set by dragging the fib's width grip */
  fibRightT?: number;
  /** per-level visibility (aligned with fibLevels); true = hidden */
  fibHidden?: boolean[];
  /** per-level background band colors (aligned with fibLevels) */
  fibBgColors?: string[];
  /** colored bands between consecutive levels (off by default) */
  fibBackground?: boolean;
}

export type StrokeStyle = { color: string; width: number };
export const DEFAULT_STYLE: StrokeStyle = { color: "#2962ff", width: 2 };

export const PALETTE = ["#2962ff", "#26a69a", "#f7a600", "#ef5350", "#ffffff", "#ab47bc"];
export const WIDTHS = [1, 2, 3, 4];

/** How many chart clicks a tool needs (single-click tools default to 1). */
export const CLICK_COUNT: Partial<Record<ToolId, number>> = {
  line: 2, arrow: 2, trend: 2, ray: 2, measure: 2, rect: 2, ellipse: 2, circle: 2, fib: 2,
  path: 1,
  hray: 1,
  channel: 3, pitchfork: 3, fibext: 3, position: 3,
  volprofile: 2,
};

/** Tools drawn by press-drag-release instead of clicks. */
export const DRAG_TOOLS: ReadonlySet<ToolId> = new Set<ToolId>(["brush"]);

/** One bucket per symbol — drawings stay visible when the timeframe changes. */
const LEGACY_PREFIX = "mc-draw:";
const LS_PREFIX = "mc-draw:v2:";
const LS_KEY = (sym: string) => `${LS_PREFIX}${sym.toUpperCase()}`;
/** Fired after a write so other panes showing the same symbol can refresh. */
export const SHAPES_EVENT = "multi-chart:shapes-changed";

function parseShapes(raw: string): Shape[] {
  const arr = JSON.parse(raw) as Shape[];
  return Array.isArray(arr)
    ? arr.filter((s): s is Shape => !!s && typeof s.kind === "string" && !!s.a && typeof s.a.t === "number")
    : [];
}

/** One-time upgrade from the old `mc-draw:<SYM>:<TF>` buckets. */
function migrateLegacy(symbol: string): Shape[] | null {
  const prefix = `${LEGACY_PREFIX}${symbol.toUpperCase()}:`;
  const legacy: string[] = [];
  const byId = new Map<string, Shape>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      legacy.push(key);
      for (const s of parseShapes(localStorage.getItem(key) ?? "[]")) byId.set(s.id, s);
    }
    if (legacy.length === 0) return null;
    const merged = [...byId.values()];
    localStorage.setItem(LS_KEY(symbol), JSON.stringify(merged));
    for (const key of legacy) localStorage.removeItem(key);
    return merged;
  } catch { return null; }
}

function notifyShapes(symbol: string): void {
  try {
    window.dispatchEvent(new CustomEvent(SHAPES_EVENT, { detail: { symbol: symbol.toUpperCase() } }));
  } catch { /* no window (SSR/tests) */ }
}

/** Pips per unit for common symbols — adjust as needed */
function getPipSize(symbol: string): number {
  const s = symbol.toUpperCase();
  if (/^[A-Z]{6}=X$/.test(s)) return 0.0001;           // FX majors (EURUSD=X etc.)
  if (s.includes("JPY") && s.includes("=X")) return 0.01; // JPY pairs
  if (s.endsWith("USDT") || s.endsWith("BTC") || s.endsWith("ETH")) return 0.01; // crypto
  if (s.startsWith("^") || s.includes("=F")) return 0.25; // futures/indices
  return 0.01; // stocks default
}

/** Minimum tick size (price increment) for volume profile bucketing */
function getTickSize(symbol: string): number {
  const s = symbol.toUpperCase();
  // FX majors — volume profile typically uses 1-pip buckets (0.0001), not fractional pips
  if (/^[A-Z]{6}=X$/.test(s)) {
    if (s.includes("JPY")) return 0.01; // JPY pairs: 1 pip = 0.01
    return 0.0001; // Other majors: 1 pip = 0.0001
  }
  // Crypto — Binance style tick sizes (price-aware refinement below)
  if (s.endsWith("USDT") || s.endsWith("BTC") || s.endsWith("ETH") || s.endsWith("USDC")) {
    return 0.01; // Base default, refined by getCryptoTickSize()
  }
  // Futures/indices
  if (s.startsWith("^") || s.includes("=F")) return 0.25;
  // Stocks — typically $0.01
  return 0.01;
}

/** Get price-aware tick size for crypto (varies by price level) */
function getCryptoTickSize(price: number): number {
  if (price >= 10000) return 1.0;      // BTC > $10k: $1 ticks
  if (price >= 1000) return 0.1;       // $1k-$10k: $0.10 ticks
  if (price >= 100) return 0.01;       // $100-$1k: $0.01 ticks
  if (price >= 10) return 0.001;       // $10-$100: $0.001 ticks
  if (price >= 1) return 0.0001;       // $1-$10: $0.0001 ticks
  return 0.00001;                      // < $1: $0.00001 ticks
}

/** Estimate bars between two timestamps for a given timeframe */
function getBarsBetween(t1: number, t2: number, timeframe: string): number {
  const ms: Record<string, number> = {
    "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
    "1h": 3_600_000, "4h": 14_400_000, "1D": 86_400_000, "1W": 604_800_000, "1M": 2_592_000_000
  };
  const tfMs = ms[timeframe] ?? 60_000;
  return Math.max(0, Math.round(Math.abs(t2 - t1) / tfMs));
}

export function newShapeId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/** `timeframe` is accepted for compatibility but intentionally ignored. */
export function listShapes(symbol: string, _timeframe?: string): Shape[] {
  try {
    const raw = localStorage.getItem(LS_KEY(symbol));
    if (raw) return parseShapes(raw);
    return migrateLegacy(symbol) ?? [];
  } catch { return []; }
}

export function saveShapes(symbol: string, _timeframe?: string, shapes?: Shape[]): void {
  const list = shapes ?? [];
  try {
    if (list.length === 0) localStorage.removeItem(LS_KEY(symbol));
    else localStorage.setItem(LS_KEY(symbol), JSON.stringify(list));
  } catch { /* quota / sandbox */ }
  notifyShapes(symbol);
}

export function clearShapes(symbol: string, _timeframe?: string): void {
  try { localStorage.removeItem(LS_KEY(symbol)); } catch { /* ignore */ }
  notifyShapes(symbol);
}

// ─── geometry: hit test in pixel space against a render context ────────
export interface DrawCtx {
  ctx: CanvasRenderingContext2D;
  left: number; right: number; top: number; priceH: number; bottom: number;
  lo: number; hi: number;
  slice: { t: number; o: number; h: number; l: number; c: number; v: number }[];
  /** full candle history — lets range tools (volprofile) stay fixed when panning */
  allCandles?: { t: number; o: number; h: number; l: number; c: number; v: number }[];
  timeToX: (t: number) => number;
  priceToY: (p: number) => number;
  timeframe: string;
  symbol: string;
}

const TOL = 7;

function distToSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** Pixel points for a shape's anchors */
function pixelPts(shape: Shape, d: DrawCtx): [number, number][] {
  const src = shape.pts && shape.pts.length > 0 ? shape.pts : [shape.a, ...(shape.b ? [shape.b] : [])];
  return src.map((p) => [d.timeToX(p.t), d.priceToY(p.p)]);
}

export function hitTest(p: { x: number; y: number }, shape: Shape, d: DrawCtx): boolean {
  const pts = pixelPts(shape, d);
  const ax = pts[0]?.[0] ?? 0, ay = pts[0]?.[1] ?? 0;
  switch (shape.kind) {
    case "dot": return Math.hypot(p.x - ax, p.y - ay) <= TOL + 3;
    case "hline": return Math.abs(p.y - ay) <= TOL;
    case "hray": return p.x >= ax - TOL && Math.abs(p.y - ay) <= TOL;
    case "vline": return Math.abs(p.x - ax) <= TOL;
    case "text": return Math.abs(p.x - ax) <= 80 && Math.abs(p.y - ay) <= 16;
    case "line":
    case "trend":
    case "ray": {
      if (pts.length < 2) return false;
      const [x1, y1] = pts[0];
      const [x2, y2] = pts[1];
      const leftOn = shape.extendLeft === true;
      const rightOn = shape.kind === "ray" || shape.extendRight === true;
      const minX = leftOn ? d.left : Math.min(x1, x2);
      const maxX = rightOn ? d.right : Math.max(x1, x2);
      if (p.x < minX - TOL || p.x > maxX + TOL) return false;
      const dx = x2 - x1;
      if (Math.abs(dx) < 0.001) return Math.abs(p.x - x1) <= TOL;
      const slope = (y2 - y1) / dx;
      return Math.abs(p.y - (y1 + slope * (p.x - x1))) <= TOL;
    }
    case "brush":
    case "path": {
      for (let i = 1; i < pts.length; i++) {
        if (distToSeg(p.x, p.y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= TOL) return true;
      }
      for (const point of pts) {
        if (Math.hypot(p.x - point[0], p.y - point[1]) <= TOL + 4) return true;
      }
      return false;
    }
    case "channel": {
      if (pts.length < 3) return false;
      const [a, b, c] = pts;
      const slope = b[0] !== a[0] ? (b[1] - a[1]) / (b[0] - a[0]) : 0;
      const cOff = c[1] - (a[1] + slope * (c[0] - a[0]));
      return (
        Math.abs(p.y - (a[1] + slope * (p.x - a[0]))) <= TOL ||
        Math.abs(p.y - (a[1] + slope * (p.x - a[0]) + cOff)) <= TOL
      );
    }
    case "pitchfork": {
      if (pts.length < 3) return false;
      const lines = pitchforkLines(pts);
      return lines.some(([x1, y1, x2, y2]) => distToSeg(p.x, p.y, x1, y1, x2, y2) <= TOL);
    }
    case "fibext": {
      if (pts.length < 3) return false;
      const levels = fibExtLevels(pts);
      return levels.some(([, y]) => Math.abs(p.y - y) <= TOL);
    }
    case "fib": {
      if (pts.length < 2) return false;
      // levels only exist within the anchor span unless extended left/right
      const x1 = shape.fibExtendLeft === true ? d.left : Math.min(ax, pts[1][0]);
      const customRight = shape.fibRightT !== undefined && Number.isFinite(shape.fibRightT)
        ? d.timeToX(shape.fibRightT)
        : null;
      const x2 = shape.fibExtendRight === true
        ? d.right
        : Math.min(d.right, customRight ?? Math.max(ax, pts[1][0]));
      if (p.x < x1 - TOL || p.x > x2 + TOL) return false;
      const { levels, hidden } = fibConfig(shape);
      const ay = pts[0][1], by = pts[1][1];
      const reverse = shape.fibReverse === true;
      return levels.some((lv, i) => {
        if (hidden[i]) return false;
        const y = reverse ? by + (ay - by) * lv : ay + (by - ay) * lv;
        return Math.abs(p.y - y) <= TOL;
      });
    }
    case "position": {
      if (pts.length < 3) return false;
      const [entry, stop, target] = pts;
      const x1 = Math.min(entry[0], target[0], stop[0]) - 4, x2 = pts.length >= 4 ? pts[3][0] : d.right;
      const inBox = (yA: number, yB: number) => {
        const ys = [yA, yB].sort((m, n) => m - n);
        return p.x >= x1 && p.x <= x2 + TOL && p.y >= ys[0] - TOL && p.y <= ys[1] + TOL;
      };
      return inBox(entry[1], target[1]) || inBox(entry[1], stop[1]);
    }
    case "volprofile": {
      // whole selection box is the hit target so the eraser/picker works
      if (pts.length < 2) return false;
      const x1 = Math.min(pts[0][0], pts[1][0]), x2 = Math.max(pts[0][0], pts[1][0]);
      const y1 = Math.min(pts[0][1], pts[1][1]), y2 = Math.max(pts[0][1], pts[1][1]);
      return p.x >= x1 - TOL && p.x <= x2 + TOL && p.y >= y1 - TOL && p.y <= y2 + TOL;
    }
    case "ellipse": {
      if (pts.length < 2) return false;
      const rx = Math.abs(pts[1][0] - ax) / 2;
      const ry = Math.abs(pts[1][1] - ay) / 2;
      if (rx < 1 || ry < 1) return distToSeg(p.x, p.y, ax, ay, pts[1][0], pts[1][1]) <= TOL;
      const cx = (ax + pts[1][0]) / 2;
      const cy = (ay + pts[1][1]) / 2;
      const nx = (p.x - cx) / rx;
      const ny = (p.y - cy) / ry;
      const normalizedRadius = Math.hypot(nx, ny);
      if (normalizedRadius <= 1) return true;
      const gx = (p.x - cx) / (rx * rx);
      const gy = (p.y - cy) / (ry * ry);
      const gradient = Math.hypot(gx, gy);
      return gradient > 0 && (normalizedRadius * normalizedRadius - 1) / (2 * gradient) <= TOL;
    }
    case "circle": {
      if (pts.length < 2) return false;
      const radius = Math.hypot(pts[1][0] - ax, pts[1][1] - ay);
      return Math.hypot(p.x - ax, p.y - ay) <= radius + TOL;
    }
    default: {
      if (pts.length < 2) return false;
      return distToSeg(p.x, p.y, pts[0][0], pts[0][1], pts[1][0], pts[1][1]) <= TOL;
    }
  }
}

// ─── geometry helpers (pixel space) ──────────────────────────────────
function pitchforkLines(pts: [number, number][]): [number, number, number, number][] {
  const [p0, p1, p2] = pts;
  const mid: [number, number] = [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2];
  const dx = mid[0] - p0[0], dy = mid[1] - p0[1];
  const slope = dx !== 0 ? dy / dx : 0;
  const through = (x: number, y: number): [number, number, number, number] => {
    // line through (x,y) with the median slope, extended beyond the right edge
    const farX = 10000;
    return [x, y, x + farX, y + slope * farX];
  };
  return [through(p0[0], p0[1]), through(p1[0], p1[1]), through(p2[0], p2[1])];
}

/** Fibonacci extension levels: [ratio, priceY] pairs in pixel space */
function fibExtLevels(pts: [number, number][]): [number, number][] {
  const [, b, c] = pts; // a-b = leg, c = base
  const [a] = pts;
  const levels = [0, 0.618, 1, 1.618, 2.618];
  const leg = a[1] - b[1]; // price axis is inverted in pixels
  return levels.map((lv) => [lv, c[1] + leg * lv]);
}

const fmtPct = (v: number): string => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)}%`;
const fmtNum = (n: number): string => `${n >= 0 ? "+" : ""}${Math.round(n * 100) / 100}`;
/** price with decimals that scale to the instrument (0.00001 coins vs 100k BTC) */
const fmtPriceLabel = (v: number): string => {
  if (!Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1000) return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (a >= 10) return v.toFixed(3);
  if (a >= 1) return v.toFixed(4);
  if (a >= 0.01) return v.toFixed(5);
  return v.toFixed(6);
};

/** TradingView's default fib retracement levels and level colors. */
export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.764, 1];
export const FIB_COLORS = ["#787b86", "#f23645", "#ff9800", "#4caf50", "#2962ff", "#9c27b0", "#787b86"];

/** Resolve a shape's fib levels, line/background colors and widths with TV-style defaults. */
export function fibConfig(shape: Shape): {
  levels: number[];
  colors: string[];
  widths: number[];
  hidden: boolean[];
  bgColors: string[];
} {
  const levels = shape.fibLevels && shape.fibLevels.length > 0 ? shape.fibLevels : FIB_LEVELS;
  const colors = levels.map((_, i) => shape.fibColors?.[i] ?? FIB_COLORS[i % FIB_COLORS.length] ?? shape.color);
  const widths = levels.map((_, i) => shape.fibWidths?.[i] ?? 1);
  const hidden = levels.map((_, i) => shape.fibHidden?.[i] === true);
  // TradingView keeps a separate background swatch per level; it starts as the
  // level's own color and can be recolored independently.
  const bgColors = levels.map((_, i) => shape.fibBgColors?.[i] ?? colors[i] ?? shape.color);
  return { levels, colors, widths, hidden, bgColors };
}

/** Ratio label the way TradingView prints it: 0, 0.236, 0.5, 1 … */
export function fmtRatio(v: number): string {
  if (!Number.isFinite(v)) return "—";
  if (Math.abs(v) < 1e-9) return "0";
  return parseFloat(v.toFixed(4)).toString();
}

/** Add alpha to a CSS color so theme panels/grids can tint consistently. */
function alphaColor(css: string, alpha: number): string {
  const short = css.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
  if (short) {
    const [r, g, b] = [short[1], short[2], short[3]].map((c) => parseInt(c + c, 16));
    return `rgba(${r},${g},${b},${alpha})`;
  }
  const hex = css.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    return `rgba(${parseInt(hex[1].slice(0, 2), 16)},${parseInt(hex[1].slice(2, 4), 16)},${parseInt(hex[1].slice(4, 6), 16)},${alpha})`;
  }
  const m = css.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  return m ? `rgba(${m[1]},${m[2]},${m[3]},${alpha})` : css;
}

// ─── renderer ─────────────────────────────────────────────────────────
function lineDash(style: Shape["lineStyle"], fallback: number[] = []): number[] {
  switch (style) {
    case "dashed": return [6, 4];
    case "dotted": return [2, 2];
    case "dashdot": return [8, 4, 2, 4];
    case "solid": return [];
    default: return fallback;
  }
}

export function drawShape(shape: Shape, d: DrawCtx): void {
  const { ctx } = d;
  const pts = pixelPts(shape, d);
  const ax = pts[0]?.[0] ?? 0, ay = pts[0]?.[1] ?? 0;
  const bx = pts[1]?.[0] ?? ax, by = pts[1]?.[1] ?? ay;
  ctx.save();
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.color;
  ctx.lineWidth = shape.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  /** Stretch a 2-point segment to the chart edges when the shape asks for it. */
  const extendSegment = (
    x1: number, y1: number, x2: number, y2: number, left: boolean, right: boolean,
  ): void => {
    const dx = x2 - x1;
    const dir = y2 >= y1 ? 1 : -1;
    const toward = (fromX: number, fromY: number, x: number): void => {
      ctx.beginPath();
      ctx.moveTo(fromX, fromY);
      if (Math.abs(dx) < 0.001) {
        ctx.lineTo(fromX, dir > 0 ? d.bottom + 8 : d.top - 8);
      } else {
        const slope = (y2 - y1) / dx;
        ctx.lineTo(x, fromY + slope * (x - fromX));
      }
      ctx.stroke();
    };
    if (left) toward(x1, y1, d.left - 8);
    if (right) toward(x2, y2, d.right + 8);
  };
  switch (shape.kind) {
    case "dot":
      ctx.beginPath(); ctx.arc(ax, ay, Math.max(3, shape.width + 1.5), 0, Math.PI * 2); ctx.fill();
      break;
    case "hline":
      ctx.setLineDash(lineDash(shape.lineStyle, [6, 4]));
      ctx.beginPath(); ctx.moveTo(d.left, ay); ctx.lineTo(d.right, ay); ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = "10px sans-serif";
      ctx.textAlign = "left"; ctx.textBaseline = "bottom";
      ctx.fillText(fmtPriceLabel(shape.a.p), d.right - 56, ay - 2);
      break;
    case "hray":
      // TradingView's horizontal ray: anchored at the click and running right.
      ctx.setLineDash(lineDash(shape.lineStyle));
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(d.right, ay); ctx.stroke();
      ctx.setLineDash([]);
      // small anchor dot marks where the ray starts
      ctx.beginPath(); ctx.arc(ax, ay, Math.max(2.5, shape.width), 0, Math.PI * 2); ctx.fill();
      ctx.font = "10px sans-serif";
      ctx.textAlign = "left"; ctx.textBaseline = "bottom";
      ctx.fillText(fmtPriceLabel(shape.a.p), d.right - 56, ay - 2);
      break;
    case "vline":
      ctx.setLineDash(lineDash(shape.lineStyle, [6, 4]));
      ctx.beginPath(); ctx.moveTo(ax, d.top); ctx.lineTo(ax, d.bottom); ctx.stroke();
      ctx.setLineDash([]);
      break;
    case "arrow": {
      if (pts.length < 2) break;
      ctx.setLineDash(lineDash(shape.lineStyle));
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      ctx.setLineDash([]);
      const ang = Math.atan2(by - ay, bx - ax);
      const head = 8 + shape.width;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(bx - head * Math.cos(ang - 0.42), by - head * Math.sin(ang - 0.42));
      ctx.lineTo(bx - head * Math.cos(ang + 0.42), by - head * Math.sin(ang + 0.42));
      ctx.closePath(); ctx.fill();
      break;
    }
    case "trend": case "ray": {
      if (pts.length < 2) break;
      ctx.setLineDash(lineDash(shape.lineStyle));
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      // rays always run to the right edge; trend lines honour the properties
      extendSegment(ax, ay, bx, by,
        shape.extendLeft === true,
        shape.kind === "ray" || shape.extendRight === true);
      ctx.setLineDash([]);
      break;
    }
    case "measure": {
      if (pts.length < 2) break;
      ctx.globalAlpha = 0.18;
      ctx.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
      ctx.globalAlpha = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      ctx.setLineDash([]);
      const dp = shape.b ? shape.b.p - shape.a.p : 0;
      const pct = dp / (shape.a.p || 1);
      const bars = d.timeframe && shape.b ? getBarsBetween(shape.a.t, shape.b.t, d.timeframe) : 0;
      const pipSize = d.symbol ? getPipSize(d.symbol) : 0.01;
      const pips = dp / pipSize;
      const label = `${fmtNum(dp)}  (${fmtPct(pct)})  ${pips.toFixed(1)} pips  ${bars} bars`;
      ctx.font = "bold 11px sans-serif";
      const tw = ctx.measureText(label).width + 14;
      const lx = Math.min(Math.max((ax + bx) / 2 - tw / 2, d.left), d.right - tw);
      const ly = Math.min(ay, by) - 22;
      ctx.fillStyle = "rgba(0,0,0,0.72)";
      ctx.fillRect(lx, Math.max(d.top, ly), tw, 16);
      ctx.fillStyle = dp >= 0 ? "#26a69a" : "#ef5350";
      ctx.textAlign = "left"; ctx.textBaseline = "middle";
      ctx.fillText(label, lx + 7, Math.max(d.top, ly) + 8);
      break;
    }
    case "rect": {
      if (pts.length < 2) break;
      ctx.globalAlpha = 0.13;
      ctx.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
      ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.rect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay)); ctx.stroke();
      break;
    }
    case "ellipse": {
      if (pts.length < 2) break;
      const cx = (ax + bx) / 2, cy = (ay + by) / 2;
      const rx = Math.abs(bx - ax) / 2, ry = Math.abs(by - ay) / 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.globalAlpha = 0.13;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.stroke();
      break;
    }
    case "circle": {
      if (pts.length < 2) break;
      const radius = Math.hypot(bx - ax, by - ay);
      ctx.beginPath();
      ctx.arc(ax, ay, radius, 0, Math.PI * 2);
      ctx.globalAlpha = 0.13;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.stroke();
      break;
    }
    case "volprofile": {
      if (pts.length < 2) break;
      const b = shape.b;
      if (!b) break;
      const startTime = Math.min(shape.a.t, b.t);
      const endTime = Math.max(shape.a.t, b.t);
      // User's price anchors (for selection box visual only)
      const userLoP = Math.min(shape.a.p, b.p);
      const userHiP = Math.max(shape.a.p, b.p);

      // Fixed-range profile must use the whole history for that window, not
      // just the bars currently on screen — otherwise panning/zooming changes
      // the histogram and it stops being "fixed".
      const source = d.allCandles && d.allCandles.length ? d.allCandles : d.slice;
      const rangeCandles = source.filter(
        (c) => c.t >= startTime && c.t <= endTime && Number.isFinite(c.v) && c.v > 0,
      );
      if (rangeCandles.length === 0) break;

      // Determine actual price range from candles in the time range (TradingView behavior)
      let candleLo = Infinity, candleHi = -Infinity;
      for (const c of rangeCandles) {
        candleLo = Math.min(candleLo, c.l);
        candleHi = Math.max(candleHi, c.h);
      }
      if (!(candleHi > candleLo)) break;

      // Determine tick size for bucketing — TradingView uses instrument tick size
      // to define bucket boundaries, not a fixed bucket count.
      const symbol = d.symbol ?? "";
      let tickSize = getTickSize(symbol);
      // For crypto, tick size varies by price level — use mid-price of candle range
      if (symbol.endsWith("USDT") || symbol.endsWith("BTC") || symbol.endsWith("ETH") || symbol.endsWith("USDC")) {
        const midPrice = (candleLo + candleHi) / 2;
        tickSize = getCryptoTickSize(midPrice);
      }

      // Align bucket boundaries to tick grid (TradingView behavior)
      const bucketLo = Math.floor(candleLo / tickSize) * tickSize;
      const bucketHi = Math.ceil(candleHi / tickSize) * tickSize;

      // The configured row count is exact; it controls aggregation even when
      // the instrument has fewer native tick buckets in this price range.
      const requestedRows = shape.rows ?? 500;
      const effectiveBucketCount = Number.isFinite(requestedRows)
        ? Math.max(1, Math.min(2000, Math.round(requestedRows)))
        : 500;
      const effectiveBucketSize = (bucketHi - bucketLo) / effectiveBucketCount;

      const volUp = new Array<number>(effectiveBucketCount).fill(0);
      const volDown = new Array<number>(effectiveBucketCount).fill(0);

      // Distribute volume using TradingView's method:
      // Volume is distributed across the candle's H-L range proportionally.
      // TradingView uses a "volume at price" approach where each candle's volume
      // is spread across its High-Low range. The distribution within the range
      // is typically uniform (each price level gets equal share), but weighted
      // by up/down based on close vs open.
      for (const c of rangeCandles) {
        const cLo = c.l;
        const cHi = c.h;
        if (cHi < cLo) continue;

        // Map candle price range to bucket indices (using aligned bucket grid)
        let s = Math.floor((cLo - bucketLo) / effectiveBucketSize);
        let e = Math.floor((cHi - bucketLo) / effectiveBucketSize);
        s = Math.max(0, Math.min(effectiveBucketCount - 1, s));
        e = Math.max(0, Math.min(effectiveBucketCount - 1, e));

        const bucketsSpanned = e - s + 1;
        const share = c.v / bucketsSpanned;
        const side = c.c >= c.o ? volUp : volDown;
        for (let i = s; i <= e; i++) side[i] += share;
      }

      const vols = new Array<number>(effectiveBucketCount);
      let totalVol = 0, maxVol = 0, pocIdx = -1;
      for (let i = 0; i < effectiveBucketCount; i++) {
        vols[i] = volUp[i] + volDown[i];
        totalVol += vols[i];
        if (vols[i] > maxVol) { maxVol = vols[i]; pocIdx = i; }
      }
      if (totalVol <= 0 || pocIdx < 0) break;

      const priceOf = (i: number): number => bucketLo + (i + 0.5) * effectiveBucketSize;
      const pocPrice = priceOf(pocIdx);

      // 70% value area — expand contiguously outward from the POC
      let vaLo = pocIdx, vaHi = pocIdx, vaVol = vols[pocIdx];
      const targetVol = totalVol * 0.7;
      while (vaVol < targetVol && (vaLo > 0 || vaHi < effectiveBucketCount - 1)) {
        const below = vaLo > 0 ? vols[vaLo - 1] : -1;
        const above = vaHi < effectiveBucketCount - 1 ? vols[vaHi + 1] : -1;
        if (above >= below) { vaHi++; vaVol += vols[vaHi]; }
        else { vaLo--; vaVol += vols[vaLo]; }
      }
      const val = bucketLo + vaLo * effectiveBucketSize;
      const vah = bucketLo + (vaHi + 1) * effectiveBucketSize;

      // anchor the histogram to the left edge of the selected time range,
      // bars growing rightward — TradingView's fixed-range placement
      const startX = d.timeToX(startTime);
      const endX = d.timeToX(endTime);
      const x1 = Math.max(d.left, Math.min(startX, endX));
      const x2 = Math.min(d.right, Math.max(startX, endX));
      if (x2 <= x1) break;
      const rangeW = x2 - x1;
      const profileWidth = Math.min(180, Math.max(50, rangeW * 0.6));
      const profileLeft = x1;
      const rawRowPx = Math.abs(d.priceToY(bucketLo) - d.priceToY(bucketLo + effectiveBucketSize));
      const rowPx = Math.min(5, Math.max(1, rawRowPx)); // cap at 5px for visible but thin rows

      // Keep up/down bars distinct, with independent persisted colors.
      const vaAlpha = 1.0;   // value area: fully opaque
      const tailAlpha = 0.35; // tails: dimmed

      // Parse a configured CSS color into RGB for alpha-adjusted gradients.
      function rgbOf(css: string): [number, number, number] {
        const hex = css.match(/^#([0-9a-f]{6})$/i);
        if (hex) {
          return [
            parseInt(hex[1].slice(0, 2), 16),
            parseInt(hex[1].slice(2, 4), 16),
            parseInt(hex[1].slice(4, 6), 16),
          ];
        }
        const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        return m ? [+m[1], +m[2], +m[3]] : [38, 166, 154];
      }
      const colorAt = (css: string, alpha: number): string => {
        const [r, g, b] = rgbOf(css);
        return `rgba(${r},${g},${b},${alpha})`;
      };
      const upColor = shape.profileUpColor ?? palette().volUp;
      const downColor = shape.profileDownColor ?? palette().volDown;
      const pocColor = shape.pocColor ?? "#ffd200";
      const vahColor = shape.vahColor ?? "#ffd200";
      const valColor = shape.valColor ?? "#ffd200";

      for (let i = 0; i < effectiveBucketCount; i++) {
        const rowVol = vols[i];
        if (rowVol <= 0) continue;
        const y = d.priceToY(priceOf(i));
        const rowW = (rowVol / maxVol) * profileWidth;
        if (rowW < 1) continue;
        const upW = (volUp[i] / rowVol) * rowW;
        const downW = rowW - upW;
        const inVa = i >= vaLo && i <= vaHi;
        const a = inVa ? vaAlpha : tailAlpha;
        const h = rowPx; // fractional height for smooth anti-aliased rows

        // Base bar (up volume color) — full row width with gradient fade
        const grad = ctx.createLinearGradient(profileLeft, 0, profileLeft + rowW, 0);
        grad.addColorStop(0, colorAt(upColor, a));
        grad.addColorStop(1, colorAt(upColor, 0));
        ctx.fillStyle = grad;
        ctx.fillRect(profileLeft, y - h / 2, rowW, h);

        // Down volume overlay (right portion of bar)
        if (downW > 0.5) {
          const downGrad = ctx.createLinearGradient(profileLeft + upW, 0, profileLeft + rowW, 0);
          downGrad.addColorStop(0, colorAt(downColor, a));
          downGrad.addColorStop(1, colorAt(downColor, 0));
          ctx.fillStyle = downGrad;
          ctx.fillRect(profileLeft + upW, y - h / 2, downW, h);
        }
      }
      ctx.globalAlpha = 1;

      // selection box edges (user's anchor prices)
      ctx.strokeStyle = "rgba(41, 98, 255, 0.45)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x1, d.priceToY(userHiP)); ctx.lineTo(x2, d.priceToY(userHiP));
      ctx.moveTo(x1, d.priceToY(userLoP)); ctx.lineTo(x2, d.priceToY(userLoP));
      ctx.moveTo(x1, d.priceToY(userHiP)); ctx.lineTo(x1, d.priceToY(userLoP));
      ctx.moveTo(x2, d.priceToY(userHiP)); ctx.lineTo(x2, d.priceToY(userLoP));
      ctx.stroke();
      ctx.setLineDash([]);

      // POC + value-area levels across the range
      ctx.strokeStyle = pocColor;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 5]);
      const pocY = d.priceToY(pocPrice);
      ctx.beginPath(); ctx.moveTo(x1, pocY); ctx.lineTo(x2, pocY); ctx.stroke();
      ctx.setLineDash([]);

      ctx.lineWidth = 1;
      ctx.setLineDash([3, 6]);
      for (const [price, color] of [[vah, vahColor], [val, valColor]] as const) {
        ctx.strokeStyle = color;
        const y = d.priceToY(price);
        ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke();
      }
      ctx.setLineDash([]);

      // labels
      ctx.font = "bold 10px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillStyle = pocColor;
      ctx.fillText(`POC ${fmtPriceLabel(pocPrice)}`, x2 - 4, pocY - 3);
      ctx.fillStyle = vahColor;
      ctx.textBaseline = "middle";
      ctx.fillText(`VAH ${fmtPriceLabel(vah)}`, x2 - 4, d.priceToY(vah) - 7);
      ctx.fillStyle = valColor;
      ctx.fillText(`VAL ${fmtPriceLabel(val)}`, x2 - 4, d.priceToY(val) + 7);

      break;
    }
    case "fib": {
      if (pts.length < 2) break;
      const P = palette();
      const { levels, colors, widths, hidden, bgColors } = fibConfig(shape);
      const showLabels = shape.fibLabels !== false;
      const reverse = shape.fibReverse === true;
      const ax = pts[0][0], ay = pts[0][1];
      const bx = pts[1][0], by = pts[1][1];
      const pA = shape.a.p;
      const pB = shape.b?.p ?? shape.a.p;
      // 0% sits on anchor A (100% on anchor B); Reverse flips the measured swing.
      const priceAt = (lv: number): number => reverse ? pB + (pA - pB) * lv : pA + (pB - pA) * lv;
      const yAt = (lv: number): number => reverse ? by + (ay - by) * lv : ay + (by - ay) * lv;
      // TradingView draws the levels between the two anchors by default, so
      // dragging either anchor sideways adjusts the drawing's width. The width
      // grip can also push/pull the right edge independently of the levels.
      const anchorLeft = Math.min(ax, bx);
      const anchorRight = Math.max(ax, bx);
      const customRight = shape.fibRightT !== undefined && Number.isFinite(shape.fibRightT)
        ? d.timeToX(shape.fibRightT)
        : null;
      const startX = shape.fibExtendLeft === true
        ? d.left + 1
        : Math.max(d.left + 1, anchorLeft);
      const lineRight = shape.fibExtendRight === true
        ? d.right - 1
        : Math.min(d.right - 1, customRight ?? anchorRight);
      if (lineRight <= startX) break;
      const span = lineRight - startX;

      // Optional background: TradingView-style tinted bands between consecutive
      // visible levels, each using that level's own background swatch color.
      if (shape.fibBackground === true) {
        const bands = levels
          .map((lv, i) => ({ y: yAt(lv), color: bgColors[i] ?? shape.color, hidden: hidden[i] }))
          .filter((band) => !band.hidden)
          .sort((m, n) => m.y - n.y);
        for (let i = 0; i + 1 < bands.length; i++) {
          const h = bands[i + 1].y - bands[i].y;
          if (h > 0) {
            ctx.fillStyle = alphaColor(bands[i].color, 0.18);
            ctx.fillRect(startX, bands[i].y, span, h);
          }
        }
      }

      // the swing the tool measures: anchor A → anchor B (TV's "Trend line")
      ctx.strokeStyle = alphaColor(P.axisText, 0.55);
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      ctx.setLineDash([]);

      // Levels line: one style for every level (TV default is solid).
      ctx.font = "11px sans-serif";
      ctx.textBaseline = "bottom";
      ctx.lineJoin = "round";
      const levelDash = lineDash(shape.lineStyle);
      for (let i = 0; i < levels.length; i++) {
        if (hidden[i]) continue;
        const lv = levels[i];
        const y = yAt(lv);
        if (y < d.top - 1 || y > d.bottom + 1) continue;
        const color = colors[i] ?? shape.color;
        ctx.strokeStyle = color;
        ctx.lineWidth = widths[i] ?? 1;
        ctx.setLineDash(levelDash);
        ctx.beginPath(); ctx.moveTo(startX, y); ctx.lineTo(lineRight, y); ctx.stroke();
        ctx.setLineDash([]);
        if (showLabels) {
          const text = `${fmtRatio(lv)} (${fmtPriceLabel(priceAt(lv))})`;
          const tw = ctx.measureText(text).width;
          let lx = startX - 7;
          let align: CanvasTextAlign = "right";
          // if the anchor sits against the left edge, print the label inside
          if (lx - tw < d.left) { lx = startX + 7; align = "left"; }
          ctx.textAlign = align;
          // halo keeps the label readable over candles in every theme
          ctx.lineWidth = 3;
          ctx.strokeStyle = alphaColor(P.panel, 0.85);
          ctx.strokeText(text, lx, y - 3);
          ctx.fillStyle = color;
          ctx.fillText(text, lx, y - 3);
        }
      }
      break;
    }
    case "brush":
    case "path": {
      if (pts.length < 2) break;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.stroke();
      if (shape.kind === "path") {
        for (const [x, y] of pts) {
          ctx.beginPath(); ctx.arc(x, y, Math.max(3, shape.width + 1), 0, Math.PI * 2); ctx.fill();
        }
      }
      break;
    }
    case "channel": {
      if (pts.length < 3) break;
      const [a, b, c] = pts;
      const slope = b[0] !== a[0] ? (b[1] - a[1]) / (b[0] - a[0]) : 0;
      const cOff = c[1] - (a[1] + slope * (c[0] - a[0]));
      const yAt = (x: number, off: number) => a[1] + slope * (x - a[0]) + off;
      ctx.globalAlpha = 0.10;
      ctx.beginPath();
      ctx.moveTo(d.left, yAt(d.left, 0));
      ctx.lineTo(d.right, yAt(d.right, 0));
      ctx.lineTo(d.right, yAt(d.right, cOff));
      ctx.lineTo(d.left, yAt(d.left, cOff));
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.moveTo(d.left, yAt(d.left, 0)); ctx.lineTo(d.right, yAt(d.right, 0));
      ctx.moveTo(d.left, yAt(d.left, cOff)); ctx.lineTo(d.right, yAt(d.right, cOff));
      ctx.stroke();
      break;
    }
    case "pitchfork": {
      if (pts.length < 3) break;
      const lines = pitchforkLines(pts);
      ctx.globalAlpha = 0.55;
      ctx.beginPath();
      ctx.moveTo(lines[1][0], lines[1][1]); ctx.lineTo(lines[1][2], lines[1][3]);
      ctx.moveTo(lines[2][0], lines[2][1]); ctx.lineTo(lines[2][2], lines[2][3]);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.moveTo(lines[0][0], lines[0][1]); ctx.lineTo(lines[0][2], lines[0][3]);
      ctx.stroke();
      break;
    }
    case "fibext": {
      if (pts.length < 3) break;
      const levels = fibExtLevels(pts);
      ctx.font = "9px sans-serif";
      ctx.lineWidth = 1;
      for (const [lv, y] of levels) {
        ctx.globalAlpha = lv === 0 ? 0.9 : 0.55;
        ctx.setLineDash(lv === 0 ? [] : [4, 3]);
        ctx.beginPath(); ctx.moveTo(d.left, y); ctx.lineTo(d.right, y); ctx.stroke();
        ctx.globalAlpha = 1; ctx.setLineDash([]);
        ctx.textAlign = "right"; ctx.textBaseline = "middle";
        ctx.fillText(`${lv.toFixed(3)}`, d.right - 4, y - 6);
      }
      break;
    }
    case "position": {
      if (pts.length < 3) break;
      const [entry, stop, target] = pts;
      const x1 = Math.min(entry[0], target[0], stop[0]);
      // optional 4th anchor sets the box's right edge in time (stretchable like TradingView)
      const x2 = pts.length >= 4 ? pts[3][0] : d.right;
      const entryP = shape.pts?.[0]?.p ?? shape.a.p;
      const stopP = shape.pts?.[1]?.p ?? entryP;
      const targetP = shape.pts?.[2]?.p ?? entryP;
      const isBuy = targetP > entryP || (targetP === entryP && stopP < entryP);
      const risk = Math.abs(entryP - stopP);
      const reward = Math.abs(targetP - entryP);
      const rr = risk > 0 ? reward / risk : null;
      const fxMatch = /^([A-Z]{3})([A-Z]{3})=X$/.exec(d.symbol.toUpperCase());
      const pipSize = fxMatch ? (fxMatch[2] === "JPY" ? 0.01 : 0.0001) : null;
      const deltaDecimals = pipSize
        ? (pipSize === 0.01 ? 3 : 5)
        : Math.abs(entryP) >= 1000 ? 2
          : Math.abs(entryP) >= 10 ? 3
            : Math.abs(entryP) >= 1 ? 4
              : Math.abs(entryP) >= 0.01 ? 5 : 6;
      const formatMove = (price: number): string => {
        const distance = Math.abs(price - entryP);
        const percent = Math.abs(entryP) > 0
          ? `${(distance / Math.abs(entryP) * 100).toFixed(3)}%`
          : "—";
        const pips = pipSize ? ` ${(distance / pipSize).toFixed(1)} pips` : "";
        return `${distance.toFixed(deltaDecimals)} (${percent})${pips}`;
      };
      const yTop = Math.min(entry[1], stop[1], target[1]);
      const yBot = Math.max(entry[1], stop[1], target[1]);
      const buyColor = "#26a69a";
      const sellColor = "#ef5350";
      ctx.save();
      const fillZone = (fromY: number, toY: number, color: string): void => {
        const top = Math.min(fromY, toY);
        const height = Math.abs(toY - fromY);
        if (height <= 0 || x2 <= x1) return;
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.3;
        ctx.fillRect(x1, top, x2 - x1, height);
        ctx.globalAlpha = 1;
      };
      fillZone(entry[1], target[1], buyColor);
      fillZone(entry[1], stop[1], sellColor);
      ctx.strokeStyle = shape.color;
      ctx.lineWidth = 1.5;
      // Draw position box outline
      ctx.beginPath();
      ctx.moveTo(x1, yTop);
      ctx.lineTo(x1, yBot);
      ctx.lineTo(x2, yBot);
      ctx.lineTo(x2, yTop);
      ctx.lineTo(x1, yTop);
      ctx.stroke();
      const pillH = 22;
      const pillRadius = pillH / 2;
      const maxPillW = d.right - d.left - 4;
      ctx.font = "bold 12px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const drawPill = (text: string, color: string, preferredLeft: number, centerY: number, fillAlpha = 0.18): void => {
        const w = Math.min(ctx.measureText(text).width + 18, maxPillW);
        if (w < 28) return;
        const px = Math.max(d.left + 2, Math.min(preferredLeft, d.right - w - 2));
        const py = centerY - pillH / 2;
        ctx.beginPath();
        ctx.moveTo(px + pillRadius, py);
        ctx.arcTo(px + w, py, px + w, py + pillH, pillRadius);
        ctx.arcTo(px + w, py + pillH, px, py + pillH, pillRadius);
        ctx.arcTo(px, py + pillH, px, py, pillRadius);
        ctx.arcTo(px, py, px + w, py, pillRadius);
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.globalAlpha = fillAlpha;
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.fillText(text, px + w / 2, centerY, w - 12);
      };
      const leftPillX = x1 + 6;
      const entryLabel = `${isBuy ? "BUY" : "SELL"} ${fmtPriceLabel(entryP)} | R:R ${rr === null ? "—" : rr.toFixed(2)}`;
      const entryLabelWidth = Math.min(ctx.measureText(entryLabel).width + 18, maxPillW);
      const entryLabelLeft = (Math.min(x1, x2) + Math.max(x1, x2) - entryLabelWidth) / 2;
      drawPill(entryLabel, isBuy ? buyColor : sellColor, entryLabelLeft, entry[1], 1);
      drawPill(`Stop: ${formatMove(stopP)}`, sellColor, leftPillX, stop[1]);
      drawPill(`Target: ${formatMove(targetP)}`, buyColor, leftPillX, target[1]);
      ctx.restore();
      break;
    }
    case "text":
      ctx.font = `${Math.max(11, 10 + shape.width)}px sans-serif`;
      ctx.fillStyle = shape.color;
      ctx.textAlign = "left"; ctx.textBaseline = "middle";
      ctx.fillText(shape.text ?? "", ax + 4, ay);
      break;
    case "line": {
      if (pts.length < 2) break;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      ctx.lineTo(pts[1][0], pts[1][1]);
      ctx.setLineDash(lineDash(shape.lineStyle));
      ctx.strokeStyle = shape.color;
      ctx.lineWidth = shape.width;
      ctx.stroke();
      extendSegment(pts[0][0], pts[0][1], pts[1][0], pts[1][1],
        shape.extendLeft === true, shape.extendRight === true);
      ctx.setLineDash([]);
      break;
    }
  }
  ctx.restore();
}
