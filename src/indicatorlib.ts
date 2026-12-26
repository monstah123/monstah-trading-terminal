// ────────────────────────────────────────────────────────────────────
// Indicator library — 51 TradingView-style replicas.
//   overlays   draw on the price chart
//   oscillators draw in their own strips below the price chart
// All calculations are dependency-free and run on the candle array.
// ────────────────────────────────────────────────────────────────────
import type { Candle } from "./types.js";

export type Series = (number | null)[];

export interface IndPlot {
  key: string;
  label: string;
  color: string;
  width?: number;
  dashed?: boolean;
  values: Series;
}

export interface IndBand {
  upper: Series;
  lower: Series;
  color: string;
}

export interface IndHistogram {
  values: Series;
  colorUp?: string;
  colorDown?: string;
  /** optional per-bar colors (volume) */
  colors?: (string | null)[];
}

export interface IndLevel {
  value: number;
  color?: string;
  dashed?: boolean;
}

/** A rectangular zone (FVG, order block…) spanning time and a price range. */
export interface IndZone {
  /** zone start time (ms) — usually the first candle of the pattern */
  fromT: number;
  /** zone end time (ms); Infinity = extend to the right edge of the chart */
  toT: number;
  top: number;
  bottom: number;
  color: string;
  /** box background (defaults to color) */
  fill?: string;
  border?: string;
  dashed?: boolean;
  /** fill opacity, default 0.16 */
  alpha?: number;
  /** +1 bullish, -1 bearish */
  dir?: 1 | -1;
  /** what created the zone (drives alerts / labels) */
  kind?: "fvg" | "ifvg" | "ob" | "ds" | "session" | "breakout" | "bg";
  /** true once price has mitigated the zone */
  filled?: boolean;
  /** label for the zone (e.g. "FVG", "ORDER BLOCK") */
  label?: string;
  /** stable id used to link a zone to a panel-managed event */
  eventId?: string;
}

/** A discrete indicator event (for example, a session breakout). */
export interface IndEvent {
  /** stable id, stable across recomputes */
  id: string;
  /** event timestamp (ms) */
  time: number;
  label: string;
  /** price level that was broken */
  level: number;
  /** price reached when the level was broken */
  breakoutPrice: number;
  /** +1 high breakout, -1 low breakout */
  dir: 1 | -1;
  /** session whose level was broken */
  sourceSession: string;
  /** session that broke the level */
  breakingSession: string;
}

/** Extra inputs a compute() may use besides the pane's own candles. */
export interface IndCtx {
  symbol?: string;
  timeframe?: string;
  /** Higher-timeframe candles for MTF overlays; null while loading. */
  htf?: (tf: string) => readonly Candle[] | null;
}

export interface IndicatorOutput {
  /** dynamic label reflecting the current parameter values */
  label?: string;
  plots: IndPlot[];
  bands?: IndBand[];
  hist?: IndHistogram;
  levels?: IndLevel[];
  /** price/time boxes drawn behind the candles (FVG, order blocks, …) */
  zones?: IndZone[];
  /** discrete events shown in event panels and eligible for alerts */
  events?: IndEvent[];
  /** fixed vertical range for oscillators (e.g. RSI 0..100) */
  range?: [number, number];
  /** draw a zero line when the scale straddles zero */
  zero?: boolean;
  /** Volume Profile data (up/down histogram with value area, like TradingView) */
  profile?: {
    rows: { price: number; up: number; down: number; total: number; inVa: boolean }[];
    hi: number;
    lo: number;
    step: number;
    maxVol: number;
    poc: number;
    vah: number;
    val: number;
    vaPercent: number;
    width: number;
    placeRight: boolean;
    upColor: string;
    downColor: string;
    vaUpColor: string;
    vaDownColor: string;
    boxColor: string;
    lineColor: string;
    pocColor: string;
    pocWidth: number;
    valueColor: string;
    showVa: boolean;
    showPoc: boolean;
    showValues: boolean;
  };
}

export type IndicatorKind = "overlay" | "oscillator";

/** A single editable parameter shown in the indicator settings panel. */
export type IndParamValue = number | string | boolean;
export type IndParams = Record<string, IndParamValue>;

export interface IndParamOption { value: string; label: string }

export interface IndParamDef {
  key: string;
  label: string;
  type: "number" | "color" | "boolean" | "select";
  default: IndParamValue;
  min?: number;
  max?: number;
  step?: number;
  /** choices for type "select" */
  options?: IndParamOption[];
  /** the selected value is a timeframe the pane must preload (MTF overlays) */
  htf?: boolean;
}

export interface IndicatorDef {
  id: string;
  name: string;
  short: string;
  category: string;
  kind: IndicatorKind;
  params: IndParamDef[];
  compute(candles: readonly Candle[], p: IndParams, ctx?: IndCtx): IndicatorOutput;
}

// ─── palette ─────────────────────────────────────────────────────────
const C = {
  blue: "#2962ff",
  orange: "#ff9800",
  purple: "#9c27b0",
  teal: "#26a69a",
  red: "#ef5350",
  yellow: "#ffeb3b",
  lime: "#4caf50",
  cyan: "#00bcd4",
  pink: "#e91e63",
  gray: "#787b86",
  white: "#d1d4dc",
};

// ── parameter helpers ────────────────────────────────────────────────
/** Build a numeric parameter definition. */
function numParam(key: string, label: string, value: number, min: number, max: number, step = 1): IndParamDef {
  return { key, label, type: "number", default: value, min, max, step };
}
/** Build a color parameter definition. */
function colorParam(key: string, label: string, value: string): IndParamDef {
  return { key, label, type: "color", default: value };
}
/** Build a boolean parameter definition. */
function boolParam(key: string, label: string, value: boolean): IndParamDef {
  return { key, label, type: "boolean", default: value };
}
/** Read a numeric parameter with a safe fallback. */
function pvNum(p: IndParams, key: string, fallback: number): number {
  const v = Number(p[key]);
  return Number.isFinite(v) ? v : fallback;
}
/** Read a string/color parameter with a safe fallback. */
function pvStr(p: IndParams, key: string, fallback: string): string {
  const v = p[key];
  return typeof v === "string" ? v : fallback;
}
/** Read a boolean parameter with a safe fallback. */
function pvBool(p: IndParams, key: string, fallback: boolean): boolean {
  const v = p[key];
  return typeof v === "boolean" ? v : fallback;
}
/** Build a select parameter (dropdown in the settings panel). */
function selectParam(
  key: string,
  label: string,
  value: string,
  options: IndParamOption[],
  htf = false,
): IndParamDef {
  return { key, label, type: "select", default: value, options, htf };
}

/** Timeframes offered by MTF (higher-timeframe overlay) params. */
export const TIMEFRAME_OPTIONS: IndParamOption[] = [
  { value: "off", label: "Chart timeframe" },
  { value: "5m", label: "5 minutes" },
  { value: "15m", label: "15 minutes" },
  { value: "1h", label: "1 hour" },
  { value: "4h", label: "4 hours" },
  { value: "1D", label: "1 day" },
];

/** Merge saved overrides onto an indicator's declared defaults. */
export function defaultParams(def: IndicatorDef): IndParams {
  const out: IndParams = {};
  for (const param of def.params) out[param.key] = param.default;
  return out;
}

// ─── helpers ─────────────────────────────────────────────────────────
function closesOf(candles: readonly Candle[]): number[] {
  return candles.map((c) => c.c);
}

function ema(input: readonly number[], period: number): Series {
  const out: Series = new Array<number | null>(input.length).fill(null);
  if (input.length === 0 || period <= 0) return out;
  const k = 2 / (period + 1);
  let prev = input[0];
  for (let i = 0; i < input.length; i++) {
    prev = i === 0 ? input[0] : input[i] * k + prev * (1 - k);
    out[i] = i >= period - 1 ? prev : null;
  }
  return out;
}

