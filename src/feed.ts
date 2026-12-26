// ────────────────────────────────────────────────────────────────────
// DataFeed — unified OHLCV loading for Binance, Interactive Brokers,
//            and Yahoo Finance (snapshot via local proxy)
// Endpoint policy:
//   Binance direct from browser is CORS-enabled (documented public API)
//   Yahoo is proxied through bin/serve.js to avoid CORS failures
// No API key required anywhere.
// ────────────────────────────────────────────────────────────────────
import { TF, MAX_BARS, toYahooTicker } from "./constants.js";
import type { Candle, Timeframe } from "./types.js";

// Binance REST/WS hosts with automatic fallback (geo-block resilient).
// Primary: data-api.binance.vision / data-stream.binance.vision — official
// public market-data mirrors with no geo restriction.
// Fallbacks: api.binance.us (US), then api.binance.com / stream.binance.com.
const BINANCE_REST_HOSTS = [
  "https://data-api.binance.vision",
  "https://api.binance.us",
  "https://api.binance.com",
];
const BINANCE_WS_HOSTS = [
  "wss://data-stream.binance.vision",
  "wss://stream.binance.com:9443",
];

// Internal cache: once we find a working REST host, reuse it.
let _binanceRestHost: string | null = null;

async function getBinanceRestHost(): Promise<string> {
  if (_binanceRestHost) return _binanceRestHost;
  for (const h of BINANCE_REST_HOSTS) {
    try {
      const r = await fetch(`${h}/api/v3/ping`, { cache: "no-store" });
      if (r.ok) { _binanceRestHost = h; return h; }
    } catch { /* try next */ }
  }
  // all failed — default to primary anyway so the error surfaces clearly
  return BINANCE_REST_HOSTS[0];
}

export interface LoadResult {
  source: "binance" | "ib" | "yahoo";
  candles: Candle[];
  note: string;
}

// ─── helpers ─────────────────────────────────────────────────────────

export function normalizeTimestampMs(value: unknown): number | null {
  if (typeof value === "string") {
    const compact = /^(\d{4})(\d{2})(\d{2})(?:[T ](\d{2}):?(\d{2})(?::?(\d{2}))?)?$/.exec(value.trim());
    if (compact) {
      const [, year, month, day, hour = "0", minute = "0", second = "0"] = compact;
      const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
      return Number.isFinite(ms) ? ms : null;
    }
  }
  let t = typeof value === "number" ? value : Number(value);
  const dividedCompact = String(Math.trunc(t / 1000));
  if (/^\d{8}$/.test(dividedCompact)) {
    const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(dividedCompact);
    if (compact) {
      const [, year, month, day] = compact;
      const ms = Date.UTC(Number(year), Number(month) - 1, Number(day));
      if (Number.isFinite(ms)) return ms;
    }
  }
  if (!Number.isFinite(t) || t <= 0) return null;
  if (t < 100_000_000_000) t *= 1000;
  else if (t > 100_000_000_000_000) t /= 1000;
  if (!Number.isFinite(t) || t < 946684800000 || t > 4102444800000) return null;
  return t;
}

