// ────────────────────────────────────────────────────────────────────
// ChartPane — one independent pane.
//   header: symbol · timeframe · live price · oscillator · close
//   canvas: candles + wicks + SMA/EMA overlays + volume strip + RSI/MACD
//   interactive: wheel-zoom, drag-pan, resize-aware
// ────────────────────────────────────────────────────────────────────

import type { Candle, PaneKind, Timeframe } from "./types.js";
import { MAX_BARS, YAHOO_POLL_MS } from "./constants.js";
import { INDICATOR_DEFS, INDICATOR_CATEGORIES, indicatorById, DEFAULT_INDICATORS, defaultParams } from "./indicatorlib.js";
import type { IndicatorDef, IndicatorOutput, IndParams, IndParamValue, IndZone, IndEvent, Series } from "./indicatorlib.js";
import { loadHistory, loadYahooRefresh, loadIbCandles, loadIbHistory, loadIbDeepHistory, isBinanceSymbol, openBinanceKlineStream, normalizeCandles } from "./feed.js";
import {
  replaySupported, clampReplaySettings, createReplayState, openReplayTrade, closeReplayTrade,
  advanceReplay, rewindReplay, replayStats, markReplayActive, unmarkReplayActive,
  fmtReplayPrice, fmtReplayUsd, DEFAULT_REPLAY_SETTINGS,
} from "./replay.js";
import type { ReplayState, ReplaySettings } from "./replay.js";
import { listShapes, saveShapes, hitTest, drawShape, newShapeId, CLICK_COUNT, DRAG_TOOLS, SHAPES_EVENT, fibConfig, fmtRatio, FIB_COLORS } from "./drawtools.js";
import {
  palette, matrixPalette, isMatrixSymbol, setMatrixSymbol,
  candleColorOverride, setCandleColorOverride, withCandleOverride, CANDLE_COLORS_EVENT,
  type CandleColorOverride,
} from "./theme.js";
import type { Shape, ToolId, Anchor, DrawCtx } from "./drawtools.js";
import { listAlerts, addAlert, removeAlert, checkPrice, ensureNotificationPermission, notifyEvent, toast } from "./alerts.js";
import type { PriceAlert } from "./alerts.js";
import {
  TZ_EVENT, formatDate as formatChartDate, formatTime as formatChartTime,
  offsetLong, offsetShort, openTimezoneMenu, prefLabel,
} from "./timezone.js";
import {
  IB_ORDERS_EVENT, openIbOrderModal, openIbSimpleOrderModal, getIbOrdersSnapshot, refreshIbOrders,
  cancelIbOrders, flattenIbSymbol, ibWorkingStatus, fxPairParts, ibExecSymbol, fmtIbPrice, fmtIbUnits, fmtIbQty,
  IB_EXEC_UNSUPPORTED_MSG,
} from "./iborder.js";

export interface PaneCallbacks {
  onStatus: (msg: string) => void;
  onRemoved: (id: number) => void;
  /** fired after a drawing is committed — let the host reset back to cursor mode */
  onToolDone?: (id: number) => void;
  /** switch this pane between the local canvas and the TradingView widget */
  onConvert?: (id: number, kind: PaneKind) => void;
  /** Matrix colors changed on a pane — let the host sync its global toggle */
  onMatrixChanged?: (id: number) => void;
  /** toggle the global watchlist panel */
  onToggleWatchlist?: () => void;
}

const PRICE_AXIS_W = 90;
const DEFAULT_VISIBLE_BARS = 160;
// IB often returns only the current session's bars right after a weekend
// reopen (e.g. 19 x 1m bars). The old floor of 20 meant wheel-zoom could never
// make those charts smaller, and drag-pan had maxOffset=0 — both looked broken.
const MIN_VISIBLE_BARS = 5;
const DEFAULT_FUTURE_BARS = 3;   // right margin so the newest candle is never clipped
const MAX_FUTURE_BARS = 120;     // how far you can scroll past the newest candle
const FONT_DIM = "10px -apple-system, 'Segoe UI', Roboto, sans-serif";
const TF_MS: Record<string, number> = {
  "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000,
};
const REPLAY_SETTINGS_KEY = "multi-chart:replay-settings";
const REPLAY_SPEED_KEY = "multi-chart:replay-speed";
// playback presets: milliseconds per revealed candle, slowest first
const REPLAY_SPEEDS: { ms: number; label: string }[] = [
  { ms: 10000, label: "10s / bar" },
  { ms: 5000, label: "5s / bar" },
  { ms: 3000, label: "3s / bar" },
  { ms: 2000, label: "2s / bar" },
  { ms: 1000, label: "1s / bar" },
  { ms: 500, label: "0.5s / bar" },
  { ms: 250, label: "0.25s / bar" },
  { ms: 100, label: "0.1s / bar" },
  { ms: 40, label: "0.04s / bar" },
];
const REPLAY_SPEED_DEFAULT = 250;

// Favorites are global to the workspace (not per symbol/pane).
const FAV_KEY = "multi-chart:ind-favorites";
const FAV_EVENT = "multi-chart:favorites-changed";
function favoriteIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(FAV_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((x): x is string => typeof x === "string" && indicatorById.has(x)));
      }
    }
  } catch { /* storage blocked — start empty */ }
  return new Set();
}
function saveFavoriteIds(ids: Set<string>): void {
  try { window.localStorage.setItem(FAV_KEY, JSON.stringify([...ids])); } catch { /* ignore */ }
  window.dispatchEvent(new Event(FAV_EVENT));
}

export class ChartPane {
  readonly id: number;
  readonly kind = "native" as const;
  symbol: string;
  timeframe: Timeframe;
  /** render this pane with the neon-green Matrix palette (same native data) */
  matrixMode = false;
  /** optional persisted candle color override for this symbol (theme untouched) */
  private candleColors: CandleColorOverride | null = null;
  private candleColorBtn: HTMLButtonElement | null = null;
  private candleColorPanel: HTMLElement | null = null;

  wrap!: HTMLElement;
  headerEl!: HTMLElement;
  canvas!: HTMLCanvasElement;
  priceEl!: HTMLElement;
  private ctx!: CanvasRenderingContext2D;
  private tfSelect!: HTMLSelectElement;
  private expandBtn!: HTMLButtonElement;
  private matrixBtn!: HTMLButtonElement;
  private wlBtn!: HTMLButtonElement;
  private tradeBtn!: HTMLButtonElement;
  private symbolEl!: HTMLElement;
  private fsBadge: HTMLElement | null = null;
  private fullscreen = false;
  private hscrollEl!: HTMLDivElement;
  private hscrollInput!: HTMLInputElement;
  /** live IBKR orders/positions strip for this pane's symbol */
  private ibStripEl!: HTMLElement;
  private ibStripKey = "";
  /** bar replay (forex backtesting — virtual trades only, no broker calls) */
  private replay: ReplayState | null = null;
  private replayLoading = false;
  private replayTimer: number | null = null;
  private replayBarEl!: HTMLElement;
  private replayBtn!: HTMLButtonElement;
  private replaySettings: ReplaySettings = clampReplaySettings(DEFAULT_REPLAY_SETTINGS);

  private candles: Candle[] = [];
  /** bumped on every (re)load so a slow older response can't overwrite a newer one */
  private loadSeq = 0;
  /** ids of the indicators this pane is currently showing (order = draw order) */
  private activeIds: string[] = [];
  /** active indicators whose chart output is temporarily hidden (eye toggle) */
  private hiddenIds = new Set<string>();
  /** computed output per active indicator id */
  private outputs = new Map<string, IndicatorOutput>();
  private indBtn!: HTMLButtonElement;
  private legendEl!: HTMLElement;
  private indPanel: HTMLElement | null = null;
  private indSearch: HTMLInputElement | null = null;
  /** picker filtered to starred indicators only */
  private favOnly = false;
  private onFavoritesChanged = (): void => { if (this.indPanel) this.renderIndicatorPanelList(); };
  private onTimezoneChanged = (): void => {
    this.syncTimezoneButton();
    this.requestFitAndDraw();
  };
  /** keep every pane of the same symbol in sync when a drawing is added/removed */
  private onShapesChanged = (e: Event): void => {
    const sym = (e as CustomEvent<{ symbol?: string }>).detail?.symbol;
    if (sym && sym !== this.symbol.toUpperCase()) return;
    this.shapes = listShapes(this.symbol);
    this.requestFitAndDraw();
  };
  /** IBKR orders/positions changed — refresh overlay lines and the action strip */
  private onIbOrdersChanged = (): void => {
    this.renderIbStrip();
    this.requestFitAndDraw();
  };
  /** keep every pane of the same symbol in sync when custom candle colors change */
  private onCandleColorsChanged = (): void => {
    const next = candleColorOverride(this.symbol);
    const cur = this.candleColors;
    if (next === cur) return;
    if (next && cur && next.up === cur.up && next.down === cur.down) return;
    this.candleColors = next;
    this.syncCandleColorBtn();
    this.draw();
  };
  /** user-edited parameter values per active indicator id */
  private paramsById = new Map<string, IndParams>();
  private indSettings: HTMLElement | null = null;
  private visibleBars = DEFAULT_VISIBLE_BARS;
  /** zoom to apply when (re)loading a symbol/timeframe — adapted to bar count */
  private defaultVisibleBars = DEFAULT_VISIBLE_BARS;
  private offsetBars = 0;
  /** empty bars kept to the right of the newest candle (TradingView right margin) */
  private futureBars = DEFAULT_FUTURE_BARS;
  private crosshair: { x: number | null; y: number | null } = { x: null, y: null };
  private dragStartX: number | null = null;
  private dragStartScroll = 0;
  /** live pointers on the canvas — two of them drive pinch-to-zoom */
  private pointers = new Map<number, { x: number; y: number }>();
  private pinch: { dist: number; bars: number } | null = null;
  // drawing layer state (ToolId "cross" = pass-through to pan/zoom)
  private drawTool: ToolId = "cross";
  private strokeColor = "#2962ff";
  private strokeWidth = 2;
  private shapes: Shape[] = [];
  /** Snapshots of shapes removed by undo/eraser/clear/delete, newest last. */
  private redoStack: Shape[][] = [];
  private pending: Anchor[] = [];
  private pathLastTap: { t: number; p: number; at: number } | null = null;
  private rectTouchDrag: { pointerId: number; anchor: Anchor; x: number; y: number } | null = null;
  private brushPts: Anchor[] | null = null;
  private brushLastPx: { x: number; y: number } | null = null;
  /** ID of the shape currently hovered for delete-button display */
  private hoveredShapeId: string | null = null;
  /** Pixel bounds of the delete button for hit-testing */
  private deleteBtnBounds: { x: number; y: number; w: number; h: number; shapeId: string } | null = null;
  private geom: { left: number; right: number; top: number; priceBot: number; priceH: number; lo: number; hi: number; slice: Candle[]; plotLen: number } | null = null;
  private resizeObs?: ResizeObserver;
  private rafScheduled = false;
  private wsHandle?: { close: () => void } | null;
  private yahooPollTimer: number | null = null; // id returned by setInterval
  private ibPollTimer: number | null = null;
  private ibLastSync = 0;
  /** Aggregate live IB 1-minute FX bars into the selected timeframe. */
  private fxLiveOnly = false;
  private fxBuckets: Map<number, Candle> = new Map();
  private fxSeenV: Map<number, number> = new Map();
  private flatBase: Candle[] | null = null;
  private countdownTimer: number | null = null;
  private countdownEl!: HTMLElement;
  private timezoneBtn!: HTMLButtonElement;
  private priceZoom = 1;
  private priceOffset = 0;           // vertical pan offset (in price units)
  private priceDrag: { startY: number; startZoom: number } | null = null;
  private pricePanDrag: { startY: number; startOffset: number; range: number; height: number } | null = null;
  /** when true, plain left-drag pans vertically only; Shift still pans time */
  private pricePanMode = false;
  /** drag of an existing drawing handle or position box part */
  private shapeDrag: {
    kind: "move" | "entry" | "stop" | "target" | "extend"
      | "profile-a" | "profile-b" | "ellipse-a" | "ellipse-b" | "circle-a" | "circle-b"
      | "fib-a" | "fib-b" | "fib-right" | `path-${number}`;
    id: string;
    startX: number;           // canvas-relative px at drag start
    /** fib-right only: smallest canvas x the right edge may reach */
    minX?: number;
    orig: Anchor[];           // anchors as they were at drag start
  } | null = null;
  /** drag-to-move for any other drawing (hline = vertical, vline = horizontal) */
  private moveDrag: {
    id: string;
    axis: "both" | "x" | "y";
    startT: number;
    startP: number;
    orig: Anchor[];
  } | null = null;
  /** magnet mode: new drawing anchors snap to the nearest O/H/L/C */
  private magnetOn = false;
  /** session-breakout event ids removed from the panel (stable across recomputes) */
  private removedBreakoutIds = new Set<string>();
  /** event ids already announced so the sound/toast fires only once */
  private notifiedEventIds = new Set<string>();
  private breakoutBtn!: HTMLButtonElement;
  private breakoutPanel: HTMLElement | null = null;
  /** line style chosen for the in-progress drawing (also drives its preview) */
  private pendingLineStyle: NonNullable<Shape["lineStyle"]> | undefined;
  /** pointer-down position and whether it moved enough to count as a drag,
   *  so a plain click on a drawing can open its properties popup */
  private pointerDownPos: { x: number; y: number } | null = null;
  private pointerMoved = false;
  private lastError: string | null = null;
  private cb: PaneCallbacks;

  constructor(id: number, symbol: string, timeframe: Timeframe, cb: PaneCallbacks) {
    this.id = id; this.symbol = symbol; this.timeframe = timeframe; this.cb = cb;
    this.matrixMode = isMatrixSymbol(symbol);
    this.candleColors = candleColorOverride(symbol);
    this.shapes = listShapes(symbol, timeframe);
    const indState = this.readIndicatorState();
    this.activeIds = indState.ids;
    this.paramsById = indState.params;
    this.hiddenIds = indState.hidden;
    this.buildDom();
    window.addEventListener(FAV_EVENT, this.onFavoritesChanged);
    window.addEventListener(SHAPES_EVENT, this.onShapesChanged);
    window.addEventListener(TZ_EVENT, this.onTimezoneChanged);
    window.addEventListener(IB_ORDERS_EVENT, this.onIbOrdersChanged);
    window.addEventListener(CANDLE_COLORS_EVENT, this.onCandleColorsChanged);
    this.syncTimezoneButton();
    this.renderLegend();
    this.renderIbStrip();
    this.requestFitAndDraw();
    this.countdownTimer = window.setInterval(() => this.updateCountdown(), 1000);
  }