function sma(input: readonly number[], period: number): Series {
  const out: Series = new Array<number | null>(input.length).fill(null);
  if (period <= 0 || input.length < period) return out;
  let sum = 0;
  for (let i = 0; i < input.length; i++) {
    sum += input[i];
    if (i >= period) sum -= input[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** Wilder smoothing (RMA) — seeds with the SMA of the first `period` values. */
function rma(input: readonly number[], period: number): Series {
  const out: Series = new Array<number | null>(input.length).fill(null);
  if (period <= 0 || input.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += input[i];
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < input.length; i++) {
    prev = (prev * (period - 1) + input[i]) / period;
    out[i] = prev;
  }
  return out;
}

function wma(input: readonly number[], period: number): Series {
  const out: Series = new Array<number | null>(input.length).fill(null);
  if (period <= 0 || input.length < period) return out;
  const denom = (period * (period + 1)) / 2;
  for (let i = period - 1; i < input.length; i++) {
    let sum = 0;
    for (let j = 0; j < period; j++) sum += input[i - period + 1 + j] * (j + 1);
    out[i] = sum / denom;
  }
  return out;
}

function stdev(input: readonly number[], period: number): Series {
  const out: Series = new Array<number | null>(input.length).fill(null);
  if (period <= 0 || input.length < period) return out;
  for (let i = period - 1; i < input.length; i++) {
    let mean = 0;
    for (let j = i - period + 1; j <= i; j++) mean += input[j];
    mean /= period;
    let acc = 0;
    for (let j = i - period + 1; j <= i; j++) { const d = input[j] - mean; acc += d * d; }
    out[i] = Math.sqrt(acc / period);
  }
  return out;
}

function highest(input: readonly number[], period: number): Series {
  const out: Series = new Array<number | null>(input.length).fill(null);
  if (period <= 0) return out;
  for (let i = period - 1; i < input.length; i++) {
    let m = -Infinity;
    for (let j = i - period + 1; j <= i; j++) if (input[j] > m) m = input[j];
    out[i] = m;
  }
  return out;
}

function lowest(input: readonly number[], period: number): Series {
  const out: Series = new Array<number | null>(input.length).fill(null);
  if (period <= 0) return out;
  for (let i = period - 1; i < input.length; i++) {
    let m = Infinity;
    for (let j = i - period + 1; j <= i; j++) if (input[j] < m) m = input[j];
    out[i] = m;
  }
  return out;
}

function trueRange(candles: readonly Candle[]): number[] {
  return candles.map((c, i) => {
    if (i === 0) return c.h - c.l;
    const pc = candles[i - 1].c;
    return Math.max(c.h - c.l, Math.abs(c.h - pc), Math.abs(c.l - pc));
  });
}

function atr(candles: readonly Candle[], period: number): Series {
  return rma(trueRange(candles), period);
}

function hma(input: readonly number[], period: number): Series {
  const half = wma(input, Math.max(1, Math.floor(period / 2)));
  const full = wma(input, period);
  const diff: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < input.length; i++) {
    if (half[i] !== null && full[i] !== null) {
      diff.push(2 * (half[i] as number) - (full[i] as number));
      idx.push(i);
    }
  }
  const smoothed = wma(diff, Math.max(1, Math.round(Math.sqrt(period))));
  const out: Series = new Array<number | null>(input.length).fill(null);
  for (let j = 0; j < smoothed.length; j++) if (smoothed[j] !== null) out[idx[j]] = smoothed[j];
  return out;
}

function dema(input: readonly number[], period: number): Series {
  const e1 = ema(input, period);
  const packed: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < input.length; i++) if (e1[i] !== null) { packed.push(e1[i] as number); idx.push(i); }
  const e2 = ema(packed, period);
  const out: Series = new Array<number | null>(input.length).fill(null);
  for (let j = 0; j < e2.length; j++) if (e2[j] !== null) out[idx[j]] = 2 * (e1[idx[j]] as number) - (e2[j] as number);
  return out;
}

function tema(input: readonly number[], period: number): Series {
  const e1 = ema(input, period);
  const p1: number[] = [], i1: number[] = [];
  for (let i = 0; i < input.length; i++) if (e1[i] !== null) { p1.push(e1[i] as number); i1.push(i); }
  const e2 = ema(p1, period);
  const p2: number[] = [], i2: number[] = [];
  for (let j = 0; j < e2.length; j++) if (e2[j] !== null) { p2.push(e2[j] as number); i2.push(i1[j]); }
  const e3 = ema(p2, period);
  const out: Series = new Array<number | null>(input.length).fill(null);
  for (let k = 0; k < e3.length; k++) {
    if (e3[k] === null) continue;
    const i = i2[k];
    out[i] = 3 * (e1[i] as number) - 3 * (e2[k] as number) + (e3[k] as number);
  }
  return out;
}

function roc(input: readonly number[], period: number): Series {
  const out: Series = new Array<number | null>(input.length).fill(null);
  for (let i = period; i < input.length; i++) {
    if (input[i - period] !== 0) out[i] = ((input[i] - input[i - period]) / input[i - period]) * 100;
  }
  return out;
}

/** Stochastic of an arbitrary series (nulls skipped inside the window). */
function stochSeries(values: Series, period: number): Series {
  const out: Series = new Array<number | null>(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    let hi = -Infinity, lo = Infinity, ok = true;
    for (let j = i - period + 1; j <= i; j++) {
      const v = values[j];
      if (v === null) { ok = false; break; }
      if (v > hi) hi = v;
      if (v < lo) lo = v;
    }
    const cur = values[i];
    if (ok && cur !== null && hi !== lo) out[i] = ((cur - lo) / (hi - lo)) * 100;
  }
  return out;
}

function shiftSeries(values: Series, shift: number): Series {
  const out: Series = new Array<number | null>(values.length).fill(null);
  for (let i = 0; i < values.length; i++) {
    const j = i + shift;
    if (j >= 0 && j < values.length) out[j] = values[i];
  }
  return out;
}

// ═════════════════════════════════════════════════════════════════════
// OVERLAYS
// ═════════════════════════════════════════════════════════════════════

const OVERLAYS: IndicatorDef[] = [
  {
    id: "sma", name: "Simple Moving Average", short: "SMA 20", category: "Moving Averages", kind: "overlay",
    params: [numParam("period", "Length", 20, 2, 400), colorParam("color", "Color", C.blue)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), color = pvStr(p, "color", C.blue);
      const label = "SMA " + period;
      return { plots: [{ key: "sma", label, color, values: sma(closesOf(c), period) }], label };
    },
  },
  {
    id: "ema", name: "Exponential Moving Average", short: "EMA 20", category: "Moving Averages", kind: "overlay",
    params: [numParam("period", "Length", 20, 2, 400), colorParam("color", "Color", C.orange)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), color = pvStr(p, "color", C.orange);
      const label = "EMA " + period;
      return { plots: [{ key: "ema", label, color, values: ema(closesOf(c), period) }], label };
    },
  },
  {
    id: "wma", name: "Weighted Moving Average", short: "WMA 20", category: "Moving Averages", kind: "overlay",
    params: [numParam("period", "Length", 20, 2, 400), colorParam("color", "Color", C.purple)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), color = pvStr(p, "color", C.purple);
      const label = "WMA " + period;
      return { plots: [{ key: "wma", label, color, values: wma(closesOf(c), period) }], label };
    },
  },
  {
    id: "hma", name: "Hull Moving Average", short: "HMA 20", category: "Moving Averages", kind: "overlay",
    params: [numParam("period", "Length", 20, 2, 400), colorParam("color", "Color", C.teal)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), color = pvStr(p, "color", C.teal);
      const label = "HMA " + period;
      return { plots: [{ key: "hma", label, color, values: hma(closesOf(c), period) }], label };
    },
  },
  {
    id: "dema", name: "Double EMA", short: "DEMA 20", category: "Moving Averages", kind: "overlay",
    params: [numParam("period", "Length", 20, 2, 400), colorParam("color", "Color", C.red)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), color = pvStr(p, "color", C.red);
      const label = "DEMA " + period;
      return { plots: [{ key: "dema", label, color, values: dema(closesOf(c), period) }], label };
    },
  },
  {
    id: "tema", name: "Triple EMA", short: "TEMA 20", category: "Moving Averages", kind: "overlay",
    params: [numParam("period", "Length", 20, 2, 400), colorParam("color", "Color", C.yellow)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), color = pvStr(p, "color", C.yellow);
      const label = "TEMA " + period;
      return { plots: [{ key: "tema", label, color, values: tema(closesOf(c), period) }], label };
    },
  },
  {
    id: "vwma", name: "Volume Weighted Moving Average", short: "VWMA 20", category: "Moving Averages", kind: "overlay",
    params: [numParam("period", "Length", 20, 2, 400), colorParam("color", "Color", C.lime)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), color = pvStr(p, "color", C.lime);
      const out: Series = new Array<number | null>(c.length).fill(null);
      let pv = 0, vol = 0;
      for (let i = 0; i < c.length; i++) {
        pv += c[i].c * c[i].v; vol += c[i].v;
        if (i >= period) { pv -= c[i - period].c * c[i - period].v; vol -= c[i - period].v; }
        if (i >= period - 1) out[i] = vol > 0 ? pv / vol : c[i].c;
      }
      const label = "VWMA " + period;
      return { plots: [{ key: "vwma", label, color, values: out }], label };
    },
  },
  {
    id: "vwap", name: "Volume Weighted Average Price", short: "VWAP", category: "Moving Averages", kind: "overlay",
    params: [colorParam("color", "Color", C.cyan), boolParam("anchor", "Reset each session", true)],
    compute: (c, p) => {
      const color = pvStr(p, "color", C.cyan), anchor = pvBool(p, "anchor", true);
      const out: Series = new Array<number | null>(c.length).fill(null);
      // session-anchored on intraday feeds (UTC day), cumulative on daily+ bars
      const intraday = c.length > 1 && c[1].t - c[0].t < 86_400_000;
      let pv = 0, vol = 0, day = -1;
      for (let i = 0; i < c.length; i++) {
        const d = new Date(c[i].t).getUTCDate();
        if (anchor && intraday && d !== day) { pv = 0; vol = 0; day = d; }
        const tp = (c[i].h + c[i].l + c[i].c) / 3;
        pv += tp * c[i].v; vol += c[i].v;
        out[i] = vol > 0 ? pv / vol : c[i].c;
      }
      return { plots: [{ key: "vwap", label: "VWAP", color, values: out }], label: "VWAP" };
    },
  },
  {
    id: "supertrend", name: "Supertrend", short: "Supertrend 10,3", category: "Trend", kind: "overlay",
    params: [
      numParam("period", "ATR Length", 10, 2, 200),
      numParam("mult", "Multiplier", 3, 0.1, 20, 0.1),
      colorParam("upColor", "Up Color", C.teal),
      colorParam("downColor", "Down Color", C.red),
      numParam("width", "Line Width", 1.8, 0.5, 5, 0.1),
    ],
    compute: (c, p) => {
      const n = c.length;
      const period = pvNum(p, "period", 10), mult = pvNum(p, "mult", 3);
      const upColor = pvStr(p, "upColor", C.teal), downColor = pvStr(p, "downColor", C.red);
      const width = pvNum(p, "width", 1.8);
      const a = atr(c, period);
      const up: Series = new Array<number | null>(n).fill(null);
      const down: Series = new Array<number | null>(n).fill(null);
      let prevUpper = Infinity, prevLower = -Infinity, prevDir = 1;
      for (let i = 0; i < n; i++) {
        const av = a[i];
        if (av === null) continue;
        const mid = (c[i].h + c[i].l) / 2;
        let upper = mid + mult * av;
        let lower = mid - mult * av;
        if (i > 0) {
          const pc = c[i - 1].c;
          upper = upper < prevUpper || pc > prevUpper ? upper : prevUpper;
          lower = lower > prevLower || pc < prevLower ? lower : prevLower;
        }
        let dir = prevDir;
        if (prevDir === 1 && c[i].c < lower) dir = -1;
        else if (prevDir === -1 && c[i].c > upper) dir = 1;
        const st = dir === 1 ? lower : upper;
        if (dir === 1) up[i] = st; else down[i] = st;
        prevUpper = upper; prevLower = lower; prevDir = dir;
      }
      return {
        plots: [
          { key: "stUp", label: "Supertrend Up", color: upColor, values: up, width },
          { key: "stDown", label: "Supertrend Down", color: downColor, values: down, width },
        ],
        label: "Supertrend " + period + "," + mult,
      };
    },
  },
  {
    id: "psar", name: "Parabolic SAR", short: "PSAR", category: "Trend", kind: "overlay",
    params: [
      numParam("afStart", "Start", 0.02, 0.001, 0.5, 0.001),
      numParam("afStep", "Increment", 0.02, 0.001, 0.5, 0.001),
      numParam("afMax", "Maximum", 0.2, 0.01, 1, 0.01),
      colorParam("color", "Color", C.yellow),
      numParam("width", "Line Width", 1.4, 0.5, 5, 0.1),
    ],
    compute: (c, p) => {
      const afStart = pvNum(p, "afStart", 0.02), afStep = pvNum(p, "afStep", 0.02);
      const afMax = pvNum(p, "afMax", 0.2), color = pvStr(p, "color", C.yellow);
      const width = pvNum(p, "width", 1.4);
      const out: Series = new Array<number | null>(c.length).fill(null);
      if (c.length < 2) return { plots: [{ key: "psar", label: "PSAR", color: C.yellow, values: out }] };
      let up = c[1].c >= c[0].c;
      let af = afStart;
      let ep = up ? c[1].h : c[1].l;
      let sar = up ? c[0].l : c[0].h;
      out[1] = sar;
      for (let i = 2; i < c.length; i++) {
        sar = sar + af * (ep - sar);
        if (up) {
          if (c[i].l < sar) { up = false; sar = ep; ep = c[i].l; af = afStart; }
          else if (c[i].h > ep) { ep = c[i].h; af = Math.min(afMax, af + afStep); }
        } else {
          if (c[i].h > sar) { up = true; sar = ep; ep = c[i].h; af = afStart; }
          else if (c[i].l < ep) { ep = c[i].l; af = Math.min(afMax, af + afStep); }
        }
        out[i] = sar;
      }
      return { plots: [{ key: "psar", label: "PSAR", color, values: out, width }], label: "PSAR" };
    },
  },
  {
    id: "ichimoku", name: "Ichimoku Cloud", short: "Ichimoku", category: "Trend", kind: "overlay",
    params: [
      numParam("tenkan", "Tenkan", 9, 2, 200),
      numParam("kijun", "Kijun", 26, 2, 300),
      numParam("spanB", "Senkou B", 52, 3, 400),
      colorParam("cloudColor", "Cloud Color", "rgba(38,166,154,0.10)"),
      colorParam("tenkanColor", "Tenkan Color", C.blue),
      colorParam("kijunColor", "Kijun Color", C.red),
      colorParam("spanAColor", "Senkou A Color", C.lime),
      colorParam("spanBColor", "Senkou B Color", C.orange),
      colorParam("chikouColor", "Chikou Color", C.gray),
    ],
    compute: (c, p) => {
      const tp = pvNum(p, "tenkan", 9), kp = pvNum(p, "kijun", 26), sp = pvNum(p, "spanB", 52);
      const cloudColor = pvStr(p, "cloudColor", "rgba(38,166,154,0.10)");
      const highs = c.map((x) => x.h), lows = c.map((x) => x.l), closes = closesOf(c);
      const mid = (p: number): Series => {
        const h = highest(highs, p), l = lowest(lows, p);
        return h.map((v, i) => (v !== null && l[i] !== null ? (v + (l[i] as number)) / 2 : null));
      };
      const tenkan = mid(tp), kijun = mid(kp);
      const spanAraw: Series = tenkan.map((v, i) => (v !== null && kijun[i] !== null ? (v + (kijun[i] as number)) / 2 : null));
      const spanBraw = mid(sp);
      // keep the cloud under the current price: the chart's future margin is
      // only a few bars, so a +26 displacement would truncate it visually
      const spanA = spanAraw;
      const spanB = spanBraw;
      const chikou = shiftSeries(closes, -kp);
      return {
        bands: [{ upper: spanA, lower: spanB, color: cloudColor }],
        plots: [
          { key: "tenkan", label: "Tenkan", color: pvStr(p, "tenkanColor", C.blue), values: tenkan },
          { key: "kijun", label: "Kijun", color: pvStr(p, "kijunColor", C.red), values: kijun },
          { key: "spanA", label: "Senkou A", color: pvStr(p, "spanAColor", C.lime), values: spanA },
          { key: "spanB", label: "Senkou B", color: pvStr(p, "spanBColor", C.orange), values: spanB },
          { key: "chikou", label: "Chikou", color: pvStr(p, "chikouColor", C.gray), values: chikou, dashed: true },
        ],
        label: "Ichimoku " + tp + "/" + kp + "/" + sp,
      };
    },
  },
  {
    id: "bollinger", name: "Bollinger Bands", short: "BB 20,2", category: "Channels & Bands", kind: "overlay",
    params: [
      numParam("period", "Length", 20, 2, 400),
      numParam("mult", "StdDev Multiplier", 2, 0.1, 10, 0.1),
      colorParam("color", "Band Color", C.blue),
      colorParam("basisColor", "Basis Color", C.orange),
      colorParam("fillColor", "Fill Color", "rgba(41,98,255,0.08)"),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), mult = pvNum(p, "mult", 2);
      const color = pvStr(p, "color", C.blue), basisColor = pvStr(p, "basisColor", C.orange);
      const closes = closesOf(c);
      const mid = sma(closes, period), dev = stdev(closes, period);
      const upper = mid.map((m, i) => (m !== null && dev[i] !== null ? m + mult * (dev[i] as number) : null));
      const lower = mid.map((m, i) => (m !== null && dev[i] !== null ? m - mult * (dev[i] as number) : null));
      return {
        bands: [{ upper, lower, color: pvStr(p, "fillColor", "rgba(41,98,255,0.08)") }],
        plots: [
          { key: "bbUpper", label: "Upper", color, values: upper },
          { key: "bbMid", label: "Basis", color: basisColor, values: mid },
          { key: "bbLower", label: "Lower", color, values: lower },
        ],
        label: "BB " + period + "," + mult,
      };
    },
  },
  {
    id: "keltner", name: "Keltner Channels", short: "Keltner 20,2", category: "Channels & Bands", kind: "overlay",
    params: [
      numParam("period", "Length", 20, 2, 400),
      numParam("atrPeriod", "ATR Length", 10, 2, 200),
      numParam("mult", "ATR Multiplier", 2, 0.1, 10, 0.1),
      colorParam("color", "Band Color", C.orange),
      colorParam("basisColor", "Basis Color", C.purple),
      colorParam("fillColor", "Fill Color", "rgba(255,152,0,0.07)"),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), atrPeriod = pvNum(p, "atrPeriod", 10);
      const mult = pvNum(p, "mult", 2), color = pvStr(p, "color", C.orange);
      const mid = ema(closesOf(c), period);
      const a = atr(c, atrPeriod);
      const upper = mid.map((m, i) => (m !== null && a[i] !== null ? m + mult * (a[i] as number) : null));
      const lower = mid.map((m, i) => (m !== null && a[i] !== null ? m - mult * (a[i] as number) : null));
      return {
        bands: [{ upper, lower, color: pvStr(p, "fillColor", "rgba(255,152,0,0.07)") }],
        plots: [
          { key: "kcUpper", label: "Upper", color, values: upper },
          { key: "kcMid", label: "Basis", color: pvStr(p, "basisColor", C.purple), values: mid },
          { key: "kcLower", label: "Lower", color, values: lower },
        ],
        label: "Keltner " + period + "," + mult,
      };
    },
  },
  {
    id: "donchian", name: "Donchian Channels", short: "Donchian 20", category: "Channels & Bands", kind: "overlay",
    params: [
      numParam("period", "Length", 20, 2, 400),
      colorParam("color", "Band Color", C.cyan),
      colorParam("midColor", "Middle Color", C.gray),
      colorParam("fillColor", "Fill Color", "rgba(0,188,212,0.07)"),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), color = pvStr(p, "color", C.cyan);
      const upper = highest(c.map((x) => x.h), period);
      const lower = lowest(c.map((x) => x.l), period);
      const mid = upper.map((u, i) => (u !== null && lower[i] !== null ? (u + (lower[i] as number)) / 2 : null));
      return {
        bands: [{ upper, lower, color: pvStr(p, "fillColor", "rgba(0,188,212,0.07)") }],
        plots: [
          { key: "dcUpper", label: "Upper", color, values: upper },
          { key: "dcMid", label: "Middle", color: pvStr(p, "midColor", C.gray), values: mid, dashed: true },
          { key: "dcLower", label: "Lower", color, values: lower },
        ],
        label: "Donchian " + period,
      };
    },
  },
  {
    id: "envelope", name: "Envelope", short: "Envelope 20,2.5%", category: "Channels & Bands", kind: "overlay",
    params: [
      numParam("period", "Length", 20, 2, 400),
      numParam("percent", "Deviation %", 2.5, 0.1, 50, 0.1),
      colorParam("color", "Band Color", C.purple),
      colorParam("midColor", "Basis Color", C.gray),
      colorParam("fillColor", "Fill Color", "rgba(156,39,176,0.06)"),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), pct = pvNum(p, "percent", 2.5);
      const color = pvStr(p, "color", C.purple);
      const mid = sma(closesOf(c), period);
      const upper = mid.map((m) => (m === null ? null : m * (1 + pct / 100)));
      const lower = mid.map((m) => (m === null ? null : m * (1 - pct / 100)));
      return {
        bands: [{ upper, lower, color: pvStr(p, "fillColor", "rgba(156,39,176,0.06)") }],
        plots: [
          { key: "envUpper", label: "Upper", color, values: upper },
          { key: "envMid", label: "Basis", color: pvStr(p, "midColor", C.gray), values: mid },
          { key: "envLower", label: "Lower", color, values: lower },
        ],
        label: "Envelope " + period + "," + pct + "%",
      };
    },
  },
  {
    id: "alma", name: "Arnaud Legoux Moving Average", short: "ALMA 9", category: "Moving Averages", kind: "overlay",
    params: [
      numParam("period", "Length", 9, 2, 400),
      numParam("offset", "Offset", 0.85, 0, 1, 0.01),
      numParam("sigma", "Sigma", 6, 1, 20, 0.1),
      colorParam("color", "Color", C.pink),
    ],
    compute: (c, p) => {
      const closes = closesOf(c), n = pvNum(p, "period", 9);
      const offset = pvNum(p, "offset", 0.85), sigma = pvNum(p, "sigma", 6);
      const color = pvStr(p, "color", C.pink);
      const out: Series = new Array<number | null>(closes.length).fill(null);
      const m = Math.floor(offset * (n - 1));
      const s = n / sigma;
      const w: number[] = [];
      let wsum = 0;
      for (let i = 0; i < n; i++) { const v = Math.exp(-((i - m) * (i - m)) / (2 * s * s)); w.push(v); wsum += v; }
      for (let i = n - 1; i < closes.length; i++) {
        let acc = 0;
        for (let j = 0; j < n; j++) acc += closes[i - n + 1 + j] * w[j];
        out[i] = acc / wsum;
      }
      const label = "ALMA " + n;
      return { plots: [{ key: "alma", label, color, values: out }], label };
    },
  },
  {
    id: "lsma", name: "Linear Regression (LSMA)", short: "LSMA 20", category: "Moving Averages", kind: "overlay",
    params: [numParam("period", "Length", 20, 2, 400), colorParam("color", "Color", C.blue)],
    compute: (c, prm) => {
      const color = pvStr(prm, "color", C.blue);
      const closes = closesOf(c), p = pvNum(prm, "period", 20);
      const out: Series = new Array<number | null>(closes.length).fill(null);
      const sx = (p * (p - 1)) / 2;
      const sx2 = ((p - 1) * p * (2 * p - 1)) / 6;
      const denom = p * sx2 - sx * sx;
      for (let i = p - 1; i < closes.length; i++) {
        let sy = 0, sxy = 0;
        for (let j = 0; j < p; j++) { const y = closes[i - p + 1 + j]; sy += y; sxy += j * y; }
        const slope = (p * sxy - sx * sy) / denom;
        const intercept = (sy - slope * sx) / p;
        out[i] = intercept + slope * (p - 1);
      }
      const label = "LSMA " + p;
      return { plots: [{ key: "lsma", label, color, values: out }], label };
    },
  },
  {
    id: "mcginley", name: "McGinley Dynamic", short: "McGinley 14", category: "Moving Averages", kind: "overlay",
    params: [numParam("period", "Length", 14, 2, 400), colorParam("color", "Color", C.teal)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14), color = pvStr(p, "color", C.teal);
      const closes = closesOf(c);
      const out: Series = new Array<number | null>(closes.length).fill(null);
      let prev = closes[0];
      out[0] = prev;
      for (let i = 1; i < closes.length; i++) {
        const ratio = prev > 0 ? closes[i] / prev : 1;
        const denom = period * Math.pow(ratio, 4);
        const next = denom !== 0 && Number.isFinite(denom) ? prev + (closes[i] - prev) / denom : closes[i];
        prev = Number.isFinite(next) && next > 0 ? next : closes[i];
        out[i] = prev;
      }
      const label = "McGinley " + period;
      return { plots: [{ key: "mcginley", label, color, values: out }], label };
    },
  },
  {
    id: "pivots", name: "Pivot Points Standard", short: "Pivots", category: "Trend", kind: "overlay",
    params: [
      colorParam("pivotColor", "Pivot Color", C.blue),
      colorParam("rColor", "Resistance Color", C.red),
      colorParam("sColor", "Support Color", C.teal),
      colorParam("r2Color", "R2 Color", C.orange),
      colorParam("s2Color", "S2 Color", C.lime),
    ],
    compute: (c, p) => {
      const n = c.length;
      const mk = (): Series => new Array<number | null>(n).fill(null);
      const piv = mk(), r1 = mk(), s1 = mk(), r2 = mk(), s2 = mk();
      for (let i = 1; i < n; i++) {
        const H = c[i - 1].h, L = c[i - 1].l, CL = c[i - 1].c;
        const P = (H + L + CL) / 3;
        piv[i] = P; r1[i] = 2 * P - L; s1[i] = 2 * P - H;
        r2[i] = P + (H - L); s2[i] = P - (H - L);
      }
      return {
        plots: [
          { key: "pivot", label: "P", color: pvStr(p, "pivotColor", C.blue), values: piv },
          { key: "r1", label: "R1", color: pvStr(p, "rColor", C.red), values: r1 },
          { key: "s1", label: "S1", color: pvStr(p, "sColor", C.teal), values: s1 },
          { key: "r2", label: "R2", color: pvStr(p, "r2Color", C.orange), values: r2 },
          { key: "s2", label: "S2", color: pvStr(p, "s2Color", C.lime), values: s2 },
        ],
        label: "Pivots",
      };
    },
  },
  {
    id: "ribbon", name: "Moving Average Ribbon", short: "MA Ribbon", category: "Moving Averages", kind: "overlay",
    params: [
      numParam("length1", "Length 1", 10, 2, 500), numParam("length2", "Length 2", 20, 2, 500),
      numParam("length3", "Length 3", 30, 2, 500), numParam("length4", "Length 4", 40, 2, 500),
      colorParam("color1", "Color 1", C.blue), colorParam("color2", "Color 2", C.cyan),
      colorParam("color3", "Color 3", C.lime), colorParam("color4", "Color 4", C.orange),
    ],
    compute: (c, p) => {
      const closes = closesOf(c);
      const l1 = pvNum(p, "length1", 10), l2 = pvNum(p, "length2", 20);
      const l3 = pvNum(p, "length3", 30), l4 = pvNum(p, "length4", 40);
      return {
        plots: [
          { key: "ribbon1", label: "SMA " + l1, color: pvStr(p, "color1", C.blue), values: sma(closes, l1) },
          { key: "ribbon2", label: "SMA " + l2, color: pvStr(p, "color2", C.cyan), values: sma(closes, l2) },
          { key: "ribbon3", label: "SMA " + l3, color: pvStr(p, "color3", C.lime), values: sma(closes, l3) },
          { key: "ribbon4", label: "SMA " + l4, color: pvStr(p, "color4", C.orange), values: sma(closes, l4) },
        ],
        label: "MA Ribbon " + l1 + "/" + l2 + "/" + l3 + "/" + l4,
      };
    },
  },
];