export function normalizeCandles(candles: readonly Candle[]): Candle[] {
  const byT = new Map<number, Candle>();
  for (const candle of candles) {
    const t = normalizeTimestampMs(candle.t);
    if (t === null) continue;
    if (![candle.o, candle.h, candle.l, candle.c].every(Number.isFinite)) continue;
    byT.set(t, { ...candle, t, v: Number.isFinite(candle.v) ? candle.v : 0 });
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

function binanceInterval(tf: Timeframe): string {
  const hit = TF.find((t) => t.key === tf);
  if (!hit) throw new Error("unknown timeframe: " + tf);
  return hit.binance;
}

function yahooQuery(tf: Timeframe): { interval: string; range: string } {
  const hit = TF.find((t) => t.key === tf);
  if (!hit) throw new Error("unknown timeframe: " + tf);
  return hit.yahoo;
}

// ─── symbol classification ────────────────────────────────────────────

export function isBinanceSymbol(symbol: string): boolean {
  // Binance spot pairs: a base asset (≥3 chars, e.g. SOL in SOLBTC) followed by a
  // major quote asset. The base-length guard keeps US tickers ending in "BTC"
  // (e.g. GBTC) on the stock path. Previously USDT-only, which misrouted legit
  // Binance pairs (SOLBTC/BNBBTC/ETHBTC) into the IB bucket.
  const s = symbol.trim().toUpperCase();
  return /^([A-Z0-9]{3,})(USDT|USDC|FDUSD|TUSD|PYUSD|BTC|ETH|BNB)$/.test(s);
}

// ─── Interactive Brokers bridge (local) ───────────────────────────────

/**
 * Symbols the IB bridge is used for: FX pairs AND US stocks.
 * Per DATA-SOURCES.md:
 *   - FX → IDEAL_PRO CASH contracts (MIDPOINT)
 *   - US stocks → SMART/USD (TRADES)
 * The IB bridge contractFor handles both:
 *   - FX: ^([A-Z]{3})([A-Z]{3})=X$
 *   - US stocks: ^[A-Z][A-Z0-9.\-]{0,9}$ (not ending with -USD)
 */
export function isIbSymbol(symbol: string): boolean {
  const s = symbol.trim().toUpperCase();
  if (isBinanceSymbol(s)) return false;
  // FX pairs: EURUSD=X, GBPUSD=X, etc.
  if (/^([A-Z]{3})([A-Z]{3})=X$/.test(s)) return true;
  // US stocks: AAPL, MSFT, NVDA, TSLA, SPY, QQQ, etc.
  // Matches IB bridge's Stock contract pattern: ^[A-Z][A-Z0-9.\-]{0,9}$ (not ending with -USD)
  if (/^[A-Z][A-Z0-9.\-]{0,9}$/.test(s) && !s.endsWith("-USD")) return true;
  return false;
}

let ibStatusCache: { at: number; connected: boolean } = { at: 0, connected: false };

export async function isIbAvailable(): Promise<boolean> {
  if (Date.now() - ibStatusCache.at < 15000) return ibStatusCache.connected;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const r = await fetch("/api/ib/status", { signal: ctrl.signal, cache: "no-store" });
    clearTimeout(timer);
    if (!r.ok) throw new Error("bridge down");
    const j = (await r.json()) as { connected?: boolean };
    ibStatusCache = { at: Date.now(), connected: !!j.connected };
  } catch {
    ibStatusCache = { at: Date.now(), connected: false };
  }
  return ibStatusCache.connected;
}

export async function loadIbHistory(symbol: string, tf: Timeframe): Promise<Candle[]> {
  const url = `/api/ib/history?symbol=${encodeURIComponent(symbol.toUpperCase())}&tf=${encodeURIComponent(tf)}`;
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    throw new Error(`IB bridge ${r.status}: ${detail.slice(0, 160)}`);
  }
  const j = (await r.json()) as { candles?: Candle[] };
  return Array.isArray(j.candles) ? normalizeCandles(j.candles) : [];
}

/**
 * Deep FX history for the bar-replay backtester. The IB bridge paginates
 * reqHistoricalData backwards (paced) and caches the assembled series on disk,
 * so the first call for a symbol/timeframe can take several seconds.
 */
export async function loadIbDeepHistory(symbol: string, tf: Timeframe): Promise<Candle[]> {
  const url = `/api/ib/history/deep?symbol=${encodeURIComponent(symbol.toUpperCase())}&tf=${encodeURIComponent(tf)}`;
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    let msg = detail.slice(0, 200);
    try {
      const j = JSON.parse(detail) as { error?: string };
      if (j && typeof j.error === "string") msg = j.error;
    } catch { /* not JSON — keep raw text */ }
    throw new Error(`deep history ${r.status}: ${msg || "bridge error"}`);
  }
  const j = (await r.json()) as { candles?: Candle[] };
  return Array.isArray(j.candles) ? normalizeCandles(j.candles) : [];
}

/** Latest live 1-minute bar aggregated by the bridge from IB ticks. */
export async function loadIbCandles(symbol: string): Promise<Candle[]> {
  const r = await fetch(`/api/ib/candles?symbols=${encodeURIComponent(symbol.toUpperCase())}`, { cache: "no-store" });
  if (!r.ok) return [];
  const j = (await r.json()) as { candles?: Record<string, Candle> };
  const bar = j.candles?.[symbol.toUpperCase()];
  return bar && Number.isFinite(bar.c) ? normalizeCandles([bar]) : [];
}

