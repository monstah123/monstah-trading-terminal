// ────────────────────────────────────────────────────────────────────
// theme.ts — chart theme (DOM via CSS variables, canvas via palette).
// Themes:
//   midnight  — default dark navy (original look)
//   black     — OLED-friendly pure black
//   daylight  — light theme
// Persisted in localStorage; panes must redraw when it changes.
// ────────────────────────────────────────────────────────────────────

export type ThemeId = "midnight" | "black" | "daylight";

export interface ThemeDef { id: ThemeId; label: string }

export const THEMES: ThemeDef[] = [
  { id: "midnight", label: "Midnight" },
  { id: "black", label: "Black (OLED)" },
  { id: "daylight", label: "Daylight" },
];

export interface CanvasPalette {
  panel: string;
  grid: string;
  axisText: string;
  axisTextDim: string;
  dimText: string;
  mutedText: string;
  up: string;
  down: string;
  upFill: string;
  downFill: string;
  volUp: string;
  volDown: string;
  legendBg: string;
  legendText: string;
  crosshair: string;
  priceTagBg: string;
  priceTagText: string;
  oscGuide: string;
  alert: string;
  sma10: string;
  sma30: string;
  ema12: string;
  rsi: string;
  macd: string;
  macdSignal: string;
  macdHistUp: string;
  macdHistDown: string;
}

const MIDNIGHT: CanvasPalette = {
  panel: "#0c1018",
  grid: "rgba(255,255,255,0.055)",
  axisText: "rgba(255,255,255,0.5)",
  axisTextDim: "rgba(255,255,255,0.32)",
  dimText: "rgba(255,255,255,0.55)",
  mutedText: "rgba(255,255,255,0.30)",
  up: "#26a69a",
  down: "#ef5350",
  upFill: "rgba(38,166,154,0.9)",
  downFill: "rgba(239,83,80,0.9)",
  volUp: "rgba(38,166,154,0.4)",
  volDown: "rgba(239,83,80,0.4)",
  legendBg: "rgba(0,0,0,0.7)",
  legendText: "#ffffff",
  crosshair: "rgba(255,255,255,0.45)",
  priceTagBg: "rgba(41,98,255,0.95)",
  priceTagText: "#ffffff",
  oscGuide: "rgba(255,255,255,0.10)",
  alert: "#ffb300",
  sma10: "#ffd200",
  sma30: "#3b7bff",
  ema12: "#b57bff",
  rsi: "#ffb86c",
  macd: "#ff7a18",
  macdSignal: "#4dc3ff",
  macdHistUp: "rgba(38,166,154,0.6)",
  macdHistDown: "rgba(239,83,80,0.6)",
};

const BLACK: CanvasPalette = {
  ...MIDNIGHT,
  panel: "#000000",
  grid: "rgba(255,255,255,0.07)",
  axisText: "rgba(255,255,255,0.55)",
  axisTextDim: "rgba(255,255,255,0.35)",
  dimText: "rgba(255,255,255,0.6)",
  legendBg: "rgba(0,0,0,0.85)",
  priceTagBg: "rgba(41,98,255,1)",
};

const DAYLIGHT: CanvasPalette = {
  panel: "#ffffff",
  grid: "rgba(0,0,0,0.075)",
  axisText: "rgba(0,0,0,0.55)",
  axisTextDim: "rgba(0,0,0,0.38)",
  dimText: "rgba(0,0,0,0.55)",
  mutedText: "rgba(0,0,0,0.32)",
  up: "#0f8a6a",
  down: "#d93a3a",
  upFill: "rgba(15,138,106,0.85)",
  downFill: "rgba(217,58,58,0.85)",
  volUp: "rgba(15,138,106,0.35)",
  volDown: "rgba(217,58,58,0.35)",
  legendBg: "rgba(255,255,255,0.94)",
  legendText: "#10141c",
  crosshair: "rgba(0,0,0,0.35)",
  priceTagBg: "#2962ff",
  priceTagText: "#ffffff",
  oscGuide: "rgba(0,0,0,0.12)",
  alert: "#b26b00",
  sma10: "#b8860b",
  sma30: "#2962ff",
  ema12: "#7c3aed",
  rsi: "#c2410c",
  macd: "#ea580c",
  macdSignal: "#0284c7",
  macdHistUp: "rgba(15,138,106,0.55)",
  macdHistDown: "rgba(217,58,58,0.55)",
};

/** Per-pane "Matrix" palette: neon green candles/volume/axes on near-black.
 *  Opt-in via the M button in a native pane; the global theme is untouched. */
const MATRIX: CanvasPalette = {
  panel: "#020a04",
  grid: "rgba(0,255,102,0.10)",
  axisText: "rgba(0,255,102,0.66)",
  axisTextDim: "rgba(0,255,102,0.42)",
  dimText: "rgba(0,255,102,0.62)",
  mutedText: "rgba(0,255,102,0.34)",
  up: "#00ff66",
  down: "#00b34a",
  upFill: "rgba(0,255,102,0.9)",
  downFill: "rgba(0,179,74,0.9)",
  volUp: "rgba(0,255,102,0.38)",
  volDown: "rgba(0,179,74,0.38)",
  legendBg: "rgba(0,20,8,0.85)",
  legendText: "#b6ffce",
  crosshair: "rgba(0,255,102,0.55)",
  priceTagBg: "#00ff66",
  priceTagText: "#001b0a",
  oscGuide: "rgba(0,255,102,0.12)",
  alert: "#9dff00",
  sma10: "#9dff00",
  sma30: "#00ffcc",
  ema12: "#00ff66",
  rsi: "#39ff14",
  macd: "#00ff66",
  macdSignal: "#00ffcc",
  macdHistUp: "rgba(0,255,102,0.6)",
  macdHistDown: "rgba(0,179,74,0.6)",
};