export { OVERLAYS };

// ─── oscillator helpers ──────────────────────────────────────────────
function rsi(input: readonly number[], period: number): Series {
  const out: Series = new Array<number | null>(input.length).fill(null);
  if (input.length <= period) return out;
  let gain = 0, loss = 0, avgGain = 0, avgLoss = 0;
  for (let i = 1; i < input.length; i++) {
    const d = input[i] - input[i - 1];
    const g = Math.max(d, 0), l = Math.max(-d, 0);
    if (i <= period) {
      gain += g; loss += l;
      if (i === period) {
        avgGain = gain / period; avgLoss = loss / period;
        out[i] = 100 - 100 / (1 + avgGain / (avgLoss || 1e-12));
      }
    } else {
      avgGain = (avgGain * (period - 1) + g) / period;
      avgLoss = (avgLoss * (period - 1) + l) / period;
      out[i] = 100 - 100 / (1 + avgGain / (avgLoss || 1e-12));
    }
  }
  return out;
}

function macdCalc(input: readonly number[], fast = 12, slow = 26, sig = 9): { line: Series; signal: Series; hist: Series } {
  const ef = ema(input, fast), es = ema(input, slow);
  const line: Series = input.map((_, i) =>
    ef[i] !== null && es[i] !== null ? (ef[i] as number) - (es[i] as number) : null);
  const signal = onPacked(line, (packed) => ema(packed, sig));
  const hist: Series = input.map((_, i) =>
    line[i] !== null && signal[i] !== null ? (line[i] as number) - (signal[i] as number) : null);
  return { line, signal, hist };
}

/** Apply a packed-series function and re-index the result. */
function onPacked(values: Series, fn: (packed: number[]) => Series): Series {
  const packed: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== null) { packed.push(v); idx.push(i); }
  }
  const res = fn(packed);
  const out: Series = new Array<number | null>(values.length).fill(null);
  for (let j = 0; j < res.length && j < idx.length; j++) if (res[j] !== null) out[idx[j]] = res[j];
  return out;
}

// ═════════════════════════════════════════════════════════════════════
// OSCILLATORS
// ═════════════════════════════════════════════════════════════════════