// ─── Binance ─────────────────────────────────────────────────────────

async function fetchBinanceHistory(symbol: string, tf: Timeframe, limit = 500): Promise<Candle[]> {
  const interval = binanceInterval(tf);
  const path =
    "/api/v3/klines" +
    `?symbol=${encodeURIComponent(symbol.toUpperCase())}&interval=${interval}&limit=${Math.min(limit, 1000)}`;
  const host = await getBinanceRestHost();
  let r: Response;
  try {
    r = await fetch(host + path, { cache: "no-store" });
  } catch (err) {
    // network hiccup on the cached host — reset and retry once on the next host
    _binanceRestHost = null;
    const retryHost = await getBinanceRestHost();
    r = await fetch(retryHost + path, { cache: "no-store" });
  }
  if (!r.ok) {
    _binanceRestHost = null;
    throw new Error(`Binance REST ${r.status}: ${r.statusText}`);
  }
  const rows = (await r.json()) as (string | number)[][];
  return normalizeCandles(rows.map((k) => ({
    t: Number(k[0]),
    o: Number(k[1]),
    h: Number(k[2]),
    l: Number(k[3]),
    c: Number(k[4]),
    v: Number(k[5]),
  })));
}

export function openBinanceKlineStream(
  symbol: string,
  tf: Timeframe,
  onUpdate: (update: Candle & { closed: boolean }) => void,
): { close: () => void } {
  const interval = binanceInterval(tf);
  const lower = symbol.toLowerCase();
  const path = `/ws/${lower}@kline_${interval}`;
  let ws: WebSocket | null = null;
  let hostIndex = 0;
  let closed = false;

  const connect = () => {
    if (closed) return;
    const host = BINANCE_WS_HOSTS[hostIndex] ?? BINANCE_WS_HOSTS[0];
    try {
      ws = new WebSocket(host + path);
    } catch {
      hostIndex = (hostIndex + 1) % BINANCE_WS_HOSTS.length;
      return;
    }
    ws.onopen = () => { /* streaming */ };
    ws.onmessage = (evt) => {
      try {
        const data = JSON.parse(String(evt.data)) as { e?: string; k?: { t: number; o: string; h: string; l: string; c: string; v: string; x: boolean } };
        if (!data || data.e !== "kline" || !data.k) return;
        const k = data.k;
        const t = normalizeTimestampMs(k.t);
        if (t === null) return;
        onUpdate({
          t,
          o: Number(k.o), h: Number(k.h), l: Number(k.l), c: Number(k.c), v: Number(k.v),
          closed: !!k.x,
        });
      } catch { /* malformed frame — skip silently */ }
    };
    // On failure try the next host once (geo-blocked primary, VPN switches, etc.)
    ws.onerror = () => {
      try { ws?.close(); } catch { /* already closed */ }
      if (closed) return;
      hostIndex = (hostIndex + 1) % BINANCE_WS_HOSTS.length;
      setTimeout(connect, 1500);
    };
  };

  connect();
  return { close: () => { closed = true; try { ws?.close(); } catch { /* already closed */ } } };
}

// ─── Yahoo Finance (via local proxy) ──────────────────────────────────

interface YahooQuote { open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }
interface YahooChartResponse {
  chart?: {
    result?: Array<{
      timestamp?: number[];
      indicators?: { quote?: YahooQuote[] };
    }>;
  };
}