  // ─── DOM construction ───────────────────────────────────────────────
  private buildDom(): void {
    this.wrap = document.createElement("div");
    this.wrap.className = "pane";
    this.wrap.dataset.paneId = String(this.id);

    this.headerEl = document.createElement("div");
    this.headerEl.className = "pane-header";

    const sym = document.createElement("span");
    sym.className = "symbol";
    sym.textContent = this.symbol;
    this.symbolEl = sym;

    this.tfSelect = document.createElement("select");
    this.tfSelect.title = "timeframe";
    for (const t of ["1m", "5m", "15m", "30m", "1h", "4h", "1D", "1W", "1M"]) {
      const opt = new Option(t, t);
      if (t === this.timeframe) opt.selected = true;
      this.tfSelect.append(opt);
    }
    this.tfSelect.addEventListener("change", () => {
      this.setTimeframe(this.tfSelect.value as Timeframe);
    });

    // Watchlist toggle in the pane header — always reachable, even in fullscreen
    const wlBtn = document.createElement("button");
    wlBtn.textContent = "WL";
    wlBtn.className = "kind-btn";
    wlBtn.title = "toggle watchlist panel";
    wlBtn.setAttribute("aria-label", "toggle watchlist");
    wlBtn.addEventListener("click", () => this.cb.onToggleWatchlist?.());
    this.wlBtn = wlBtn;

    const indBtn = document.createElement("button");
    indBtn.textContent = "ƒx Ind";
    indBtn.className = "kind-btn ind-btn";
    indBtn.title = "add / remove / edit indicators (51 built-in)";
    indBtn.setAttribute("aria-label", "add or remove indicators");
    indBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleIndicatorPanel();
    });
    this.indBtn = indBtn;

    // Session-breakout events panel (📋) — lists breakouts and lets you remove them
    const breakoutBtn = document.createElement("button");
    breakoutBtn.textContent = "📋";
    breakoutBtn.className = "kind-btn";
    breakoutBtn.title = "session breakout events";
    breakoutBtn.setAttribute("aria-label", "session breakout events");
    breakoutBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleBreakoutPanel();
    });
    this.breakoutBtn = breakoutBtn;

    const tvBtn = document.createElement("button");
    tvBtn.textContent = "TV";
    tvBtn.className = "kind-btn";
    tvBtn.title = "switch this pane to the TradingView widget";
    tvBtn.addEventListener("click", () => this.cb.onConvert?.(this.id, "tv"));

    const matrixBtn = document.createElement("button");
    matrixBtn.textContent = "M";
    matrixBtn.className = "kind-btn";
    matrixBtn.title = "toggle Matrix neon-green colors (same native data)";
    matrixBtn.setAttribute("aria-pressed", "false");
    matrixBtn.addEventListener("click", () => this.toggleMatrix());
    this.matrixBtn = matrixBtn;
    this.syncMatrixBtn();

    // per-symbol candle color picker (additive overlay on the active theme)
    const colorBtn = document.createElement("button");
    colorBtn.textContent = "CC";
    colorBtn.className = "kind-btn";
    colorBtn.title = "custom candle colors (up/down) for this symbol";
    colorBtn.setAttribute("aria-label", "custom candle colors");
    colorBtn.setAttribute("aria-haspopup", "dialog");
    colorBtn.setAttribute("aria-expanded", "false");
    colorBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleCandleColorPanel(colorBtn);
    });
    this.candleColorBtn = colorBtn;
    this.syncCandleColorBtn();

    this.priceEl = document.createElement("span");
    this.priceEl.className = "price";
    this.priceEl.textContent = "—";

    this.countdownEl = document.createElement("span");
    this.countdownEl.className = "countdown";
    this.countdownEl.title = "time until this candle closes";
    this.countdownEl.textContent = "—";

    const expand = document.createElement("button");
    expand.textContent = "⤢";
    expand.title = "fullscreen this pane (Esc or ⤡ to exit)";
    expand.className = "expand-btn";
    expand.addEventListener("click", () => this.toggleFullscreen());
    this.expandBtn = expand as HTMLButtonElement;

    const rm = document.createElement("button");
    rm.textContent = "×";
    rm.title = "remove pane";
    rm.addEventListener("click", () => this.remove());

    // bar-replay trigger (forex USD-leg pairs) — virtual trading only
    const replayBtn = document.createElement("button");
    replayBtn.textContent = "Replay";
    replayBtn.className = "kind-btn replay-btn";
    replayBtn.setAttribute("aria-label", "start bar replay backtest");
    replayBtn.hidden = true;
    replayBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.toggleReplay();
    });
    this.replayBtn = replayBtn;

    // IBKR standalone FX order ticket trigger
    const tradeBtn = document.createElement("button");
    tradeBtn.textContent = "Trade";
    tradeBtn.className = "kind-btn ib-trade-btn";
    tradeBtn.title = "Buy/Sell Stop or Limit order on IBKR (USD FX pair or US stock)";
    tradeBtn.setAttribute("aria-label", "place order on IBKR");
    tradeBtn.hidden = true;
    tradeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openTradeTicket();
    });
    this.tradeBtn = tradeBtn;

    this.headerEl.append(sym, this.tfSelect, this.wlBtn, indBtn, this.breakoutBtn, tvBtn, matrixBtn, colorBtn, replayBtn, tradeBtn, this.priceEl, this.countdownEl, expand, rm);
    this.wrap.append(this.headerEl);

    // active-indicator legend (chips with a remove ×) — hidden when none
    this.legendEl = document.createElement("div");
    this.legendEl.className = "ind-legend";
    this.legendEl.setAttribute("aria-label", "active indicators");
    this.wrap.append(this.legendEl);

    this.canvas = document.createElement("canvas");
    this.canvas.className = "panes-canvas";
    this.wrap.append(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;

    this.timezoneBtn = document.createElement("button");
    this.timezoneBtn.type = "button";
    this.timezoneBtn.className = "timezone-btn";
    this.timezoneBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openTimezoneMenu(this.timezoneBtn);
    });
    this.wrap.append(this.timezoneBtn);

    // horizontal history slider — only shown in fullscreen (CSS)
    this.hscrollEl = document.createElement("div");
    this.hscrollEl.className = "pane-hscroll";
    this.hscrollInput = document.createElement("input");
    this.hscrollInput.type = "range";
    this.hscrollInput.className = "pane-hscroll-range";
    this.hscrollInput.min = "0";
    this.hscrollInput.step = "1";
    this.hscrollInput.value = "0";
    this.hscrollInput.title = "drag left for older bars · drag right for newer bars";
    this.hscrollInput.setAttribute("aria-label", "scroll chart history");
    this.hscrollInput.addEventListener("input", () => this.onHscrollInput());
    this.hscrollEl.append(this.hscrollInput);
    this.wrap.append(this.hscrollEl);

    // live IBKR order/position actions for this pane's FX pair
    this.ibStripEl = document.createElement("div");
    this.ibStripEl.className = "ib-strip";
    this.ibStripEl.hidden = true;
    this.ibStripEl.setAttribute("aria-label", "IBKR open orders and position");
    this.ibStripEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.wrap.append(this.ibStripEl);

    // bar-replay control strip (virtual trades only)
    this.replayBarEl = document.createElement("div");
    this.replayBarEl.className = "replay-bar";
    this.replayBarEl.hidden = true;
    this.replayBarEl.setAttribute("aria-label", "bar replay controls");
    this.replayBarEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.replayBarEl.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    this.replayBarEl.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button[data-a]") as HTMLButtonElement | null;
      if (!btn || btn.disabled) return;
      this.onReplayAction(btn.dataset.a || "");
    });
    this.replayBarEl.addEventListener("change", (e) => {
      const el = e.target as HTMLElement;
      if (el instanceof HTMLSelectElement) {
        if (el.dataset.r === "speed") this.onReplaySpeedChange(Number(el.value));
        return;
      }
      if (el instanceof HTMLInputElement) this.applyReplaySettingsFromInputs();
    });
    this.wrap.append(this.replayBarEl);

    // Tooltip for date/time when hovering candles
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointercancel", this.onPointerUp);
    this.canvas.addEventListener("pointerleave", this.onPointerLeave);
    this.canvas.addEventListener("dblclick", this.onDoubleClick);
    this.canvas.tabIndex = 0;
    this.canvas.addEventListener("keydown", this.onCanvasKeyDown);
    this.canvas.addEventListener("contextmenu", (e) => {
      if (this.drawTool !== "cross" || this.pending.length || this.brushPts || this.overPriceAxis(e.clientX)
        || this.shapeIndexAt(e.clientX, e.clientY) >= 0) e.preventDefault();
    });

    this.resizeObs = new ResizeObserver(() => this.requestFitAndDraw());
    this.resizeObs.observe(this.wrap);
  }

  // ─── lifecycle ─────────────────────────────────────────────────────
  private requestFitAndDraw(): void {
    if (this.rafScheduled) return;
    this.rafScheduled = true;
    requestAnimationFrame(() => {
      this.rafScheduled = false;
      this.fitCanvas();
      this.draw();
    });
  }

  /** CSS box of the canvas (already excludes the header and, in fullscreen, the slider row) */
  private canvasBox(): { w: number; h: number } {
    const r = this.canvas.getBoundingClientRect();
    return { w: Math.max(200, Math.round(r.width)), h: Math.max(140, Math.round(r.height)) };
  }

  private fitCanvas(): void {
    const dpr = window.devicePixelRatio || 1;
    const { w, h } = this.canvasBox();
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  async load(): Promise<void> {
    const seq = ++this.loadSeq;
    if (this.replay) this.clearReplayState();
    // Cancel the previous symbol/timeframe's live feeds immediately. Without
    // this, a slow websocket or poll can keep writing old bars into the chart
    // after a timeframe switch and make the pane look frozen.
    this.closeLiveFeed();
    this.stopYahooPoll();
    this.stopIbPoll();
    this.cb.onStatus(`Loading ${this.symbol} ${this.timeframe}…`);
    try {
      const r = await loadHistory(this.symbol, this.timeframe);
      if (seq !== this.loadSeq) return;
      this.candles = normalizeCandles(r.candles);
      // Fit the initial zoom to what the feed actually returned. A fresh IB FX
      // session can contain fewer than 20 bars; with the old fixed 160-bar
      // default, wheel and drag had nothing to change and looked dead.
      this.defaultVisibleBars = Math.max(MIN_VISIBLE_BARS, Math.min(DEFAULT_VISIBLE_BARS, this.candles.length));
      this.visibleBars = this.defaultVisibleBars;
      this.fxLiveOnly = false;
      this.flatBase = null;
      this.fxBuckets.clear();
      this.fxSeenV.clear();
      this.lastError = null;
      this.recomputeIndicators();
      this.renderLegend();
      this.offsetBars = 0;
      this.futureBars = DEFAULT_FUTURE_BARS;
      this.priceOffset = 0;
      const histLast = this.candles[this.candles.length - 1];
      if (histLast) checkPrice(this.symbol, histLast.c);
      this.closeLiveFeed();
      this.stopIbPoll();
      this.ibLastSync = 0;
      if (r.source === "binance") {
        this.startLiveFeed(seq);
      } else if (r.source === "ib") {
        const fxNow = /^[A-Za-z]{6}=X$/.test(this.symbol);
        if (fxNow && ["1m", "5m", "15m", "30m", "1h", "4h"].includes(this.timeframe)) {
          this.enterFxLiveMode();
        } else {
          this.startIbPoll(seq);
        }
      } else {
        const fxNow = /^[A-Za-z]{6}=X$/.test(this.symbol);
        if (fxNow && ["1m", "5m", "15m", "30m", "1h"].includes(this.timeframe)) {
          this.enterFxLiveMode();
        } else {
          this.startYahooPoll(seq);
        }
      }
      this.draw();
      // If the live feed never emits a tick, don't leave "Loading…" on screen.
      this.cb.onStatus(`${r.note} · ${this.symbol} ${this.timeframe}`);
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.lastError = (err as Error).message.slice(0, 160);
      this.cb.onStatus(`ERR ${this.symbol}: ${this.lastError}`);
      this.requestFitAndDraw();
    }
  }

  /** Re-fetch history and restart live feeds without losing zoom/pan. */
  async reloadKeepingView(): Promise<void> {
    const bars = this.visibleBars;
    const offset = this.offsetBars;
    await this.load();
    const maxBars = Math.max(MIN_VISIBLE_BARS, this.candles.length);
    this.visibleBars = Math.min(bars, maxBars);
    this.offsetBars = Math.min(offset, this.futureBars);
    this.draw();
  }

  private startLiveFeed(seq: number = this.loadSeq): void {    this.closeLiveFeed();
    try {
      this.wsHandle = openBinanceKlineStream(this.symbol, this.timeframe, (b) => {
        if (seq !== this.loadSeq) return;
        const last = this.candles[this.candles.length - 1];
        const bar: Candle = { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
        if (last && Math.floor(last.t / 1000) === Math.floor(bar.t / 1000)) {
          this.candles[this.candles.length - 1] = bar;
        } else {
          this.candles.push(bar);
          if (this.candles.length > 2000) this.candles.shift();
        }
        this.recomputeIndicators();
        checkPrice(this.symbol, bar.c);
        this.draw();
        this.cb.onStatus(`LIVE ${this.symbol} ${this.timeframe}${b.closed ? " · closed bar" : ""}`);
      });
    } catch {
      /* WS unavailable — stay on history data */
    }
  }

  private closeLiveFeed(): void {
    if (this.wsHandle) {
      try { this.wsHandle.close(); } catch { /* noop */ }
      this.wsHandle = null;
    }
  }

  // ─── Yahoo polling (snapshot data, refreshed on an interval) ───────
  private startYahooPoll(seq: number = this.loadSeq): void {
    this.stopYahooPoll();
    this.yahooPollTimer = window.setInterval(() => { void this.pollYahoo(seq); }, YAHOO_POLL_MS);
  }

  private stopYahooPoll(): void {
    if (this.yahooPollTimer !== null) {
      window.clearInterval(this.yahooPollTimer);
      this.yahooPollTimer = null;
    }
  }

  // ─── IB polling (live 1m bar aggregated from gateway ticks) ─────────
  private startIbPoll(seq: number = this.loadSeq): void {
    this.stopIbPoll();
    this.ibPollTimer = window.setInterval(() => { void this.pollIb(seq); }, 1000);
  }

  private stopIbPoll(): void {
    if (this.ibPollTimer !== null) {
      window.clearInterval(this.ibPollTimer);
      this.ibPollTimer = null;
    }
  }

  private mergeCandles(fresh: Candle[]): void {
    if (fresh.length === 0) return;
    const byT = new Map<number, Candle>();
    for (const c of this.candles) byT.set(c.t, c);
    for (const c of fresh) byT.set(c.t, c);
    const merged = [...byT.values()].sort((a, b) => a.t - b.t);
    this.candles = merged.length > MAX_BARS ? merged.slice(-MAX_BARS) : merged;
  }

  private async pollIb(seq: number = this.loadSeq): Promise<void> {
    const symbol = this.symbol;
    const tf = this.timeframe;
    const stale = (): boolean => seq !== this.loadSeq || symbol !== this.symbol || tf !== this.timeframe;
    try {
      if (stale()) return;
      // periodic full resync so closed bars and gaps are corrected
      if (!this.fxLiveOnly && Date.now() - this.ibLastSync > 30_000) {
        this.ibLastSync = Date.now();
        try {
          const full = await loadIbHistory(symbol, tf);
          if (stale()) return;
          this.mergeCandles(full);
        } catch { /* keep current bars */ }
      }
      const bars = await loadIbCandles(symbol);
      if (stale() || bars.length === 0) return;
      if (this.fxLiveOnly) {
        this.updateFxBuckets(bars);
      } else {
        this.mergeCandles(bars);
      }
      this.lastError = null;
      this.recomputeIndicators();
      const last = bars[bars.length - 1];
      checkPrice(symbol, last.c);
      this.draw();
      const liveLabel = this.fxLiveOnly
        ? last.delayed === true ? "DELAYED IB feed" : last.delayed === false ? "LIVE IB feed" : "IB feed type unknown"
        : "IB";
      this.cb.onStatus(`IB ${symbol} ${tf} · ${liveLabel} · ${new Date(last.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}`);
    } catch (err) {
      if (stale()) return;
      this.cb.onStatus(`IB ${symbol} poll failed — is TWS/IB Gateway running? ${(err as Error).message.slice(0, 90)}`);
    }
  }

  private async pollYahoo(seq: number = this.loadSeq): Promise<void> {
    const symbol = this.symbol;
    const tf = this.timeframe;
    const stale = (): boolean => seq !== this.loadSeq || symbol !== this.symbol || tf !== this.timeframe;
    try {
      if (stale()) return;
      const fresh = await loadYahooRefresh(symbol, tf);
      if (stale()) return;
      if (fresh.length === 0) {
        console.warn(`[pane ${symbol} ${tf}] empty poll response — keeping ${this.candles.length} existing bars`);
        return;
      }
      const intraday = ["1m", "5m", "15m", "30m", "1h", "4h"].includes(tf);
      if (intraday && this.candles.length > 0) {
        // merge polled bars into existing history by timestamp
        const byT = new Map<number, Candle>();
        for (const c of this.candles) byT.set(c.t, c);
        for (const c of fresh) byT.set(c.t, c);
        const merged = [...byT.values()].sort((a, b) => a.t - b.t);
        this.candles = merged.length > MAX_BARS ? merged.slice(-MAX_BARS) : merged;
      } else {
        this.candles = fresh;
      }
      this.lastError = null;
      this.recomputeIndicators();
      const pollLast = this.candles[this.candles.length - 1];
      if (pollLast) checkPrice(symbol, pollLast.c);
      // keep the user's visible offset but redraw everything incl. price axis
      this.draw();
      const last = this.candles[this.candles.length - 1];
      if (last) this.cb.onStatus(`Yahoo ${symbol} ${tf} · last ${new Date(last.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })} · 5s refresh`);
    } catch (err) {
      if (stale()) return;
      console.warn(`[pane ${symbol} ${tf}] poll failed: ${(err as Error).message}`);
    }
  }

  /** Keep IB history as the baseline and replace its current bucket with live IB ticks. */
  private enterFxLiveMode(): void {
    this.fxLiveOnly = true;
    this.flatBase = this.candles.slice();
    this.restoreFxLive();
    this.rebuildFxCandles();
    this.startIbPoll();
    this.cb.onStatus(
      `${this.symbol} ${this.timeframe} · FX candles from IB history and ticks`
    );
  }

  private fxLiveKey(): string { return `fxlive:${this.symbol}:${this.timeframe}`; }

  private restoreFxLive(): void {
    this.fxBuckets.clear();
    this.fxSeenV.clear();
    try {
      const raw = window.localStorage.getItem(this.fxLiveKey());
      if (!raw) return;
      const parsed = JSON.parse(raw) as { buckets?: [number, Candle][]; seen?: [number, number][] } | null;
      const cutoff = Date.now() - 72 * 3600_000;
      if (parsed?.buckets) {
        for (const [t, b] of parsed.buckets) {
          if (Number(t) >= cutoff && b && typeof b.o === "number" && typeof b.c === "number") {
            this.fxBuckets.set(Number(t), b);
          }
        }
      }
      if (parsed?.seen) {
        for (const [t, v] of parsed.seen) {
          if (Date.now() - Number(t) < 5 * 60_000) this.fxSeenV.set(Number(t), Number(v));
        }
      }
    } catch { /* storage unavailable — start empty */ }
  }

  private saveFxLive(): void {
    try {
      const buckets = [...this.fxBuckets.entries()].slice(-4000);
      const seen = [...this.fxSeenV.entries()].slice(-8);
      window.localStorage.setItem(this.fxLiveKey(), JSON.stringify({ buckets, seen }));
    } catch { /* storage unavailable — ignore */ }
  }

  private updateFxBuckets(bars: Candle[]): void {
    const tfMs = TF_MS[this.timeframe] ?? 60_000;
    for (const c of bars) {
      if (![c.o, c.h, c.l, c.c].every(Number.isFinite)) continue;
      const bT = Math.floor(c.t / tfMs) * tfMs;
      const seen = this.fxSeenV.get(c.t) ?? 0;
      const deltaV = Math.max(0, (Number(c.v) || 0) - seen);
      this.fxSeenV.set(c.t, Math.max(0, Number(c.v) || 0));
      const b = this.fxBuckets.get(bT);
      if (!b) {
        this.fxBuckets.set(bT, { t: bT, o: c.o, h: c.h, l: c.l, c: c.c, v: deltaV });
      } else {
        if (c.h > b.h) b.h = c.h;
        if (c.l < b.l) b.l = c.l;
        b.c = c.c;
        b.v = Math.max(0, b.v) + deltaV;
      }
    }
    const cutoff = Date.now() - 72 * 3600_000;
    for (const k of this.fxBuckets.keys()) if (k < cutoff) this.fxBuckets.delete(k);
    this.rebuildFxCandles();
    this.saveFxLive();
  }

  /** Replace historical bars covered by live buckets with the aggregated IB bars. */
  private rebuildFxCandles(): void {
    const tfMs = TF_MS[this.timeframe] ?? 60_000;
    const real = [...this.fxBuckets.values()];
    const covered = new Set<number>();
    for (const b of real) for (let t = b.t; t < b.t + tfMs; t += 60_000) covered.add(t);
    const base = (this.flatBase ?? []).filter((b) => !covered.has(b.t));
    this.candles = [...base, ...real].sort((a, b) => a.t - b.t);
    if (this.candles.length > MAX_BARS) this.candles = this.candles.slice(-MAX_BARS);
  }

  toggleFullscreen(): void {
    this.fullscreen = !this.fullscreen;
    this.wrap.classList.toggle("fullscreen", this.fullscreen);
    this.expandBtn.textContent = this.fullscreen ? "⤡" : "⤢";
    this.expandBtn.title = this.fullscreen ? "exit fullscreen (Esc)" : "fullscreen this pane (Esc / ⤡)";
    this.cb.onStatus(this.fullscreen ? `⛶ ${this.symbol} — Esc or ⤡ to exit fullscreen` : "Back in grid view");
    this.updateFsBadge();
    // element resized via CSS → ResizeObserver fires and refits canvas;
    // the explicit refit also reserves/unreserves the slider row immediately
    this.requestFitAndDraw();
  }

  // ─── fullscreen history slider ─────────────────────────────────────
  /** Keep the slider in sync: 0 = oldest history (left), max = newest (right). */
  private syncHscroll(): void {
    if (!this.hscrollInput) return;
    const total = this.candles.length;
    const n = Math.min(this.visibleBars, total);
    const maxOffset = Math.max(0, total - n);
    this.offsetBars = Math.max(0, Math.min(maxOffset, this.offsetBars));
    this.hscrollInput.max = String(maxOffset);
    this.hscrollInput.value = String(maxOffset - this.offsetBars);
    this.hscrollInput.disabled = maxOffset <= 0;
  }

  private onHscrollInput(): void {
    const total = this.candles.length;
    const n = Math.min(this.visibleBars, total);
    const maxOffset = Math.max(0, total - n);
    const v = Math.max(0, Math.min(maxOffset, Math.round(Number(this.hscrollInput.value) || 0)));
    // the slider counts from the oldest bar: dragging right → newer bars
    this.offsetBars = maxOffset - v;
    // keep the usual right margin so the newest candle isn't clipped at the axis
    this.futureBars = DEFAULT_FUTURE_BARS;
    this.draw();
  }

  /** Refresh the fullscreen badge (symbol + timeframe) — call after the
     *  symbol or timeframe changes so the overlay never shows stale text. */
  refreshFsBadge(): void { this.updateFsBadge(); }
  private updateFsBadge(): void {
    if (this.fullscreen) {
      if (!this.fsBadge) {
        this.fsBadge = document.createElement("div");
        this.fsBadge.className = "fs-badge";
        this.fsBadge.setAttribute("aria-hidden", "true");
      }
      const badgeHost = document.getElementById("fullscreenBadgeHost");
      if (!badgeHost) throw new Error("Fullscreen badge host is missing from the top bar.");
      badgeHost.hidden = false;
      badgeHost.append(this.fsBadge);
      this.fsBadge.textContent = `${this.symbol}  ${this.timeframe}`;
    } else if (this.fsBadge) {
      this.removeFsBadge();
    }
  }

  private removeFsBadge(): void {
    if (!this.fsBadge) return;
    this.fsBadge.remove();
    this.fsBadge = null;
    const badgeHost = document.getElementById("fullscreenBadgeHost");
    if (badgeHost && !badgeHost.querySelector(".fs-badge")) badgeHost.hidden = true;
  }

  // ─── indicators ────────────────────────────────────────────────────
  private indStorageKey(): string { return `multi-chart:inds:${this.symbol.toUpperCase()}`; }

  /** Load the active ids and their saved parameter overrides. */
  private readIndicatorState(): { ids: string[]; params: Map<string, IndParams>; hidden: Set<string> } {
    const params = new Map<string, IndParams>();
    const hidden = new Set<string>();
    try {
      const raw = window.localStorage.getItem(this.indStorageKey());
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        // v2: { v: 2, ids: string[], params: { [id]: IndParams }, hidden: string[] }
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = parsed as { ids?: unknown; params?: unknown; hidden?: unknown };
          const ids = Array.isArray(obj.ids)
            ? obj.ids.filter((x): x is string => typeof x === "string" && indicatorById.has(x))
            : [...DEFAULT_INDICATORS];
          if (Array.isArray(obj.hidden)) {
            for (const id of obj.hidden) {
              if (typeof id === "string" && ids.includes(id)) hidden.add(id);
            }
          }
          if (obj.params && typeof obj.params === "object") {
            for (const [id, rawParams] of Object.entries(obj.params as Record<string, unknown>)) {
              const def = indicatorById.get(id);
              if (!def || !rawParams || typeof rawParams !== "object") continue;
              const values: IndParams = {};
              for (const param of def.params) {
                const v = (rawParams as Record<string, unknown>)[param.key];
                if (typeof v === typeof param.default) values[param.key] = v as IndParamValue;
              }
              // Volume profiles used to grow from the right edge; flip saved
              // profiles to the new left-side placement on first load.
              if (id === "volprofile" && values.placeRight === true) values.placeRight = false;
              params.set(id, values);
            }
          }
          return { ids, params, hidden };
        }
        // v1 migration: bare array of ids
        if (Array.isArray(parsed)) {
          return {
            ids: parsed.filter((x): x is string => typeof x === "string" && indicatorById.has(x)),
            params,
            hidden,
          };
        }
      }
    } catch { /* storage blocked — use defaults */ }
    return { ids: [...DEFAULT_INDICATORS], params, hidden };
  }

  private saveActiveIndicators(): void {
    try {
      const params: Record<string, IndParams> = {};
      for (const id of this.activeIds) {
        const p = this.paramsById.get(id);
        if (p && Object.keys(p).length) params[id] = p;
      }
      window.localStorage.setItem(
        this.indStorageKey(),
        JSON.stringify({
          v: 2,
          ids: this.activeIds,
          params,
          hidden: [...this.hiddenIds].filter((id) => this.activeIds.includes(id)),
        }),
      );
    } catch { /* ignore */ }
  }

  /** Fully-resolved parameter values for one indicator (defaults + overrides). */
  private paramValues(id: string): IndParams {
    const def = indicatorById.get(id);
    if (!def) return {};
    return { ...defaultParams(def), ...(this.paramsById.get(id) ?? {}) };
  }

  /** Recompute every active indicator against the current candle array. */
  private recomputeIndicators(): void {
    this.outputs.clear();
    if (this.candles.length === 0) {
      this.updateBreakoutButton();
      return;
    }
    for (const id of this.activeIds) {
      const def = indicatorById.get(id);
      if (!def) continue;
      try { this.outputs.set(id, def.compute(this.candles, this.paramValues(id))); } catch { /* skip broken output */ }
    }
    this.notifyBreakoutEvents();
    this.updateBreakoutButton();
    if (this.breakoutPanel) this.renderBreakoutPanelList();
  }

  /** How many oscillator strips fit comfortably in this pane's current height. */
  private maxOscillatorPanes(): number {
    const h = this.canvasBox().h;
    return Math.max(1, Math.min(8, Math.floor((h * 0.45) / 34)));
  }

  /** Open the indicator picker (used by the top-toolbar Indicators button). */
  openIndicatorPanel(): void {
    if (!this.indPanel) this.toggleIndicatorPanel();
  }

  addIndicator(id: string): void {
    const def = indicatorById.get(id);
    if (!def || this.activeIds.includes(id)) return;
    if (def.kind === "oscillator") {
      const activeOsc = this.activeIds.filter((x) => indicatorById.get(x)?.kind === "oscillator").length;
      const max = this.maxOscillatorPanes();
      if (activeOsc >= max) {
        this.cb.onStatus(`This pane fits ${max} oscillator pane(s) — remove one before adding ${def.short}`);
        return;
      }
    }
    this.activeIds.push(id);
    this.hiddenIds.delete(id);
    this.recomputeIndicators();
    this.saveActiveIndicators();
    this.renderLegend();
    this.syncPanelItem(id);
    this.requestFitAndDraw();
    this.cb.onStatus(`Added ${def.name}${def.kind === "oscillator" ? " — its own pane below the chart" : " — drawn on the price chart"}`);
  }

  removeIndicator(id: string): void {
    const idx = this.activeIds.indexOf(id);
    if (idx < 0) return;
    if (this.settingsId === id) this.closeIndicatorSettings();
    const def = indicatorById.get(id);
    this.activeIds.splice(idx, 1);
    this.hiddenIds.delete(id);
    this.outputs.delete(id);
    this.saveActiveIndicators();
    this.renderLegend();
    this.syncPanelItem(id);
    this.requestFitAndDraw();
    if (def) this.cb.onStatus(`Removed ${def.name}`);
  }

  private syncPanelItem(id: string): void {
    const item = this.indPanel?.querySelector<HTMLElement>(`.ind-item[data-id="${id}"]`);
    if (!item) return;
    const active = this.activeIds.includes(id);
    item.classList.toggle("active", active);
    const eye = item.querySelector<HTMLElement>(".ind-item-eye");
    if (eye) {
      const hidden = this.hiddenIds.has(id);
      eye.style.display = active ? "" : "none";
      eye.textContent = hidden ? "🙈" : "👁";
      eye.title = `${hidden ? "show" : "hide"} ${indicatorById.get(id)?.name ?? id}`;
      eye.setAttribute("aria-label", eye.title);
      eye.classList.toggle("off", hidden);
    }
  }

  private toggleIndicatorVisibility(id: string): void {
    if (!this.activeIds.includes(id)) return;
    if (this.hiddenIds.has(id)) this.hiddenIds.delete(id);
    else this.hiddenIds.add(id);
    this.saveActiveIndicators();
    this.renderLegend();
    this.syncPanelItem(id);
    this.requestFitAndDraw();
  }

  private toggleIndicator(id: string, item?: HTMLElement): void {
    if (this.activeIds.includes(id)) this.removeIndicator(id);
    else this.addIndicator(id);
    item?.classList.toggle("active", this.activeIds.includes(id));
  }

  private renderLegend(): void {
    if (!this.legendEl) return;
    this.legendEl.textContent = "";
    const defs = this.activeIds
      .map((id) => indicatorById.get(id))
      .filter((d): d is IndicatorDef => !!d);
    this.legendEl.style.display = defs.length ? "flex" : "none";
    for (const def of defs) {
      const chip = document.createElement("span");
      chip.className = "ind-chip";
      chip.dataset.id = def.id;
      chip.title = def.name;
      const hidden = this.hiddenIds.has(def.id);
      chip.classList.toggle("is-hidden", hidden);
      const out = this.outputs.get(def.id);
      const color = out?.plots[0]?.color ?? (def.kind === "overlay" ? "#2962ff" : "#9c27b0");
      const dot = document.createElement("span");
      dot.className = "ind-dot";
      dot.style.background = color;
      const label = document.createElement("span");
      label.className = "ind-chip-label";
      label.textContent = out?.label ?? def.short;
      const eye = document.createElement("button");
      eye.className = "ind-chip-eye" + (hidden ? " off" : "");
      eye.textContent = "👁";
      eye.title = `${hidden ? "show" : "hide"} ${def.name}`;
      eye.setAttribute("aria-label", eye.title);
      eye.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleIndicatorVisibility(def.id);
      });
      const gear = document.createElement("button");
      gear.className = "ind-chip-gear";
      gear.textContent = "⚙";
      gear.title = `edit settings for ${def.name}`;
      gear.dataset.id = def.id;
      gear.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleIndicatorSettings(def.id, gear);
      });
      const x = document.createElement("button");
      x.className = "ind-chip-x";
      x.textContent = "×";
      x.title = `remove ${def.name}`;
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        this.removeIndicator(def.id);
      });
      chip.append(dot, label, eye, gear, x);
      this.legendEl.append(chip);
    }
  }

  private onDocPointerDown = (e: PointerEvent): void => {
    if (!this.indPanel) return;
    const t = e.target as Node;
    if (this.indPanel.contains(t) || this.indBtn.contains(t)) return;
    this.closeIndicatorPanel();
  };

  private onDocKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && this.indPanel) {
      e.stopPropagation();
      this.closeIndicatorPanel();
    }
  };

  private toggleIndicatorPanel(): void {
    if (this.indPanel) { this.closeIndicatorPanel(); return; }

    const panel = document.createElement("div");
    panel.className = "ind-panel";
    panel.addEventListener("click", (e) => e.stopPropagation());

    const head = document.createElement("div");
    head.className = "ind-panel-head";
    const title = document.createElement("span");
    title.textContent = `Indicators · ${INDICATOR_DEFS.length}`;
    const favBtn = document.createElement("button");
    favBtn.className = "ind-panel-fav" + (this.favOnly ? " active" : "");
    favBtn.textContent = "★";
    favBtn.title = "show favorites only";
    favBtn.setAttribute("aria-label", "show favorites only");
    favBtn.addEventListener("click", () => {
      this.favOnly = !this.favOnly;
      favBtn.classList.toggle("active", this.favOnly);
      this.renderIndicatorPanelList();
    });
    const close = document.createElement("button");
    close.className = "ind-panel-close";
    close.textContent = "×";
    close.title = "close indicator list";
    close.addEventListener("click", () => this.closeIndicatorPanel());
    head.append(title, favBtn, close);

    const searchWrap = document.createElement("div");
    searchWrap.className = "ind-panel-search";
    const search = document.createElement("input");
    search.type = "search";
    search.placeholder = "Search indicators…";
    search.setAttribute("aria-label", "search indicators");
    search.addEventListener("input", () => this.renderIndicatorPanelList());
    searchWrap.append(search);

    const body = document.createElement("div");
    body.className = "ind-panel-body";

    panel.append(head, searchWrap, body);
    // Fill the list first: the positioning pass below measures this real height.
    this.indPanel = panel;
    this.indSearch = search;
    this.renderIndicatorPanelList();
    // Position the panel relative to the viewport (fixed) so it isn't clipped
    // by the pane's overflow:hidden. Align it under the indBtn, but keep it
    // inside the usable viewport (account for left rail/sidebar).
    const btnRect = this.indBtn.getBoundingClientRect();
    const w = Math.min(300, Math.max(220, window.innerWidth * 0.85));
    // Compute left rail width from body classes
    const docBody = document.body;
    const railCollapsed = docBody.classList.contains("rail-collapsed");
    const wlOpen = docBody.classList.contains("wl-open");
    const railWidth = wlOpen ? 232 : (railCollapsed ? 34 : 78);
    const minLeft = railWidth + 8;
    const maxLeft = window.innerWidth - w - 8;
    const left = Math.max(minLeft, Math.min(btnRect.left, maxLeft));
    const top = btnRect.bottom + 4;
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.right = "auto";
    document.body.append(panel);
    // If the button sits low in a pane, lift the dropdown so its bottom stays on
    // screen — otherwise the last categories (Volatility, Volume, …) get cut off.
    const margin = 8;
    const pr = panel.getBoundingClientRect();
    if (pr.bottom > window.innerHeight - margin) {
      const lift = Math.min(pr.bottom - (window.innerHeight - margin), Math.max(0, pr.top - margin));
      if (lift > 0) panel.style.top = `${pr.top - lift}px`;
    }
    window.setTimeout(() => search.focus(), 0);
    document.addEventListener("pointerdown", this.onDocPointerDown, true);
    document.addEventListener("keydown", this.onDocKeyDown, true);
    this.cb.onStatus(`${INDICATOR_DEFS.length} indicators — click any row to add or remove it`);
  }

  /** Rebuild the picker list: starred indicators first, optional favorites-only view. */
  private renderIndicatorPanelList(): void {
    const body = this.indPanel?.querySelector<HTMLElement>(".ind-panel-body");
    if (!body) return;
    const q = (this.indSearch?.value ?? "").trim().toLowerCase();
    const favs = favoriteIds();
    const matches = (d: IndicatorDef) => !q || `${d.name} ${d.short} ${d.category}`.toLowerCase().includes(q);
    const favDefs = INDICATOR_DEFS.filter((d) => favs.has(d.id) && matches(d));
    body.textContent = "";

    const addGroup = (label: string, defs: IndicatorDef[]) => {
      if (defs.length === 0) return;
      const group = document.createElement("div");
      group.className = "ind-group";
      const gh = document.createElement("div");
      gh.className = "ind-group-head";
      gh.textContent = label;
      group.append(gh);
      for (const def of defs) group.append(this.indicatorRow(def, favs));
      body.append(group);
    };

    addGroup(`★ Favorites · ${favDefs.length}`, favDefs);
    if (!this.favOnly) {
      for (const cat of INDICATOR_CATEGORIES) {
        addGroup(cat, INDICATOR_DEFS.filter((d) => d.category === cat && !favs.has(d.id) && matches(d)));
      }
    }
    if (body.childElementCount === 0) {
      const empty = document.createElement("div");
      empty.className = "ind-panel-empty";
      empty.textContent = this.favOnly && favs.size === 0
        ? "Star an indicator to save it here."
        : "No indicators match your search.";
      body.append(empty);
    }
  }

  /** One picker row; the star is a nested span so the row itself stays one button. */
  private indicatorRow(def: IndicatorDef, favs: Set<string>): HTMLElement {
    const item = document.createElement("div");
    item.className = "ind-item";
    item.dataset.id = def.id;
    item.dataset.search = `${def.name} ${def.short} ${def.category}`.toLowerCase();
    item.classList.toggle("active", this.activeIds.includes(def.id));
    item.setAttribute("role", "button");
    item.tabIndex = 0;

    const dot = document.createElement("span");
    dot.className = "ind-item-dot";
    dot.style.background = def.kind === "overlay" ? "#2962ff" : "#9c27b0";
    const name = document.createElement("span");
    name.className = "ind-item-name";
    name.textContent = def.name;

    const star = document.createElement("span");
    const isFav = favs.has(def.id);
    star.className = "ind-item-star" + (isFav ? " is-fav" : "");
    star.textContent = isFav ? "★" : "☆";
    star.title = isFav ? "remove from favorites" : "add to favorites";
    star.setAttribute("aria-label", star.title);
    star.setAttribute("role", "button");
    star.tabIndex = 0;
    const toggleFav = (e: Event) => {
      e.stopPropagation();
      const next = favoriteIds();
      if (next.has(def.id)) next.delete(def.id); else next.add(def.id);
      saveFavoriteIds(next);
    };
    star.addEventListener("click", toggleFav);
    star.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleFav(e); }
    });

    const badge = document.createElement("span");
    badge.className = "ind-item-badge";
    badge.textContent = def.kind === "overlay" ? "price" : "pane";

    const eye = document.createElement("span");
    eye.className = "ind-item-eye";
    eye.dataset.id = def.id;
    eye.setAttribute("role", "button");
    eye.tabIndex = 0;
    eye.style.display = this.activeIds.includes(def.id) ? "" : "none";
    const hidden = this.hiddenIds.has(def.id);
    eye.textContent = hidden ? "🙈" : "👁";
    eye.title = `${hidden ? "show" : "hide"} ${def.name}`;
    eye.setAttribute("aria-label", eye.title);
    eye.classList.toggle("off", hidden);
    const toggleEye = (e: Event) => {
      e.stopPropagation();
      if (!this.activeIds.includes(def.id)) return;
      this.toggleIndicatorVisibility(def.id);
    };
    eye.addEventListener("click", toggleEye);
    eye.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleEye(e); }
    });

    item.append(dot, name, star, eye, badge);
    item.addEventListener("click", () => this.toggleIndicator(def.id, item));
    item.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this.toggleIndicator(def.id, item); }
    });
    return item;
  }

  private closeIndicatorPanel(): void {
    document.removeEventListener("pointerdown", this.onDocPointerDown, true);
    document.removeEventListener("keydown", this.onDocKeyDown, true);
    this.indPanel?.remove();
    this.indPanel = null;
    this.indSearch = null;
  }

  // ─── session breakout events panel ──────────────────────────────────
  private onBreakoutDocPointerDown = (e: PointerEvent): void => {
    if (!this.breakoutPanel) return;
    const t = e.target as Node;
    if (this.breakoutPanel.contains(t) || this.breakoutBtn.contains(t)) return;
    this.closeBreakoutPanel();
  };

  private onBreakoutDocKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && this.breakoutPanel) {
      e.stopPropagation();
      this.closeBreakoutPanel();
    }
  };

  /** Visible indicator events (newest first), minus the ones hidden from the panel. */
  private breakoutEvents(): IndEvent[] {
    const out: IndEvent[] = [];
    for (const id of this.activeIds) {
      const events = this.outputs.get(id)?.events;
      if (events?.length) out.push(...events);
    }
    return out
      .filter((ev) => !this.removedBreakoutIds.has(ev.id))
      .sort((a, b) => b.time - a.time);
  }

  private updateBreakoutButton(): void {
    if (!this.breakoutBtn) return;
    const n = this.activeIds.includes("sessionbreakout") ? this.breakoutEvents().length : 0;
    this.breakoutBtn.textContent = n > 0 ? `📋 ${n > 99 ? "99+" : n}` : "📋";
    this.breakoutBtn.classList.toggle("has-events", n > 0);
    this.breakoutBtn.title = n > 0 ? `${n} session breakout events` : "session breakout events";
  }

  private toggleBreakoutPanel(): void {
    if (this.breakoutPanel) { this.closeBreakoutPanel(); return; }

    const panel = document.createElement("div");
    panel.className = "ind-panel breakout-panel";
    panel.addEventListener("click", (e) => e.stopPropagation());

    const head = document.createElement("div");
    head.className = "ind-panel-head";
    const title = document.createElement("span");
    title.textContent = "Session Breakouts";
    const count = document.createElement("span");
    count.className = "breakout-count";
    const close = document.createElement("button");
    close.className = "ind-panel-close";
    close.textContent = "×";
    close.title = "close breakout events";
    close.addEventListener("click", () => this.closeBreakoutPanel());
    head.append(title, count, close);

    const body = document.createElement("div");
    body.className = "ind-panel-body breakout-panel-body";
    panel.append(head, body);

    this.breakoutPanel = panel;
    this.renderBreakoutPanelList();
    this.positionFixedPanel(panel, this.breakoutBtn);
    document.addEventListener("pointerdown", this.onBreakoutDocPointerDown, true);
    document.addEventListener("keydown", this.onBreakoutDocKeyDown, true);
  }

  private renderBreakoutPanelList(): void {
    if (!this.breakoutPanel) return;
    const body = this.breakoutPanel.querySelector<HTMLElement>(".breakout-panel-body");
    if (!body) return;
    const events = this.activeIds.includes("sessionbreakout") ? this.breakoutEvents() : [];
    const count = this.breakoutPanel.querySelector<HTMLElement>(".breakout-count");
    if (count) count.textContent = String(events.length);

    body.textContent = "";
    if (events.length === 0) {
      const empty = document.createElement("div");
      empty.className = "ind-panel-empty";
      empty.textContent = this.activeIds.includes("sessionbreakout")
        ? "No session breakouts in the selected lookback."
        : "Add the Session Breakouts indicator to list events.";
      body.append(empty);
      return;
    }

    for (const ev of events) {
      const row = document.createElement("div");
      row.className = "breakout-row" + (ev.dir > 0 ? " up" : " down");

      const when = document.createElement("span");
      when.className = "breakout-when";
      const clock = document.createElement("b");
      clock.textContent = formatChartTime(ev.time);
      const day = document.createElement("small");
      day.textContent = formatChartDate(ev.time);
      when.append(clock, day);

      const text = document.createElement("span");
      text.className = "breakout-text";
      const label = document.createElement("b");
      label.textContent = ev.label;
      const detail = document.createElement("small");
      detail.textContent = `${ev.breakingSession} · ${fmtPrice(ev.level)} → ${fmtPrice(ev.breakoutPrice)}`;
      text.append(label, detail);

      const go = document.createElement("button");
      go.className = "breakout-go";
      go.textContent = "◎";
      go.title = "show this breakout on the chart";
      go.setAttribute("aria-label", "show this breakout on the chart");
      go.addEventListener("click", (e) => {
        e.stopPropagation();
        this.scrollToTime(ev.time);
      });

      const del = document.createElement("button");
      del.className = "breakout-del";
      del.textContent = "×";
      del.title = "hide this breakout";
      del.setAttribute("aria-label", "hide this breakout");
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        this.removedBreakoutIds.add(ev.id);
        this.renderBreakoutPanelList();
        this.updateBreakoutButton();
        this.requestFitAndDraw();
      });

      row.append(when, text, go, del);
      body.append(row);
    }
  }

  private closeBreakoutPanel(): void {
    document.removeEventListener("pointerdown", this.onBreakoutDocPointerDown, true);
    document.removeEventListener("keydown", this.onBreakoutDocKeyDown, true);
    this.breakoutPanel?.remove();
    this.breakoutPanel = null;
  }

  /** Fixed-position a popover under its header button, kept inside the viewport. */
  private positionFixedPanel(panel: HTMLElement, anchor: HTMLElement): void {
    const rect = anchor.getBoundingClientRect();
    const w = Math.min(340, Math.max(220, window.innerWidth * 0.85));
    const railCollapsed = document.body.classList.contains("rail-collapsed");
    const wlOpen = document.body.classList.contains("wl-open");
    const railWidth = wlOpen ? 232 : (railCollapsed ? 34 : 78);
    const minLeft = railWidth + 8;
    const maxLeft = window.innerWidth - w - 8;
    const left = Math.max(minLeft, Math.min(rect.left, maxLeft));
    panel.style.left = `${left}px`;
    panel.style.top = `${rect.bottom + 4}px`;
    panel.style.right = "auto";
    document.body.append(panel);
    // Lift the popover if the pane sits low in the viewport.
    const margin = 8;
    const pr = panel.getBoundingClientRect();
    if (pr.bottom > window.innerHeight - margin) {
      const lift = Math.min(pr.bottom - (window.innerHeight - margin), Math.max(0, pr.top - margin));
      if (lift > 0) panel.style.top = `${pr.top - lift}px`;
    }
  }

  /** Center the chart on a timestamp (used by the breakout panel jump buttons). */
  private scrollToTime(t: number): void {
    const total = this.candles.length;
    if (total === 0) return;
    let idx = this.candles.findIndex((c) => c.t >= t);
    if (idx < 0) idx = total - 1;
    const n = Math.min(this.visibleBars, total);
    const maxOffset = Math.max(0, total - n);
    this.offsetBars = Math.max(0, Math.min(maxOffset, Math.round(total - idx - n / 2)));
    this.futureBars = DEFAULT_FUTURE_BARS;
    this.syncHscroll();
    this.requestFitAndDraw();
  }

  /** Toast + chime for breakouts that appear on the newest bars (never for
   *  historical backfill, so adding the indicator can't spam dozens of alerts). */
  private notifyBreakoutEvents(): void {
    if (!this.activeIds.includes("sessionbreakout")) return;
    const events = this.outputs.get("sessionbreakout")?.events;
    if (!events?.length || !this.candles.length) return;
    const params = this.paramValues("sessionbreakout");
    const alerts = params.alerts !== false;
    const sound = params.sound !== false;
    const lastT = this.candles[this.candles.length - 1].t;
    const prevT = this.candles.length > 1 ? this.candles[this.candles.length - 2].t : lastT - 60_000;
    const freshFrom = lastT - Math.max(60_000, lastT - prevT) * 2;
    for (const ev of events) {
      if (this.notifiedEventIds.has(ev.id)) continue;
      this.notifiedEventIds.add(ev.id);
      if (!alerts || ev.time < freshFrom) continue;
      const side = ev.dir > 0 ? "high" : "low";
      const body = ev.sourceSession === "Daily"
        ? (ev.breakingSession === "Market"
          ? `Daily ${side} ${fmtPrice(ev.level)} taken out · ${fmtPrice(ev.breakoutPrice)}`
          : `Daily ${side} ${fmtPrice(ev.level)} taken out by ${ev.breakingSession} · ${fmtPrice(ev.breakoutPrice)}`)
        : `${ev.breakingSession} broke ${ev.sourceSession} ${side} ${fmtPrice(ev.level)} · ${fmtPrice(ev.breakoutPrice)}`;
      notifyEvent(
        ev.label,
        body,
        { sound },
      );
    }
  }

  // ─── indicator settings ────────────────────────────────────────────
  private settingsId: string | null = null;

  private settingsAnchor(id: string): HTMLElement | null {
    return this.legendEl?.querySelector<HTMLElement>(`.ind-chip-gear[data-id="${id}"]`) ?? null;
  }

  /** Open (or close) the settings popover for one active indicator. */
  private toggleIndicatorSettings(id: string, anchor: HTMLElement): void {
    if (this.settingsId === id && this.indSettings) {
      this.closeIndicatorSettings();
      return;
    }
    this.closeIndicatorSettings();
    const def = indicatorById.get(id);
    if (!def || !this.activeIds.includes(id)) return;

    const panel = document.createElement("div");
    panel.className = "ind-panel ind-settings";
    panel.addEventListener("click", (e) => e.stopPropagation());

    const head = document.createElement("div");
    head.className = "ind-panel-head";
    const title = document.createElement("span");
    title.textContent = `${def.name} · Settings`;
    const close = document.createElement("button");
    close.className = "ind-panel-close";
    close.textContent = "×";
    close.title = "close settings";
    close.addEventListener("click", () => this.closeIndicatorSettings());
    head.append(title, close);

    const body = document.createElement("div");
    body.className = "ind-settings-body";
    const values = this.paramValues(id);
    if (def.params.length === 0) {
      const none = document.createElement("div");
      none.className = "ind-param-hint";
      none.textContent = "This indicator has no adjustable parameters.";
      body.append(none);
    }
    for (const param of def.params) {
      const row = document.createElement("div");
      row.className = "ind-param-row";
      const lab = document.createElement("label");
      lab.className = "ind-param-label";
      lab.textContent = param.label;

      const current = values[param.key] ?? param.default;
      let apply: (v: IndParamValue) => void;

      if (param.type === "number") {
        const input = document.createElement("input");
        input.className = "ind-param-input";
        input.type = "number";
        input.step = String(param.step ?? 1);
        if (param.min !== undefined) input.min = String(param.min);
        if (param.max !== undefined) input.max = String(param.max);
        input.value = String(current);
        input.setAttribute("aria-label", param.label);
        input.addEventListener("change", () => {
          let v = Number(input.value);
          if (!Number.isFinite(v)) v = Number(param.default);
          if (param.min !== undefined) v = Math.max(param.min, v);
          if (param.max !== undefined) v = Math.min(param.max, v);
          input.value = String(v);
          apply(v);
        });
        row.append(lab, input);
        apply = (v) => this.setIndicatorParam(id, param.key, v);
      } else if (param.type === "color") {
        const text = document.createElement("input");
        text.className = "ind-param-input ind-param-color-text";
        text.type = "text";
        text.value = String(current);
        text.setAttribute("aria-label", param.label + " (CSS color)");
        const swatch = document.createElement("input");
        swatch.className = "ind-param-color";
        swatch.type = "color";
        swatch.value = this.hexColor(current, "#2962ff");
        swatch.title = "pick color";
        swatch.addEventListener("input", () => {
          text.value = swatch.value;
          apply(swatch.value);
        });
        text.addEventListener("change", () => {
          const v = text.value.trim();
          apply(v || String(param.default));
          swatch.value = this.hexColor(v, swatch.value);
        });
        row.append(swatch, lab, text);
        apply = (v) => this.setIndicatorParam(id, param.key, v);
      } else {
        const wrap = document.createElement("label");
        wrap.className = "ind-param-toggle";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = current === true;
        input.setAttribute("aria-label", param.label);
        input.addEventListener("change", () => apply(input.checked));
        const txt = document.createElement("span");
        txt.textContent = param.label;
        wrap.append(input, txt);
        row.append(wrap);
        apply = (v) => this.setIndicatorParam(id, param.key, v);
      }
      body.append(row);
    }

    const foot = document.createElement("div");
    foot.className = "ind-settings-foot";
    const reset = document.createElement("button");
    reset.className = "ind-settings-reset";
    reset.textContent = "Reset to defaults";
    reset.addEventListener("click", () => {
      this.paramsById.delete(id);
      this.saveActiveIndicators();
      this.recomputeIndicators();
      this.renderLegend();
      this.requestFitAndDraw();
      this.closeIndicatorSettings();
      this.toggleIndicatorSettings(id, this.settingsAnchor(id) ?? anchor);
      this.cb.onStatus(`${def.name} reset to defaults`);
    });
    const done = document.createElement("button");
    done.className = "ind-settings-done";
    done.textContent = "Done";
    done.addEventListener("click", () => this.closeIndicatorSettings());
    foot.append(reset, done);

    panel.append(head, body, foot);
    // place under the gear, clamped inside the usable viewport
    const anchorRect = anchor.getBoundingClientRect();
    const w = Math.min(320, Math.max(240, window.innerWidth * 0.85));
    const docBody = document.body;
    const railWidth = docBody.classList.contains("wl-open")
      ? 232
      : (docBody.classList.contains("rail-collapsed") ? 34 : 78);
    const left = Math.max(railWidth + 8, Math.min(anchorRect.left - 60, window.innerWidth - w - 8));
    const top = Math.min(anchorRect.bottom + 4, window.innerHeight - 120);
    panel.style.left = `${left}px`;
    panel.style.top = `${Math.max(8, top)}px`;
    panel.style.right = "auto";
    document.body.append(panel);
    this.indSettings = panel;
    this.settingsId = id;
    document.addEventListener("pointerdown", this.onSettingsPointerDown, true);
    document.addEventListener("keydown", this.onSettingsKeyDown, true);
  }

  /** Convert any CSS color string into #rrggbb for the native color swatch. */
  private hexColor(value: IndParamValue, fallback: string): string {
    const s = typeof value === "string" ? value.trim() : "";
    if (/^#[0-9a-f]{6}$/i.test(s)) return s;
    if (/^#[0-9a-f]{3}$/i.test(s)) {
      return "#" + s.slice(1).split("").map((c) => c + c).join("");
    }
    const m = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (m) {
      return "#" + [m[1], m[2], m[3]]
        .map((x) => Number(x).toString(16).padStart(2, "0"))
        .join("");
    }
    return fallback;
  }

  private openShapeProperties(shape: Shape, x: number, y: number): void {
    const panel = document.createElement("div");
    panel.className = "ind-panel ind-settings";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Drawing properties");
    panel.addEventListener("pointerdown", (e) => e.stopPropagation());

    const head = document.createElement("div");
    head.className = "ind-panel-head";
    const title = document.createElement("span");
    title.textContent = `${shape.kind === "fib" ? "Fib retracement" : shape.kind === "position" ? "Long/Short R:R" : shape.kind} · Properties`;
    const close = document.createElement("button");
    close.className = "ind-panel-close";
    close.type = "button";
    close.textContent = "×";
    close.title = "close properties";
    head.append(title, close);

    const body = document.createElement("div");
    body.className = "ind-settings-body";
    const updateShape = (update: (current: Shape) => void): void => {
      const current = this.shapes.find((item) => item.id === shape.id);
      if (!current) return;
      update(current);
      saveShapes(this.symbol, this.timeframe, this.shapes);
      this.requestFitAndDraw();
    };

    const makeColorRow = (
      labelText: string,
      ariaLabel: string,
      initialColor: string,
      apply: (current: Shape, value: string) => void,
    ): HTMLDivElement => {
      const row = document.createElement("div");
      row.className = "ind-param-row";
      const label = document.createElement("label");
      label.className = "ind-param-label";
      label.textContent = labelText;
      const input = document.createElement("input");
      input.className = "ind-param-color";
      input.type = "color";
      input.value = this.hexColor(initialColor, "#2962ff");
      input.setAttribute("aria-label", ariaLabel);
      input.addEventListener("input", () => updateShape((current) => apply(current, input.value)));
      row.append(label, input);
      return row;
    };

    const colorRow = makeColorRow(
      "Color",
      "Drawing color",
      shape.color,
      (current, value) => { current.color = value; },
    );

    const makeCheckRow = (
      labelText: string,
      ariaLabel: string,
      checked: boolean,
      apply: (current: Shape, value: boolean) => void,
    ): HTMLDivElement => {
      const row = document.createElement("div");
      row.className = "ind-param-row";
      const label = document.createElement("label");
      label.className = "ind-param-label";
      label.textContent = labelText;
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = checked;
      input.setAttribute("aria-label", ariaLabel);
      input.addEventListener("change", () => updateShape((current) => apply(current, input.checked)));
      row.append(label, input);
      return row;
    };

    const isFib = shape.kind === "fib";
    /** Replace a fib's levels/colors/widths/visibility/backgrounds, sorted by ratio. */
    const writeFibLevels = (
      current: Shape,
      levels: number[],
      colors: string[],
      widths: number[],
      hidden: boolean[],
      bgColors: string[],
    ): void => {
      const entries = levels.map((level, i) => ({
        level,
        color: colors[i] ?? FIB_COLORS[i % FIB_COLORS.length] ?? current.color,
        width: widths[i] ?? 1,
        hidden: hidden[i] === true,
        bgColor: bgColors[i] ?? colors[i] ?? current.color,
      }));
      entries.sort((a, b) => a.level - b.level);
      current.fibLevels = entries.map((e) => e.level);
      current.fibColors = entries.map((e) => e.color);
      current.fibWidths = entries.map((e) => e.width);
      current.fibHidden = entries.map((e) => e.hidden);
      current.fibBgColors = entries.map((e) => e.bgColor);
    };

    const fibLevelsBox = document.createElement("div");
    const fibAddRow = document.createElement("div");
    const renderFibLevels = (): void => {
      fibLevelsBox.replaceChildren();
      const current = this.shapes.find((item) => item.id === shape.id);
      if (!current) return;
      const cfg = fibConfig(current);

      // column captions: level · line color · background color
      const head = document.createElement("div");
      head.className = "fib-level-head";
      const headName = document.createElement("span");
      headName.className = "fib-level-head-name";
      headName.textContent = "Level";
      const headLine = document.createElement("span");
      headLine.textContent = "Line";
      const headBg = document.createElement("span");
      headBg.textContent = "BG";
      const headDel = document.createElement("span");
      head.append(headName, headLine, headBg, headDel);
      fibLevelsBox.append(head);

      cfg.levels.forEach((lv, index) => {
        const row = document.createElement("div");
        row.className = "ind-param-row fib-level-row";

        // checkbox: ticked = level shown, unticked = level removed from the chart
        const check = document.createElement("label");
        check.className = "fib-level-check";
        const toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.checked = !cfg.hidden[index];
        toggle.title = `show / hide ${fmtRatio(lv)} level`;
        toggle.setAttribute("aria-label", `Show Fibonacci ${fmtRatio(lv)} level`);
        toggle.addEventListener("change", () => {
          updateShape((item) => {
            const live = fibConfig(item);
            const hidden = [...live.hidden];
            hidden[index] = !toggle.checked;
            item.fibHidden = hidden;
          });
        });
        const name = document.createElement("span");
        name.textContent = fmtRatio(lv);
        check.append(toggle, name);

        const color = document.createElement("input");
        color.className = "ind-param-color";
        color.type = "color";
        color.value = this.hexColor(cfg.colors[index] ?? current.color, "#2962ff");
        color.title = `line color of ${fmtRatio(lv)} level`;
        color.setAttribute("aria-label", `Fibonacci ${fmtRatio(lv)} level color`);
        color.addEventListener("input", () => updateShape((item) => {
          const live = fibConfig(item);
          const colors = [...live.colors];
          colors[index] = color.value;
          item.fibColors = colors;
        }));

        // background band color (TradingView's second swatch on each level row)
        const bg = document.createElement("input");
        bg.className = "ind-param-color fib-level-bg";
        bg.type = "color";
        bg.value = this.hexColor(cfg.bgColors[index] ?? cfg.colors[index] ?? current.color, "#2962ff");
        bg.title = `background color between ${fmtRatio(lv)} and the next level`;
        bg.setAttribute("aria-label", `Fibonacci ${fmtRatio(lv)} background color`);
        bg.addEventListener("input", () => updateShape((item) => {
          const live = fibConfig(item);
          const bgColors = [...live.bgColors];
          bgColors[index] = bg.value;
          item.fibBgColors = bgColors;
          // recoloring a band implies the user wants to see backgrounds
          item.fibBackground = true;
        }));

        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "fib-level-remove";
        remove.textContent = "×";
        remove.title = `delete ${fmtRatio(lv)} level`;
        remove.setAttribute("aria-label", `Delete Fibonacci ${fmtRatio(lv)} level`);
        remove.disabled = cfg.levels.length <= 1;
        remove.addEventListener("click", () => {
          updateShape((item) => {
            const live = fibConfig(item);
            writeFibLevels(
              item,
              live.levels.filter((_, i) => i !== index),
              live.colors.filter((_, i) => i !== index),
              live.widths.filter((_, i) => i !== index),
              live.hidden.filter((_, i) => i !== index),
              live.bgColors.filter((_, i) => i !== index),
            );
          });
          renderFibLevels();
        });

        row.append(check, color, bg, remove);
        fibLevelsBox.append(row);
      });
    };

    if (isFib) {
      renderFibLevels();

      fibAddRow.className = "ind-param-row fib-level-add-row";
      const addLabel = document.createElement("label");
      addLabel.className = "ind-param-label";
      addLabel.textContent = "Add level";
      const addInput = document.createElement("input");
      addInput.className = "ind-param-input";
      addInput.type = "number";
      addInput.step = "0.001";
      addInput.placeholder = "0.786";
      addInput.setAttribute("aria-label", "New Fibonacci level ratio");
      const addButton = document.createElement("button");
      addButton.type = "button";
      addButton.className = "fib-level-add";
      addButton.textContent = "+";
      addButton.title = "add Fibonacci level";
      addButton.setAttribute("aria-label", "Add Fibonacci level");
      const addLevel = (): void => {
        const value = Number(addInput.value);
        if (addInput.value.trim() === "" || !Number.isFinite(value)) {
          addInput.focus();
          return;
        }
        const level = Math.round(value * 10000) / 10000;
        if (level < -100 || level > 100) {
          addInput.value = "";
          addInput.focus();
          return;
        }
        const current = this.shapes.find((item) => item.id === shape.id);
        if (!current) return;
        const live = fibConfig(current);
        if (live.levels.some((lv) => Math.abs(lv - level) < 1e-9)) {
          addInput.value = "";
          addInput.focus();
          return;
        }
        updateShape((item) => {
          const cfg = fibConfig(item);
          const nextWidth = cfg.widths[0] ?? item.width;
          // prefer a palette color that is not in use yet, so added levels stand out
          const used = new Set(cfg.colors.map((c) => c.toLowerCase()));
          const free = FIB_COLORS.find((c) => !used.has(c.toLowerCase()));
          const nextColor = free ?? FIB_COLORS[cfg.levels.length % FIB_COLORS.length] ?? item.color;
          writeFibLevels(
            item,
            [...cfg.levels, level],
            [...cfg.colors, nextColor],
            [...cfg.widths, nextWidth],
            [...cfg.hidden, false],
            [...cfg.bgColors, nextColor],
          );
        });
        addInput.value = "";
        addInput.focus();
        renderFibLevels();
      };
      addButton.addEventListener("click", addLevel);
      addInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          addLevel();
        }
      });
      fibAddRow.append(addLabel, addInput, addButton);
    }
    const profileColorRows = shape.kind === "volprofile"
      ? [
          makeColorRow(
            "Up-volume bars",
            "Up-volume bar color",
            shape.profileUpColor ?? palette().volUp,
            (current, value) => { current.profileUpColor = value; },
          ),
          makeColorRow(
            "Down-volume bars",
            "Down-volume bar color",
            shape.profileDownColor ?? palette().volDown,
            (current, value) => { current.profileDownColor = value; },
          ),
          makeColorRow(
            "POC",
            "POC color",
            shape.pocColor ?? "#ffd200",
            (current, value) => { current.pocColor = value; },
          ),
          makeColorRow(
            "VAH",
            "VAH color",
            shape.vahColor ?? "#ffd200",
            (current, value) => { current.vahColor = value; },
          ),
          makeColorRow(
            "VAL",
            "VAL color",
            shape.valColor ?? "#ffd200",
            (current, value) => { current.valColor = value; },
          ),
        ]
      : [];

    const profileRowsRow = document.createElement("div");
    profileRowsRow.className = "ind-param-row";
    const profileRowsLabel = document.createElement("label");
    profileRowsLabel.className = "ind-param-label";
    profileRowsLabel.textContent = "Bars";
    const profileRows = document.createElement("input");
    profileRows.className = "ind-param-input";
    profileRows.type = "number";
    profileRows.min = "1";
    profileRows.max = "2000";
    profileRows.step = "1";
    profileRows.value = String(shape.rows ?? 500);
    profileRows.setAttribute("aria-label", "Fixed range profile bars");
    profileRows.addEventListener("change", () => {
      const value = Number(profileRows.value);
      if (!Number.isFinite(value)) {
        profileRows.value = String(this.shapes.find((item) => item.id === shape.id)?.rows ?? 500);
        return;
      }
      const nextRows = Math.max(1, Math.min(2000, Math.round(value)));
      profileRows.value = String(nextRows);
      updateShape((current) => { current.rows = nextRows; });
    });
    profileRowsRow.append(profileRowsLabel, profileRows);

    const widthRow = document.createElement("div");
    widthRow.className = "ind-param-row";
    const widthLabel = document.createElement("label");
    widthLabel.className = "ind-param-label";
    widthLabel.textContent = "Width";
    const width = document.createElement("input");
    width.className = "ind-param-input";
    width.type = "number";
    width.min = "1";
    width.max = "12";
    width.step = "1";
    width.value = String(shape.width);
    width.setAttribute("aria-label", "Drawing width");
    width.addEventListener("change", () => {
      const value = Number(width.value);
      const current = this.shapes.find((item) => item.id === shape.id);
      if (!current) return;
      if (!Number.isFinite(value)) {
        width.value = String(current.width);
        return;
      }
      const nextWidth = Math.max(1, Math.min(12, Math.round(value)));
      width.value = String(nextWidth);
      updateShape((item) => {
        item.width = nextWidth;
        if (item.kind === "fib") item.fibWidths = fibConfig(item).levels.map(() => nextWidth);
      });
    });
    widthRow.append(widthLabel, width);

    const lineStyleKinds: ToolId[] = ["line", "hline", "hray", "vline", "arrow", "trend", "ray", "fib"];
    const styleRow = document.createElement("div");
    styleRow.className = "ind-param-row";
    const styleLabel = document.createElement("label");
    styleLabel.className = "ind-param-label";
    styleLabel.textContent = shape.kind === "fib" ? "Levels line" : "Line style";
    const style = document.createElement("select");
    style.className = "ind-param-input";
    for (const value of ["solid", "dashed", "dotted", "dashdot"] as const) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = value === "dashdot" ? "Dash-dot" : value[0].toUpperCase() + value.slice(1);
      style.append(option);
    }
    style.value = shape.lineStyle ?? (shape.kind === "hline" || shape.kind === "vline" ? "dashed" : "solid");
    style.setAttribute("aria-label", "Drawing line style");
    style.addEventListener("change", () => {
      updateShape((current) => { current.lineStyle = style.value as NonNullable<Shape["lineStyle"]>; });
    });
    styleRow.append(styleLabel, style);

    const lockRow = document.createElement("div");
    lockRow.className = "ind-param-row";
    const lockLabel = document.createElement("label");
    lockLabel.className = "ind-param-label";
    lockLabel.textContent = "Lock drawing";
    const locked = document.createElement("input");
    locked.type = "checkbox";
    locked.checked = shape.locked === true;
    locked.setAttribute("aria-label", "Lock drawing");
    lockRow.append(lockLabel, locked);

    if (shape.kind === "volprofile") body.append(profileRowsRow, ...profileColorRows);
    else if (isFib) {
      const levelsHead = document.createElement("div");
      levelsHead.className = "fib-levels-head";
      levelsHead.textContent = "Levels";
      body.append(levelsHead, fibLevelsBox, fibAddRow);
    } else body.append(colorRow);
    body.append(widthRow);
    // Trend lines / straight lines / rays can be stretched past their anchors.
    if (shape.kind === "trend" || shape.kind === "line" || shape.kind === "ray") {
      body.append(
        makeCheckRow("Extend left", "Extend the line past its first point",
          shape.extendLeft === true,
          (current, value) => { current.extendLeft = value; }),
      );
      if (shape.kind !== "ray") {
        body.append(
          makeCheckRow("Extend right", "Extend the line past its second point",
            shape.extendRight === true,
            (current, value) => { current.extendRight = value; }),
        );
      }
    }
    if (isFib) {
      body.append(
        makeCheckRow("Price labels", "Show fibonacci price labels", shape.fibLabels !== false,
          (current, value) => { current.fibLabels = value; }),
        makeCheckRow("Background", "Show fibonacci background bands", shape.fibBackground === true,
          (current, value) => { current.fibBackground = value; }),
        makeCheckRow("Reverse", "Reverse fibonacci direction", shape.fibReverse === true,
          (current, value) => { current.fibReverse = value; }),
        makeCheckRow("Extend left", "Extend fibonacci levels left", shape.fibExtendLeft === true,
          (current, value) => { current.fibExtendLeft = value; }),
        makeCheckRow("Extend right", "Extend fibonacci levels right", shape.fibExtendRight === true,
          (current, value) => { current.fibExtendRight = value; }),
      );
    }
    if (lineStyleKinds.includes(shape.kind)) body.append(styleRow);
    body.append(lockRow);
    const foot = document.createElement("div");
    foot.className = "ind-settings-foot";
    const deleteButton = document.createElement("button");
    deleteButton.className = "drawing-delete";
    deleteButton.type = "button";
    deleteButton.textContent = "Delete";
    deleteButton.setAttribute("aria-label", `Delete ${shape.kind} drawing`);
    deleteButton.disabled = shape.locked === true;
    locked.addEventListener("change", () => {
      updateShape((current) => { current.locked = locked.checked; });
      deleteButton.disabled = locked.checked;
    });
    let execButton: HTMLButtonElement | null = null;
    const fxExec = fxPairParts(this.symbol);
    const execSym = ibExecSymbol(this.symbol);
    if (shape.kind === "position" && execSym) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "drawing-execute";
      const posPts = shape.pts ?? [];
      const posEntry = Number(posPts[0]?.p);
      const posStop = Number(posPts[1]?.p);
      const posTarget = Number(posPts[2]?.p);
      const isLong = posTarget > posEntry || (posTarget === posEntry && posStop < posEntry);
      const sideTxt = isLong ? "BUY" : "SELL";
      btn.textContent = `Execute ${sideTxt} on IBKR`;
      btn.title = `open the IBKR order ticket for this ${sideTxt} Long/Short R:R drawing (paper gateway by default)`;
      btn.setAttribute("aria-label", `Execute ${sideTxt} position drawing on IBKR`);
      btn.disabled = shape.locked === true;
      locked.addEventListener("change", () => { btn.disabled = locked.checked; });
      foot.append(btn);
      execButton = btn;
    } else if (shape.kind === "position") {
      const hint = document.createElement("div");
      hint.className = "ib-hint ib-exec-hint";
      hint.textContent = fxExec
        ? `IBKR execution here supports USD pairs only - ${this.symbol} has no USD leg.`
        : "IBKR execution is available on USD FX pairs (EURUSD=X, GBPUSD=X, USDJPY=X, AUDUSD=X, USDCAD=X, NZDUSD=X) and US stocks (NVDA, AAPL, MSFT, ...).";
      body.append(hint);
    }
    foot.append(deleteButton);
    panel.append(head, body, foot);
    document.body.append(panel);
    const left = Math.max(8, Math.min(x + 8, window.innerWidth - panel.offsetWidth - 8));
    const top = Math.max(8, Math.min(y + 8, window.innerHeight - panel.offsetHeight - 8));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;

    const closePanel = (): void => {
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("keydown", onEscape, true);
      panel.remove();
    };
    deleteButton.addEventListener("click", () => {
      const index = this.shapes.findIndex((item) => item.id === shape.id);
      if (index >= 0 && !this.shapes[index].locked) {
        this.rememberForRedo();
        this.shapes.splice(index, 1);
        saveShapes(this.symbol, this.timeframe, this.shapes);
        if (this.hoveredShapeId === shape.id) this.hoveredShapeId = null;
        this.requestFitAndDraw();
      }
      closePanel();
    });
    const onOutside = (event: PointerEvent): void => {
      if (!panel.contains(event.target as Node)) closePanel();
    };
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") closePanel();
    };
    close.addEventListener("click", closePanel);
    if (execButton) {
      const btn = execButton;
      btn.addEventListener("click", () => {
        const current = this.shapes.find((item) => item.id === shape.id);
        if (!current || current.locked) return;
        closePanel();
        const execSym = ibExecSymbol(this.symbol);
        if (execSym?.kind === "crypto") {
          toast("R:R Execute is not available for crypto orders — use the Trade ticket for standalone LMT/MKT orders only.", "alert", 6500);
          return;
        }
        openIbOrderModal({
          symbol: this.symbol,
          shape: current,
          onPlaced: () => { void refreshIbOrders(); },
        });
      });
    }
    window.setTimeout(() => {
      document.addEventListener("pointerdown", onOutside, true);
      document.addEventListener("keydown", onEscape, true);
    }, 0);
  }

  /** Apply one edited parameter and refresh everything that depends on it. */
  private setIndicatorParam(id: string, key: string, value: IndParamValue): void {
    const def = indicatorById.get(id);
    if (!def || !this.activeIds.includes(id)) return;
    const params = { ...this.paramValues(id), [key]: value };
    this.paramsById.set(id, params);
    this.saveActiveIndicators();
    this.recomputeIndicators();
    this.renderLegend();
    this.requestFitAndDraw();
    const label = this.outputs.get(id)?.label ?? def.short;
    this.cb.onStatus(`${label} updated`);
  }

  private onSettingsPointerDown = (e: PointerEvent): void => {
    if (!this.indSettings) return;
    const t = e.target as Node;
    if (this.indSettings.contains(t)) return;
    const gear = t instanceof Element ? t.closest(".ind-chip-gear") : null;
    if (gear) return;
    this.closeIndicatorSettings();
  };

  private onSettingsKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && this.indSettings) {
      e.stopPropagation();
      this.closeIndicatorSettings();
    }
  };

  private closeIndicatorSettings(): void {
    document.removeEventListener("pointerdown", this.onSettingsPointerDown, true);
    document.removeEventListener("keydown", this.onSettingsKeyDown, true);
    this.indSettings?.remove();
    this.indSettings = null;
    this.settingsId = null;
  }

  /** Toggle the neon-green Matrix palette for this pane only. Data feed,
   *  symbol, timeframe and every other behaviour stay exactly the same. */
  toggleMatrix(): void {
    this.setMatrix(!this.matrixMode);
  }

  /** Force Matrix colors on/off (used by the toolbar's "all panes" toggle).
   *  The choice is remembered per symbol for the next reload. */
  setMatrix(on: boolean): void {
    this.matrixMode = on;
    setMatrixSymbol(this.symbol, on);
    this.syncMatrixBtn();
    this.draw();
    this.cb.onMatrixChanged?.(this.id);
  }

  private syncMatrixBtn(): void {
    const b = this.matrixBtn;
    if (!b) return;
    b.classList.toggle("matrix-on", this.matrixMode);
    b.setAttribute("aria-pressed", this.matrixMode ? "true" : "false");
  }

  // ─── per-symbol candle color picker (additive; themes stay untouched) ──
  private toggleCandleColorPanel(anchor: HTMLElement): void {
    if (this.candleColorPanel) { this.closeCandleColorPanel(); return; }
    const base = this.matrixMode ? matrixPalette() : palette();
    const cur = this.candleColors ?? { up: base.up, down: base.down };

    const panel = document.createElement("div");
    panel.className = "ind-panel candle-color-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", `Candle colors for ${this.symbol}`);
    panel.addEventListener("pointerdown", (e) => e.stopPropagation());
    panel.addEventListener("click", (e) => e.stopPropagation());

    const head = document.createElement("div");
    head.className = "ind-panel-head";
    const headTitle = document.createElement("span");
    headTitle.textContent = `Candle colors · ${this.symbol}`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "ind-panel-close";
    closeBtn.setAttribute("aria-label", "Close candle color picker");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => this.closeCandleColorPanel());
    head.append(headTitle, closeBtn);

    const body = document.createElement("div");
    body.className = "candle-color-body";

    let draft: CandleColorOverride = { ...cur };
    const apply = (): void => {
      this.candleColors = { ...draft };
      setCandleColorOverride(this.symbol, this.candleColors);
      this.syncCandleColorBtn();
      this.draw();
    };
    const makeRow = (labelText: string, value: string, onPick: (v: string) => void): HTMLElement => {
      const row = document.createElement("label");
      row.className = "candle-color-row";
      const span = document.createElement("span");
      span.textContent = labelText;
      const input = document.createElement("input");
      input.type = "color";
      input.value = /^#[0-9a-f]{6}$/i.test(value) ? value : "#26a69a";
      input.setAttribute("aria-label", `${labelText} color`);
      input.addEventListener("input", () => onPick(input.value));
      row.append(span, input);
      return row;
    };
    body.append(
      makeRow("Up / bullish candle", draft.up, (v) => { draft = { ...draft, up: v }; apply(); }),
      makeRow("Down / bearish candle", draft.down, (v) => { draft = { ...draft, down: v }; apply(); }),
    );

    const actions = document.createElement("div");
    actions.className = "candle-color-actions";
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn";
    resetBtn.textContent = "Reset to theme";
    resetBtn.title = "clear the custom candle colors for this symbol";
    resetBtn.addEventListener("click", () => {
      this.candleColors = null;
      setCandleColorOverride(this.symbol, null);
      this.syncCandleColorBtn();
      this.draw();
      this.closeCandleColorPanel();
    });
    actions.append(resetBtn);
    body.append(actions);

    panel.append(head, body);
    document.body.append(panel);

    // Position under the button and clamp to the viewport (same pattern as help panel).
    const r = anchor.getBoundingClientRect();
    const pr = panel.getBoundingClientRect();
    const margin = 8;
    let left = Math.min(r.left, window.innerWidth - margin - pr.width);
    left = Math.max(margin, left);
    let top = r.bottom + 4;
    if (top + pr.height > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - margin - pr.height);
    }
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;

    this.candleColorPanel = panel;
    anchor.classList.add("open");
    anchor.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", this.onCandleColorOutside, true);
    document.addEventListener("keydown", this.onCandleColorKey, true);
  }

  private onCandleColorOutside = (e: PointerEvent): void => {
    if (!this.candleColorPanel) return;
    const t = e.target as Node | null;
    if (t && (this.candleColorPanel.contains(t) || this.candleColorBtn?.contains(t))) return;
    this.closeCandleColorPanel();
  };

  private onCandleColorKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || !this.candleColorPanel) return;
    e.stopPropagation();
    this.closeCandleColorPanel();
  };

  private closeCandleColorPanel(): void {
    document.removeEventListener("pointerdown", this.onCandleColorOutside, true);
    document.removeEventListener("keydown", this.onCandleColorKey, true);
    this.candleColorPanel?.remove();
    this.candleColorPanel = null;
    if (this.candleColorBtn) {
      this.candleColorBtn.classList.remove("open");
      this.candleColorBtn.setAttribute("aria-expanded", "false");
    }
  }

  private syncCandleColorBtn(): void {
    const b = this.candleColorBtn;
    if (!b) return;
    const custom = this.candleColors !== null;
    b.classList.toggle("candle-custom-on", custom);
    b.title = custom && this.candleColors
      ? `custom candle colors · up ${this.candleColors.up} / down ${this.candleColors.down} (click to edit)`
      : "custom candle colors (up/down) for this symbol";
  }

  // ─── rendering ─────────────────────────────────────────────────────
  private visibleSlice(): { slice: Candle[]; offset: number } {
    const total = this.candles.length;
    const n = Math.min(this.visibleBars, total);
    const maxOffset = Math.max(0, total - n);
    this.offsetBars = Math.max(0, Math.min(maxOffset, this.offsetBars));
    return { slice: this.candles.slice(total - this.offsetBars - n, total - this.offsetBars), offset: total - this.offsetBars - n };
  }

  /** Live IBKR entry/TP/SL/position lines drawn over the chart (never saved). */
  private drawIbOverlay(ctx: CanvasRenderingContext2D, dctx: DrawCtx): void {
    const sym = this.symbol.toUpperCase();
    if (!ibExecSymbol(sym)) return;
    const snap = getIbOrdersSnapshot();
    const orders = snap.orders.filter((o) => o.symbol === sym && ibWorkingStatus(o.status));
    const heldPositions = snap.positions.filter((p) => p.symbol === sym && p.position !== 0);
    const pos = heldPositions.reduce((sum, p) => sum + p.position, 0);
    if (!orders.length && pos === 0) return;

    const lines: { price: number; label: string; color: string; dash: number[] }[] = [];
    if (pos !== 0) {
      const avg = heldPositions[0]?.avgCost ?? 0;
      if (Number.isFinite(avg) && avg > 0) {
        lines.push({
          price: avg,
          label: `IB ${pos > 0 ? "LONG" : "SHORT"} ${fmtIbQty(sym, Math.abs(pos))} @ ${fmtIbPrice(sym, avg)}`,
          color: pos > 0 ? "#26a69a" : "#ef5350",
          dash: [],
        });
      }
    }
    for (const o of orders) {
      const isChild = o.parentId > 0;
      let price: number | null = null;
      let label = "";
      let color = "#ffb300";
      const dash = [5, 4];
      const qty = fmtIbQty(sym, Math.abs(o.totalQuantity));
      const side = o.action === "BUY" ? "BUY" : "SELL";
      if (!isChild) {
        if (o.orderType === "LMT") {
          price = o.lmtPrice;
          label = `IB ${side} ${qty} @ ${price != null ? fmtIbPrice(sym, price) : "—"}`;
          color = "#ffb300";
        } else if (o.orderType === "STP") {
          price = o.auxPrice;
          label = `IB ${side} STOP ${qty} @ ${price != null ? fmtIbPrice(sym, price) : "—"}`;
          color = "#ffb300";
        } else {
          continue; // a working MKT entry has no line price; the position line appears once filled
        }
      } else if (o.orderType === "STP") {
        price = o.auxPrice;
        label = `IB SL ${side} ${qty} @ ${price != null ? fmtIbPrice(sym, price) : "—"}`;
        color = "#ef5350";
      } else {
        price = o.lmtPrice;
        label = `IB TP ${side} ${qty} @ ${price != null ? fmtIbPrice(sym, price) : "—"}`;
        color = "#26a69a";
      }
      if (price == null || !Number.isFinite(price) || price <= 0) continue;
      lines.push({ price, label, color, dash });
    }
    if (!lines.length) return;

    const { left, right, top, priceH } = dctx;
    const bottom = top + priceH;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
    ctx.clip();
    ctx.font = "10px -apple-system, 'Segoe UI', Roboto, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (const ln of lines) {
      const y = dctx.priceToY(ln.price);
      if (y < top - 1 || y > bottom + 1) continue;
      ctx.strokeStyle = ln.color;
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = 1;
      ctx.setLineDash(ln.dash);
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      const pillH = 15;
      const pillW = ctx.measureText(ln.label).width + 10;
      const px = left + 3;
      const py = Math.min(bottom - pillH - 1, Math.max(top + 1, y - pillH / 2));
      ctx.fillStyle = ln.color;
      ctx.fillRect(px, py, pillW, pillH);
      ctx.fillStyle = "#07101c";
      ctx.fillText(ln.label, px + 5, py + pillH / 2 + 0.5);
    }
    ctx.restore();
  }

  /** Open the standalone Limit/Stop order ticket for this pane's symbol (USD FX, US stock or crypto). */
  private openTradeTicket(): void {
    const sym = this.symbol.toUpperCase();
    if (!ibExecSymbol(sym)) {
      toast(IB_EXEC_UNSUPPORTED_MSG, "alert", 6500);
      return;
    }
    const lastCandle = this.candles[this.candles.length - 1];
    const lastPrice = lastCandle && Number.isFinite(lastCandle.c) ? lastCandle.c : NaN;
    openIbSimpleOrderModal({
      symbol: sym,
      action: "BUY",
      orderType: "LMT",
      price: Number.isFinite(lastPrice) && lastPrice > 0 ? lastPrice : NaN,
      onPlaced: () => { void refreshIbOrders(); },
    });
  }

  // ── bar replay (forex backtest, virtual money only) ──────────────────────
  private syncReplayBtn(): void {
    const btn = this.replayBtn;
    if (!btn) return;
    const sym = this.symbol.toUpperCase();
    const supported = replaySupported(sym) && this.timeframe !== "1M";
    btn.hidden = !supported;
    btn.disabled = this.replayLoading;
    btn.textContent = this.replay ? "Exit Replay" : this.replayLoading ? "Loading…" : "Replay";
    btn.classList.toggle("replay-active", !!this.replay);
    if (supported) {
      btn.title = this.replay
        ? "exit bar replay and return to the live chart"
        : "Bar replay (forex): step through deep history and practise price-action trades with virtual money";
      btn.setAttribute("aria-label", this.replay ? "exit bar replay" : "start bar replay backtest");
    }
  }

  private loadReplaySettings(): ReplaySettings {
    try {
      const raw = window.localStorage.getItem(REPLAY_SETTINGS_KEY);
      if (raw) return clampReplaySettings(JSON.parse(raw) as Partial<ReplaySettings>);
    } catch { /* storage blocked or corrupt — fall back to defaults */ }
    return clampReplaySettings(DEFAULT_REPLAY_SETTINGS);
  }

  private saveReplaySettings(s: ReplaySettings): void {
    try { window.localStorage.setItem(REPLAY_SETTINGS_KEY, JSON.stringify(s)); } catch { /* ignore */ }
  }

  /** Playback speed (ms per bar), snapped to the nearest preset; works without a replay too. */
  private loadReplaySpeed(): number {
    try {
      const n = Number(window.localStorage.getItem(REPLAY_SPEED_KEY));
      if (Number.isFinite(n) && n > 0) {
        return REPLAY_SPEEDS.reduce((best, o) => (Math.abs(o.ms - n) < Math.abs(best - n) ? o.ms : best), REPLAY_SPEED_DEFAULT);
      }
    } catch { /* storage blocked — default */ }
    return REPLAY_SPEED_DEFAULT;
  }

  private saveReplaySpeed(ms: number): void {
    try { window.localStorage.setItem(REPLAY_SPEED_KEY, String(ms)); } catch { /* ignore */ }
  }

  /** Fetch deep IB history for this pane and switch it into replay mode. */
  private async toggleReplay(): Promise<void> {
    if (this.replay) { this.exitReplay(); return; }
    if (this.replayLoading) return;
    const sym = this.symbol.toUpperCase();
    const tf = this.timeframe;
    if (!replaySupported(sym)) {
      toast("Bar replay supports USD-leg FX pairs: EURUSD=X, GBPUSD=X, USDJPY=X, AUDUSD=X, USDCAD=X, NZDUSD=X.", "alert", 6500);
      return;
    }
    if (tf === "1M") {
      toast("Bar replay covers timeframes from 1m to 1W (not monthly).", "alert", 5000);
      return;
    }
    this.replayLoading = true;
    this.renderIbStrip();
    this.cb.onStatus(`Fetching deep IB history for ${sym} ${tf} replay… first run can take ~15-30s, then it is cached`);
    try {
      const full = await loadIbDeepHistory(sym, tf);
      if (sym !== this.symbol.toUpperCase() || tf !== this.timeframe) return;
      if (full.length < 60) throw new Error(`only ${full.length} bars returned (need at least 60)`);
      this.closeLiveFeed();
      this.stopYahooPoll();
      this.stopIbPoll();
      const settings = this.loadReplaySettings();
      // Start near the end: all older bars are context history, the last 500
      // bars are hidden and revealed one by one while replaying.
      const startIdx = Math.max(40, full.length - 500);
      const rp = createReplayState(sym, tf, full, settings, startIdx);
      rp.msPerBar = this.loadReplaySpeed();
      this.replay = rp;
      this.replaySettings = rp.settings;
      markReplayActive(sym);
      // historical bars have no live countdown — clear the header chip right away
      this.countdownEl.textContent = "";
      this.countdownEl.classList.remove("closed");
      this.buildReplayBarDom();
      this.replayBarEl.hidden = false;
      this.visibleBars = Math.min(140, Math.max(MIN_VISIBLE_BARS, startIdx + 1));
      this.defaultVisibleBars = this.visibleBars;
      this.priceZoom = 1;
      this.priceOffset = 0;
      this.fxLiveOnly = false;
      this.flatBase = null;
      this.fxBuckets.clear();
      this.fxSeenV.clear();
      this.candles = full.slice(0, rp.idx + 1);
      this.offsetBars = 0;
      this.futureBars = DEFAULT_FUTURE_BARS;
      this.recomputeIndicators();
      this.syncReplayUi();
      this.renderIbStrip();
      this.requestFitAndDraw();
      this.cb.onStatus(`REPLAY ${sym} ${tf} · ${full.length} bars loaded · ${full.length - rp.idx - 1} bars ahead · virtual trades only, no orders sent`);
    } catch (err) {
      if (this.replay && this.replay.symbol === sym) this.clearReplayState();
      toast(`Replay history failed: ${(err as Error).message}`, "alert", 7000);
      this.cb.onStatus(`Replay failed: ${(err as Error).message.slice(0, 140)}`);
    } finally {
      this.replayLoading = false;
      this.renderIbStrip();
    }
  }

  private exitReplay(): void {
    if (!this.replay) return;
    this.clearReplayState();
    this.candles = [];
    this.cb.onStatus("Replay ended — loading the live chart…");
    void this.load();
  }

  /** Leave replay mode (also called when symbol/timeframe changes or on dispose). */
  private clearReplayState(): void {
    if (this.replayTimer !== null) { window.clearInterval(this.replayTimer); this.replayTimer = null; }
    const rp = this.replay;
    if (rp) {
      rp.playing = false;
      this.replay = null;
      unmarkReplayActive(rp.symbol);
    }
    if (this.replayBarEl) {
      this.replayBarEl.hidden = true;
      this.replayBarEl.replaceChildren();
      this.replayBarEl.classList.remove("folded");
    }
    this.syncReplayBtn();
    if (rp) this.renderIbStrip();
  }

  private buildReplayBarDom(): void {
    const s = this.replay?.settings ?? this.replaySettings;
    const num = (v: number): string => (Number.isFinite(v) ? String(v) : "0");
    this.replayBarEl.classList.remove("folded");
    this.replayBarEl.innerHTML = `
      <div class="replay-row replay-head">
        <span class="replay-badge">REPLAY</span>
        <span class="replay-pos"></span>
        <button type="button" data-a="back10" title="rewind 10 bars">«10</button>
        <button type="button" data-a="back1" title="rewind 1 bar">‹</button>
        <button type="button" data-a="play" class="primary" title="play / pause">▶ Play</button>
        <button type="button" data-a="fwd1" title="step forward 1 bar">›</button>
        <button type="button" data-a="fwd10" title="step forward 10 bars">10»</button>
        <select data-r="speed" title="playback speed — time per revealed candle">
${REPLAY_SPEEDS.map((o) => `          <option value="${o.ms}">${o.label}</option>`).join("\n")}
        </select>
        <button type="button" data-a="reset" title="restart replay from the first replayed bar">⟲ Reset</button>
        <button type="button" data-a="fold" title="collapse / expand replay controls">▾</button>
        <button type="button" data-a="exit" class="danger" title="exit replay and return to the live chart">Exit</button>
      </div>
      <div class="replay-row replay-trade">
        <button type="button" data-a="buy" class="buy" title="virtual market buy at this bar's close (ask)">Buy</button>
        <button type="button" data-a="sell" class="sell" title="virtual market sell at this bar's close (bid)">Sell</button>
        <button type="button" data-a="close" class="close" title="close the open virtual trade at this bar's close">Close</button>
        <label title="standard lots per trade (0.01 = micro lot = 1,000 units)">Lots <input data-r="lots" type="number" min="0.01" max="100" step="0.01" inputmode="decimal" value="${num(s.lots)}"></label>
        <label title="stop-loss distance from the entry fill in pips (0 = no stop)">SL pips <input data-r="sl" type="number" min="0" max="5000" step="1" inputmode="decimal" value="${num(s.stopPips)}"></label>
        <label title="take-profit distance from the entry fill in pips (0 = no target)">TP pips <input data-r="tp" type="number" min="0" max="5000" step="1" inputmode="decimal" value="${num(s.targetPips)}"></label>
        <label title="spread in pips — half paid on entry, half on exit">Spread <input data-r="spread" type="number" min="0" max="50" step="0.1" inputmode="decimal" value="${num(s.spreadPips)}"></label>
        <label title="round-turn commission in USD per standard lot">Comm $/lot <input data-r="comm" type="number" min="0" max="500" step="0.5" inputmode="decimal" value="${num(s.commissionPerLot)}"></label>
      </div>
      <div class="replay-row replay-stats"></div>
    `;
    const speedSel = this.replayBarEl.querySelector('select[data-r="speed"]') as HTMLSelectElement | null;
    if (speedSel) speedSel.value = String(this.replay?.msPerBar ?? REPLAY_SPEED_DEFAULT);
  }

  private writeReplayInputs(s: ReplaySettings): void {
    const set = (sel: string, v: number): void => {
      const el = this.replayBarEl.querySelector(sel) as HTMLInputElement | null;
      if (el) el.value = String(v);
    };
    set('[data-r="lots"]', s.lots);
    set('[data-r="sl"]', s.stopPips);
    set('[data-r="tp"]', s.targetPips);
    set('[data-r="spread"]', s.spreadPips);
    set('[data-r="comm"]', s.commissionPerLot);
  }

  private readReplaySettingsFromInputs(rp: ReplayState): ReplaySettings {
    const read = (sel: string, fb: number): number => {
      const el = this.replayBarEl.querySelector(sel) as HTMLInputElement | null;
      const n = el ? Number(el.value) : NaN;
      return Number.isFinite(n) ? n : fb;
    };
    return clampReplaySettings({
      ...rp.settings,
      lots: read('[data-r="lots"]', rp.settings.lots),
      stopPips: read('[data-r="sl"]', rp.settings.stopPips),
      targetPips: read('[data-r="tp"]', rp.settings.targetPips),
      spreadPips: read('[data-r="spread"]', rp.settings.spreadPips),
      commissionPerLot: read('[data-r="comm"]', rp.settings.commissionPerLot),
    });
  }

  private applyReplaySettingsFromInputs(): void {
    const rp = this.replay;
    if (!rp) return;
    const s = this.readReplaySettingsFromInputs(rp);
    rp.settings = s;
    this.replaySettings = s;
    this.writeReplayInputs(s);
    this.saveReplaySettings(s);
    this.syncReplayUi();
  }

  private onReplaySpeedChange(ms: number): void {
    const rp = this.replay;
    if (!rp) return;
    const wanted = Number.isFinite(ms) && ms > 0 ? ms : REPLAY_SPEED_DEFAULT;
    const val = REPLAY_SPEEDS.reduce((best, o) => (Math.abs(o.ms - wanted) < Math.abs(best - wanted) ? o.ms : best), REPLAY_SPEED_DEFAULT);
    rp.msPerBar = val;
    this.saveReplaySpeed(val);
    const sel = this.replayBarEl.querySelector('select[data-r="speed"]') as HTMLSelectElement | null;
    if (sel && sel.value !== String(val)) sel.value = String(val);
    if (rp.playing) this.startReplayPlay();
  }

  private syncReplayUi(): void {
    const rp = this.replay;
    const bar = this.replayBarEl;
    if (!rp || !bar || bar.hidden) return;
    const last = rp.full[rp.idx];
    const posEl = bar.querySelector(".replay-pos");
    if (posEl) {
      const intraday = ["1m", "5m", "15m", "30m", "1h", "4h"].includes(rp.tf);
      const stamp = last
        ? `${formatChartDate(last.t, { year: "numeric", month: "short", day: "numeric" })}${intraday ? ` ${formatChartTime(last.t)}` : ""}`
        : "—";
      posEl.textContent = `${rp.symbol} ${rp.tf} · ${stamp} · bar ${rp.idx + 1}/${rp.full.length}`;
    }
    const playBtn = bar.querySelector('button[data-a="play"]') as HTMLButtonElement | null;
    if (playBtn) playBtn.textContent = rp.playing ? "⏸ Pause" : "▶ Play";
    const buyBtn = bar.querySelector('button[data-a="buy"]') as HTMLButtonElement | null;
    const sellBtn = bar.querySelector('button[data-a="sell"]') as HTMLButtonElement | null;
    const closeBtn = bar.querySelector('button[data-a="close"]') as HTMLButtonElement | null;
    if (buyBtn) buyBtn.disabled = !!rp.position;
    if (sellBtn) sellBtn.disabled = !!rp.position;
    if (closeBtn) closeBtn.disabled = !rp.position;
    const statsEl = bar.querySelector(".replay-stats");
    if (statsEl) {
      const st = replayStats(rp);
      const cls = st.netPnl >= 0 ? "up" : "down";
      const pf = st.profitFactor == null ? (st.grossProfit > 0 ? "∞" : "—") : st.profitFactor.toFixed(2);
      const parts: string[] = [];
      parts.push(`Equity <b>${fmtReplayUsd(st.equity, false)}</b>`);
      parts.push(`Net <b class="${cls}">${fmtReplayUsd(st.netPnl)}</b>`);
      parts.push(`Trades <b>${st.trades}</b> (${st.wins}W/${st.losses}L${st.trades ? ` · ${Math.round(st.winRate * 100)}%` : ""})`);
      parts.push(`PF <b>${pf}</b>`);
      parts.push(`Max DD <b class="down">${fmtReplayUsd(-st.maxDrawdown)}</b>`);
      parts.push(`Pips <b class="${st.totalPips >= 0 ? "up" : "down"}">${st.totalPips >= 0 ? "+" : ""}${st.totalPips.toFixed(1)}</b>`);
      let html = parts.map((p) => `<span>${p}</span>`).join("");
      const pos = rp.position;
      if (pos) {
        html += `<div class="replay-event">OPEN ${pos.side === "buy" ? "LONG" : "SHORT"} ${pos.lots.toFixed(2)} lots @ ${fmtReplayPrice(rp.symbol, pos.entryPrice)}`
          + `${pos.stop != null ? ` · SL ${fmtReplayPrice(rp.symbol, pos.stop)}` : ""}`
          + `${pos.target != null ? ` · TP ${fmtReplayPrice(rp.symbol, pos.target)}` : ""}`
          + ` · uPnL <b class="${st.unrealized >= 0 ? "up" : "down"}">${fmtReplayUsd(st.unrealized)}</b></div>`;
      }
      if (rp.lastEvent) html += `<div class="replay-event">${rp.lastEvent}</div>`;
      statsEl.innerHTML = html;
    }
  }

  private applyReplayView(): void {
    const rp = this.replay;
    if (!rp) return;
    this.candles = rp.full.slice(0, rp.idx + 1);
    this.offsetBars = 0;
    this.futureBars = DEFAULT_FUTURE_BARS;
    this.recomputeIndicators();
    this.syncReplayUi();
    this.draw();
  }

  private stopReplayTimer(): void {
    if (this.replayTimer !== null) {
      window.clearInterval(this.replayTimer);
      this.replayTimer = null;
    }
    if (this.replay) this.replay.playing = false;
  }

  private startReplayPlay(): void {
    const rp = this.replay;
    if (!rp) return;
    if (rp.idx >= rp.full.length - 1) {
      toast("End of replay history — press Reset to replay again.", "info", 2400);
      return;
    }
    this.stopReplayTimer();
    rp.playing = true;
    this.replayTimer = window.setInterval(() => {
      const st = this.replay;
      if (!st) { this.stopReplayTimer(); return; }
      if (st.idx >= st.full.length - 1) {
        this.stopReplayTimer();
        this.syncReplayUi();
        this.cb.onStatus(`REPLAY reached the last bar (${st.full.length}) — Reset to replay again.`);
        return;
      }
      this.replayStep(1);
    }, Math.max(20, rp.msPerBar));
    this.syncReplayUi();
  }

  private replayStep(n: number): void {
    const rp = this.replay;
    if (!rp) return;
    let moved = 0;
    let closed: string | null = null;
    for (let i = 0; i < n; i++) {
      if (!advanceReplay(rp)) break;
      moved++;
    }
    if (!moved) {
      this.syncReplayUi();
      return;
    }
    if (rp.lastEvent && /^(SL|TP)/.test(rp.lastEvent)) closed = rp.lastEvent;
    this.applyReplayView();
    if (closed) this.cb.onStatus(`REPLAY ${closed}`);
  }

  private onReplayAction(act: string): void {
    const rp = this.replay;
    if (!rp) return;
    if (act === "exit") { this.exitReplay(); return; }
    if (act === "fold") {
      const folded = this.replayBarEl.classList.toggle("folded");
      const b = this.replayBarEl.querySelector('button[data-a="fold"]');
      if (b) b.textContent = folded ? "▴" : "▾";
      return;
    }
    if (act === "play") {
      if (rp.playing) { this.stopReplayTimer(); this.syncReplayUi(); }
      else this.startReplayPlay();
      return;
    }
    if (act === "fwd1" || act === "fwd10") {
      this.stopReplayTimer();
      this.replayStep(act === "fwd10" ? 10 : 1);
      return;
    }
    if (act === "back1" || act === "back10") {
      this.stopReplayTimer();
      const ok = rewindReplay(rp, act === "back10" ? 10 : 1);
      if (!ok) toast("Close the open replay trade before rewinding past its entry.", "info", 2600);
      this.applyReplayView();
      return;
    }
    if (act === "reset") {
      this.stopReplayTimer();
      const fresh = createReplayState(rp.symbol, rp.tf, rp.full, this.readReplaySettingsFromInputs(rp), rp.startIdx);
      fresh.msPerBar = rp.msPerBar;
      this.replay = fresh;
      this.replaySettings = fresh.settings;
      this.applyReplayView();
      this.cb.onStatus(`REPLAY reset · ${fresh.full.length} bars loaded · ${fresh.full.length - fresh.idx - 1} bars ahead`);
      return;
    }
    if (act === "buy" || act === "sell") {
      const s = this.readReplaySettingsFromInputs(rp);
      rp.settings = s;
      this.replaySettings = s;
      this.writeReplayInputs(s);
      this.saveReplaySettings(s);
      const t = openReplayTrade(rp, act === "buy" ? "buy" : "sell");
      if (!t) { toast("A replay trade is already open — close it first.", "info", 2200); return; }
      this.applyReplayView();
      this.cb.onStatus(`REPLAY ${t.side === "buy" ? "BUY" : "SELL"} ${t.lots.toFixed(2)} lots @ ${fmtReplayPrice(rp.symbol, t.entryPrice)} · virtual trade, no order sent`);
      return;
    }
    if (act === "close") {
      const t = closeReplayTrade(rp, "manual");
      if (!t) return;
      this.applyReplayView();
      if (rp.lastEvent) this.cb.onStatus(`REPLAY ${rp.lastEvent}`);
      return;
    }
  }

  /** Virtual replay trade markers, open-position levels and a REPLAY watermark. */
  private drawReplayOverlay(ctx: CanvasRenderingContext2D, dctx: DrawCtx): void {
    const rp = this.replay;
    if (!rp) return;
    const { left, right, top, priceH, slice } = dctx;
    const bottom = top + priceH;
    if (!slice.length) return;
    const visFrom = slice[0].t;
    const visTo = slice[slice.length - 1].t;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
    ctx.clip();
    ctx.font = "10px -apple-system, 'Segoe UI', Roboto, sans-serif";
    ctx.textBaseline = "middle";

    // vertical marker on the bar where this backtest starts
    const startBar = rp.full[rp.startIdx];
    if (startBar) {
      const sx = dctx.timeToX(startBar.t);
      if (sx >= left - 1 && sx <= right + 1) {
        ctx.save();
        ctx.strokeStyle = "#ffd166";
        ctx.globalAlpha = 0.8;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(sx, top);
        ctx.lineTo(sx, bottom);
        ctx.stroke();
        ctx.restore();
        // label flag at the head of the line; if it would sit over the
        // top-left REPLAY watermark, drop it one row so the watermark stays readable
        const label = "REPLAY START";
        ctx.save();
        ctx.font = "700 9px -apple-system, 'Segoe UI', Roboto, sans-serif";
        const tw = ctx.measureText(label).width + 12;
        const lx = Math.min(right - tw - 2, Math.max(left + 2, sx - tw / 2));
        ctx.font = "10px -apple-system, 'Segoe UI', Roboto, sans-serif";
        const wmText = `REPLAY · bar ${rp.idx + 1}/${rp.full.length} · ${rp.playing ? "PLAYING" : "PAUSED"}`;
        const wmRight = left + 4 + ctx.measureText(wmText).width + 12;
        const ly = lx < wmRight + 6 && lx + tw > left + 4 ? top + 22 : top + 2;
        ctx.font = "700 9px -apple-system, 'Segoe UI', Roboto, sans-serif";
        const px = Math.min(lx + tw - 8, Math.max(lx + 8, sx));
        ctx.fillStyle = "#ffd166";
        ctx.beginPath();
        ctx.moveTo(px - 4, ly + 16);
        ctx.lineTo(px + 4, ly + 16);
        ctx.lineTo(px, ly + 21);
        ctx.closePath();
        ctx.fill();
        ctx.fillRect(lx, ly, tw, 16);
        ctx.fillStyle = "#07101c";
        ctx.textAlign = "left";
        ctx.fillText(label, lx + 6, ly + 8.5);
        ctx.restore();
      }
    }

    for (const t of rp.trades) {
      if (t.exitTime == null || t.exitPrice == null) continue;
      if (t.exitTime < visFrom || t.entryTime > visTo) continue;
      const x1 = dctx.timeToX(t.entryTime);
      const y1 = dctx.priceToY(t.entryPrice);
      const x2 = dctx.timeToX(t.exitTime);
      const y2 = dctx.priceToY(t.exitPrice);
      const win = (t.pnl ?? 0) >= 0;
      const resCol = win ? "#26a69a" : "#ef5350";
      ctx.save();
      ctx.strokeStyle = resCol;
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.restore();
      // entry arrow: up triangle below the fill for buys, down triangle above for sells
      ctx.save();
      ctx.fillStyle = t.side === "buy" ? "#26a69a" : "#ef5350";
      ctx.strokeStyle = "rgba(0,0,0,0.55)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (t.side === "buy") {
        ctx.moveTo(x1, y1 + 4);
        ctx.lineTo(x1 - 5, y1 + 13);
        ctx.lineTo(x1 + 5, y1 + 13);
      } else {
        ctx.moveTo(x1, y1 - 4);
        ctx.lineTo(x1 - 5, y1 - 13);
        ctx.lineTo(x1 + 5, y1 - 13);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      // exit dot + P&L label
      ctx.fillStyle = resCol;
      ctx.beginPath();
      ctx.arc(x2, y2, 3.5, 0, Math.PI * 2);
      ctx.fill();
      if (x2 >= left + 2 && x2 <= right - 2) {
        const tag = t.reason === "stop" ? "SL" : t.reason === "target" ? "TP" : "CLOSE";
        const label = `${fmtReplayUsd(t.pnl ?? 0)} · ${tag}`;
        const tw = ctx.measureText(label).width + 8;
        const lx = Math.min(right - tw - 2, Math.max(left + 2, x2 - tw / 2));
        const ly = t.side === "buy" ? Math.max(top + 2, y2 - 24) : Math.min(bottom - 16, y2 + 8);
        ctx.fillStyle = "rgba(10, 15, 25, 0.84)";
        ctx.fillRect(lx, ly, tw, 14);
        ctx.fillStyle = resCol;
        ctx.textAlign = "left";
        ctx.fillText(label, lx + 4, ly + 7.5);
      }
    }

    const pos = rp.position;
    if (pos) {
      const lines: { price: number; label: string; color: string; dash: number[] }[] = [
        {
          price: pos.entryPrice,
          label: `REPLAY ${pos.side === "buy" ? "LONG" : "SHORT"} ${pos.lots.toFixed(2)} @ ${fmtReplayPrice(rp.symbol, pos.entryPrice)}`,
          color: "#ffb300",
          dash: [],
        },
      ];
      if (pos.stop != null) {
        lines.push({
          price: pos.stop,
          label: `REPLAY SL ${fmtReplayPrice(rp.symbol, pos.stop)} (${rp.settings.stopPips}p)`,
          color: "#ef5350",
          dash: [5, 4],
        });
      }
      if (pos.target != null) {
        lines.push({
          price: pos.target,
          label: `REPLAY TP ${fmtReplayPrice(rp.symbol, pos.target)} (${rp.settings.targetPips}p)`,
          color: "#26a69a",
          dash: [5, 4],
        });
      }
      for (const ln of lines) {
        const y = dctx.priceToY(ln.price);
        if (y < top - 1 || y > bottom + 1) continue;
        ctx.strokeStyle = ln.color;
        ctx.lineWidth = 1;
        ctx.setLineDash(ln.dash);
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(right, y);
        ctx.stroke();
        ctx.setLineDash([]);
        const w = ctx.measureText(ln.label).width + 10;
        const ly = Math.min(bottom - 15, Math.max(top + 1, y - 15));
        ctx.fillStyle = ln.color;
        ctx.fillRect(right - w - 2, ly, w, 14);
        ctx.fillStyle = "#07101c";
        ctx.textAlign = "left";
        ctx.fillText(ln.label, right - w + 3, ly + 7.5);
      }
    }

    // replay watermark inside the plot
    const head = `REPLAY · bar ${rp.idx + 1}/${rp.full.length} · ${rp.playing ? "PLAYING" : "PAUSED"}`;
    const hw = ctx.measureText(head).width + 12;
    ctx.fillStyle = "rgba(13, 18, 30, 0.84)";
    ctx.fillRect(left + 4, top + 2, hw, 16);
    ctx.fillStyle = "#ffd166";
    ctx.textAlign = "left";
    ctx.fillText(head, left + 10, top + 10.5);
    ctx.restore();
  }

  /** Compact DOM strip with this pair's working IBKR orders, position and Cancel/Flatten actions. */
  private renderIbStrip(): void {
    if (!this.ibStripEl) return;
    this.syncReplayBtn();
    const sym = this.symbol.toUpperCase();
    const hideStrip = (): void => {
      if (!this.ibStripEl.hidden) {
        this.ibStripEl.hidden = true;
        this.ibStripEl.replaceChildren();
      }
      this.ibStripKey = "";
    };
    // Replay works on historical bars, so real IBKR order actions are hidden.
    if (this.replay || this.replayLoading) {
      if (this.tradeBtn) this.tradeBtn.hidden = true;
      hideStrip();
      return;
    }
    if (!ibExecSymbol(sym)) {
      if (this.tradeBtn) this.tradeBtn.hidden = true;
      hideStrip();
      return;
    }

    const snap = getIbOrdersSnapshot();
    // Keep the Trade ticket reachable even while the gateway is reconnecting:
    // the ticket itself reports the live connection state and blocks submission offline.
    if (this.tradeBtn) this.tradeBtn.hidden = false;
    const orders = snap.orders
      .filter((o) => o.symbol === sym && ibWorkingStatus(o.status))
      .sort((a, b) => a.orderId - b.orderId);
    const heldPositions = snap.positions.filter((p) => p.symbol === sym && p.position !== 0);
    const totalPos = heldPositions.reduce((sum, p) => sum + p.position, 0);
    if (!orders.length && totalPos === 0) { hideStrip(); return; }

    const key = JSON.stringify({
      mode: snap.mode, port: snap.port, account: snap.account, connected: snap.connected,
      o: orders.map((o) => [o.orderId, o.status, o.filled, o.remaining, o.totalQuantity, o.lmtPrice, o.auxPrice]),
      p: totalPos ? [totalPos, heldPositions[0]?.avgCost ?? 0] : null,
    });
    if (key === this.ibStripKey) { this.ibStripEl.hidden = false; return; }
    this.ibStripKey = key;
    this.ibStripEl.replaceChildren();

    const headEl = document.createElement("div");
    headEl.className = "ib-strip-head";
    const badge = document.createElement("span");
    const isLive = snap.mode === "live";
    badge.className = `ib-strip-badge ${isLive ? "live" : "paper"}`;
    badge.textContent = isLive ? `LIVE ${snap.port}` : `PAPER ${snap.port}`;
    const title = document.createElement("span");
    title.className = "ib-strip-title";
    title.textContent = `IBKR ${sym}${snap.account ? ` · ${snap.account}` : ""}${snap.connected ? "" : " · gateway offline"}`;
    headEl.append(badge, title);
    this.ibStripEl.append(headEl);

    for (const o of orders) {
      const row = document.createElement("div");
      row.className = "ib-strip-row";
      const side = document.createElement("span");
      side.className = `ib-strip-side ${o.action === "BUY" ? "buy" : "sell"}`;
      const role = o.parentId > 0
        ? (o.orderType === "STP" ? "SL" : "TP")
        : (o.orderType === "MKT" ? "ENTRY" : (o.orderType === "STP" ? "STOP" : "LIMIT"));
      side.textContent = `${role} ${o.action}`;
      const detail = document.createElement("span");
      detail.className = "ib-strip-detail";
      const px = o.orderType === "STP" ? o.auxPrice : o.lmtPrice;
      const priceTxt = px != null && Number.isFinite(px) ? ` @ ${fmtIbPrice(sym, px)}` : "";
      detail.textContent = `${fmtIbQty(sym, o.totalQuantity)}${priceTxt}`;
      const st = document.createElement("span");
      st.className = "ib-strip-status";
      st.textContent = o.filled > 0 && o.remaining > 0
        ? `${o.status} ${fmtIbQty(sym, o.filled)}/${fmtIbQty(sym, o.totalQuantity)}`
        : o.status;
      row.append(side, detail, st);
      this.ibStripEl.append(row);
    }
    if (totalPos !== 0) {
      const row = document.createElement("div");
      row.className = "ib-strip-row ib-strip-pos";
      const side = document.createElement("span");
      side.className = `ib-strip-side ${totalPos > 0 ? "buy" : "sell"}`;
      side.textContent = totalPos > 0 ? "LONG" : "SHORT";
      const detail = document.createElement("span");
      detail.className = "ib-strip-detail";
      detail.textContent = `${fmtIbQty(sym, Math.abs(totalPos))} @ ${fmtIbPrice(sym, heldPositions[0]?.avgCost ?? 0)}`;
      row.append(side, detail);
      this.ibStripEl.append(row);
    }

    const actions = document.createElement("div");
    actions.className = "ib-strip-actions";
    if (orders.length) {
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "ib-strip-btn";
      cancelBtn.textContent = "Cancel orders";
      cancelBtn.disabled = !snap.connected;
      cancelBtn.addEventListener("click", () => {
        cancelBtn.disabled = true;
        void (async () => {
          try {
            await cancelIbOrders({ symbol: sym });
          } catch (err) {
            toast(`IBKR cancel failed: ${err instanceof Error ? err.message : String(err)}`, "alert", 6500);
          } finally {
            cancelBtn.disabled = false;
            void refreshIbOrders();
          }
        })();
      });
      actions.append(cancelBtn);
    }
    if (totalPos !== 0) {
      const flatBtn = document.createElement("button");
      flatBtn.type = "button";
      flatBtn.className = "ib-strip-btn danger";
      flatBtn.textContent = "Flatten";
      flatBtn.disabled = !snap.connected;
      flatBtn.addEventListener("click", () => {
        const qtyUnit = ibExecSymbol(sym)?.kind === "stock" ? "shares" : "units";
        const msg = `Flatten ${sym}?\n\nThis cancels working IBKR orders on ${sym} and sends a market order to close ${fmtIbQty(sym, Math.abs(totalPos))} ${qtyUnit}.`;
        if (!window.confirm(msg)) return;
        flatBtn.disabled = true;
        flatBtn.textContent = "Flattening…";
        void (async () => {
          try {
            const res = await flattenIbSymbol(sym);
            const note = res.note ? ` (${res.note})` : "";
            const qtyUnit = ibExecSymbol(sym)?.kind === "stock" ? "shares" : "units";
            toast(
              res.closedQuantity
                ? `IBKR flatten ${sym}: closing ${fmtIbQty(sym, res.closedQuantity)} ${qtyUnit} at market${note}`
                : `IBKR flatten ${sym}: nothing to close${note}`,
              "info",
              6500,
            );
          } catch (err) {
            toast(`IBKR flatten failed: ${err instanceof Error ? err.message : String(err)}`, "alert", 8000);
          } finally {
            flatBtn.disabled = false;
            flatBtn.textContent = "Flatten";
            void refreshIbOrders();
          }
        })();
      });
      actions.append(flatBtn);
    }
    if (actions.childElementCount) this.ibStripEl.append(actions);
    this.ibStripEl.hidden = false;
  }

  private draw(): void {
    const ctx = this.ctx;
    const P = withCandleOverride(this.matrixMode ? matrixPalette() : palette(), this.candleColors);
    this.syncHscroll();
    const { w: W, h: H } = this.canvasBox();
    ctx.fillStyle = P.panel;
    ctx.fillRect(0, 0, W, H);
    const paintNoData = (msg: string): void => {
      ctx.fillStyle = P.dimText;
      ctx.font = "12px -apple-system,'Segoe UI',Roboto,sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(msg, W / 2, H / 2);
    };
    if (this.candles.length === 0) {
      paintNoData(this.lastError ? `ERR ${this.lastError}` : `No candles for ${this.symbol} ${this.timeframe} — fetching…`);
      return;
    }
    const { slice, offset } = this.visibleSlice();
    if (slice.length === 0) {
      paintNoData("No visible bars — fetch more history or check the symbol");
      return;
    }

    let lo = Infinity, hi = -Infinity;
    for (const c of slice) { if (c.l < lo) lo = c.l; if (c.h > hi) hi = c.h; }
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo === hi) { lo = 0; hi = 1; }
    const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
    // vertical (price scale) zoom, driven by right-drag / wheel on the price axis
    if (this.priceZoom !== 1) {
      const mid = (lo + hi) / 2;
      const half = ((hi - lo) / 2) / this.priceZoom;
      lo = mid - half;
      hi = mid + half;
    }
    // vertical pan — drag the whole price scale up/down
    if (this.priceOffset !== 0) { lo -= this.priceOffset; hi -= this.priceOffset; }

    const left = 4, right = W - PRICE_AXIS_W - 2;
    const top = 16, bottom = 22;
    // spot FX has no consolidated volume: either hide the strip or show the
    // tick counts the IB bridge accumulates for the current bars
    const isFxSymbol = /^[A-Z]{6}=X$/.test(this.symbol.toUpperCase());
    const volBars = slice.filter((c) => Number.isFinite(c.v) && c.v > 0).length;
    // FX tick volume is backfilled for the recent ~2 hours only, so require most
    // of the visible bars to have counts before drawing a partial strip.
    const showVolume = isFxSymbol
      ? volBars >= Math.ceil(slice.length * 0.5)
      : volBars >= Math.max(2, Math.floor(slice.length * 0.15));
    const volH = showVolume ? Math.max(34, Math.round(H * 0.17)) : 0;
    // active oscillator indicators get their own stacked strips below the price
    const oscDefs = this.activeIds
      .map((id) => indicatorById.get(id))
      .filter((d): d is IndicatorDef => !!d && d.kind === "oscillator" && !this.hiddenIds.has(d.id));
    const oscGap = 4;
    // keep at least ~70px for the candles even when several oscillators are on
    const oscBudget = Math.max(0, H - bottom - top - 70 - volH - (volH ? 6 : 0) - 12);
    const maxOsc = this.maxOscillatorPanes();
    const visibleOscDefs = oscDefs.slice(0, maxOsc);
    const hiddenOsc = oscDefs.length - visibleOscDefs.length;
    const oscCount = visibleOscDefs.length;
    const oscAreaH = oscCount === 0
      ? 0
      : Math.min(Math.round(H * 0.45), oscCount * 64, oscBudget);
    const oscH = oscCount === 0 || oscAreaH <= 0
      ? 0
      : Math.max(24, Math.floor((oscAreaH - (oscCount - 1) * oscGap) / oscCount));
    const oscTotalH = oscCount === 0 || oscAreaH <= 0 ? 0 : oscCount * oscH + (oscCount - 1) * oscGap;
    const priceBot = H - bottom - volH - (oscTotalH ? oscTotalH + 6 : 0) - 6 - (volH ? 6 : 0);
    const priceH = Math.max(40, priceBot - top);
    const yOf = (v: number) => top + ((hi - v) / (hi - lo)) * priceH;
    // futureBars keeps empty room right of the newest candle so its wick/body is
    // never clipped by the price axis, and lets you scroll into the future.
    const plotLen = Math.max(1, slice.length + this.futureBars);
    const step = Math.max(2, (right - left) / plotLen);
    const xOf = (i: number) => left + ((i + 0.5) / plotLen) * (right - left);
    this.geom = { left, right, top, priceBot, priceH, lo, hi, slice, plotLen };

    // gridlines + price axis
    ctx.strokeStyle = P.grid;
    ctx.fillStyle = P.axisText;
    ctx.font = FONT_DIM;
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    // Draw 4 interior gridlines + labels (skip top/bottom edges to avoid clipping)
    for (let i = 1; i <= 4; i++) {
      const v = lo + (hi - lo) * (i / 5);
      const y = yOf(v);
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
      ctx.fillText(fmtPrice(v), right - 10, y);
    }
    // Top label (slightly below top edge)
    ctx.fillText(fmtPrice(hi), right - 10, top + 10);
    // Bottom label (slightly above price bottom edge)
    ctx.fillText(fmtPrice(lo), right - 10, priceBot - 10);

    // Fixed Range Volume Profile sits behind the candles, like TradingView
    for (const id of this.activeIds) {
      if (this.hiddenIds.has(id)) continue;
      const def = indicatorById.get(id);
      const out = this.outputs.get(id);
      if (def?.id === "volprofile" && out?.profile) {
        this.drawVolumeProfile(ctx, out.profile, top, priceBot, left, right, yOf);
      }
    }

    // indicator zones (FVG, order blocks, session ranges, breakouts) behind candles
    this.drawIndicatorZones(ctx);

    // candles
    const bodyW = Math.max(2, step * 0.72);
    for (let i = 0; i < slice.length; i++) {
      const c = slice[i];
      // Draw flat bars as a muted full-width dash instead of a green "dot".
      const flat = c.o === c.h && c.h === c.l && c.l === c.c;
      if (flat) {
        ctx.save();
        ctx.globalAlpha = 0.55;
        ctx.strokeStyle = P.dimText;
        ctx.lineWidth = 2;
        ctx.beginPath();
        const y = yOf(c.l);
        ctx.moveTo(xOf(i) - bodyW / 2, y);
        ctx.lineTo(xOf(i) + bodyW / 2, y);
        ctx.stroke();
        ctx.restore();
        continue;
      }
      const up = c.c >= c.o;
      const col = up ? P.up : P.down;
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(1, Math.floor(step * 0.12) || 1);
      ctx.beginPath(); ctx.moveTo(xOf(i), yOf(c.h)); ctx.lineTo(xOf(i), yOf(c.l)); ctx.stroke();
      ctx.fillStyle = up ? P.upFill : P.downFill;
      const yTop = yOf(Math.max(c.o, c.c));
      const yBot = yOf(Math.min(c.o, c.c));
      ctx.fillRect(xOf(i) - bodyW / 2, yTop, bodyW, Math.max(1, yBot - yTop));
    }

    // indicator overlays — bands first, then lines, clipped to the price area
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, Math.max(0, right - left), Math.max(0, priceBot - top));
    ctx.clip();
    for (const id of this.activeIds) {
      if (this.hiddenIds.has(id)) continue;
      const def = indicatorById.get(id);
      const out = this.outputs.get(id);
      if (!def || !out || def.kind !== "overlay") continue;
      if (out.bands) {
        for (const band of out.bands) {
          this.fillBand(ctx, band, offset, slice, plotLen, yOf, left, right);
        }
      }
      for (const plot of out.plots) {
        this.strokeSeries(ctx, plot.values, offset, slice, plotLen, yOf, plot.color, left, right, plot.width ?? 1.4, plot.dashed);
      }
      if (out.levels) {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1;
        for (const lv of out.levels) {
          const y = yOf(lv.value);
          if (y < top || y > priceBot) continue;
          ctx.strokeStyle = lv.color ?? P.oscGuide;
          ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
        }
        ctx.restore();
      }
    }
    ctx.restore();

    // centered FVG / order-block / session tags — above candles and overlays
    this.drawIndicatorZoneLabels(ctx);

    // TradingView-style last-price line — tracks the live close across the pane.
    // Every live update path calls draw() (Binance WS, IB poll, Yahoo poll), so
    // the line moves in real time with no extra wiring.
    const lastCandle = this.candles[this.candles.length - 1];
    if (lastCandle && Number.isFinite(lastCandle.c)) {
      const lp = lastCandle.c;
      const liveCol = lastCandle.c >= lastCandle.o ? P.up : P.down;
      if (lp >= lo && lp <= hi) {
        const y = yOf(lp);
        ctx.save();
        ctx.globalAlpha = 0.9;
        ctx.strokeStyle = liveCol;
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 4]);
        ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }
      // price tag on the scale axis, clamped to the visible range (TradingView
      // keeps the tag at the edge when the price scrolls out of view)
      const tagY = Math.min(Math.max(yOf(lp), top + 8), priceBot - 8);
      ctx.fillStyle = liveCol;
      ctx.fillRect(right, tagY - 8, PRICE_AXIS_W - 2, 16);
      ctx.fillStyle = "#ffffff";
      ctx.font = FONT_DIM;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(fmtPrice(lp), right + 4, tagY);
    }

    // volume strip — hidden when the feed has no volume (spot FX) so no fake
    // or negative-height bars can be drawn
    const volTop = priceBot + 6;
    if (showVolume) {
      let vMax = 0;
      for (const c of slice) { const v = Number.isFinite(c.v) ? c.v : 0; if (v > vMax) vMax = v; }
      const volHPx = Math.max(28, volH - 2);
      for (let i = 0; i < slice.length; i++) {
        const c = slice[i];
        const v = Number.isFinite(c.v) ? Math.max(0, c.v) : 0;
        const h = vMax > 0 ? Math.min(1, v / vMax) * volHPx : 0;
        if (h <= 0) continue;
        ctx.fillStyle = c.c >= c.o ? P.volUp : P.volDown;
        ctx.fillRect(xOf(i) - (step - 2) / 2, volTop + volHPx - h, Math.max(1, step - 2), h);
      }
      if (volTop - 9 > 10) {
        ctx.fillStyle = P.mutedText; ctx.font = FONT_DIM;
        ctx.textAlign = "left"; ctx.textBaseline = "top";
        const fxLabel = /^[A-Z]{6}=X$/.test(this.symbol.toUpperCase());
        ctx.fillText(fxLabel ? "TICK VOL" : "VOL", left + 4, volTop - 9);
      }
    }

    // oscillator strips — one per active oscillator indicator
    const oscTop = volTop + (showVolume ? volH + 6 : 0);
    for (let k = 0; k < visibleOscDefs.length; k++) {
      const def = visibleOscDefs[k];
      const out = this.outputs.get(def.id);
      if (!out) continue;
      this.drawOscillatorStrip(
        ctx, P, def, out,
        oscTop + k * (oscH + oscGap), oscH,
        offset, slice, plotLen, left, right, step, xOf,
      );
    }
    if (hiddenOsc > 0) {
      ctx.fillStyle = P.mutedText;
      ctx.font = FONT_DIM;
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillText(`+${hiddenOsc} oscillator pane(s) hidden — remove one to show`, right - 4, (showVolume ? volTop + 10 : priceBot - 4));
    }

    // drawings — anchored to time/price so they survive pan/zoom/timeframe
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, Math.max(0, right - left), Math.max(0, priceBot - top));
    ctx.clip();
    const dctx = this.buildDrawCtx(ctx, this.geom);
    for (const s of this.shapes) drawShape(s, dctx);

    const hoveredProfile = this.shapes.find(s => s.id === this.hoveredShapeId && s.kind === "volprofile" && s.b && !s.locked);
    if (hoveredProfile?.b) {
      const handleY = (dctx.priceToY(hoveredProfile.a.p) + dctx.priceToY(hoveredProfile.b.p)) / 2;
      ctx.save();
      ctx.fillStyle = "#2962ff";
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      for (const anchor of [hoveredProfile.a, hoveredProfile.b]) {
        ctx.beginPath();
        ctx.arc(dctx.timeToX(anchor.t), handleY, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    const hoveredGeometry = this.shapes.find(
      s => s.id === this.hoveredShapeId && (s.kind === "ellipse" || s.kind === "circle") && s.b && !s.locked,
    );
    if (hoveredGeometry?.b) {
      ctx.save();
      ctx.fillStyle = "#2962ff";
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      for (const anchor of [hoveredGeometry.a, hoveredGeometry.b]) {
        ctx.beginPath();
        ctx.arc(dctx.timeToX(anchor.t), dctx.priceToY(anchor.p), 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    // fib: anchors stay hidden until hovered/dragged — drag one sideways to set the width
    const activeFib = this.shapes.find(
      s => (s.id === this.hoveredShapeId || s.id === this.shapeDrag?.id)
        && s.kind === "fib" && s.b && !s.locked,
    );
    if (activeFib?.b) {
      ctx.save();
      ctx.fillStyle = "#2962ff";
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      for (const anchor of [activeFib.a, activeFib.b]) {
        ctx.beginPath();
        ctx.arc(dctx.timeToX(anchor.t), dctx.priceToY(anchor.p), 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      // right-edge width grip: drag in/out to choose how far the levels run
      if (activeFib.fibExtendRight !== true) {
        const rightT = activeFib.fibRightT !== undefined && Number.isFinite(activeFib.fibRightT)
          ? activeFib.fibRightT
          : Math.max(activeFib.a.t, activeFib.b.t);
        const rx = Math.min(dctx.right, dctx.timeToX(rightT));
        const yA = dctx.priceToY(activeFib.a.p);
        const yB = dctx.priceToY(activeFib.b.p);
        const top = Math.min(yA, yB), bot = Math.max(yA, yB), mid = (top + bot) / 2;
        ctx.strokeStyle = "rgba(41,98,255,0.35)";
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(rx, top); ctx.lineTo(rx, bot); ctx.stroke();
        const gh = 26, gw = 5;
        ctx.fillStyle = "#2962ff";
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(rx - gw / 2, mid - gh / 2, gw, gh, 2.5);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    // draw delete button on hovered shape
    if (this.hoveredShapeId && this.crosshair.x !== null && this.crosshair.y !== null) {
      const hoveredShape = this.shapes.find(s => s.id === this.hoveredShapeId);
      if (hoveredShape) {
        const pts = hoveredShape.pts && hoveredShape.pts.length > 0 ? hoveredShape.pts : [hoveredShape.a, ...(hoveredShape.b ? [hoveredShape.b] : [])];
        const firstPx = dctx.timeToX(pts[0].t);
        const firstPy = dctx.priceToY(pts[0].p);
        const btnSize = 18;
        const btnX = firstPx + 12;
        const btnY = firstPy - 12;

        // Draw button background (circle)
        ctx.save();
        ctx.beginPath();
        ctx.arc(btnX + btnSize / 2, btnY + btnSize / 2, btnSize / 2, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(239, 83, 80, 0.9)"; // red background
        ctx.fill();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // Draw × symbol
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2;
        ctx.lineCap = "round";
        const pad = 5;
        ctx.beginPath();
        ctx.moveTo(btnX + pad, btnY + pad);
        ctx.lineTo(btnX + btnSize - pad, btnY + btnSize - pad);
        ctx.moveTo(btnX + btnSize - pad, btnY + pad);
        ctx.lineTo(btnX + pad, btnY + btnSize - pad);
        ctx.stroke();
        ctx.restore();
        // Note: deleteBtnBounds is set in onPointerMove for accurate hit-testing
      }
    }

    // preview of the in-progress drawing
    const hasCursor = this.crosshair.x !== null && this.crosshair.y !== null;
    const previewPts: Anchor[] | null =
      this.brushPts && this.brushPts.length > 1 ? this.brushPts
        : this.pending.length > 0
          ? (hasCursor ? [...this.pending, this.anchorAt(this.crosshair.x!, this.crosshair.y!)] : this.pending.slice())
          : null;
    if (previewPts && previewPts.length > 1) {
      drawShape(
        {
          id: "__preview",
          kind: this.drawTool,
          a: previewPts[0],
          b: previewPts[1],
          pts: previewPts,
          color: this.strokeColor,
          width: this.strokeWidth,
          lineStyle: this.pendingLineStyle,
        },
        dctx,
      );
    }
    // Always mark the anchors of an in-progress path so the very first tap is
    // visible even on touch, where no crosshair position is available.
    if (this.drawTool === "path" && this.pending.length > 0) {
      ctx.save();
      ctx.fillStyle = this.strokeColor;
      for (const a of this.pending) {
        const px = dctx.timeToX(a.t);
        const py = dctx.priceToY(a.p);
        if (px < dctx.left - 6 || px > dctx.right + 6) continue;
        ctx.beginPath();
        ctx.arc(px, py, Math.max(3, this.strokeWidth + 1), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // price-alert levels for this symbol
    for (const alert of listAlerts()) {
      if (alert.symbol !== this.symbol.toUpperCase()) continue;
      const y = dctx.priceToY(alert.price);
      if (y < top || y > priceBot) continue;
      ctx.strokeStyle = P.alert;
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = "10px sans-serif";
      ctx.textAlign = "right"; ctx.textBaseline = "bottom";
      ctx.fillStyle = P.alert;
      ctx.fillText(`🔔 ${fmtPrice(alert.price)}`, right - 4, y - 2);
    }
    ctx.restore();

    // live IBKR trade levels go on top of drawings/alerts and can also paint
    // their price tags into the right-hand price axis outside the plot clip.
    this.drawIbOverlay(ctx, dctx);
    // virtual bar-replay trades / stops / targets (never real orders)
    this.drawReplayOverlay(ctx, dctx);

    // time axis
    ctx.fillStyle = P.axisTextDim;
    ctx.font = FONT_DIM;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const timeStep = Math.max(1, Math.floor(slice.length / 6));
    for (let i = 0; i < slice.length; i += timeStep) {
      ctx.fillText(fmtTime(slice[i].t, this.timeframe), xOf(i), H - 11);
    }

    // open/close + candle-close countdown pill — pinned to the right end of
    // the time-axis row so it stays visible in fullscreen (the pane-header
    // chip isn't enough there). TradingView-style.
    {
      const b = this.candleCountdown();
      if (b) {
        const remain = b.remain;
        const line = `O ${fmtClock(b.o)} · C ${fmtClock(b.c)} · ⏳ ${fmtCountdown(Math.ceil(remain / 1000))}`;
        ctx.save();
        ctx.font = FONT_DIM;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        const w = ctx.measureText(line).width + 16;
        const y = H - 11;
        ctx.fillStyle = "rgba(16,22,28,0.9)";
        ctx.fillRect(right - w, y - 9, w, 18);
        ctx.fillStyle = remain <= 0 ? P.up : "#ffffff";
        ctx.fillText(line, right - w + 8, y);
        ctx.restore();
      }
    }

    // crosshair
    if (this.crosshair.x !== null) {
      const { x, y } = this.crosshair;
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = P.crosshair;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H - bottom); ctx.stroke();
      if (y !== null) { ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke(); }
      ctx.setLineDash([]);
      const stepX = Math.max(1, (right - left) / plotLen);
      const rawIdx = Math.floor((x - left) / stepX);
      const hc = rawIdx >= 0 && rawIdx < slice.length ? slice[rawIdx] : null;
      if (hc) {
        const label = `O ${fmtPrice(hc.o)}  H ${fmtPrice(hc.h)}  L ${fmtPrice(hc.l)}  C ${fmtPrice(hc.c)}`;
        ctx.font = FONT_DIM;
        ctx.textAlign = "left"; ctx.textBaseline = "top";
        const tw = ctx.measureText(label).width + 12;
        ctx.fillStyle = P.legendBg;
        ctx.fillRect(left + 2, top + 2, tw, 18);
        ctx.fillStyle = P.legendText;
        ctx.fillText(label, left + 8, top + 3);
      }
      if (y !== null && y <= priceBot) {
        const v = hi - ((y - top) / priceH) * (hi - lo);
        ctx.fillStyle = P.priceTagBg;
        ctx.fillRect(right, y - 8, PRICE_AXIS_W - 2, 16);
        ctx.fillStyle = P.legendText;
        ctx.fillText(fmtPrice(v), right + 4, y);
      }
      if (this.drawTool === "cross" && y !== null && y >= top && y <= priceBot && x >= left && x <= right) {
        const t = this.timeAtX(x);
        if (t !== null) {
          const intraday = ["1m", "5m", "15m", "30m", "1h", "4h"].includes(this.timeframe);
          const day = formatChartDate(t, { weekday: "short", month: "short", day: "numeric" });
          const time = formatChartTime(t);
          let label = intraday
            ? `${day} ${time}`
            : formatChartDate(t, { year: "numeric", month: "short", day: "numeric" });

          ctx.save();
          ctx.font = "10px sans-serif";
          let axisRight = right;
          const countdown = this.candleCountdown();
          if (countdown) {
            const text = `O ${fmtClock(countdown.o)} · C ${fmtClock(countdown.c)} · ⏳ ${fmtCountdown(Math.ceil(countdown.remain / 1000))}`;
            const beforeCountdown = right - ctx.measureText(text).width - 20;
            if (beforeCountdown - left >= 56) axisRight = beforeCountdown;
          }
          const maxWidth = Math.max(0, axisRight - left);
          if (ctx.measureText(label).width + 14 > maxWidth) {
            label = intraday
              ? `${formatChartDate(t, { weekday: "short" })} ${time}`
              : formatChartDate(t, { month: "short", day: "numeric" });
          }
          if (ctx.measureText(label).width + 14 > maxWidth) {
            label = intraday
              ? time
              : formatChartDate(t, { month: "numeric", day: "numeric" });
          }
          const boxWidth = Math.min(maxWidth, ctx.measureText(label).width + 14);
          if (boxWidth >= 28) {
            const labelX = Math.max(left, Math.min(x - boxWidth / 2, axisRight - boxWidth));
            const labelY = H - 20;
            ctx.fillStyle = "#2962ff";
            ctx.fillRect(labelX, labelY, boxWidth, 18);
            ctx.fillStyle = "#ffffff";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(label, labelX + boxWidth / 2, labelY + 9, boxWidth - 8);
          }
          ctx.restore();
        }
      }
    }

    this.updatePriceLabel();
  }

  // ─── indicator rendering helpers ───────────────────────────────────
  /** FVG / order-block / session boxes emitted by indicators, drawn behind candles. */
  private drawIndicatorZones(ctx: CanvasRenderingContext2D): void {
    const g = this.geom;
    if (!g || this.outputs.size === 0) return;
    const d = this.buildDrawCtx(ctx, g);
    ctx.save();
    ctx.beginPath();
    ctx.rect(d.left, d.top, d.right - d.left, d.bottom - d.top);
    ctx.clip();

    for (const id of this.activeIds) {
      if (this.hiddenIds.has(id)) continue;
      const zones = this.outputs.get(id)?.zones;
      if (!zones?.length) continue;
      for (const z of zones) {
        if (z.eventId && this.removedBreakoutIds.has(z.eventId)) continue;

        let x1 = d.timeToX(z.fromT);
        let x2 = z.toT === Infinity ? d.right : d.timeToX(z.toT);
        if (!Number.isFinite(x1)) x1 = d.left;
        if (!Number.isFinite(x2)) x2 = d.right;
        if (x2 < x1) { const tmp = x1; x1 = x2; x2 = tmp; }
        if (x2 < d.left || x1 > d.right) continue;
        x1 = Math.max(x1, d.left);
        x2 = Math.min(x2, d.right);
        const w = Math.max(1, x2 - x1);

        // Full-height background zones (session backgrounds) use infinite top/bottom
        let yTop: number, yBot: number;
        const isFullHeightBg = z.kind === "bg" && !Number.isFinite(z.top) && !Number.isFinite(z.bottom);
        if (isFullHeightBg) {
          yTop = d.top;
          yBot = d.bottom;
        } else {
          if (!Number.isFinite(z.top) || !Number.isFinite(z.bottom)) continue;
          const yA = d.priceToY(z.top);
          const yB = d.priceToY(z.bottom);
          yTop = Math.min(yA, yB);
          yBot = Math.max(yA, yB);
          if (yBot < d.top || yTop > d.bottom) continue;
          yTop = Math.max(yTop, d.top);
          yBot = Math.min(yBot, d.bottom);
        }
        const h = Math.max(1, yBot - yTop);
        const alpha = Math.max(0, Math.min(1, z.alpha ?? 0.16));

        ctx.globalAlpha = alpha;
        ctx.fillStyle = z.fill ?? z.color;
        ctx.fillRect(x1, yTop, w, h);

        // Skip border for full-height backgrounds (they span the whole pane)
        if (!isFullHeightBg) {
          ctx.globalAlpha = Math.min(1, 0.25 + alpha * 2.5);
          ctx.strokeStyle = z.border ?? z.color;
          ctx.lineWidth = 1;
          if (z.dashed) ctx.setLineDash([4, 3]); else ctx.setLineDash([]);
          ctx.strokeRect(x1 + 0.5, yTop + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
          ctx.setLineDash([]);
        }
      }
    }
    ctx.restore();
  }

  /** Centered, high-contrast tags for every indicator box (FVG, OB, sessions).
   *  Runs after candles so the text always sits on top and stays readable. */
  private drawIndicatorZoneLabels(ctx: CanvasRenderingContext2D): void {
    const g = this.geom;
    if (!g || this.outputs.size === 0) return;
    const d = this.buildDrawCtx(ctx, g);
    ctx.save();
    ctx.beginPath();
    ctx.rect(d.left, d.top, d.right - d.left, d.bottom - d.top);
    ctx.clip();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const placed: { x1: number; y1: number; x2: number; y2: number }[] = [];
    const fontFor = (size: number): string =>
      `bold ${size}px -apple-system, 'Segoe UI', Roboto, sans-serif`;
    const TAG_SIZES = [11, 10, 9, 8, 7];

    for (const id of this.activeIds) {
      if (this.hiddenIds.has(id)) continue;
      const zones = this.outputs.get(id)?.zones;
      if (!zones?.length) continue;
      for (const z of zones) {
        if (!z.label) continue;
        if (z.eventId && this.removedBreakoutIds.has(z.eventId)) continue;
        if (!Number.isFinite(z.top) || !Number.isFinite(z.bottom)) continue;

        let x1 = d.timeToX(z.fromT);
        let x2 = z.toT === Infinity ? d.right : d.timeToX(z.toT);
        if (!Number.isFinite(x1)) x1 = d.left;
        if (!Number.isFinite(x2)) x2 = d.right;
        if (x2 < x1) { const tmp = x1; x1 = x2; x2 = tmp; }
        if (x2 < d.left || x1 > d.right) continue;
        x1 = Math.max(x1, d.left);
        x2 = Math.min(x2, d.right);
        const yA = d.priceToY(z.top);
        const yB = d.priceToY(z.bottom);
        let yTop = Math.min(yA, yB);
        let yBot = Math.max(yA, yB);
        if (yBot < d.top || yTop > d.bottom) continue;
        yTop = Math.max(yTop, d.top);
        yBot = Math.min(yBot, d.bottom);

        const boxW = x2 - x1;
        const boxH = yBot - yTop;
        if (boxW < 22 || (boxH < 4 && !z.eventId)) continue;

        const lines = zoneLabelLines(z.label);
        const compactText = zoneLabelCompact(z.label);
        // Breakout bands are intentionally thin (±2% of the session range), so
        // their tag may be taller than the band — it stays centered on the level.
        const isEventTag = !!z.eventId;
        // Fit the tag strictly inside the box: shrink the font until it fits.
        let tagLines: string[] | null = null;
        let fontSize = 0;
        let pillW = 0;
        let pillH = 0;
        const fit = (candidate: string[]): boolean => {
          const n = candidate.length;
          for (const size of TAG_SIZES) {
            ctx.font = fontFor(size);
            let maxW = 0;
            for (const line of candidate) maxW = Math.max(maxW, ctx.measureText(line).width);
            const w = maxW + 10;
            const h = size * n + (n - 1) * 3 + 7;
            const fitsW = w + 2 <= boxW;
            const fitsH = isEventTag ? true : h + 2 <= boxH;
            if (fitsW && fitsH) {
              fontSize = size; pillW = w; pillH = h;
              return true;
            }
          }
          return false;
        };
        if (fit([lines.join(" ")])) {
          tagLines = [lines.join(" ")];
        } else if (lines.length === 2 && fit(lines)) {
          // Wide tag won't fit on one line — stack "TAKEN OUT" / "BY X".
          tagLines = lines;
        } else if (compactText && fit([compactText])) {
          tagLines = [compactText];
        }
        if (!tagLines) continue;

        const cx = x1 + boxW / 2;
        const cy = yTop + boxH / 2;
        const px = cx - pillW / 2;
        const py = cy - pillH / 2;
        // Avoid a pile-up when several boxes overlap: only the first tag is kept.
        if (placed.some((r) => px < r.x2 && px + pillW > r.x1 && py < r.y2 && py + pillH > r.y1)) continue;
        placed.push({ x1: px, y1: py, x2: px + pillW, y2: py + pillH });

        const bg = z.border ?? z.color;
        const fg = contrastTextColor(bg);
        ctx.save();
        ctx.globalAlpha = z.filled ? 0.78 : 1;
        ctx.shadowColor = "rgba(0, 0, 0, 0.7)";
        ctx.shadowBlur = 5;
        ctx.shadowOffsetY = 1;
        ctx.fillStyle = bg;
        roundedRectPath(ctx, px, py, pillW, pillH, 3.5);
        ctx.fill();
        ctx.shadowColor = "transparent";
        ctx.font = fontFor(fontSize);
        ctx.fillStyle = fg;
        const lineStep = fontSize + 3;
        const firstY = cy - ((tagLines.length - 1) * lineStep) / 2;
        for (let i = 0; i < tagLines.length; i++) {
          ctx.fillText(tagLines[i], cx, firstY + i * lineStep + 0.5);
        }
        ctx.restore();
      }
    }
    ctx.restore();
  }

  /**
   * Fixed Range Volume Profile, styled after TradingView: a muted histogram box,
   * up/down volume rows (brighter inside the value area), and POC/VAH/VAL lines
   * with price-axis tags. Drawn before the candles so price stays readable.
   */
  private drawVolumeProfile(
    ctx: CanvasRenderingContext2D,
    prof: NonNullable<IndicatorOutput["profile"]>,
    top: number, priceBot: number, left: number, right: number,
    yOf: (v: number) => number,
  ): void {
    const P = this.matrixMode ? matrixPalette() : palette();
    const boxW = right - left;
    if (boxW <= 2 || priceBot <= top || !prof.rows.length) return;
    const maxBarW = boxW * Math.min(1, Math.max(0, prof.width));
    if (maxBarW <= 0) return;
    const rightAligned = prof.placeRight;
    const anchor = rightAligned ? right : left;
    const boxX = rightAligned ? right - maxBarW : left;
    const fmtVol = (v: number) =>
      v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : `${Math.round(v)}`;

    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, boxW, priceBot - top);
    ctx.clip();

    ctx.fillStyle = prof.boxColor;
    ctx.fillRect(boxX, top, maxBarW, priceBot - top);

    if (prof.showVa) {
      const yVah = yOf(Math.min(prof.hi, prof.vah));
      const yVal = yOf(Math.max(prof.lo, prof.val));
      if (yVal > top && yVah < priceBot) {
        ctx.fillStyle = "rgba(125,138,158,0.07)";
        ctx.fillRect(left, yVah, boxW, yVal - yVah);
      }
    }

    for (const row of prof.rows) {
      if (row.total <= 0) continue;
      const y1 = yOf(Math.min(prof.hi, row.price + prof.step / 2));
      const y2 = yOf(Math.max(prof.lo, row.price - prof.step / 2));
      if (y2 < top || y1 > priceBot) continue;
      const h = Math.max(1, y2 - y1 - 0.6);
      const w = (row.total / prof.maxVol) * maxBarW;
      if (w < 0.5) continue;
      const upW = (row.up / row.total) * w;
      const downW = w - upW;
      ctx.fillStyle = row.inVa ? prof.vaUpColor : prof.upColor;
      ctx.fillRect(rightAligned ? anchor - downW - upW : anchor, y1, upW, h);
      ctx.fillStyle = row.inVa ? prof.vaDownColor : prof.downColor;
      ctx.fillRect(rightAligned ? anchor - downW : anchor + upW, y1, downW, h);
      if (prof.showValues && w > 34) {
        ctx.font = FONT_DIM;
        ctx.textBaseline = "middle";
        ctx.textAlign = rightAligned ? "left" : "right";
        ctx.fillStyle = prof.valueColor;
        ctx.fillText(fmtVol(row.total), rightAligned ? boxX + 3 : boxX + maxBarW - 3, y1 + h / 2);
      }
    }
    ctx.restore();

    // Levels and their price-axis tags live outside the price-area clip.
    const level = (price: number, label: string, color: string, dash: number[], width = 1) => {
      const y = yOf(price);
      if (y < top || y > priceBot) return;
      ctx.save();
      ctx.setLineDash(dash);
      ctx.lineWidth = width;
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = FONT_DIM;
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      const tw = ctx.measureText(label).width + 8;
      ctx.fillStyle = P.priceTagBg;
      ctx.fillRect(right + 2, y - 8, tw, 16);
      ctx.fillStyle = color;
      ctx.fillText(label, right + 6, y);
      ctx.restore();
    };
    if (prof.showVa) {
      level(prof.vah, "VAH", prof.lineColor, [2, 3]);
      level(prof.val, "VAL", prof.lineColor, [2, 3]);
    }
    if (prof.showPoc) level(prof.poc, "POC", prof.pocColor, [], prof.pocWidth);
  }

  private fillBand(
    ctx: CanvasRenderingContext2D,
    band: { upper: Series; lower: Series; color: string },
    offset: number,
    slice: Candle[],
    plotLen: number,
    yOf: (v: number) => number,
    left: number,
    right: number,
  ): void {
    const xAt = (i: number): number => left + ((i + 0.5) / plotLen) * (right - left);
    let started = false;
    ctx.beginPath();
    for (let i = 0; i < slice.length; i++) {
      const u = band.upper[offset + i];
      if (u === null) continue;
      const x = xAt(i);
      if (!started) { ctx.moveTo(x, yOf(u)); started = true; }
      else ctx.lineTo(x, yOf(u));
    }
    if (!started) return;
    for (let i = slice.length - 1; i >= 0; i--) {
      const l = band.lower[offset + i];
      if (l === null) continue;
      ctx.lineTo(xAt(i), yOf(l));
    }
    ctx.closePath();
    ctx.fillStyle = band.color;
    ctx.fill();
  }

  private strokeSeries(
    ctx: CanvasRenderingContext2D,
    values: Series,
    offset: number,
    slice: Candle[],
    plotLen: number,
    yOf: (v: number) => number,
    color: string,
    left: number,
    right: number,
    width: number,
    dashed?: boolean,
  ): void {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    if (dashed) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < slice.length; i++) {
      const v = values[offset + i];
      if (v === null) { started = false; continue; }
      const x = left + ((i + 0.5) / plotLen) * (right - left);
      const y = yOf(v);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawOscillatorStrip(
    ctx: CanvasRenderingContext2D,
    P: ReturnType<typeof palette>,
    def: IndicatorDef,
    out: IndicatorOutput,
    stripTop: number,
    stripH: number,
    offset: number,
    slice: Candle[],
    plotLen: number,
    left: number,
    right: number,
    step: number,
    xOf: (i: number) => number,
  ): void {
    const yTop = stripTop + 4;
    const yBot = stripTop + stripH - 4;
    if (yBot - yTop < 8) return;

    let lo = Infinity, hi = -Infinity;
    const scan = (series: Series | undefined): void => {
      if (!series) return;
      for (let i = 0; i < slice.length; i++) {
        const v = series[offset + i];
        if (v === null) continue;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    };
    for (const p of out.plots) scan(p.values);
    scan(out.hist?.values);
    if (out.range) { lo = out.range[0]; hi = out.range[1]; }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1; }
    if (out.range === undefined) {
      if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
      else { const pad = (hi - lo) * 0.08; lo -= pad; hi += pad; }
    }
    const yOf = (v: number): number => yBot - ((v - lo) / (hi - lo)) * (yBot - yTop);

    // frame
    ctx.strokeStyle = P.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, stripTop); ctx.lineTo(right, stripTop);
    ctx.moveTo(left, yBot); ctx.lineTo(right, yBot);
    ctx.stroke();

    // reference levels
    if (out.levels) {
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = P.oscGuide;
      for (const lv of out.levels) {
        if (lv.value < lo || lv.value > hi) continue;
        const y = yOf(lv.value);
        ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
      }
      ctx.restore();
    }
    if (out.zero && lo < 0 && hi > 0) {
      ctx.strokeStyle = P.oscGuide;
      ctx.beginPath(); const z = yOf(0); ctx.moveTo(left, z); ctx.lineTo(right, z); ctx.stroke();
    }

    // histogram
    if (out.hist) {
      const zeroY = lo <= 0 && hi >= 0 ? yOf(0) : yBot;
      const barW = Math.max(1, step - 2);
      for (let i = 0; i < slice.length; i++) {
        const v = out.hist.values[offset + i];
        if (v === null) continue;
        const y = yOf(v);
        const col = out.hist.colors?.[offset + i]
          ?? (v >= 0 ? (out.hist.colorUp ?? P.up) : (out.hist.colorDown ?? P.down));
        if (!col) continue;
        ctx.fillStyle = col;
        ctx.fillRect(xOf(i) - barW / 2, Math.min(y, zeroY), barW, Math.max(1, Math.abs(y - zeroY)));
      }
    }

    // lines
    for (const plot of out.plots) {
      this.strokeSeries(ctx, plot.values, offset, slice, plotLen, yOf, plot.color, left, right, plot.width ?? 1.4, plot.dashed);
    }

    // legend: name + latest value(s)
    ctx.font = FONT_DIM;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillStyle = P.dimText;
    ctx.fillText(out.label ?? def.short, left + 4, stripTop + 9);
    const parts: string[] = [];
    for (const plot of out.plots) {
      let last: number | null = null;
      for (let i = offset + slice.length - 1; i >= 0; i--) {
        const v = plot.values[i];
        if (v !== null) { last = v; break; }
      }
      if (last !== null) parts.push(`${plot.label} ${fmtOsc(last)}`);
    }
    if (out.hist) {
      let last: number | null = null;
      for (let i = offset + slice.length - 1; i >= 0; i--) {
        const v = out.hist.values[i];
        if (v !== null) { last = v; break; }
      }
      if (last !== null) parts.push(fmtOsc(last));
    }
    if (parts.length > 0) {
      ctx.textAlign = "right";
      ctx.fillStyle = P.mutedText;
      ctx.fillText(parts.join("  "), right - 4, stripTop + 9);
    }
  }

  // ─── interaction ───────────────────────────────────────────────────
  private overPriceAxis(clientX: number): boolean {
    // measure against the pane, not the canvas: after entering fullscreen the
    // canvas can still carry the pre-fullscreen size for a frame
    const rect = this.wrap.getBoundingClientRect();
    return clientX >= rect.right - PRICE_AXIS_W - 2;
  }

  private shapeIndexAt(clientX: number, clientY: number): number {
    if (!this.geom) return -1;
    const rect = this.canvas.getBoundingClientRect();
    const point = { x: clientX - rect.left, y: clientY - rect.top };
    const drawCtx = this.buildDrawCtx(this.ctx, this.geom);
    for (let i = this.shapes.length - 1; i >= 0; i--) {
      if (hitTest(point, this.shapes[i], drawCtx)) return i;
    }
    return -1;
  }

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    if (this.overPriceAxis(e.clientX)) {
      // wheel on the price scale zooms vertically (TradingView behaviour)
      const f = e.deltaY > 0 ? 1 / 1.12 : 1.12;
      this.priceZoom = Math.max(0.25, Math.min(20, this.priceZoom * f));
      this.requestFitAndDraw();
      return;
    }
    const factor = e.deltaY > 0 ? 1 / 1.1 : 1.1;
    this.visibleBars = Math.max(MIN_VISIBLE_BARS, Math.min(600, Math.round(this.visibleBars * factor)));
    this.requestFitAndDraw();
  };

  private beginPricePan(e: PointerEvent): void {
    const lo = this.geom?.lo ?? 0, hi = this.geom?.hi ?? 1;
    const rect = this.canvas.getBoundingClientRect();
    this.pricePanDrag = {
      startY: e.clientY,
      startOffset: this.priceOffset,
      range: Math.max(1e-9, hi - lo),
      height: Math.max(1, rect.height),
    };
  }

  private onPointerDown = (e: PointerEvent): void => {
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (e.button === 0) {
      this.pointerDownPos = { x: e.clientX, y: e.clientY };
      this.pointerMoved = false;
    }
    if (this.pointers.size === 2) {
      // second finger: pinch-to-zoom on the time axis, like TradingView mobile
      const [a, b] = [...this.pointers.values()];
      this.pinch = { dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), bars: this.visibleBars };
      this.dragStartX = null;
      this.priceDrag = null;
      this.pricePanDrag = null;
      if (this.shapeDrag) { saveShapes(this.symbol, this.timeframe, this.shapes); this.shapeDrag = null; }
      if (this.moveDrag) { saveShapes(this.symbol, this.timeframe, this.shapes); this.moveDrag = null; }
      this.pending = [];
      this.rectTouchDrag = null;
      this.brushPts = null;
      this.brushLastPx = null;
      e.preventDefault();
      return;
    }
    // Handle click on delete button first
    if (e.button === 0 && this.deleteBtnBounds) {
      const idx = this.shapes.findIndex(s => s.id === this.deleteBtnBounds!.shapeId);
      if (idx >= 0 && !this.shapes[idx].locked) {
        this.rememberForRedo();
        this.shapes.splice(idx, 1);
        saveShapes(this.symbol, this.timeframe, this.shapes);
        this.deleteBtnBounds = null;
        this.hoveredShapeId = null;
        this.requestFitAndDraw();
        this.cb.onStatus("Drawing removed");
      }
      e.preventDefault();
      return;
    }

    // price-scale zoom: drag with left OR right button, in grid or fullscreen
    if ((e.button === 0 || e.button === 2) && this.overPriceAxis(e.clientX)) {
      this.priceDrag = { startY: e.clientY, startZoom: this.priceZoom };
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
      e.preventDefault();
      return;
    }
    if (e.button === 2) {
      const shapeIndex = this.shapeIndexAt(e.clientX, e.clientY);
      if (shapeIndex >= 0) {
        this.openShapeProperties(this.shapes[shapeIndex], e.clientX, e.clientY);
        e.preventDefault();
        return;
      }
      if (this.pending.length) {
         if (this.drawTool === "path") {
           this.commitDrawing("path", this.pending.slice(), undefined, this.pendingLineStyle);
           this.pathLastTap = null;
         } else {
           this.pending = []; this.brushPts = null; this.brushLastPx = null;
         }
         this.pending = [];
         this.requestFitAndDraw();
         e.preventDefault();
       }
      return;
    }
    if (e.button !== 0) return;
    if (this.drawTool !== "cross") {
      e.preventDefault();
      this.handleToolPointerDown(e);
      return;
    }
    // grabbing an existing long/short position drawing wins over chart panning —
    // drag the SL/TP/entry boundaries vertically or the whole box side-to-side
    const picked = this.pickPositionShape(e);
    if (picked) {
      this.shapeDrag = picked;
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
      e.preventDefault();
      return;
    }
    const profileHandle = this.pickVolumeProfileShape(e);
    if (profileHandle) {
      this.shapeDrag = profileHandle;
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
      e.preventDefault();
      return;
    }
    const geometryHandle = this.pickGeometryShapeHandle(e);
    if (geometryHandle) {
      this.shapeDrag = geometryHandle;
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
      e.preventDefault();
      return;
    }
    const fibHandle = this.pickFibShapeHandle(e);
    if (fibHandle) {
      this.shapeDrag = fibHandle;
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
      e.preventDefault();
      return;
    }
    const pathHandle = this.pickPathShapeHandle(e);
    if (pathHandle) {
      this.shapeDrag = pathHandle;
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
      e.preventDefault();
      return;
    }
    // grabbing any other drawing moves it; empty chart space still pans
    const movable = this.pickMoveShape(e);
    if (movable) {
      this.moveDrag = movable;
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
      e.preventDefault();
      return;
    }
    // Click on a shape (not dragging) → open shape properties popup
    if (this.hoveredShapeId && this.drawTool === "cross") {
      const shapeIdx = this.shapes.findIndex(s => s.id === this.hoveredShapeId);
      if (shapeIdx >= 0) {
        this.openShapeProperties(this.shapes[shapeIdx], e.clientX, e.clientY);
        e.preventDefault();
        return;
      }
    }
    // Body drag pans both axes by default. Shift always restricts the drag to
    // time; Pan mode restricts an unmodified drag to the price axis.
    if (this.pricePanMode && !e.shiftKey) {
      this.beginPricePan(e);
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
      e.preventDefault();
      return;
    }
    this.dragStartX = e.clientX;
    this.dragStartScroll = this.offsetBars - this.futureBars;
    if (!e.shiftKey) this.beginPricePan(e);
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
    e.preventDefault();
  };

  /** Pick either visible time-range handle on an unlocked fixed-range profile. */
  private pickVolumeProfileShape(e: PointerEvent): {
    kind: "profile-a" | "profile-b";
    id: string;
    startX: number;
    orig: Anchor[];
  } | null {
    const g = this.geom;
    if (!g) return null;
    const d = this.buildDrawCtx(this.ctx, g);
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const tolerance = e.pointerType === "touch" || e.pointerType === "pen" ? 16 : 8;

    for (let i = this.shapes.length - 1; i >= 0; i--) {
      const s = this.shapes[i];
      if (s.locked || s.kind !== "volprofile" || !s.b) continue;
      const handleY = (d.priceToY(s.a.p) + d.priceToY(s.b.p)) / 2;
      const handles = [
        { kind: "profile-a" as const, anchor: s.a },
        { kind: "profile-b" as const, anchor: s.b },
      ];
      let closest: typeof handles[number] | null = null;
      let closestDistance = tolerance;
      for (const handle of handles) {
        const distance = Math.hypot(x - d.timeToX(handle.anchor.t), y - handleY);
        if (distance <= closestDistance) {
          closest = handle;
          closestDistance = distance;
        }
      }
      if (closest) {
        return {
          kind: closest.kind,
          id: s.id,
          startX: x,
          orig: [{ ...s.a }, { ...s.b }],
        };
      }
    }
    return null;
  }

  private pickGeometryShapeHandle(e: PointerEvent): {
    kind: "ellipse-a" | "ellipse-b" | "circle-a" | "circle-b";
    id: string;
    startX: number;
    orig: Anchor[];
  } | null {
    if (!this.geom) return null;
    const d = this.buildDrawCtx(this.ctx, this.geom);
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const tolerance = e.pointerType === "touch" || e.pointerType === "pen" ? 16 : 8;

    for (let i = this.shapes.length - 1; i >= 0; i--) {
      const s = this.shapes[i];
      if (s.locked || (s.kind !== "ellipse" && s.kind !== "circle") || !s.b) continue;
      const handles = [
        { kind: `${s.kind}-a` as const, anchor: s.a },
        { kind: `${s.kind}-b` as const, anchor: s.b },
      ];
      let closest: typeof handles[number] | null = null;
      let closestDistance = tolerance;
      for (const handle of handles) {
        const distance = Math.hypot(x - d.timeToX(handle.anchor.t), y - d.priceToY(handle.anchor.p));
        if (distance <= closestDistance) {
          closest = handle;
          closestDistance = distance;
        }
      }
      if (closest) {
        return {
          kind: closest.kind,
          id: s.id,
          startX: x,
          orig: [{ ...s.a }, { ...s.b }],
        };
      }
    }
    return null;
  }

  /** Grab a fib's anchors (swing) or its right-edge width grip. */
  private pickFibShapeHandle(e: PointerEvent): {
    kind: "fib-a" | "fib-b" | "fib-right";
    id: string;
    startX: number;
    /** fib-right only: smallest canvas x the right edge may reach */
    minX?: number;
    orig: Anchor[];
  } | null {
    if (!this.geom) return null;
    const d = this.buildDrawCtx(this.ctx, this.geom);
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const touch = e.pointerType === "touch" || e.pointerType === "pen";
    const tolerance = touch ? 16 : 8;
    for (let i = this.shapes.length - 1; i >= 0; i--) {
      const s = this.shapes[i];
      if (s.locked || s.kind !== "fib" || !s.b) continue;
      const handles = [
        { kind: "fib-a" as const, anchor: s.a },
        { kind: "fib-b" as const, anchor: s.b },
      ];
      for (const handle of handles) {
        if (Math.hypot(x - d.timeToX(handle.anchor.t), y - d.priceToY(handle.anchor.p)) <= tolerance) {
          return {
            kind: handle.kind,
            id: s.id,
            startX: x,
            orig: [{ ...s.a }, { ...s.b }],
          };
        }
      }
      // width grip sits at the middle of the right edge
      if (s.fibExtendRight !== true) {
        const edgeX = s.fibRightT !== undefined && Number.isFinite(s.fibRightT)
          ? d.timeToX(s.fibRightT)
          : Math.max(d.timeToX(s.a.t), d.timeToX(s.b.t));
        const midY = (d.priceToY(s.a.p) + d.priceToY(s.b.p)) / 2;
        if (Math.abs(x - edgeX) <= tolerance && Math.abs(y - midY) <= (touch ? 24 : 16)) {
          return {
            kind: "fib-right",
            id: s.id,
            startX: x,
            minX: Math.max(d.left + 12, Math.min(d.timeToX(s.a.t), d.timeToX(s.b.t)) + 12),
            orig: [{ ...s.a }, { ...s.b }],
          };
        }
      }
    }
    return null;
  }

  private pickPathShapeHandle(e: PointerEvent): {
    kind: `path-${number}`;
    id: string;
    startX: number;
    orig: Anchor[];
  } | null {
    if (!this.geom) return null;
    const d = this.buildDrawCtx(this.ctx, this.geom);
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const touch = e.pointerType === "touch" || e.pointerType === "pen";
    const tolerance = touch ? 26 : 10;
    for (let i = this.shapes.length - 1; i >= 0; i--) {
      const s = this.shapes[i];
      if (s.locked || s.kind !== "path") continue;
      const pts = s.pts?.length ? s.pts : [s.a, ...(s.b ? [s.b] : [])];
      for (let j = 0; j < pts.length; j++) {
        const px = d.timeToX(pts[j].t);
        const py = d.priceToY(pts[j].p);
        if (Math.hypot(x - px, y - py) <= tolerance) {
          return {
            kind: `path-${j}`,
            id: s.id,
            startX: x,
            orig: pts.map(a => ({ ...a })),
          };
        }
      }
    }
    return null;
  }

  /** Hit-test an existing long/short position box under the pointer.
   *  Returns which part grabs the drag — all y's are canvas-relative pixels. */
  private pickPositionShape(e: PointerEvent): {
    kind: "move" | "entry" | "stop" | "target" | "extend";
    id: string;
    startX: number;
    orig: Anchor[];
  } | null {
    const g = this.geom;
    if (!g) return null;
    const d = this.buildDrawCtx(this.ctx, g);
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const TOL = 6;
    for (let i = this.shapes.length - 1; i >= 0; i--) {
      const s = this.shapes[i];
      if (s.locked || s.kind !== "position") continue;
      const pts = s.pts;
      if (!pts || pts.length < 3) continue;
      const px = pts.map((a) => ({ x: d.timeToX(a.t), y: d.priceToY(a.p) }));
      const entry = px[0], stop = px[1], target = px[2];
      const x1 = Math.min(entry.x, stop.x, target.x);
      const right = pts.length >= 4 ? px[3].x : d.right;
      const yTop = Math.min(entry.y, stop.y, target.y);
      const yBot = Math.max(entry.y, stop.y, target.y);
      const tRight = this.timeAtX(d.right) ?? pts[0].t;
      const full = pts.length >= 4 ? pts : [...pts, { t: tRight, p: pts[0].p }];
      const inSweep = x >= x1 - TOL && x <= right + TOL;
      // the right edge itself — grab to stretch the position time-wise
      if (Math.abs(x - right) <= TOL && y >= yTop - 6 && y <= yBot + 6) {
        return { kind: "extend", id: s.id, startX: x, orig: full.map((a) => ({ t: a.t, p: a.p })) };
      }
      let kind: "move" | "entry" | "stop" | "target" | null = null;
      if (Math.abs(y - stop.y) <= TOL && inSweep) kind = "stop";
      else if (Math.abs(y - target.y) <= TOL && inSweep) kind = "target";
      else if (Math.abs(y - entry.y) <= TOL && inSweep) kind = "entry";
      else if (hitTest({ x, y }, s, d)) kind = "move";
      if (kind) return { kind, id: s.id, startX: x, orig: full.map((a) => ({ t: a.t, p: a.p })) };
    }
    return null;
  }

  /** Hit-test an ordinary drawing for drag-to-move (position boxes have their
   *  own handle-based picker above). Returns the axis the drawing can move on. */
  private pickMoveShape(e: PointerEvent): {
    id: string;
    axis: "both" | "x" | "y";
    startT: number;
    startP: number;
    orig: Anchor[];
  } | null {
    const g = this.geom;
    if (!g) return null;
    const d = this.buildDrawCtx(this.ctx, g);
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const touch = e.pointerType === "touch" || e.pointerType === "pen";
    const tol = 16; // fingers need a wider target than the 6px mouse tolerance
    const distSeg = (px: number, py: number, x1: number, y1: number, x2: number, y2: number): number => {
      const dx = x2 - x1, dy = y2 - y1;
      const len = dx * dx + dy * dy;
      const k = len ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len)) : 0;
      return Math.hypot(px - (x1 + k * dx), py - (y1 + k * dy));
    };
    for (let i = this.shapes.length - 1; i >= 0; i--) {
      const s = this.shapes[i];
      if (s.locked || s.kind === "position") continue; // positions use their own handle picker
      const pts = s.pts?.length ? s.pts : [s.a, ...(s.b ? [s.b] : [])];
      if (!pts.length) continue;
      const px = pts.map((a) => ({ x: d.timeToX(a.t), y: d.priceToY(a.p) }));
      let hit = hitTest({ x, y }, s, d);
      if (!hit && touch) {
        if (s.kind === "hline") hit = Math.abs(y - px[0].y) <= tol;
        else if (s.kind === "hray") hit = x >= px[0].x - tol && Math.abs(y - px[0].y) <= tol;
        else if (s.kind === "vline") hit = Math.abs(x - px[0].x) <= tol;
        else if (px.length === 1) hit = Math.hypot(x - px[0].x, y - px[0].y) <= tol;
        else {
          for (let j = 1; j < px.length; j++) {
            if (distSeg(x, y, px[j - 1].x, px[j - 1].y, px[j].x, px[j].y) <= tol) { hit = true; break; }
          }
        }
      }
      if (!hit) continue;
      return {
        id: s.id,
        axis: s.kind === "hline" || s.kind === "hray" ? "y" : s.kind === "vline" ? "x" : "both",
        startT: this.timeAtX(x) ?? 0,
        startP: this.priceAtY(y),
        orig: pts.map((a) => ({ ...a })),
      };
    }
    return null;
  }

  private onPointerMove = (e: PointerEvent): void => {
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pinch && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      this.visibleBars = Math.max(MIN_VISIBLE_BARS, Math.min(600, Math.round(this.pinch.bars * (this.pinch.dist / dist))));
      this.crosshair = { x: null, y: null };
      this.cb.onStatus(""); // clear status when pinch zooming
      this.requestFitAndDraw();
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    this.crosshair = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    if (this.pointerDownPos && !this.pointerMoved) {
      const dx = e.clientX - this.pointerDownPos.x;
      const dy = e.clientY - this.pointerDownPos.y;
      if (dx * dx + dy * dy > 16) this.pointerMoved = true;
    }
    if (this.drawTool === "cross" && (this.dragStartX !== null || this.pricePanDrag)) {
      this.hoveredShapeId = null;
      this.deleteBtnBounds = null;
      if (this.pricePanDrag) {
        const dy = e.clientY - this.pricePanDrag.startY;
        this.priceOffset = this.pricePanDrag.startOffset
          - dy * (this.pricePanDrag.range / this.pricePanDrag.height) * 0.5;
      }
      if (this.dragStartX !== null) {
        const dx = e.clientX - this.dragStartX;
        const perBar = Math.max(1, (rect.width - PRICE_AXIS_W) / (this.visibleBars + this.futureBars));
        const maxOffset = Math.max(0, this.candles.length - this.visibleBars);
        const scroll = Math.max(-MAX_FUTURE_BARS, Math.min(maxOffset, this.dragStartScroll + dx / perBar));
        this.offsetBars = Math.max(0, Math.round(scroll));
        this.futureBars = Math.max(0, -Math.round(scroll));
      }
      this.canvas.style.cursor = "grabbing";
      this.requestFitAndDraw();
      return;
    }
    let hoveredKind: ToolId | null = null;

    // Track hovered shape for delete button (only in cursor mode)
    if (this.drawTool === "cross" && this.geom) {
      const d = this.buildDrawCtx(this.ctx, this.geom);
      let hitId: string | null = null;
      let hoveredLocked = false;
      let hitBtnBounds: { x: number; y: number; w: number; h: number; shapeId: string } | null = null;
      const btnSize = 18;

      // Check from top-most shape (last in array)
      // For each shape, check BOTH the shape hit-test AND its delete button area
      // This ensures vline/hline buttons work even when button is outside the line's hit zone
      for (let i = this.shapes.length - 1; i >= 0; i--) {
        const s = this.shapes[i];
        const pts = s.pts && s.pts.length > 0 ? s.pts : [s.a, ...(s.b ? [s.b] : [])];
        const firstPx = d.timeToX(pts[0].t);
        const firstPy = d.priceToY(pts[0].p);
        const btnX = firstPx + 12;
        const btnY = firstPy - 12;
        const overBtn = this.crosshair.x! >= btnX && this.crosshair.x! <= btnX + btnSize &&
                        this.crosshair.y! >= btnY && this.crosshair.y! <= btnY + btnSize;
        const overShape = hitTest({ x: this.crosshair.x!, y: this.crosshair.y! }, s, d);

        if (overShape || overBtn) {
          hitId = s.id;
          hoveredLocked = s.locked === true;
          if (overBtn && !hoveredLocked) {
            hitBtnBounds = { x: btnX, y: btnY, w: btnSize, h: btnSize, shapeId: s.id };
          } else {
            hoveredKind = s.kind;
          }
          break;
        }
      }
      this.hoveredShapeId = hitId;
      this.deleteBtnBounds = hitBtnBounds;
      // Update cursor: pointer over delete button, move/size over a drawing
      if (hitBtnBounds) {
        this.canvas.style.cursor = "pointer";
      } else if (hoveredLocked) {
        this.canvas.style.cursor = "not-allowed";
      } else if (hoveredKind === "hline" || hoveredKind === "hray") {
        this.canvas.style.cursor = "ns-resize";
      } else if (hoveredKind === "vline") {
        this.canvas.style.cursor = "ew-resize";
      } else if (hitId) {
        this.canvas.style.cursor = "move";
      } else {
        this.canvas.style.cursor = "grab";
      }
    }

    if (this.moveDrag) {
      this.hoveredShapeId = null;
      this.deleteBtnBounds = null;
      this.canvas.style.cursor = this.pointerMoved ? "grabbing" : "pointer";
      if (!this.pointerMoved) return;
      const md = this.moveDrag;
      const idx = this.shapes.findIndex((s) => s.id === md.id);
      if (idx >= 0 && this.crosshair.x !== null && this.crosshair.y !== null) {
        const t1 = this.timeAtX(this.crosshair.x);
        const dt = md.axis === "y" || t1 === null ? 0 : t1 - md.startT;
        const dp = md.axis === "x" ? 0 : this.priceAtY(this.crosshair.y) - md.startP;
        const s = this.shapes[idx];
        s.pts = md.orig.map((a) => ({ t: a.t + dt, p: a.p + dp }));
        s.a = { ...s.pts[0] };
        if (s.b && s.pts[1]) s.b = { ...s.pts[1] };
      }
      this.requestFitAndDraw();
      return;
    }
    if (this.brushPts) {
      this.hoveredShapeId = null;
      this.deleteBtnBounds = null;
      const x = this.crosshair.x, y = this.crosshair.y;
      if (x !== null && y !== null) {
        const lastPx = this.brushLastPx;
        if (!lastPx || Math.hypot(x - lastPx.x, y - lastPx.y) > 3) {
          const t = this.timeAtX(x);
          if (t !== null) {
            this.brushPts.push({ t, p: this.priceAtY(y) });
            this.brushLastPx = { x, y };
          }
        }
      }
      this.requestFitAndDraw();
      return;
    }
    if (this.shapeDrag) {
      this.hoveredShapeId = null;
      this.deleteBtnBounds = null;
      if (!this.pointerMoved) return;
      const sd = this.shapeDrag;
      const idx = this.shapes.findIndex((s) => s.id === sd.id);
      if (idx >= 0) {
        const s = this.shapes[idx];
        const pts = s.pts ? s.pts.map((a) => ({ ...a })) : [{ ...s.a }];
        if (sd.kind === "move") {
          const t0 = this.timeAtX(sd.startX);
          const t1 = this.crosshair.x !== null ? this.timeAtX(this.crosshair.x) : t0;
          if (t0 !== null && t1 !== null) {
            const dt = t1 - t0;
            s.pts = sd.orig.map((a) => ({ t: a.t + dt, p: a.p }));
            s.a = { ...s.pts[0] };
            // the right-edge grip travels with the drawing
            if (s.kind === "fib" && s.fibRightT !== undefined) s.fibRightT += dt;
          }
        } else if (sd.kind === "extend") {
          // stretch the box's right edge across time, like TradingView's position tool
          const xNow = this.crosshair.x;
          const tNow = xNow !== null ? this.timeAtX(xNow) : null;
          const minT = Math.min(...sd.orig.map((a) => a.t));
          const next = sd.orig.map((a) => ({ ...a }));
          next[3] = { t: tNow === null ? next[3].t : Math.max(tNow, minT), p: next[3].p ?? next[0].p };
          s.pts = next;
          s.a = { ...next[0] };
        } else if (sd.kind === "profile-a" || sd.kind === "profile-b") {
          const tNow = this.crosshair.x !== null ? this.timeAtX(this.crosshair.x) : null;
          if (tNow !== null && sd.orig.length >= 2) {
            const a = { ...sd.orig[0] };
            const b = { ...sd.orig[1] };
            if (sd.kind === "profile-a") a.t = tNow;
            else b.t = tNow;
            s.a = a;
            s.b = b;
            s.pts = [a, b];
          }
        } else if (sd.kind === "fib-a" || sd.kind === "fib-b") {
          if (this.crosshair.x !== null && this.crosshair.y !== null) {
            const a = { ...sd.orig[0] };
            const b = { ...sd.orig[1] };
            const anchor = this.anchorAt(this.crosshair.x, this.crosshair.y);
            const target = sd.kind === "fib-a" ? a : b;
            target.t = anchor.t;
            target.p = anchor.p;
            s.a = a;
            s.b = b;
            s.pts = [a, b];
          }
        } else if (sd.kind === "fib-right") {
          // stretch/pull the level lines' right edge without touching the levels
          const xNow = this.crosshair.x;
          if (xNow !== null) {
            const minX = sd.minX ?? xNow;
            const tNow = this.timeAtX(Math.max(xNow, minX));
            if (tNow !== null) s.fibRightT = tNow;
          }
        } else if (
          sd.kind === "ellipse-a" || sd.kind === "ellipse-b"
          || sd.kind === "circle-a" || sd.kind === "circle-b"
        ) {
          const tNow = this.crosshair.x !== null ? this.timeAtX(this.crosshair.x) : null;
          const pNow = this.crosshair.y !== null ? this.priceAtY(this.crosshair.y) : null;
          if (tNow !== null && pNow !== null && sd.orig.length >= 2) {
            const a = { ...sd.orig[0] };
            const b = { ...sd.orig[1] };
            if (sd.kind === "ellipse-a" || sd.kind === "circle-b") {
              const anchor = sd.kind === "ellipse-a" ? a : b;
              anchor.t = tNow;
              anchor.p = pNow;
            } else if (sd.kind === "circle-a") {
              const dt = tNow - a.t;
              const dp = pNow - a.p;
              a.t = tNow;
              a.p = pNow;
              b.t += dt;
              b.p += dp;
            } else {
              b.t = tNow;
              b.p = pNow;
            }
            s.a = a;
            s.b = b;
            s.pts = [a, b];
          }
        } else if (String(sd.kind).startsWith("path-")) {
          // drag a path anchor to a new time/price
          if (this.crosshair.x !== null && this.crosshair.y !== null) {
            const index = Number(String(sd.kind).slice(5));
            const tNow = this.timeAtX(this.crosshair.x);
            const pNow = this.priceAtY(this.crosshair.y);
            if (tNow !== null && pNow !== null) {
              const next = sd.orig.map(a => ({ ...a }));
              if (next[index]) {
                next[index] = { t: tNow, p: pNow };
                s.pts = next;
                s.a = { ...next[0] };
                if (next.length >= 2) s.b = { ...next[1] };
              }
            }
          }
        } else {
          const p = this.crosshair.y !== null ? this.priceAtY(this.crosshair.y) : pts[0].p;
          const k = sd.kind === "entry" ? 0 : sd.kind === "stop" ? 1 : 2;
          pts[k] = { t: pts[k].t, p };
          s.pts = pts;
          s.a = { ...pts[0] };
        }
      }
      this.requestFitAndDraw();
      return;
    }
    if (this.priceDrag) {
      this.hoveredShapeId = null;
      this.deleteBtnBounds = null;
      const dy = e.clientY - this.priceDrag.startY;
      this.priceZoom = Math.max(0.25, Math.min(20, this.priceDrag.startZoom * Math.exp(-dy * 0.006)));
      this.requestFitAndDraw();
      return;
    }
    if (this.drawTool === "cross" && this.dragStartX !== null) {
      this.hoveredShapeId = null;
      this.deleteBtnBounds = null;
    }
    if (this.drawTool === "cross") {
      const hover = this.pickPositionShape(e);
      if (hover) {
        this.canvas.style.cursor = hover.kind === "move" ? "move"
          : hover.kind === "extend" ? "ew-resize" : "ns-resize";
      } else if (this.pickVolumeProfileShape(e)) {
        this.canvas.style.cursor = "ew-resize";
      } else if (this.pickGeometryShapeHandle(e)) {
        this.canvas.style.cursor = "nwse-resize";
      } else if (this.pickPathShapeHandle(e)) {
        this.canvas.style.cursor = "move";
      } else {
        const fibHandle = this.pickFibShapeHandle(e);
        if (fibHandle) {
          this.canvas.style.cursor = fibHandle.kind === "fib-right" ? "ew-resize" : "nwse-resize";
        } else if (this.overPriceAxis(e.clientX)) {
          this.canvas.style.cursor = "ns-resize";
        } else if (!hoveredKind && !this.deleteBtnBounds) {
          this.canvas.style.cursor = "grab";
        }
      }
    }
    this.requestFitAndDraw();
  };

  private onPointerUp = (e: PointerEvent): void => {
    this.pointers.delete(e.pointerId);
    if (this.pinch) {
      // wait for both fingers to lift before re-enabling single-finger panning
      if (this.pointers.size < 2) {
        this.pinch = null;
        this.dragStartX = null;
        this.priceDrag = null;
        this.pricePanDrag = null;
        this.pointerDownPos = null;
        this.pointerMoved = false;
        this.requestFitAndDraw();
      }
      return;
    }
    if (this.rectTouchDrag?.pointerId === e.pointerId) {
      const drag = this.rectTouchDrag;
      this.rectTouchDrag = null;
      if (e.type === "pointerup") {
        const distance = Math.hypot(e.clientX - drag.x, e.clientY - drag.y);
        const rect = this.canvas.getBoundingClientRect();
        const t = distance >= 8 ? this.timeAtX(e.clientX - rect.left) : null;
        if (t !== null) {
          this.pending = [];
          this.commitDrawing("rect", [drag.anchor, { t, p: this.priceAtY(e.clientY - rect.top) }]);
        }
      } else {
        this.pending = [];
      }
    }
    const wasChartPan = this.dragStartX !== null || this.pricePanDrag !== null;
    // a press + release without movement on a drawing is a click: open its
    // properties popup. Real drags moved past the 4px threshold in pointermove.
    const clickedShapeId = e.type === "pointerup" && !this.pointerMoved
      ? (this.moveDrag?.id ?? this.shapeDrag?.id ?? null)
      : null;
    if (this.brushPts && this.brushPts.length > 1) {
      const pts = this.brushPts;
      this.shapes.push({ id: newShapeId(), kind: "brush", a: pts[0], pts, color: this.strokeColor, width: this.strokeWidth, createdAt: Date.now() });
      this.redoStack = [];
      saveShapes(this.symbol, this.timeframe, this.shapes);
    }
    this.brushPts = null;
    this.brushLastPx = null;
    this.dragStartX = null;
    this.priceDrag = null;
    this.pricePanDrag = null;
    if (this.shapeDrag) {
      saveShapes(this.symbol, this.timeframe, this.shapes);
      this.shapeDrag = null;
    }
    if (this.moveDrag) {
      saveShapes(this.symbol, this.timeframe, this.shapes);
      this.moveDrag = null;
    }
    this.pointerDownPos = null;
    this.pointerMoved = false;
    if (clickedShapeId) {
      const shape = this.shapes.find((s) => s.id === clickedShapeId);
      if (shape) this.openShapeProperties(shape, e.clientX, e.clientY);
    }
    if (wasChartPan && this.drawTool === "cross") {
      this.canvas.style.cursor = this.overPriceAxis(e.clientX) ? "ns-resize" : "grab";
    }
    this.requestFitAndDraw();
  };

  private onPointerLeave = (): void => {
    this.pointers.clear();
    this.pinch = null;
    this.crosshair = { x: null, y: null };
    this.hoveredShapeId = null;
    this.deleteBtnBounds = null;
    this.dragStartX = null;
    this.priceDrag = null;
    this.pricePanDrag = null;
    this.pointerDownPos = null;
    this.pointerMoved = false;
    if (this.shapeDrag) { saveShapes(this.symbol, this.timeframe, this.shapes); this.shapeDrag = null; }
    if (this.moveDrag) { saveShapes(this.symbol, this.timeframe, this.shapes); this.moveDrag = null; }
    this.requestFitAndDraw();
  };

  // ─── drawing layer ─────────────────────────────────────────────────
  private buildDrawCtx(ctx: CanvasRenderingContext2D, g: NonNullable<ChartPane["geom"]>): DrawCtx {
    const n = g.slice.length;
    const plotLen = g.plotLen;
    const left = g.left, right = g.right, top = g.top, priceH = g.priceH, lo = g.lo, hi = g.hi;
    const span = right - left;
    const msBias = n > 1 ? (g.slice[n - 1].t - g.slice[0].t) / (n - 1) : 60_000;
    const xFromI = (i: number) => left + ((i + 0.5) / plotLen) * span;
    const timeToX = (t: number): number => {
      if (n === 0) return left;
      if (t <= g.slice[0].t) return msBias > 0 ? xFromI((t - g.slice[0].t) / msBias) : left;
      const last = n - 1;
      if (t >= g.slice[last].t) return msBias > 0 ? xFromI(last + (t - g.slice[last].t) / msBias) : xFromI(last);
      let a = 0, b = n - 1;
      while (b - a > 1) { const mid = (a + b) >> 1; if (g.slice[mid].t <= t) a = mid; else b = mid; }
      const t0 = g.slice[a].t, t1 = g.slice[b].t;
      const frac = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
      return xFromI(a + frac);
    };
    const priceToY = (p: number): number => top + ((hi - p) / (hi - lo)) * priceH;
    return { ctx, left, right, top, priceH, bottom: g.priceBot, lo, hi, slice: g.slice, allCandles: this.candles, timeToX, priceToY, timeframe: this.timeframe, symbol: this.symbol };
  }

  private priceAtY(y: number): number {
    const g = this.geom;
    if (!g) return 0;
    return g.hi - ((y - g.top) / g.priceH) * (g.hi - g.lo);
  }

  private timeAtX(x: number): number | null {
    const g = this.geom;
    if (!g) return null;
    const n = g.slice.length;
    if (n === 0) return null;
    const msBias = n > 1 ? (g.slice[n - 1].t - g.slice[0].t) / (n - 1) : 60_000;
    const i = ((x - g.left) / (g.right - g.left)) * g.plotLen - 0.5;
    if (i <= 0) return g.slice[0].t + i * msBias;
    if (i >= n - 1) return g.slice[n - 1].t + (i - (n - 1)) * msBias;
    const fi = Math.floor(i), frac = i - fi;
    return g.slice[fi].t + (g.slice[fi + 1].t - g.slice[fi].t) * frac;
  }

  /** Price alert whose dashed level is closest to this canvas y position. */
  private alertNearY(y: number, tolerance: number): PriceAlert | null {
    const g = this.geom;
    if (!g) return null;
    const d = this.buildDrawCtx(this.ctx, g);
    const sym = this.symbol.toUpperCase();
    let best: PriceAlert | null = null;
    let bestDist = Infinity;
    for (const alert of listAlerts()) {
      if (alert.symbol !== sym) continue;
      const ay = d.priceToY(alert.price);
      if (ay < g.top - tolerance || ay > g.priceBot + tolerance) continue;
      const dist = Math.abs(y - ay);
      if (dist <= tolerance && dist < bestDist) {
        best = alert;
        bestDist = dist;
      }
    }
    return best;
  }

  /** Magnet: snap a point to the nearest O/H/L/C of the candle under the cursor. */
  private snapAnchor(x: number, y: number): Anchor | null {
    const g = this.geom;
    if (!g || g.slice.length === 0) return null;
    const rawT = this.timeAtX(x);
    if (rawT === null) return null;
    const rawP = this.priceAtY(y);
    let best: Candle | null = null;
    let bestDt = Infinity;
    for (const c of g.slice) {
      const dt = Math.abs(c.t - rawT);
      if (dt < bestDt) { bestDt = dt; best = c; }
    }
    if (!best) return null;
    let nearest = best.c;
    for (const p of [best.o, best.h, best.l, best.c]) {
      if (Math.abs(p - rawP) < Math.abs(nearest - rawP)) nearest = p;
    }
    return { t: best.t, p: nearest };
  }

  /** Canvas point → anchor, honouring magnet mode when it is on. */
  private anchorAt(x: number, y: number): Anchor {
    const snapped = this.magnetOn ? this.snapAnchor(x, y) : null;
    return snapped ?? { t: this.timeAtX(x) ?? 0, p: this.priceAtY(y) };
  }

  private commitDrawing(
    kind: ToolId,
    pts: Anchor[],
    text?: string,
    lineStyle?: "solid" | "dashed" | "dotted" | "dashdot",
  ): Shape {
    const shape: Shape = {
      id: newShapeId(),
      kind,
      a: pts[0],
      b: pts[1],
      pts,
      text,
      color: this.strokeColor,
      width: this.strokeWidth,
      createdAt: Date.now(),
    };
    if (lineStyle) shape.lineStyle = lineStyle;
    this.shapes.push(shape);
    this.redoStack = [];
    saveShapes(this.symbol, this.timeframe, this.shapes);
    this.cb.onToolDone?.(this.id);
    this.requestFitAndDraw();
    return shape;
  }

  private handleToolPointerDown(e: PointerEvent): void {
    if (!this.geom) return;
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    if (this.drawTool === "eraser") {
      // Alert lines are rendered separately from drawings, so the eraser must
      // check them explicitly. Touch gets a much wider hit target than a mouse.
      const alertTol = e.pointerType === "touch" || e.pointerType === "pen" ? 24 : 10;
      const alert = this.alertNearY(y, alertTol);
      if (alert) {
        removeAlert(alert.id);
        this.cb.onStatus(`🔔 Alert removed: ${this.symbol} ${fmtPrice(alert.price)}`);
        this.requestFitAndDraw();
        return;
      }
      const d = this.buildDrawCtx(this.ctx, this.geom);
      for (let i = this.shapes.length - 1; i >= 0; i--) {
        if (this.shapes[i].locked) continue;
        if (hitTest({ x, y }, this.shapes[i], d)) {
          this.rememberForRedo();
          this.shapes.splice(i, 1);
          saveShapes(this.symbol, this.timeframe, this.shapes);
          this.requestFitAndDraw();
          return;
        }
      }
      return;
    }
    const rawT = this.timeAtX(x);
    if (rawT === null) return;
    const rawP = this.priceAtY(y);

    if (this.drawTool === "alert") {
      const price = rawP;
      const alert = addAlert(this.symbol, price);
      ensureNotificationPermission();
      this.cb.onStatus(`🔔 Alert set: ${this.symbol} crosses ${fmtPrice(price)}`);
      void alert;
      this.requestFitAndDraw();
      return;
    }

    if (DRAG_TOOLS.has(this.drawTool)) {
      this.brushPts = [{ t: rawT, p: rawP }];
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
      this.requestFitAndDraw();
      return;
    }

    // click tools respect magnet mode (brush/alert stay freehand above)
    const anchor = this.magnetOn ? (this.snapAnchor(x, y) ?? { t: rawT, p: rawP }) : { t: rawT, p: rawP };
    const t = anchor.t, p = anchor.p;

    const lineStyleTools: ToolId[] = ["line", "hline", "hray", "vline", "arrow", "trend", "ray"];
    let lineStyle: NonNullable<Shape["lineStyle"]> | undefined;
    if (lineStyleTools.includes(this.drawTool)) {
      try {
        const saved = localStorage.getItem("multi-chart:line-style");
        if (saved && ["solid", "dashed", "dotted", "dashdot"].includes(saved)) {
          lineStyle = saved as NonNullable<Shape["lineStyle"]>;
        }
      } catch { lineStyle = undefined; }
    }
    this.pendingLineStyle = lineStyle;

    switch (this.drawTool) {
      case "dot": this.commitDrawing("dot", [{ t, p }]); return;
      case "hline": this.commitDrawing("hline", [{ t, p }], undefined, lineStyle); return;
      case "hray": this.commitDrawing("hray", [{ t, p }], undefined, lineStyle); return;
      case "vline": this.commitDrawing("vline", [{ t, p }], undefined, lineStyle); return;
      case "text": {
        const v = window.prompt("Label text:", "");
        if (v && v.trim()) this.commitDrawing("text", [{ t, p }], v.trim());
        return;
      }
      case "path": {
        if (this.pending.length >= 2) {
          const d = this.buildDrawCtx(this.ctx, this.geom);
          const firstPx = d.timeToX(this.pending[0].t);
          const firstPy = d.priceToY(this.pending[0].p);
          const nearFirst = Math.hypot(x - firstPx, y - firstPy) <= 28;
          if (nearFirst) {
            this.commitDrawing("path", this.pending.slice(), undefined, this.pendingLineStyle);
            this.pending = [];
            this.pathLastTap = null;
            e.preventDefault();
            this.requestFitAndDraw();
            return;
          }
        }
        const now = Date.now();
        const lastTap = this.pathLastTap;
        const d = this.buildDrawCtx(this.ctx, this.geom);
        const lastX = d.timeToX(lastTap?.t ?? t);
        const lastY = d.priceToY(lastTap?.p ?? p);
        const isDoubleTap = lastTap !== null
          && now - lastTap.at < 420
          && Math.hypot(x - lastX, y - lastY) <= 36;
        if (isDoubleTap && this.pending.length >= 2) {
          this.commitDrawing("path", this.pending.slice(), undefined, this.pendingLineStyle);
          this.pending = [];
          this.pathLastTap = null;
          this.requestFitAndDraw();
          return;
        }
        this.pending.push({ t, p });
        this.pathLastTap = { t, p, at: now };
        this.requestFitAndDraw();
        return;
      }
      default: {
        if (this.drawTool === "rect" && this.pending.length === 0
          && (e.pointerType === "touch" || e.pointerType === "pen")) {
          this.rectTouchDrag = { pointerId: e.pointerId, anchor: { t, p }, x: e.clientX, y: e.clientY };
          try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
        }
        this.pending.push({ t, p });
        const need = CLICK_COUNT[this.drawTool] ?? 1;
        if (this.pending.length < need) { this.requestFitAndDraw(); return; }
        const pts = this.pending.slice();
        this.pending = [];
        const placed = this.commitDrawing(this.drawTool, pts, undefined, lineStyle);
        // A finished Long/Short R:R on a tradeable USD pair opens its action panel
        // right away so the "Execute BUY/SELL on IBKR" button is one click away.
        if (placed.kind === "position") {
          // R:R drawings on FX pairs and US stocks open their action panel right away:
          // tradeable symbols get the Execute button, others explain why IBKR execution is unavailable.
          if (fxPairParts(this.symbol) || ibExecSymbol(this.symbol)) {
            this.openShapeProperties(placed, e.clientX, e.clientY);
          }
        }
      }
    }
  }

  // public API used by the sidebar in main.ts
  setDrawTool(tool: ToolId): void {
    this.drawTool = tool;
    this.pending = []; this.rectTouchDrag = null; this.brushPts = null;
    this.canvas.style.cursor = tool === "cross" ? "default" : tool === "eraser" ? "pointer" : "crosshair";
    this.requestFitAndDraw();
  }

  /** Toggle magnet mode: new drawing anchors snap to the nearest O/H/L/C. */
  setMagnet(on: boolean): void {
    this.magnetOn = on;
    this.requestFitAndDraw();
  }

  isMagnetOn(): boolean { return this.magnetOn; }

  /** Toggle vertical (price-axis) panning on this pane. */
  setPricePanMode(on: boolean): void {
    this.pricePanMode = on;
    this.canvas.style.cursor = this.drawTool === "cross"
      ? "grab"
      : this.canvas.style.cursor;
    this.requestFitAndDraw();
  }

  isPricePanMode(): boolean { return this.pricePanMode; }

  setStroke(color: string, width: number): void {
    this.strokeColor = color;
    this.strokeWidth = width;
  }

  /** Repaint (used when the theme changes). */
  redraw(): void {
    this.requestFitAndDraw();
  }

  /** Deep copy so dragging a restored shape can't mutate the redo snapshot. */
  private snapshotShapes(): Shape[] {
    return JSON.parse(JSON.stringify(this.shapes)) as Shape[];
  }

  /** Save the current drawing list before removing anything from it. */
  private rememberForRedo(): void {
    this.redoStack.push(this.snapshotShapes());
    if (this.redoStack.length > 50) this.redoStack.shift();
  }

  /** Undo the most recent action: a drawing or a price alert. */
  undoDrawing(): "drawing" | "alert" | null {
    const sym = this.symbol.toUpperCase();
    let lastAlert: PriceAlert | null = null;
    for (const alert of listAlerts()) {
      if (alert.symbol !== sym) continue;
      if (!lastAlert || alert.createdAt > lastAlert.createdAt) lastAlert = alert;
    }
    let lastShapeIndex = -1;
    for (let i = this.shapes.length - 1; i >= 0; i--) {
      if (!this.shapes[i].locked) { lastShapeIndex = i; break; }
    }
    const shapeTime = this.shapes[lastShapeIndex]?.createdAt ?? 0;
    if (lastAlert && lastAlert.createdAt >= shapeTime) {
      removeAlert(lastAlert.id);
      this.requestFitAndDraw();
      return "alert";
    }
    if (lastShapeIndex >= 0) {
      this.rememberForRedo();
      this.shapes.splice(lastShapeIndex, 1);
      saveShapes(this.symbol, this.timeframe, this.shapes);
      this.requestFitAndDraw();
      return "drawing";
    }
    return null;
  }

  /** Restore the most recently removed drawing(s). Returns how many came back. */
  redoDrawing(): number {
    const snapshot = this.redoStack.pop();
    if (!snapshot) return 0;
    const before = new Set(this.shapes.map((s) => s.id));
    const restored = snapshot.filter((s) => !before.has(s.id)).length;
    this.shapes = snapshot;
    this.pending = []; this.brushPts = null;
    saveShapes(this.symbol, this.timeframe, this.shapes);
    this.requestFitAndDraw();
    return restored || snapshot.length;
  }

  clearDrawings(): number {
    const unlocked = this.shapes.filter((shape) => !shape.locked);
    const n = unlocked.length;
    if (n > 0) this.rememberForRedo();
    this.shapes = this.shapes.filter((shape) => shape.locked === true);
    this.pending = []; this.brushPts = null;
    saveShapes(this.symbol, this.timeframe, this.shapes);
    this.requestFitAndDraw();
    return n;
  }

  areDrawingsLocked(): boolean {
    return this.shapes.length > 0 && this.shapes.every((shape) => shape.locked === true);
  }

  setDrawingsLocked(locked: boolean): number {
    let changed = 0;
    for (const shape of this.shapes) {
      if (shape.locked === locked) continue;
      shape.locked = locked;
      changed++;
    }
    if (changed > 0) {
      saveShapes(this.symbol, this.timeframe, this.shapes);
      this.requestFitAndDraw();
    }
    return changed;
  }

  cancelPendingAnchor(): void {
    this.pending = []; this.brushPts = null;
    this.requestFitAndDraw();
  }

  /** Switch this pane to another timeframe without recreating it. */
  setTimeframe(tf: Timeframe): void {
    if (tf === this.timeframe) return;
    if (this.replay) this.clearReplayState();
    this.timeframe = tf;
    this.tfSelect.value = tf;
    this.shapes = listShapes(this.symbol, this.timeframe);
    this.pending = []; this.brushPts = null;
    void this.load();
    // keep the fullscreen badge in sync when the timeframe changes
    this.updateFsBadge();
  }

  /** Switch this pane to another symbol without recreating it. */
  setSymbol(symbol: string): void {
    const s = symbol.trim().toUpperCase();
    if (!s || s === this.symbol) return;
    if (this.replay) this.clearReplayState();
    this.symbol = s;
    this.symbolEl.textContent = s;
    this.renderIbStrip();
    this.matrixMode = isMatrixSymbol(s);
    this.syncMatrixBtn();
    this.closeCandleColorPanel();
    this.candleColors = candleColorOverride(s);
    this.syncCandleColorBtn();
    this.cb.onMatrixChanged?.(this.id);
    this.updateFsBadge();
    this.shapes = listShapes(s, this.timeframe);
    this.redoStack = [];
    this.pending = []; this.brushPts = null;
    this.candles = [];
    this.outputs.clear();
    const indState = this.readIndicatorState();
    this.activeIds = indState.ids;
    this.paramsById = indState.params;
    this.hiddenIds = indState.hidden;
    this.closeIndicatorSettings();
    this.renderLegend();
    this.lastError = null;
    this.offsetBars = 0;
    this.futureBars = DEFAULT_FUTURE_BARS;
    this.priceOffset = 0;
    this.requestFitAndDraw();
    void this.load();
  }

  private onCanvasKeyDown = (e: KeyboardEvent): void => {
    if (this.replay && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === "ArrowRight") { e.preventDefault(); this.onReplayAction(e.shiftKey ? "fwd10" : "fwd1"); return; }
      if (e.key === "ArrowLeft") { e.preventDefault(); this.onReplayAction(e.shiftKey ? "back10" : "back1"); return; }
      if (e.key === " ") { e.preventDefault(); this.onReplayAction("play"); return; }
    }
    if (e.key === "Enter" && this.drawTool === "path" && this.pending.length >= 2) {
      this.commitDrawing("path", this.pending.slice(), undefined, this.pendingLineStyle);
      this.pending = [];
      this.pathLastTap = null;
      e.preventDefault();
      this.requestFitAndDraw();
    } else if (e.key === "Escape" && this.pending.length) {
      this.pending = [];
      this.pathLastTap = null;
      e.preventDefault();
      this.requestFitAndDraw();
    }
  };

  onDoubleClick = (): void => {
    if (this.drawTool === "path" && this.pending.length >= 2) {
      this.commitDrawing("path", this.pending.slice(), undefined, this.pendingLineStyle);
      this.pending = [];
      this.pathLastTap = null;
      this.requestFitAndDraw();
      return;
    }
    this.visibleBars = this.defaultVisibleBars;
    this.offsetBars = 0;
    this.futureBars = DEFAULT_FUTURE_BARS;
    this.priceZoom = 1;
    this.priceOffset = 0;
    this.requestFitAndDraw();
  };

  updatePriceLabel(): void {
    const last = this.candles[this.candles.length - 1];
    if (!last) return;
    this.priceEl.textContent = fmtPrice(last.c);
    this.priceEl.classList.remove("up", "down");
    this.priceEl.classList.add(last.c >= last.o ? "up" : "down");
  }

  /** Open/close instants of the currently forming candle, derived from the
   *  candle row itself (boundaryAfter(last.t)) — never from an unrelated
   *  wall-clock bucket — plus the real milliseconds remaining until it closes. */
  private candleCountdown(): { o: number; c: number; remain: number } | null {
    if (this.replay) return null; // replay bars are historical — no live candle countdown
    const last = this.candles[this.candles.length - 1];
    if (!last) return null;
    const dur = timeframeMs(this.timeframe);
    if (dur <= 0) return null;
    const now = Date.now();
    const realC = nextBoundaryAfter(this.timeframe, last.t);
    if (now < realC) return { o: last.t, c: realC, remain: realC - now };
    // the forming bucket hasn't drawn its first tick yet (FX can stall ~10s).
    // keep the countdown alive on the wall-clock grid instead of freezing at 00;
    // give up and show 00 if the feed is a whole bucket late (market closed).
    if (now - realC <= dur) {
      const o = boundaryStart(this.timeframe, now);
      const c = nextBoundaryAfter(this.timeframe, now);
      return { o, c, remain: Math.max(0, c - now) };
    }
    return { o: last.t, c: realC, remain: 0 };
  }

  /** TradingView-style countdown to the close of the current candle. */
  private updateCountdown(): void {
    if (this.replay) {
      if (this.countdownEl.textContent) this.countdownEl.textContent = "";
      return;
    }
    const b = this.candleCountdown();
    if (!b) { this.countdownEl.textContent = ""; this.requestFitAndDraw(); return; }
    const remain = b.remain;
    const totalSec = Math.ceil(remain / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    this.countdownEl.textContent = remain <= 0 ? "closing…" : `⏳ ${h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`}`;
    this.countdownEl.classList.toggle("closed", remain <= 0);
    // keep the canvas countdown pill (bottom time-axis row) in sync
    this.requestFitAndDraw();
  }

  private syncTimezoneButton(): void {
    this.timezoneBtn.textContent = offsetShort();
    const zone = prefLabel();
    const offset = offsetLong();
    this.timezoneBtn.title = `Chart timezone: ${zone} (${offset}). Click to change.`;
    this.timezoneBtn.setAttribute("aria-label", `Chart timezone ${zone}, ${offset}. Change timezone`);
  }

  /** Cleanup without notifying the host — used when converting pane kinds. */
  dispose(): void {
    this.removeFsBadge();
    window.removeEventListener(FAV_EVENT, this.onFavoritesChanged);
    window.removeEventListener(SHAPES_EVENT, this.onShapesChanged);
    window.removeEventListener(TZ_EVENT, this.onTimezoneChanged);
    window.removeEventListener(IB_ORDERS_EVENT, this.onIbOrdersChanged);
    window.removeEventListener(CANDLE_COLORS_EVENT, this.onCandleColorsChanged);
    this.closeIndicatorPanel();
    this.closeIndicatorSettings();
    this.closeCandleColorPanel();
    this.closeLiveFeed();
    this.stopYahooPoll();
    this.stopIbPoll();
    this.clearReplayState();
    if (this.countdownTimer !== null) { window.clearInterval(this.countdownTimer); this.countdownTimer = null; }
    try { this.resizeObs?.disconnect(); } catch { /* noop */ }
    this.wrap.remove();
  }

  remove(): void {
    this.dispose();
    this.cb.onRemoved(this.id);
  }
}

// ─── time formatting helpers ──────────────────────────────────────────
function timeframeMs(tf: Timeframe): number {
  switch (tf) {
    case "1m": return 60_000;
    case "5m": return 300_000;
    case "15m": return 900_000;
    case "30m": return 1_800_000;
    case "1h": return 3_600_000;
    case "4h": return 14_400_000;
    case "1D": return 86_400_000;
    case "1W": return 604_800_000;
    case "1M": return 2_592_000_000;
    default: return 0;
  }
}

function nextBoundaryAfter(tf: Timeframe, t: number): number {
  const dur = timeframeMs(tf);
  if (dur <= 0) return t + 60_000;
  if (tf === "1M") {
    const d = new Date(t);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  if (tf === "1W") {
    const d = new Date(t);
    const day = d.getUTCDay();                    // 0 = Sunday
    const daysToMonday = (8 - day) % 7 || 7;
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysToMonday);
  }
  if (tf === "1D") {
    const d = new Date(t);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  }
  return Math.floor(t / dur) * dur + dur;
}

/** Timestamp (ms) of the bucket containing instant `t`. */
function boundaryStart(tf: Timeframe, t: number): number {
  const dur = timeframeMs(tf);
  if (tf === "1M") { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); }
  if (tf === "1W") { const d = new Date(t); const day = d.getUTCDay(); const days = (day + 6) % 7; return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - days); }
  if (tf === "1D") { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); }
  return Math.floor(t / dur) * dur;
}

/** Timestamp (ms) at which the currently forming candle closes. */
function nextCloseAt(tf: Timeframe, now: number): number {
  return nextBoundaryAfter(tf, now);
}
/** Tag text for indicator boxes: short codes for OB, full breakout wording. */
function zoneLabelLines(label: string): string[] {
  switch (label) {
    case "BULLISH ORDER BLOCK": return ["BULL OB"];
    case "BEARISH ORDER BLOCK": return ["BEAR OB"];
  }
  // Session breakout boxes: which session level was taken out, and by whom.
  const breakout = /^(Asian|London|NY|Daily) (High|Low) Taken Out(?: by (Asian|London|NY))?$/.exec(label);
  if (breakout) {
    const level = `${breakout[1].toUpperCase()} ${breakout[2].toUpperCase()} TAKEN OUT`;
    return breakout[3] ? [level, `BY ${breakout[3].toUpperCase()}`] : [level];
  }
  return [label];
}

/** Narrow-band fallback for long session tags: "LONDON LOW T/O NY". */
function zoneLabelCompact(label: string): string | null {
  const breakout = /^(Asian|London|NY|Daily) (High|Low) Taken Out(?: by (Asian|London|NY))?$/.exec(label);
  if (!breakout) return null;
  const level = `${breakout[1].toUpperCase()} ${breakout[2].toUpperCase()}`;
  return breakout[3] ? `${level} T/O ${breakout[3].toUpperCase()}` : level;
}

/** Perceived brightness of a CSS color (0..255) for readable tag text. */
function colorLuminance(color: string): number {
  const s = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  let r = 0, g = 0, b = 0;
  if (hex) {
    const h = hex[1];
    if (h.length === 3) {
      r = parseInt(h[0] + h[0], 16);
      g = parseInt(h[1] + h[1], 16);
      b = parseInt(h[2] + h[2], 16);
    } else {
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
    }
  } else {
    const m = /rgba?\(([^)]+)\)/i.exec(s);
    if (m) {
      const parts = m[1].split(",").map((v) => Number(v.trim()));
      r = Number.isFinite(parts[0]) ? parts[0] : 0;
      g = Number.isFinite(parts[1]) ? parts[1] : 0;
      b = Number.isFinite(parts[2]) ? parts[2] : 0;
    }
  }
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Black or white — whichever reads better on the given background. */
function contrastTextColor(background: string): string {
  return colorLuminance(background) > 150 ? "#0b0e14" : "#ffffff";
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number, r: number,
): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function fmtPrice(v: number): string {
  if (!Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs >= 1000) return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (abs >= 100) return v.toFixed(2);
  if (abs >= 10) return v.toFixed(3);
  if (abs >= 1) return v.toFixed(4);
  if (abs >= 0.01) return v.toFixed(5);
  return v.toFixed(6);
}

/** Compact value formatter for oscillator legends (RSI, MACD, OBV, …). */
function fmtOsc(v: number): string {
  if (!Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  if (abs >= 100) return v.toFixed(1);
  if (abs >= 1) return v.toFixed(2);
  return v.toFixed(4);
}

function fmtTime(ms: number, tf: Timeframe): string {
  const intraday = ["1m", "5m", "15m", "30m", "1h", "4h"].includes(tf);
  return intraday
    ? formatChartTime(ms)
    : formatChartDate(ms, { year: "2-digit", month: "short", day: "numeric" });
}

function fmtClock(ms: number): string {
  return formatChartTime(ms, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
}

/** Remaining candle-close countdown as mm:ss (or h:mm:ss). */
function fmtCountdown(totalSec: number): string {
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function polyline(ctx: CanvasRenderingContext2D, series: (number | null)[], offset: number, slice: Candle[], plotLen: number, yOf: (v: number) => number, color: string, left: number, right: number, width: number): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  let started = false;
  for (let i = 0; i < slice.length; i++) {
    const v = series[offset + i];
    if (v == null) continue;
    const xi = left + ((i + 0.5) / plotLen) * (right - left);
    const yi = yOf(v);
    if (!started) { ctx.moveTo(xi, yi); started = true; }
    else ctx.lineTo(xi, yi);
  }
  ctx.stroke();
}

// re-export so feed keeps types tidy
export type { Candle };