const OSCILLATORS: IndicatorDef[] = [
  {
    id: "rsi", name: "Relative Strength Index", short: "RSI 14", category: "Momentum", kind: "oscillator",
    params: [
      numParam("period", "Length", 14, 2, 200),
      numParam("upper", "Overbought", 70, 1, 100, 1),
      numParam("lower", "Oversold", 30, 0, 99, 1),
      colorParam("color", "Color", C.purple),
      numParam("width", "Line Width", 1.6, 0.5, 5, 0.1),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14), upper = pvNum(p, "upper", 70), lower = pvNum(p, "lower", 30);
      const label = "RSI " + period;
      return {
        plots: [{ key: "rsi", label, color: pvStr(p, "color", C.purple), values: rsi(closesOf(c), period), width: pvNum(p, "width", 1.6) }],
        range: [0, 100], levels: [{ value: upper, dashed: true }, { value: lower, dashed: true }], label,
      };
    },
  },
  {
    id: "macd", name: "MACD", short: "MACD 12,26,9", category: "Momentum", kind: "oscillator",
    params: [
      numParam("fast", "Fast Length", 12, 2, 200),
      numParam("slow", "Slow Length", 26, 3, 400),
      numParam("signal", "Signal Length", 9, 2, 200),
      colorParam("color", "MACD Color", C.blue),
      colorParam("signalColor", "Signal Color", C.orange),
      colorParam("upColor", "Histogram Up", "rgba(38,166,154,0.65)"),
      colorParam("downColor", "Histogram Down", "rgba(239,83,80,0.65)"),
    ],
    compute: (c, p) => {
      const fast = pvNum(p, "fast", 12), slow = pvNum(p, "slow", 26), sig = pvNum(p, "signal", 9);
      const m = macdCalc(closesOf(c), fast, slow, sig);
      return {
        hist: { values: m.hist, colorUp: pvStr(p, "upColor", "rgba(38,166,154,0.65)"), colorDown: pvStr(p, "downColor", "rgba(239,83,80,0.65)") },
        plots: [
          { key: "macd", label: "MACD", color: pvStr(p, "color", C.blue), values: m.line },
          { key: "signal", label: "Signal", color: pvStr(p, "signalColor", C.orange), values: m.signal },
        ],
        zero: true, label: "MACD " + fast + "," + slow + "," + sig,
      };
    },
  },
  {
    id: "stochastic", name: "Stochastic", short: "Stoch 14,3,3", category: "Momentum", kind: "oscillator",
    params: [
      numParam("period", "Length", 14, 2, 200),
      numParam("k", "%K Smoothing", 3, 1, 100),
      numParam("d", "%D Smoothing", 3, 1, 100),
      numParam("upper", "Overbought", 80, 1, 100),
      numParam("lower", "Oversold", 20, 0, 99),
      colorParam("kColor", "%K Color", C.blue),
      colorParam("dColor", "%D Color", C.orange),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14), kLen = pvNum(p, "k", 3), dLen = pvNum(p, "d", 3);
      const highs = c.map((x) => x.h), lows = c.map((x) => x.l), closes = closesOf(c);
      const hh = highest(highs, period), ll = lowest(lows, period);
      const raw: Series = closes.map((cl, i) =>
        hh[i] !== null && ll[i] !== null && hh[i] !== ll[i]
          ? ((cl - (ll[i] as number)) / ((hh[i] as number) - (ll[i] as number))) * 100 : null);
      const k = onPacked(raw, (v) => sma(v, kLen));
      const d = onPacked(k, (v) => sma(v, dLen));
      return {
        plots: [
          { key: "k", label: "%K", color: pvStr(p, "kColor", C.blue), values: k },
          { key: "d", label: "%D", color: pvStr(p, "dColor", C.orange), values: d },
        ],
        range: [0, 100], levels: [{ value: pvNum(p, "upper", 80), dashed: true }, { value: pvNum(p, "lower", 20), dashed: true }],
        label: "Stoch " + period + "," + kLen + "," + dLen,
      };
    },
  },
  {
    id: "stochrsi", name: "Stochastic RSI", short: "Stoch RSI 14", category: "Momentum", kind: "oscillator",
    params: [
      numParam("rsiPeriod", "RSI Length", 14, 2, 200),
      numParam("stochPeriod", "Stoch Length", 14, 2, 200),
      numParam("k", "%K Smoothing", 3, 1, 100),
      numParam("d", "%D Smoothing", 3, 1, 100),
      numParam("upper", "Overbought", 80, 1, 100),
      numParam("lower", "Oversold", 20, 0, 99),
      colorParam("kColor", "%K Color", C.blue),
      colorParam("dColor", "%D Color", C.red),
    ],
    compute: (c, p) => {
      const rLen = pvNum(p, "rsiPeriod", 14), sLen = pvNum(p, "stochPeriod", 14);
      const kLen = pvNum(p, "k", 3), dLen = pvNum(p, "d", 3);
      const r = rsi(closesOf(c), rLen);
      const raw = stochSeries(r, sLen);
      const k = onPacked(raw, (v) => sma(v, kLen));
      const d = onPacked(k, (v) => sma(v, dLen));
      return {
        plots: [
          { key: "k", label: "%K", color: pvStr(p, "kColor", C.blue), values: k },
          { key: "d", label: "%D", color: pvStr(p, "dColor", C.red), values: d },
        ],
        range: [0, 100], levels: [{ value: pvNum(p, "upper", 80), dashed: true }, { value: pvNum(p, "lower", 20), dashed: true }],
        label: "Stoch RSI " + rLen,
      };
    },
  },
  {
    id: "cci", name: "Commodity Channel Index", short: "CCI 20", category: "Momentum", kind: "oscillator",
    params: [
      numParam("period", "Length", 20, 2, 400),
      numParam("constant", "Constant", 0.015, 0.001, 0.1, 0.001),
      numParam("upper", "Upper Level", 100, 1, 1000),
      numParam("lower", "Lower Level", -100, -1000, -1),
      colorParam("color", "Color", C.purple),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), constant = pvNum(p, "constant", 0.015);
      const tp = c.map((x) => (x.h + x.l + x.c) / 3);
      const basis = sma(tp, period);
      const out: Series = new Array<number | null>(c.length).fill(null);
      for (let i = period - 1; i < c.length; i++) {
        const b = basis[i];
        if (b === null) continue;
        let dev = 0;
        for (let j = i - period + 1; j <= i; j++) dev += Math.abs(tp[j] - b);
        dev /= period;
        out[i] = dev > 0 ? (tp[i] - b) / (constant * dev) : 0;
      }
      const label = "CCI " + period;
      return {
        plots: [{ key: "cci", label, color: pvStr(p, "color", C.purple), values: out }],
        levels: [{ value: pvNum(p, "upper", 100), dashed: true }, { value: pvNum(p, "lower", -100), dashed: true }], zero: true, label,
      };
    },
  },
  {
    id: "williamsr", name: "Williams %R", short: "W%R 14", category: "Momentum", kind: "oscillator",
    params: [
      numParam("period", "Length", 14, 2, 200),
      numParam("upper", "Overbought", -20, -100, 0),
      numParam("lower", "Oversold", -80, -100, 0),
      colorParam("color", "Color", C.red),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14);
      const hh = highest(c.map((x) => x.h), period), ll = lowest(c.map((x) => x.l), period);
      const out: Series = c.map((x, i) =>
        hh[i] !== null && ll[i] !== null && hh[i] !== ll[i]
          ? -100 * (((hh[i] as number) - x.c) / ((hh[i] as number) - (ll[i] as number))) : null);
      const label = "W%R " + period;
      return {
        plots: [{ key: "wr", label, color: pvStr(p, "color", C.red), values: out }],
        range: [-100, 0], levels: [{ value: pvNum(p, "upper", -20), dashed: true }, { value: pvNum(p, "lower", -80), dashed: true }], label,
      };
    },
  },
  {
    id: "adx", name: "Average Directional Index", short: "ADX/DMI 14", category: "Trend", kind: "oscillator",
    params: [
      numParam("period", "Length", 14, 2, 200),
      numParam("level", "Trend Level", 20, 0, 100),
      colorParam("color", "ADX Color", C.orange),
      colorParam("diPlusColor", "+DI Color", C.teal),
      colorParam("diMinusColor", "-DI Color", C.red),
      numParam("width", "ADX Width", 1.6, 0.5, 5, 0.1),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14);
      const n = c.length;
      const pdm: number[] = new Array(n).fill(0), mdm: number[] = new Array(n).fill(0);
      for (let i = 1; i < n; i++) {
        const up = c[i].h - c[i - 1].h, down = c[i - 1].l - c[i].l;
        pdm[i] = up > down && up > 0 ? up : 0;
        mdm[i] = down > up && down > 0 ? down : 0;
      }
      const tr = trueRange(c);
      const str = rma(tr, period), sp = rma(pdm, period), sm = rma(mdm, period);
      const pdi: Series = new Array(n).fill(null), mdi: Series = new Array(n).fill(null);
      const dx: Series = new Array(n).fill(null);
      for (let i = 0; i < n; i++) {
        if (str[i] === null || sp[i] === null || sm[i] === null) continue;
        const t = str[i] as number;
        const p = t > 0 ? (100 * (sp[i] as number)) / t : 0;
        const m = t > 0 ? (100 * (sm[i] as number)) / t : 0;
        pdi[i] = p; mdi[i] = m;
        dx[i] = p + m > 0 ? (100 * Math.abs(p - m)) / (p + m) : 0;
      }
      const adx = onPacked(dx, (v) => rma(v, period));
      return {
        plots: [
          { key: "adx", label: "ADX", color: pvStr(p, "color", C.orange), values: adx, width: pvNum(p, "width", 1.6) },
          { key: "pdi", label: "+DI", color: pvStr(p, "diPlusColor", C.teal), values: pdi },
          { key: "mdi", label: "-DI", color: pvStr(p, "diMinusColor", C.red), values: mdi },
        ],
        range: [0, 100], levels: [{ value: pvNum(p, "level", 20), dashed: true }],
        label: "ADX/DMI " + period,
      };
    },
  },
  {
    id: "aroon", name: "Aroon", short: "Aroon 14", category: "Trend", kind: "oscillator",
    params: [
      numParam("period", "Length", 14, 2, 200),
      numParam("upper", "Upper Level", 70, 1, 100),
      numParam("lower", "Lower Level", 30, 0, 99),
      colorParam("upColor", "Aroon Up Color", C.teal),
      colorParam("downColor", "Aroon Down Color", C.red),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14), n = c.length;
      const up: Series = new Array(n).fill(null), down: Series = new Array(n).fill(null);
      for (let i = period - 1; i < n; i++) {
        let hi = -Infinity, lo = Infinity, hiIdx = i, loIdx = i;
        for (let j = i - period + 1; j <= i; j++) {
          if (c[j].h >= hi) { hi = c[j].h; hiIdx = j; }
          if (c[j].l <= lo) { lo = c[j].l; loIdx = j; }
        }
        up[i] = (100 * (period - (i - hiIdx))) / period;
        down[i] = (100 * (period - (i - loIdx))) / period;
      }
      return {
        plots: [
          { key: "aroonUp", label: "Aroon Up", color: pvStr(p, "upColor", C.teal), values: up },
          { key: "aroonDown", label: "Aroon Down", color: pvStr(p, "downColor", C.red), values: down },
        ],
        range: [0, 100], levels: [{ value: pvNum(p, "upper", 70), dashed: true }, { value: pvNum(p, "lower", 30), dashed: true }],
        label: "Aroon " + period,
      };
    },
  },
  {
    id: "ao", name: "Awesome Oscillator", short: "AO", category: "Momentum", kind: "oscillator",
    params: [
      numParam("fast", "Fast Length", 5, 2, 200),
      numParam("slow", "Slow Length", 34, 3, 400),
      colorParam("upColor", "Histogram Up", "rgba(38,166,154,0.75)"),
      colorParam("downColor", "Histogram Down", "rgba(239,83,80,0.75)"),
    ],
    compute: (c, p) => {
      const fastLen = pvNum(p, "fast", 5), slowLen = pvNum(p, "slow", 34);
      const med = c.map((x) => (x.h + x.l) / 2);
      const fast = sma(med, fastLen), slow = sma(med, slowLen);
      const out: Series = med.map((_, i) =>
        fast[i] !== null && slow[i] !== null ? (fast[i] as number) - (slow[i] as number) : null);
      return {
        plots: [], hist: { values: out, colorUp: pvStr(p, "upColor", "rgba(38,166,154,0.75)"), colorDown: pvStr(p, "downColor", "rgba(239,83,80,0.75)") },
        zero: true, label: "AO " + fastLen + "," + slowLen,
      };
    },
  },
  {
    id: "momentum", name: "Momentum", short: "Momentum 10", category: "Momentum", kind: "oscillator",
    params: [numParam("period", "Length", 10, 1, 400), colorParam("color", "Color", C.blue)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 10), color = pvStr(p, "color", C.blue);
      const closes = closesOf(c);
      const out: Series = closes.map((v, i) => (i >= period ? v - closes[i - period] : null));
      const label = "Momentum " + period;
      return { plots: [{ key: "mom", label, color, values: out }], zero: true, label };
    },
  },
  {
    id: "roc", name: "Rate of Change", short: "ROC 9", category: "Momentum", kind: "oscillator",
    params: [numParam("period", "Length", 9, 1, 400), colorParam("color", "Color", C.cyan)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 9), color = pvStr(p, "color", C.cyan);
      const label = "ROC " + period;
      return { plots: [{ key: "roc", label, color, values: roc(closesOf(c), period) }], zero: true, label };
    },
  },
  {
    id: "tsi", name: "True Strength Index", short: "TSI 25,13", category: "Momentum", kind: "oscillator",
    params: [
      numParam("long", "Long Length", 25, 2, 400),
      numParam("short", "Short Length", 13, 2, 200),
      numParam("upper", "Upper Level", 25, 1, 200),
      numParam("lower", "Lower Level", -25, -200, -1),
      colorParam("color", "Color", C.purple),
    ],
    compute: (c, p) => {
      const longLen = pvNum(p, "long", 25), shortLen = pvNum(p, "short", 13);
      const closes = closesOf(c);
      const mom: number[] = closes.map((v, i) => (i === 0 ? 0 : v - closes[i - 1]));
      const abs: number[] = mom.map((v) => Math.abs(v));
      const ds = onPacked(ema(mom, longLen), (v) => ema(v, shortLen));
      const dsa = onPacked(ema(abs, longLen), (v) => ema(v, shortLen));
      const out: Series = ds.map((v, i) =>
        v !== null && dsa[i] !== null && (dsa[i] as number) !== 0 ? (100 * v) / (dsa[i] as number) : null);
      return {
        plots: [{ key: "tsi", label: "TSI", color: pvStr(p, "color", C.purple), values: out }],
        levels: [{ value: pvNum(p, "upper", 25), dashed: true }, { value: pvNum(p, "lower", -25), dashed: true }],
        zero: true, label: "TSI " + longLen + "," + shortLen,
      };
    },
  },
  {
    id: "uo", name: "Ultimate Oscillator", short: "UO 7,14,28", category: "Momentum", kind: "oscillator",
    params: [
      numParam("p1", "Length 1", 7, 2, 200),
      numParam("p2", "Length 2", 14, 3, 300),
      numParam("p3", "Length 3", 28, 4, 500),
      numParam("upper", "Upper Level", 70, 1, 100),
      numParam("lower", "Lower Level", 30, 0, 99),
      colorParam("color", "Color", C.orange),
    ],
    compute: (c, p) => {
      const a = pvNum(p, "p1", 7), bLen = pvNum(p, "p2", 14), d = pvNum(p, "p3", 28);
      const n = c.length;
      const bp: number[] = new Array(n).fill(0), tr: number[] = new Array(n).fill(0);
      for (let i = 0; i < n; i++) {
        const prev = i > 0 ? c[i - 1].c : c[i].c;
        bp[i] = c[i].c - Math.min(c[i].l, prev);
        tr[i] = Math.max(c[i].h, prev) - Math.min(c[i].l, prev);
      }
      const sum = (arr: number[], end: number, p: number): number => {
        let s = 0;
        for (let j = Math.max(0, end - p + 1); j <= end; j++) s += arr[j];
        return s;
      };
      const out: Series = new Array(n).fill(null);
      for (let i = d - 1; i < n; i++) {
        const a7 = sum(tr, i, a) > 0 ? sum(bp, i, a) / sum(tr, i, a) : 0;
        const a14 = sum(tr, i, bLen) > 0 ? sum(bp, i, bLen) / sum(tr, i, bLen) : 0;
        const a28 = sum(tr, i, d) > 0 ? sum(bp, i, d) / sum(tr, i, d) : 0;
        out[i] = (100 * (4 * a7 + 2 * a14 + a28)) / 7;
      }
      return {
        plots: [{ key: "uo", label: "UO", color: pvStr(p, "color", C.orange), values: out }],
        range: [0, 100], levels: [{ value: pvNum(p, "upper", 70), dashed: true }, { value: pvNum(p, "lower", 30), dashed: true }],
        label: "UO " + a + "," + bLen + "," + d,
      };
    },
  },
  {
    id: "fisher", name: "Fisher Transform", short: "Fisher 9", category: "Momentum", kind: "oscillator",
    params: [
      numParam("period", "Length", 9, 2, 200),
      numParam("upper", "Upper Level", 1.5, 0.1, 10, 0.1),
      numParam("lower", "Lower Level", -1.5, -10, -0.1, 0.1),
      colorParam("color", "Color", C.pink),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 9), n = c.length;
      const hh = highest(c.map((x) => x.h), period), ll = lowest(c.map((x) => x.l), period);
      const out: Series = new Array(n).fill(null);
      let x = 0, fish = 0;
      for (let i = period - 1; i < n; i++) {
        const hi = hh[i], lo = ll[i];
        if (hi === null || lo === null || hi === lo) continue;
        let raw = 0.66 * ((c[i].c - lo) / (hi - lo) - 0.5) + 0.67 * x;
        raw = Math.max(-0.999, Math.min(0.999, raw));
        fish = 0.5 * Math.log((1 + raw) / (1 - raw)) + 0.5 * fish;
        x = raw;
        out[i] = fish;
      }
      return {
        plots: [{ key: "fisher", label: "Fisher", color: pvStr(p, "color", C.pink), values: out }],
        levels: [{ value: pvNum(p, "upper", 1.5), dashed: true }, { value: pvNum(p, "lower", -1.5), dashed: true }],
        zero: true, label: "Fisher " + period,
      };
    },
  },
  {
    id: "trix", name: "TRIX", short: "TRIX 15,9", category: "Momentum", kind: "oscillator",
    params: [
      numParam("period", "Length", 15, 2, 400),
      numParam("signal", "Signal Length", 9, 2, 200),
      colorParam("color", "TRIX Color", C.blue),
      colorParam("signalColor", "Signal Color", C.orange),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 15), sig = pvNum(p, "signal", 9);
      const closes = closesOf(c);
      const e1 = ema(closes, period);
      const e2 = onPacked(e1, (v) => ema(v, period));
      const e3 = onPacked(e2, (v) => ema(v, period));
      const raw: Series = e3.map((v, i) =>
        v !== null && i > 0 && e3[i - 1] !== null && (e3[i - 1] as number) !== 0
          ? (100 * (v - (e3[i - 1] as number))) / (e3[i - 1] as number) : null);
      const signal = onPacked(raw, (v) => ema(v, sig));
      return {
        plots: [
          { key: "trix", label: "TRIX", color: pvStr(p, "color", C.blue), values: raw },
          { key: "trixSignal", label: "Signal", color: pvStr(p, "signalColor", C.orange), values: signal },
        ],
        zero: true, label: "TRIX " + period + "," + sig,
      };
    },
  },
  {
    id: "dpo", name: "Detrended Price Oscillator", short: "DPO 21", category: "Momentum", kind: "oscillator",
    params: [numParam("period", "Length", 21, 2, 400), colorParam("color", "Color", C.cyan)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 21), color = pvStr(p, "color", C.cyan);
      const closes = closesOf(c), shift = Math.floor(period / 2) + 1;
      const base = sma(closes, period);
      const out: Series = closes.map((_, i) =>
        i - shift >= 0 && base[i] !== null ? closes[i - shift] - (base[i] as number) : null);
      const label = "DPO " + period;
      return { plots: [{ key: "dpo", label, color, values: out }], zero: true, label };
    },
  },
  {
    id: "cmf", name: "Chaikin Money Flow", short: "CMF 20", category: "Volume", kind: "oscillator",
    params: [numParam("period", "Length", 20, 2, 400), colorParam("color", "Color", C.teal)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), color = pvStr(p, "color", C.teal);
      const mfv = c.map((x) => {
        const range = x.h - x.l;
        return range > 0 ? (((x.c - x.l) - (x.h - x.c)) / range) * x.v : 0;
      });
      const out: Series = new Array<number | null>(c.length).fill(null);
      for (let i = period - 1; i < c.length; i++) {
        let m = 0, v = 0;
        for (let j = i - period + 1; j <= i; j++) { m += mfv[j]; v += c[j].v; }
        out[i] = v > 0 ? m / v : 0;
      }
      const label = "CMF " + period;
      return { plots: [{ key: "cmf", label, color, values: out }], zero: true, label };
    },
  },
  {
    id: "mfi", name: "Money Flow Index", short: "MFI 14", category: "Volume", kind: "oscillator",
    params: [
      numParam("period", "Length", 14, 2, 200),
      numParam("upper", "Overbought", 80, 1, 100),
      numParam("lower", "Oversold", 20, 0, 99),
      colorParam("color", "Color", C.lime),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14), n = c.length;
      const tp = c.map((x) => (x.h + x.l + x.c) / 3);
      const out: Series = new Array(n).fill(null);
      for (let i = period; i < n; i++) {
        let pos = 0, neg = 0;
        for (let j = i - period + 1; j <= i; j++) {
          const flow = tp[j] * c[j].v;
          if (tp[j] > tp[j - 1]) pos += flow;
          else if (tp[j] < tp[j - 1]) neg += flow;
        }
        out[i] = neg > 0 ? 100 - 100 / (1 + pos / neg) : 100;
      }
      const label = "MFI " + period;
      return {
        plots: [{ key: "mfi", label, color: pvStr(p, "color", C.lime), values: out }],
        range: [0, 100], levels: [{ value: pvNum(p, "upper", 80), dashed: true }, { value: pvNum(p, "lower", 20), dashed: true }], label,
      };
    },
  },
  {
    id: "obv", name: "On Balance Volume", short: "OBV", category: "Volume", kind: "oscillator",
    params: [colorParam("color", "Color", C.blue)],
    compute: (c, p) => {
      const out: Series = new Array<number | null>(c.length).fill(null);
      let acc = 0;
      for (let i = 0; i < c.length; i++) {
        if (i > 0) acc += c[i].c > c[i - 1].c ? c[i].v : c[i].c < c[i - 1].c ? -c[i].v : 0;
        out[i] = acc;
      }
      return { plots: [{ key: "obv", label: "OBV", color: pvStr(p, "color", C.blue), values: out }], label: "OBV" };
    },
  },
  {
    id: "volume", name: "Volume", short: "Volume", category: "Volume", kind: "oscillator",
    params: [
      colorParam("upColor", "Up Bars", "rgba(38,166,154,0.55)"),
      colorParam("downColor", "Down Bars", "rgba(239,83,80,0.55)"),
    ],
    compute: (c, p) => ({
      plots: [],
      hist: {
        values: c.map((x) => x.v),
        colors: c.map((x) => (x.c >= x.o ? pvStr(p, "upColor", "rgba(38,166,154,0.55)") : pvStr(p, "downColor", "rgba(239,83,80,0.55)"))),
      },
      label: "Volume",
    }),
  },
  {
    id: "volprofile", name: "Fixed Range Volume Profile", short: "Vol Profile", category: "Volume", kind: "overlay",
    params: [
      numParam("rows", "Profile Rows", 24, 5, 2000),
      numParam("barWidth", "Width (% of chart)", 35, 5, 90),
      numParam("bars", "Range Bars (0 = all)", 0, 0, 5000),
      numParam("vaPercent", "Value Area (%)", 70, 10, 100),
      numParam("pocWidth", "POC Line Thickness", 1, 1, 5),
      colorParam("upColor", "Up Volume (outside VA)", "rgba(8,153,129,0.32)"),
      colorParam("downColor", "Down Volume (outside VA)", "rgba(242,54,69,0.32)"),
      colorParam("vaUpColor", "Up Volume (inside VA)", "rgba(8,153,129,0.80)"),
      colorParam("vaDownColor", "Down Volume (inside VA)", "rgba(242,54,69,0.80)"),
      colorParam("boxColor", "Histogram Box", "rgba(125,138,158,0.045)"),
      colorParam("lineColor", "VAH / VAL Color", "#787b86"),
      colorParam("pocColor", "POC Color", "#d1d4dc"),
      colorParam("valueColor", "Value Text Color", "#b2b5be"),
      boolParam("showVa", "Show Value Area", true),
      boolParam("showPoc", "Show POC Line", true),
      boolParam("showValues", "Show Volume Values", false),
      boolParam("placeRight", "Align to Right Side", false),
    ],
    compute: (c, p) => {
      if (c.length === 0) return { plots: [], bands: [] };
      const bars = pvNum(p, "bars", 0);
      const source = bars > 0 && bars < c.length ? c.slice(c.length - bars) : c;
      const hi = Math.max(...source.map((x) => x.h));
      const lo = Math.min(...source.map((x) => x.l));
      const bins = Math.max(2, Math.min(2000, Math.round(pvNum(p, "rows", 24))));
      const step = (hi - lo) / bins || 1;
      // Up/down volume follows price direction inside each bar (close >= open).
      const upAt = new Array<number>(bins).fill(0);
      const downAt = new Array<number>(bins).fill(0);
      for (const b of source) {
        const top = Math.min(bins - 1, Math.floor((b.h - lo) / step));
        const bot = Math.max(0, Math.floor((b.l - lo) / step));
        const share = 1 / Math.max(1, top - bot + 1);
        const isUp = b.c >= b.o;
        for (let i = bot; i <= top; i++) {
          if (isUp) upAt[i] += b.v * share;
          else downAt[i] += b.v * share;
        }
      }
      const totalAt = upAt.map((u, i) => u + downAt[i]);
      const maxVol = Math.max(...totalAt, 1);
      // POC is the highest-volume row; the value area grows out of it one row at
      // a time, always taking the larger adjacent row (ties: closer, then above).
      let pocIdx = 0;
      for (let i = 1; i < bins; i++) if (totalAt[i] > totalAt[pocIdx]) pocIdx = i;
      const vaPercent = Math.min(100, Math.max(1, pvNum(p, "vaPercent", 70)));
      const target = (totalAt.reduce((a, v) => a + v, 0) * vaPercent) / 100;
      let vaLo = pocIdx, vaHi = pocIdx, acc = totalAt[pocIdx];
      while (vaLo > 0 || vaHi < bins - 1) {
        const above = vaHi + 1 < bins ? totalAt[vaHi + 1] : -1;
        const below = vaLo > 0 ? totalAt[vaLo - 1] : -1;
        if (above < 0 && below < 0) break;
        const takeAbove = above >= below;
        const next = takeAbove ? above : below;
        if (acc + next > target) break;
        acc += next;
        if (takeAbove) vaHi++; else vaLo--;
      }
      const rows = upAt.map((up, i) => ({
        price: lo + (i + 0.5) * step,
        up,
        down: downAt[i],
        total: totalAt[i],
        inVa: i >= vaLo && i <= vaHi,
      }));
      return {
        // No plots: a plot would stroke a full-width horizontal line per row.
        plots: [],
        profile: {
          rows, hi, lo, step, maxVol, poc: rows[pocIdx].price,
          vah: Math.min(hi, lo + (vaHi + 1) * step),
          val: Math.max(lo, lo + vaLo * step),
          vaPercent,
          width: pvNum(p, "barWidth", 35) / 100,
          placeRight: pvBool(p, "placeRight", false),
          upColor: pvStr(p, "upColor", "rgba(8,153,129,0.32)"),
          downColor: pvStr(p, "downColor", "rgba(242,54,69,0.32)"),
          vaUpColor: pvStr(p, "vaUpColor", "rgba(8,153,129,0.80)"),
          vaDownColor: pvStr(p, "vaDownColor", "rgba(242,54,69,0.80)"),
          boxColor: pvStr(p, "boxColor", "rgba(125,138,158,0.045)"),
          lineColor: pvStr(p, "lineColor", "#787b86"),
          pocColor: pvStr(p, "pocColor", "#d1d4dc"),
          pocWidth: Math.max(1, Math.min(5, pvNum(p, "pocWidth", 1))),
          valueColor: pvStr(p, "valueColor", "#b2b5be"),
          showVa: pvBool(p, "showVa", true),
          showPoc: pvBool(p, "showPoc", true),
          showValues: pvBool(p, "showValues", false),
        },
        range: [lo, hi], label: `VP ${bins} · ${vaPercent}%`,
      };
    },
  },
  {
    id: "volosc", name: "Volume Oscillator", short: "Vol Osc 5,10", category: "Volume", kind: "oscillator",
    params: [
      numParam("fast", "Fast Length", 5, 2, 200),
      numParam("slow", "Slow Length", 10, 3, 400),
      colorParam("color", "Color", C.orange),
    ],
    compute: (c, p) => {
      const fastLen = pvNum(p, "fast", 5), slowLen = pvNum(p, "slow", 10);
      const vol = c.map((x) => x.v);
      const fast = sma(vol, fastLen), slow = sma(vol, slowLen);
      const out: Series = vol.map((_, i) =>
        fast[i] !== null && slow[i] !== null && (slow[i] as number) !== 0
          ? (100 * ((fast[i] as number) - (slow[i] as number))) / (slow[i] as number) : null);
      return {
        plots: [{ key: "volosc", label: "Vol Osc", color: pvStr(p, "color", C.orange), values: out }],
        zero: true, label: "Vol Osc " + fastLen + "," + slowLen,
      };
    },
  },
  {
    id: "atr", name: "Average True Range", short: "ATR 14", category: "Volatility", kind: "oscillator",
    params: [numParam("period", "Length", 14, 2, 200), colorParam("color", "Color", C.orange)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14);
      const label = "ATR " + period;
      return { plots: [{ key: "atr", label, color: pvStr(p, "color", C.orange), values: atr(c, period) }], label };
    },
  },
  {
    id: "natr", name: "Normalized ATR", short: "NATR 14", category: "Volatility", kind: "oscillator",
    params: [numParam("period", "Length", 14, 2, 200), colorParam("color", "Color", C.red)],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14);
      const a = atr(c, period);
      const out: Series = c.map((x, i) => (a[i] !== null && x.c > 0 ? (100 * (a[i] as number)) / x.c : null));
      const label = "NATR " + period;
      return { plots: [{ key: "natr", label, color: pvStr(p, "color", C.red), values: out }], label };
    },
  },
  {
    id: "bbpercent", name: "Bollinger Bands %B", short: "BB %B", category: "Volatility", kind: "oscillator",
    params: [
      numParam("period", "Length", 20, 2, 400),
      numParam("mult", "StdDev Multiplier", 2, 0.1, 10, 0.1),
      numParam("upper", "Upper Level", 1, 0.1, 10, 0.1),
      numParam("lower", "Lower Level", 0, -10, 1, 0.1),
      colorParam("color", "Color", C.blue),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), mult = pvNum(p, "mult", 2);
      const closes = closesOf(c);
      const mid = sma(closes, period), dev = stdev(closes, period);
      const out: Series = closes.map((v, i) => {
        if (mid[i] === null || dev[i] === null) return null;
        const up = (mid[i] as number) + mult * (dev[i] as number);
        const dn = (mid[i] as number) - mult * (dev[i] as number);
        return up !== dn ? (v - dn) / (up - dn) : null;
      });
      return {
        plots: [{ key: "bbpercent", label: "BB %B", color: pvStr(p, "color", C.blue), values: out }],
        levels: [{ value: pvNum(p, "upper", 1), dashed: true }, { value: pvNum(p, "lower", 0), dashed: true }],
        label: "BB %B " + period + "," + mult,
      };
    },
  },
  {
    id: "bbwidth", name: "Bollinger Bands Width", short: "BB Width", category: "Volatility", kind: "oscillator",
    params: [
      numParam("period", "Length", 20, 2, 400),
      numParam("mult", "Width Multiplier", 4, 0.1, 20, 0.1),
      colorParam("color", "Color", C.purple),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 20), mult = pvNum(p, "mult", 4);
      const closes = closesOf(c);
      const mid = sma(closes, period), dev = stdev(closes, period);
      const out: Series = closes.map((_, i) =>
        mid[i] !== null && dev[i] !== null && (mid[i] as number) !== 0
          ? (100 * (mult * (dev[i] as number))) / (mid[i] as number) : null);
      const label = "BB Width " + period + "," + mult;
      return { plots: [{ key: "bbwidth", label, color: pvStr(p, "color", C.purple), values: out }], label };
    },
  },
  {
    id: "choppiness", name: "Choppiness Index", short: "CHOP 14", category: "Volatility", kind: "oscillator",
    params: [
      numParam("period", "Length", 14, 2, 200),
      numParam("upper", "Upper Level", 61.8, 1, 100, 0.1),
      numParam("lower", "Lower Level", 38.2, 0, 99, 0.1),
      colorParam("color", "Color", C.gray),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14), n = c.length;
      const tr = trueRange(c);
      const hh = highest(c.map((x) => x.h), period), ll = lowest(c.map((x) => x.l), period);
      const out: Series = new Array(n).fill(null);
      for (let i = period - 1; i < n; i++) {
        let sum = 0;
        for (let j = i - period + 1; j <= i; j++) sum += tr[j];
        const range = (hh[i] as number) - (ll[i] as number);
        out[i] = range > 0 ? (100 * Math.log10(sum / range)) / Math.log10(period) : null;
      }
      const label = "CHOP " + period;
      return {
        plots: [{ key: "chop", label, color: pvStr(p, "color", C.gray), values: out }],
        range: [0, 100], levels: [{ value: pvNum(p, "upper", 61.8), dashed: true }, { value: pvNum(p, "lower", 38.2), dashed: true }], label,
      };
    },
  },
  {
    id: "vortex", name: "Vortex Indicator", short: "Vortex 14", category: "Trend", kind: "oscillator",
    params: [
      numParam("period", "Length", 14, 2, 200),
      numParam("level", "Signal Level", 1, 0, 5, 0.05),
      colorParam("plusColor", "VI+ Color", C.teal),
      colorParam("minusColor", "VI- Color", C.red),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 14), n = c.length;
      const vmPlus: number[] = new Array(n).fill(0), vmMinus: number[] = new Array(n).fill(0);
      for (let i = 1; i < n; i++) {
        vmPlus[i] = Math.abs(c[i].h - c[i - 1].l);
        vmMinus[i] = Math.abs(c[i].l - c[i - 1].h);
      }
      const tr = trueRange(c);
      const plus: Series = new Array(n).fill(null), minus: Series = new Array(n).fill(null);
      for (let i = period - 1; i < n; i++) {
        let sp = 0, sm = 0, st = 0;
        for (let j = i - period + 1; j <= i; j++) { sp += vmPlus[j]; sm += vmMinus[j]; st += tr[j]; }
        if (st > 0) { plus[i] = sp / st; minus[i] = sm / st; }
      }
      return {
        plots: [
          { key: "viPlus", label: "VI+", color: pvStr(p, "plusColor", C.teal), values: plus },
          { key: "viMinus", label: "VI-", color: pvStr(p, "minusColor", C.red), values: minus },
        ],
        levels: [{ value: pvNum(p, "level", 1), dashed: true }],
        label: "Vortex " + period,
      };
    },
  },
  {
    id: "klinger", name: "Klinger Oscillator", short: "Klinger 34,55", category: "Volume", kind: "oscillator",
    params: [
      numParam("fast", "Fast Length", 34, 2, 300),
      numParam("slow", "Slow Length", 55, 3, 400),
      numParam("signal", "Signal Length", 13, 2, 200),
      colorParam("color", "KVO Color", C.blue),
      colorParam("signalColor", "Signal Color", C.orange),
    ],
    compute: (c, p) => {
      const fastLen = pvNum(p, "fast", 34), slowLen = pvNum(p, "slow", 55), sig = pvNum(p, "signal", 13);
      const n = c.length;
      const vf: number[] = new Array(n).fill(0);
      let trend = 1, prevTrend = 1, cm = 0, prevDM = 0;
      for (let i = 1; i < n; i++) {
        const sum = c[i].h + c[i].l + c[i].c;
        const prevSum = c[i - 1].h + c[i - 1].l + c[i - 1].c;
        if (sum > prevSum) trend = 1;
        else if (sum < prevSum) trend = -1;
        else trend = prevTrend;
        const dm = c[i].h - c[i].l;
        cm = trend === prevTrend ? cm + dm : prevDM + dm;
        const ratio = cm !== 0 ? dm / cm : 0;
        vf[i] = c[i].v * Math.abs(2 * (ratio - 1)) * trend * 100;
        prevTrend = trend;
        prevDM = dm;
      }
      const fast = ema(vf, fastLen), slow = ema(vf, slowLen);
      const kvo: Series = vf.map((_, i) =>
        fast[i] !== null && slow[i] !== null ? (fast[i] as number) - (slow[i] as number) : null);
      const signal = onPacked(kvo, (v) => ema(v, sig));
      return {
        plots: [
          { key: "kvo", label: "KVO", color: pvStr(p, "color", C.blue), values: kvo },
          { key: "kvoSignal", label: "Signal", color: pvStr(p, "signalColor", C.orange), values: signal },
        ],
        zero: true, label: "Klinger " + fastLen + "," + slowLen,
      };
    },
  },
  {
    id: "elderray", name: "Elder Ray Index", short: "Elder Ray 13", category: "Trend", kind: "oscillator",
    params: [
      numParam("period", "EMA Length", 13, 2, 400),
      colorParam("upColor", "Bull Power", "rgba(38,166,154,0.65)"),
      colorParam("downColor", "Bear Histogram", "rgba(239,83,80,0.65)"),
      colorParam("bearColor", "Bear Power Line", C.red),
    ],
    compute: (c, p) => {
      const period = pvNum(p, "period", 13);
      const e = ema(closesOf(c), period);
      const bull: Series = c.map((x, i) => (e[i] !== null ? x.h - (e[i] as number) : null));
      const bear: Series = c.map((x, i) => (e[i] !== null ? x.l - (e[i] as number) : null));
      return {
        hist: { values: bull, colorUp: pvStr(p, "upColor", "rgba(38,166,154,0.65)"), colorDown: pvStr(p, "downColor", "rgba(239,83,80,0.65)") },
        plots: [{ key: "bear", label: "Bear Power", color: pvStr(p, "bearColor", C.red), values: bear }],
        zero: true, label: "Elder Ray " + period,
      };
    },
  },
  {
    id: "coppock", name: "Coppock Curve", short: "Coppock 10,11,14", category: "Momentum", kind: "oscillator",
    params: [
      numParam("wma", "WMA Length", 10, 2, 200),
      numParam("roc1", "ROC 1 Length", 11, 2, 200),
      numParam("roc2", "ROC 2 Length", 14, 2, 200),
      colorParam("color", "Color", C.lime),
    ],
    compute: (c, p) => {
      const wLen = pvNum(p, "wma", 10), r1 = pvNum(p, "roc1", 11), r2 = pvNum(p, "roc2", 14);
      const closes = closesOf(c);
      const a = roc(closes, r1), b = roc(closes, r2);
      const sum: Series = closes.map((_, i) =>
        a[i] !== null && b[i] !== null ? (a[i] as number) + (b[i] as number) : null);
      const out = onPacked(sum, (v) => wma(v, wLen));
      const label = "Coppock " + wLen + "," + r1 + "," + r2;
      return { plots: [{ key: "coppock", label: "Coppock", color: pvStr(p, "color", C.lime), values: out }], zero: true, label };
    },
  },
  // ── Fair Value Gap (3-candle imbalance) + Order Blocks ──────────────
  {
    id: "fvg",
    name: "Fair Value Gap (FVG)",
    short: "FVG",
    category: "Smart Money",
    kind: "overlay",
    params: [
      selectParam("mtf", "Timeframe", "off", TIMEFRAME_OPTIONS, true),
      numParam("length", "Box length (bars)", 10, 1, 1000),
      numParam("maxBars", "Max bars back", 500, 50, 5000, 50),
      boolParam("closeFill", "Fill on candle close (off = wick touch)", true),
      boolParam("deleteFilled", "Delete filled boxes", true),
      boolParam("waitClose", "Wait for candle close", true),
      boolParam("extendRight", "Extend unfilled boxes to the right", false),
      boolParam("showIFVG", "Show inversion FVGs (iFVG)", false),
      boolParam("onlyIFVG", "Show ONLY inversion FVGs (iFVG)", false),
      numParam("maxAge", "Hide boxes older than (bars, 0 = off)", 0, 0, 5000, 10),
      boolParam("alerts", "Alerts: new gap / price enters gap", true),
      colorParam("bullColor", "Bullish border color", C.teal),
      colorParam("bearColor", "Bearish border color", C.red),
      colorParam("bullFill", "Bullish background", C.teal),
      colorParam("bearFill", "Bearish background", C.red),
      numParam("fillOpacity", "Background opacity (%)", 16, 0, 100, 1),
    ],
    compute: (candles, p, ctx) => {
      const mtf = pvStr(p, "mtf", "off");
      const src = resolveZoneSource(candles, mtf, ctx);
      const length = Math.round(pvNum(p, "length", 10));
      const label = `FVG ${mtf === "off" ? "" : mtf + " "}${length}`;
      if (!src) return { plots: [], zones: [], label: `${label} · loading…` };
      const showIFVG = pvBool(p, "showIFVG", false);
      const onlyIFVG = pvBool(p, "onlyIFVG", false);
      const opts = zoneOpts(p, 10);
      const zones = fvgZones(src, {
        ...opts,
        waitClose: pvBool(p, "waitClose", true),
        showIFVG: showIFVG || onlyIFVG,
        onlyIFVG,
      });
      return {
        plots: [],
        zones: zones.slice(-160),
        label: `${label} · ${zones.length}${opts.deleteFilled ? " · del" : ""}${showIFVG || onlyIFVG ? " · iFVG" : ""}`,
      };
    },
  },
  {
    id: "orderblock",
    name: "Order Blocks (OB)",
    short: "Order Blocks",
    category: "Smart Money",
    kind: "overlay",
    params: [
      selectParam("mtf", "Timeframe", "off", TIMEFRAME_OPTIONS, true),
      selectParam("style", "Draw", "ob", [
        { value: "ob", label: "Order blocks" },
        { value: "ds", label: "Demand / Supply zones" },
        { value: "both", label: "Both" },
      ]),
      numParam("swing", "Swing strength (bars)", 5, 2, 100),
      numParam("maxBars", "Max bars back", 500, 50, 5000, 50),
      numParam("length", "Box length (bars)", 10, 1, 1000),
      boolParam("closeFill", "Mitigate on candle close (off = wick touch)", true),
      boolParam("deleteFilled", "Delete mitigated boxes", true),
      boolParam("extendRight", "Extend unmitigated boxes to the right", true),
      numParam("maxAge", "Hide boxes older than (bars, 0 = off)", 0, 0, 5000, 10),
      boolParam("alerts", "Alerts: new block / price enters block", true),
      colorParam("bullColor", "Bullish border color", C.blue),
      colorParam("bearColor", "Bearish border color", C.orange),
      colorParam("bullFill", "Bullish background", C.blue),
      colorParam("bearFill", "Bearish background", C.orange),
      numParam("fillOpacity", "Background opacity (%)", 16, 0, 100, 1),
    ],
    compute: (candles, p, ctx) => {
      const mtf = pvStr(p, "mtf", "off");
      const src = resolveZoneSource(candles, mtf, ctx);
      const swing = Math.max(2, Math.round(pvNum(p, "swing", 5)));
      const styleRaw = pvStr(p, "style", "ob");
      const style: "ob" | "ds" | "both" = styleRaw === "ds" ? "ds" : styleRaw === "both" ? "both" : "ob";
      const label = `${style === "ds" ? "D/S" : style === "both" ? "OB+D/S" : "OB"} ${mtf === "off" ? "" : mtf + " "}${swing}`;
      if (!src) return { plots: [], zones: [], label: `${label} · loading…` };
      const opts = zoneOpts(p, 10);
      const zones = orderBlockZones(src, { ...opts, swing, style });
      return {
        plots: [],
        zones: zones.slice(-120),
        label: `${label} · ${zones.length}${opts.deleteFilled ? " · del" : ""}`,
      };
    },
  },
  // ─── Session Breakouts (Asian / London / NY) ──────────────────────────
  {
    id: "sessionbreakout",
    name: "Session Breakouts",
    short: "Sess Breakout",
    category: "Smart Money",
    kind: "overlay",
    params: [
      selectParam("mtf", "Timeframe", "off", TIMEFRAME_OPTIONS, true),
      boolParam("showAsian", "Show Asian session", true),
      boolParam("showLondon", "Show London session", true),
      boolParam("showNY", "Show NY session", true),
      numParam("asianStart", "Asian open (UTC hour)", 0, 0, 23),
      numParam("asianEnd", "Asian close (UTC hour)", 8, 0, 23),
      numParam("londonStart", "London open (UTC hour)", 8, 0, 23),
      numParam("londonEnd", "London close (UTC hour)", 16, 0, 23),
      numParam("nyStart", "NY open (UTC hour)", 13, 0, 23),
      numParam("nyEnd", "NY close (UTC hour)", 21, 0, 23),
      boolParam("onlyBreakouts", "Only show breakouts (hide session levels)", true),
      boolParam("showBackgrounds", "Show session backgrounds", true),
      boolParam("showDaily", "Daily high/low (previous day)", true),
      numParam("lookback", "Lookback days", 30, 1, 90),
      colorParam("asianColor", "Asian session color", C.purple),
      colorParam("londonColor", "London session color", C.blue),
      colorParam("nyColor", "NY session color", C.orange),
      colorParam("breakoutColor", "Breakout highlight", C.red),
      numParam("fillOpacity", "Session range opacity (%)", 12, 0, 100, 1),
      numParam("bgOpacity", "Session background opacity (%)", 6, 0, 100, 1),
      boolParam("alerts", "Alerts on breakout", true),
      boolParam("sound", "Play sound on breakout", true),
    ],
    compute: (candles, p, ctx) => {
      const mtf = pvStr(p, "mtf", "off");
      const src = resolveZoneSource(candles, mtf, ctx);
      if (!src) return { plots: [], zones: [], label: "Session Breakout · loading…" };

      const showAsian = pvBool(p, "showAsian", true);
      const showLondon = pvBool(p, "showLondon", true);
      const showNY = pvBool(p, "showNY", true);
      const onlyBreakouts = pvBool(p, "onlyBreakouts", true);
      const showBackgrounds = pvBool(p, "showBackgrounds", true);
      const showDaily = pvBool(p, "showDaily", true);
      const lookbackDays = Math.round(pvNum(p, "lookback", 30));
      const asianColor = pvStr(p, "asianColor", C.purple);
      const londonColor = pvStr(p, "londonColor", C.blue);
      const nyColor = pvStr(p, "nyColor", C.orange);
      const breakoutColor = pvStr(p, "breakoutColor", C.red);
      const fillOpacity = pvNum(p, "fillOpacity", 12) / 100;
      const bgOpacity = pvNum(p, "bgOpacity", 6) / 100;

      // Session definitions (UTC hours)
      const sessions = [
        { id: "asian", name: "Asian", color: asianColor, start: pvNum(p, "asianStart", 0), end: pvNum(p, "asianEnd", 8), enabled: showAsian },
        { id: "london", name: "London", color: londonColor, start: pvNum(p, "londonStart", 8), end: pvNum(p, "londonEnd", 16), enabled: showLondon },
        { id: "ny", name: "NY", color: nyColor, start: pvNum(p, "nyStart", 13), end: pvNum(p, "nyEnd", 21), enabled: showNY },
      ].filter(s => s.enabled);

      const step = src.length >= 2 ? src[1].t - src[0].t : 60_000;
      const zones: IndZone[] = [];
      const events: IndEvent[] = [];

      // Group candles by date (UTC)
      const byDate = new Map<number, Candle[]>();
      for (const c of src) {
        const d = new Date(c.t);
        const dateKey = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
        if (!byDate.has(dateKey)) byDate.set(dateKey, []);
        byDate.get(dateKey)!.push(c);
      }

      // Process each day
      const sortedDates = Array.from(byDate.keys()).sort((a, b) => a - b);
      const maxDates = Math.min(lookbackDays, sortedDates.length);
      const recentDates = sortedDates.slice(-maxDates);

      for (const dateKey of recentDates) {
        const dayCandles = byDate.get(dateKey)!;
        if (dayCandles.length === 0) continue;

        // Calculate session high/low for this day
        const sessionData = new Map<string, { id: string; high: number; low: number; fromT: number; toT: number; candles: Candle[]; name: string }>();

        for (const s of sessions) {
          const sCandles = dayCandles.filter(c => {
            const h = new Date(c.t).getUTCHours();
            return h >= s.start && h < s.end;
          });
          if (sCandles.length === 0) continue;

          const high = Math.max(...sCandles.map(c => c.h));
          const low = Math.min(...sCandles.map(c => c.l));
          const fromT = sCandles[0].t;
          const toT = sCandles[sCandles.length - 1].t + step;

          sessionData.set(s.id, { id: s.id, high, low, fromT, toT, candles: sCandles, name: s.name });

          // Draw session range (if not onlyBreakouts)
          if (!onlyBreakouts) {
            zones.push({
              fromT, toT, top: high, bottom: low,
              color: s.color, fill: s.color, alpha: fillOpacity,
              kind: "ds", label: s.name, dashed: true,
            });
          }

          // Full-height session background band (TradingView style)
          if (showBackgrounds) {
            zones.push({
              fromT, toT,
              top: Infinity,     // will be clamped to chart top in draw
              bottom: -Infinity, // will be clamped to chart bottom in draw
              color: s.color, fill: s.color,
              alpha: bgOpacity,
              kind: "bg", label: s.name, dashed: false,
            });
          }
        }

        // Detect breakouts: later session breaks earlier session's high/low
        const sessionOrder = ["asian", "london", "ny"];
        for (let i = 0; i < sessionOrder.length - 1; i++) {
          const early = sessionData.get(sessionOrder[i]);
          if (!early) continue;

          for (let j = i + 1; j < sessionOrder.length; j++) {
            const late = sessionData.get(sessionOrder[j]);
            if (!late) continue;

            // Late session breaks early session HIGH
            const highCross = late.candles.find(c => c.h > early.high);
            if (highCross) {
              const evId = `${dateKey}-${early.id}-high-taken-out-by-${late.id}`;
              zones.push({
                fromT: highCross.t,
                toT: late.toT,
                top: early.high + (early.high - early.low) * 0.02,
                bottom: early.high - (early.high - early.low) * 0.02,
                color: breakoutColor, fill: breakoutColor, alpha: 0.25,
                kind: "ob", label: `${early.name} High Taken Out by ${late.name}`,
                dir: 1,
                eventId: evId,
              });
              events.push({
                id: evId,
                time: highCross.t,
                label: `${early.name} High Taken Out`,
                level: early.high,
                breakoutPrice: highCross.h,
                dir: 1,
                sourceSession: early.name,
                breakingSession: late.name,
              });
            }

            // Late session breaks early session LOW
            const lowCross = late.candles.find(c => c.l < early.low);
            if (lowCross) {
              const evId = `${dateKey}-${early.id}-low-taken-out-by-${late.id}`;
              zones.push({
                fromT: lowCross.t,
                toT: late.toT,
                top: early.low + (early.high - early.low) * 0.02,
                bottom: early.low - (early.high - early.low) * 0.02,
                color: breakoutColor, fill: breakoutColor, alpha: 0.25,
                kind: "ob", label: `${early.name} Low Taken Out by ${late.name}`,
                dir: -1,
                eventId: evId,
              });
              events.push({
                id: evId,
                time: lowCross.t,
                label: `${early.name} Low Taken Out`,
                level: early.low,
                breakoutPrice: lowCross.l,
                dir: -1,
                sourceSession: early.name,
                breakingSession: late.name,
              });
            }
          }
        }

        // Previous-day high/low taken out by today's price (PDH / PDL)
        if (showDaily) {
          const dayIdx = sortedDates.indexOf(dateKey);
          const prevCandles = dayIdx > 0 ? byDate.get(sortedDates[dayIdx - 1]) : undefined;
          if (prevCandles?.length) {
            const pdh = Math.max(...prevCandles.map(c => c.h));
            const pdl = Math.min(...prevCandles.map(c => c.l));
            const pad = (pdh - pdl) * 0.02;
            const breakerAt = (t: number): string | null => {
              // one candle per day can't be attributed to an intraday session
              if (step >= 20 * 3600_000) return null;
              const h = new Date(t).getUTCHours();
              return sessions.find(s => h >= s.start && h < s.end)?.name ?? null;
            };
            const dayEndT = dayCandles[dayCandles.length - 1].t + step;

            const pdhCross = dayCandles.find(c => c.h > pdh);
            if (pdhCross) {
              const breaker = breakerAt(pdhCross.t);
              const evId = `${dateKey}-daily-high-taken-out`;
              zones.push({
                fromT: pdhCross.t,
                toT: dayEndT,
                top: pdh + pad,
                bottom: pdh - pad,
                color: breakoutColor, fill: breakoutColor, alpha: 0.25,
                kind: "ob",
                label: breaker ? `Daily High Taken Out by ${breaker}` : "Daily High Taken Out",
                dir: 1,
                eventId: evId,
              });
              events.push({
                id: evId,
                time: pdhCross.t,
                label: "Daily High Taken Out",
                level: pdh,
                breakoutPrice: pdhCross.h,
                dir: 1,
                sourceSession: "Daily",
                breakingSession: breaker ?? "Market",
              });
            }

            const pdlCross = dayCandles.find(c => c.l < pdl);
            if (pdlCross) {
              const breaker = breakerAt(pdlCross.t);
              const evId = `${dateKey}-daily-low-taken-out`;
              zones.push({
                fromT: pdlCross.t,
                toT: dayEndT,
                top: pdl + pad,
                bottom: pdl - pad,
                color: breakoutColor, fill: breakoutColor, alpha: 0.25,
                kind: "ob",
                label: breaker ? `Daily Low Taken Out by ${breaker}` : "Daily Low Taken Out",
                dir: -1,
                eventId: evId,
              });
              events.push({
                id: evId,
                time: pdlCross.t,
                label: "Daily Low Taken Out",
                level: pdl,
                breakoutPrice: pdlCross.l,
                dir: -1,
                sourceSession: "Daily",
                breakingSession: breaker ?? "Market",
              });
            }
          }
        }
      }

      const label = `Sess Breakout ${mtf === "off" ? "" : mtf + " "}${lookbackDays}d`;
      return { plots: [], zones: zones.slice(-200), events: events, label: `${label} · ${zones.length}` };
    },
  },
];