async function fetchYahooHistory(symbol: string, tf: Timeframe, rangeOverride?: string): Promise<Candle[]> {
  if (isIbSymbol(symbol)) {
    throw new Error(`${symbol} is served by Interactive Brokers, not Yahoo Finance`);
  }
  const { interval, range } = yahooQuery(tf);
  const rng = rangeOverride ?? range;
  const getChart = async (sym: string): Promise<YahooChartResponse | null> => {
    const url = `/api/yahoo-history?symbol=${encodeURIComponent(sym)}&interval=${interval}&range=${rng}`;
    try {
      const r = await fetch(url, { cache: "no-store" });
      return r.ok ? ((await r.json()) as YahooChartResponse) : null;
    } catch {
      return null;
    }
  };
  let body = await getChart(symbol);
  if (!body?.chart?.result?.[0]?.timestamp?.length) {
    // Yahoo does not serve ^US30; the Dow Jones Industrial Average (^DJI) is
    // the same index. TradingView-style tickers (SP:US30) resolve the same way.
    const yahooTicker = toYahooTicker(symbol);
    if (yahooTicker !== symbol) {
      body = await getChart(yahooTicker);
    }
    // Yahoo stores US class shares with a dash (BRK.B → BRK-B)
    if (!body?.chart?.result?.[0]?.timestamp?.length && symbol.includes(".")) {
      body = await getChart(symbol.replace(/\./g, "-"));
    }
  }
  const block = body?.chart?.result?.[0];
  if (!block?.timestamp?.length) throw new Error("Yahoo returned no chart data for " + symbol);
  const open = block.indicators?.quote?.[0]?.open ?? [];
  const high = block.indicators?.quote?.[0]?.high ?? [];
  const low = block.indicators?.quote?.[0]?.low ?? [];
  const close = block.indicators?.quote?.[0]?.close ?? [];
  const vol = block.indicators?.quote?.[0]?.volume ?? [];
  const out: Candle[] = [];
  const dropPlaceholders = ["1m", "5m", "15m", "30m"].includes(interval);
  for (let i = 0; i < block.timestamp.length; i++) {
    const o = open[i], h = high[i], l = low[i], c = close[i], v = vol[i] ?? 0;
    if (o == null || h == null || l == null || c == null) continue;
    // Yahoo zero-fills closed periods (weekends, overnight, halts) with flat
    // bars at volume 0 — they are placeholders, not trades. Drop them so the
    // intraday chart shows real bars only (like a non-trading-gap skip).
    if (dropPlaceholders && v === 0 && o === h && h === l && l === c) continue;
    out.push({ t: normalizeTimestampMs(block.timestamp[i]) ?? 0, o, h, l, c, v });
  }
  return normalizeCandles(out);
}

/** Load full history for a (symbol, timeframe) pair. Routes to Binance, IB or Yahoo. */
export async function loadHistory(symbol: string, tf: Timeframe): Promise<LoadResult> {
  const s = symbol.trim().toUpperCase();
  if (isBinanceSymbol(s) && !s.startsWith("^")) {
    const candles = await fetchBinanceHistory(s, tf, MAX_BARS);
    return { source: "binance", candles, note: "Binance REST (history) · WebSocket (live)" };
  }
  if (isIbSymbol(s)) {
    const isFx = /^[A-Z]{6}=X$/.test(s);
    let candles: Candle[];
    try {
      candles = await loadIbHistory(s, tf);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (isFx) {
        throw new Error(`FX data unavailable. Connect to IB Gateway/TWS and verify FX market-data permissions: ${detail}`);
      }
      throw error;
    }
    if (candles.length === 0) {
      if (isFx) throw new Error(`No IB FX history for ${s} ${tf}. Connect to IB Gateway/TWS and verify FX market-data permissions.`);
      throw new Error(`IB returned no historical candles for ${s} ${tf}`);
    }
    return { source: "ib", candles, note: "Interactive Brokers (live via TWS/IB Gateway)" };
  }
  const candles = await fetchYahooHistory(s, tf);
  return { source: "yahoo", candles, note: "Yahoo Finance (snapshot via local proxy)" };
}

/**
 * Lightweight Yahoo refresh for polling: intraday timeframes ask only for the
 * current session (range=1d) so the poll payload stays small; the pane merges
 * the returned bars into its existing history instead of replacing it.
 */
export async function loadYahooRefresh(symbol: string, tf: Timeframe): Promise<Candle[]> {
  const s = symbol.trim().toUpperCase();
  if (isIbSymbol(s)) throw new Error(`${s} is served by Interactive Brokers, not Yahoo Finance`);
  const intraday = tf === "1m" || tf === "5m" || tf === "15m" || tf === "30m" || tf === "1h" || tf === "4h";
  return fetchYahooHistory(s, tf, intraday ? "1d" : undefined);
}