const PALETTES: Record<ThemeId, CanvasPalette> = {
  midnight: MIDNIGHT,
  black: BLACK,
  daylight: DAYLIGHT,
};

const KEY = "multi-chart:theme:v1";
let current: ThemeId = "midnight";

function isThemeId(v: unknown): v is ThemeId {
  return v === "midnight" || v === "black" || v === "daylight";
}

export function themeId(): ThemeId {
  return current;
}

export function palette(): CanvasPalette {
  return PALETTES[current];
}

/** The opt-in neon-green "Matrix" palette (independent of the global theme). */
export function matrixPalette(): CanvasPalette {
  return MATRIX;
}

// ─── Matrix-mode persistence (remembered per symbol) ──────────────────
const MATRIX_KEY = "multi-chart:matrix-symbols:v1";

function readMatrixSymbols(): string[] {
  try {
    const raw = localStorage.getItem(MATRIX_KEY);
    const arr: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

/** True when this symbol was left in Matrix mode last time. */
export function isMatrixSymbol(symbol: string): boolean {
  return readMatrixSymbols().includes(symbol.toUpperCase());
}

/** Persist the Matrix on/off choice for one symbol. */
export function setMatrixSymbol(symbol: string, on: boolean): void {
  const sym = symbol.toUpperCase();
  const set = new Set(readMatrixSymbols());
  if (on) set.add(sym); else set.delete(sym);
  try { localStorage.setItem(MATRIX_KEY, JSON.stringify([...set])); } catch { /* private mode */ }
}

// ─── Per-symbol candle color overrides (opt-in; existing themes untouched) ──
// Stored separately from theme presets so Midnight / Black / Daylight / Matrix
// palettes stay exactly as defined. A symbol can merge custom up/down candle
// colors over whichever theme is currently active.
export interface CandleColorOverride { up: string; down: string }

const CANDLE_COLOR_KEY = "multi-chart:candle-colors:v1";
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
/** Fired on window whenever a symbol's custom candle colors change. */
export const CANDLE_COLORS_EVENT = "multi-chart:candle-colors-changed";

function readCandleOverrides(): Record<string, CandleColorOverride> {
  try {
    const raw = localStorage.getItem(CANDLE_COLOR_KEY);
    const obj: unknown = raw ? JSON.parse(raw) : {};
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const out: Record<string, CandleColorOverride> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const c = v as { up?: unknown; down?: unknown } | null;
      if (c && typeof c.up === "string" && typeof c.down === "string"
          && HEX_COLOR_RE.test(c.up) && HEX_COLOR_RE.test(c.down)) {
        out[k.toUpperCase()] = { up: c.up.toLowerCase(), down: c.down.toLowerCase() };
      }
    }
    return out;
  } catch { return {}; }
}

/** Persisted custom candle colors for one symbol, or null when using theme defaults. */
export function candleColorOverride(symbol: string): CandleColorOverride | null {
  return readCandleOverrides()[String(symbol || "").trim().toUpperCase()] ?? null;
}

/** Save (or clear with null) custom candle colors for one symbol. */
export function setCandleColorOverride(symbol: string, colors: CandleColorOverride | null): void {
  const key = String(symbol || "").trim().toUpperCase();
  if (!key) return;
  const all = readCandleOverrides();
  if (colors && HEX_COLOR_RE.test(colors.up) && HEX_COLOR_RE.test(colors.down)) {
    all[key] = { up: colors.up.toLowerCase(), down: colors.down.toLowerCase() };
  } else {
    delete all[key];
  }
  try { localStorage.setItem(CANDLE_COLOR_KEY, JSON.stringify(all)); } catch { /* private mode */ }
  try { window.dispatchEvent(new Event(CANDLE_COLORS_EVENT)); } catch { /* ignore */ }
}

/** Hex (#rrggbb) to rgba() with the given alpha; returns the input unchanged if not hex. */
function hexToRgba(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return hex;
  const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

/** Return the active theme palette with optional candle up/down colors merged in. */
export function withCandleOverride(base: CanvasPalette, ov: CandleColorOverride | null): CanvasPalette {
  if (!ov) return base;
  return {
    ...base,
    up: ov.up,
    down: ov.down,
    upFill: hexToRgba(ov.up, 0.9),
    downFill: hexToRgba(ov.down, 0.9),
  };
}

export function setTheme(id: ThemeId): void {
  current = id;
  document.body.dataset.theme = id;
  try { localStorage.setItem(KEY, id); } catch { /* private mode */ }
}

/** Call once at boot; applies the saved theme (defaults to midnight). */
export function initTheme(): void {
  let saved: ThemeId = "midnight";
  try {
    const raw = localStorage.getItem(KEY);
    if (isThemeId(raw)) saved = raw;
  } catch { /* ignore */ }
  setTheme(saved);
}