// ─── zone overlay helpers (FVG / order blocks) ───────────────────────
interface ZoneOpts {
  length: number;
  maxBars: number;
  closeFill: boolean;
  deleteFilled: boolean;
  extendRight: boolean;
  maxAge: number;
  bullColor: string;
  bearColor: string;
  bullFill: string;
  bearFill: string;
  fillOpacity: number;
}

function zoneOpts(p: IndParams, defLength: number): ZoneOpts {
  const bullColor = pvStr(p, "bullColor", C.teal);
  const bearColor = pvStr(p, "bearColor", C.red);
  const pct = Math.max(0, Math.min(100, pvNum(p, "fillOpacity", 16)));
  return {
    length: Math.max(1, Math.round(pvNum(p, "length", defLength))),
    maxBars: Math.max(10, Math.round(pvNum(p, "maxBars", 500))),
    closeFill: pvBool(p, "closeFill", true),
    deleteFilled: pvBool(p, "deleteFilled", true),
    extendRight: pvBool(p, "extendRight", false),
    maxAge: Math.max(0, Math.round(pvNum(p, "maxAge", 0))),
    bullColor,
    bearColor,
    bullFill: pvStr(p, "bullFill", bullColor),
    bearFill: pvStr(p, "bearFill", bearColor),
    fillOpacity: pct / 100,
  };
}

/** Median bar duration of a series (handles weekend gaps in daily data). */
function barMs(series: readonly Candle[]): number {
  const n = series.length;
  if (n < 2) return 60_000;
  const diffs: number[] = [];
  for (let i = Math.max(1, n - 50); i < n; i++) {
    const d = series[i].t - series[i - 1].t;
    if (d > 0) diffs.push(d);
  }
  if (!diffs.length) return 60_000;
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(diffs.length / 2)];
}

/** Chart candles, or the requested higher-timeframe candles (null while loading). */
function resolveZoneSource(
  candles: readonly Candle[],
  mtf: string,
  ctx?: IndCtx,
): readonly Candle[] | null {
  if (!mtf || mtf === "off") return candles;
  const htf = ctx?.htf?.(mtf);
  return htf && htf.length >= 3 ? htf : null;
}

interface FvgOpts extends ZoneOpts {
  waitClose: boolean;
  showIFVG: boolean;
  onlyIFVG: boolean;
}

function fvgZones(series: readonly Candle[], o: FvgOpts): IndZone[] {
  const zones: IndZone[] = [];
  const last = series.length - 1;
  if (last < 2) return zones;
  const step = barMs(series);
  const first = Math.max(2, last - o.maxBars + 1);
  const lastT = series[last].t;
  for (let i = first; i <= last; i++) {
    if (o.waitClose && i === last) break;
    const c1 = series[i - 2];
    const c3 = series[i];
    const bull = c3.l > c1.h;   // gap between candle 1 high and candle 3 low
    const bear = c3.h < c1.l;   // gap between candle 1 low and candle 3 high
    if (!bull && !bear) continue;
    const top = bull ? c3.l : c1.l;
    const bottom = bull ? c1.h : c3.h;
    if (!(top > bottom)) continue;
    let filledClose = -1;
    let filledWick = -1;
    for (let j = i + 1; j <= last; j++) {
      const c = series[j];
      if (filledClose < 0 && (bull ? c.c < bottom : c.c > top)) filledClose = j;
      if (filledWick < 0 && (bull ? c.l <= bottom : c.h >= top)) filledWick = j;
      if (filledClose >= 0 && filledWick >= 0) break;
    }
    const filled = o.closeFill ? filledClose : filledWick;
    // a zone closed through flips polarity: bull FVG -> bear iFVG and back
    const flipped = o.showIFVG && filledClose >= 0;
    if (!flipped && filled >= 0 && o.deleteFilled) continue;
    if (o.onlyIFVG && !flipped) continue;
    const fromT = series[i].t;
    const toT = flipped
      ? (o.extendRight ? Infinity : fromT + o.length * step)
      : filled >= 0
        ? series[filled].t + step
        : (o.extendRight ? Infinity : fromT + o.length * step);
    if (o.maxAge > 0 && toT < lastT - o.maxAge * step) continue;
    const color = flipped
      ? (bull ? o.bearColor : o.bullColor)
      : (bull ? o.bullColor : o.bearColor);
    zones.push({
      fromT,
      toT,
      top,
      bottom,
      color,
      fill: flipped
        ? (bull ? o.bearFill : o.bullFill)
        : (bull ? o.bullFill : o.bearFill),
      border: color,
      dashed: flipped,
      // unfilled gaps are the tradeable ones: keep them bright, fade filled
      alpha: o.fillOpacity * (flipped ? 0.6 : (filled >= 0 ? 0.45 : 1)),
      dir: bull ? 1 : -1,
      kind: flipped ? "ifvg" : "fvg",
      filled: filled >= 0 && !flipped,
      label: flipped ? "iFVG" : "FVG",
    });
  }
  return zones;
}

interface ObOpts extends ZoneOpts {
  swing: number;
  /** "ob" = order blocks, "ds" = demand/supply zones, "both" */
  style: "ob" | "ds" | "both";
}

/** Order blocks / demand-supply zones: the base before a displacement that
 *  closes beyond the swing high/low. Mitigated when price closes through. */
function orderBlockZones(series: readonly Candle[], o: ObOpts): IndZone[] {
  const zones: IndZone[] = [];
  const last = series.length - 1;
  const step = barMs(series);
  const first = Math.max(o.swing + 1, last - o.maxBars + 1);
  const lastT = series[last].t;
  const used = new Set<number>();
  const wantOb = o.style !== "ds";
  const wantDs = o.style !== "ob";

  for (let i = first; i <= last; i++) {
    const c = series[i];
    let hh = -Infinity;
    let ll = Infinity;
    for (let k = i - o.swing; k < i; k++) {
      hh = Math.max(hh, series[k].h);
      ll = Math.min(ll, series[k].l);
    }
    const bull = c.c > hh;
    const bear = c.c < ll;
    if (!bull && !bear) continue;

    // order block = the last opposing candle before the displacement
    let j = -1;
    for (let k = i - 1; k >= Math.max(0, i - o.swing); k--) {
      const kc = series[k];
      if (bull ? kc.c < kc.o : kc.c > kc.o) { j = k; break; }
    }

    const push = (top: number, bottom: number, fromT: number, kind: "ob" | "ds"): void => {
      if (!(top > bottom)) return;
      let filled = -1;
      for (let k = i + 1; k <= last; k++) {
        const kc = series[k];
        const hit = bull
          ? (o.closeFill ? kc.c < bottom : kc.l <= bottom)
          : (o.closeFill ? kc.c > top : kc.h >= top);
        if (hit) { filled = k; break; }
      }
      if (filled >= 0 && o.deleteFilled) return;
      const toT = filled >= 0
        ? series[filled].t + step
        : (o.extendRight ? Infinity : fromT + o.length * step);
      if (o.maxAge > 0 && toT < lastT - o.maxAge * step) return;
      zones.push({
        fromT,
        toT,
        top,
        bottom,
        color: bull ? o.bullColor : o.bearColor,
        fill: bull ? o.bullFill : o.bearFill,
        border: bull ? o.bullColor : o.bearColor,
        // demand/supply = the wider base range; dashed so it reads apart from an OB
        dashed: kind === "ds",
        alpha: o.fillOpacity * (filled >= 0 ? 0.45 : 1),
        dir: bull ? 1 : -1,
        kind,
        filled: filled >= 0,
        label: kind === "ob" ? (bull ? "BULLISH ORDER BLOCK" : "BEARISH ORDER BLOCK") : (bull ? "DEMAND" : "SUPPLY"),
      });
    };

    if (wantOb && j >= 0 && !used.has(j)) {
      used.add(j);
      push(series[j].h, series[j].l, series[j].t, "ob");
    }
    if (wantDs && !used.has(-i - 1)) {
      // demand/supply = the whole base range that price left behind
      used.add(-i - 1);
      push(hh, ll, series[Math.max(0, i - o.swing)].t, "ds");
    }
  }
  return zones;
}

// ═════════════════════════════════════════════════════════════════════
// REGISTRY
// ═════════════════════════════════════════════════════════════════════

export const INDICATOR_DEFS: IndicatorDef[] = [...OVERLAYS, ...OSCILLATORS];

export const indicatorById: Map<string, IndicatorDef> = new Map(
  INDICATOR_DEFS.map((d) => [d.id, d]),
);

export const INDICATOR_CATEGORIES: string[] = [
  ...new Set(INDICATOR_DEFS.map((d) => d.category)),
];

export const DEFAULT_INDICATORS: string[] = ["ema", "sma", "rsi"];
