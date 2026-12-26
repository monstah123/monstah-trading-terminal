import type { Timeframe } from "./types.js";

export const TF: { key: Timeframe; label: string; binance: string; yahoo: { interval: string; range: string } }[] = [
  // 1m: Yahoo returns only the last ~7 minutes for range=1d on stocks — 5d gives
  // the full multi-session minute series (verified for stocks, ETFs, indices, FX, futures).
  { key: "1m",  label: "1m",  binance: "1m",  yahoo: { interval: "1m",  range: "5d" } },
  { key: "5m",  label: "5m",  binance: "5m",  yahoo: { interval: "5m",  range: "5d" } },
  { key: "15m", label: "15m", binance: "15m", yahoo: { interval: "15m", range: "5d" } },
  { key: "30m", label: "30m", binance: "30m", yahoo: { interval: "30m", range: "1mo" } },
  { key: "1h",  label: "1H",  binance: "1h",  yahoo: { interval: "60m", range: "1mo" } },
  { key: "4h",  label: "4H",  binance: "4h",  yahoo: { interval: "60m", range: "3mo" } }, // yahoo lacks 4h → fall back to 1h
  { key: "1D",  label: "D",   binance: "1d",  yahoo: { interval: "1d",  range: "2y"  } },
  { key: "1W",  label: "W",   binance: "1w",  yahoo: { interval: "1wk", range: "5y"  } },
  { key: "1M",  label: "M",   binance: "1M",  yahoo: { interval: "1mo", range: "max" } },
];

export const DEFAULT_SYMBOLS: string[] = [
  // crypto (Binance live)
  "BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT","XRPUSDT","ADAUSDT","DOGEUSDT","AVAXUSDT","DOTUSDT",
  // crypto pairs (Binance)
  "SOLBTC","BNBBTC","ETHBTC",
  // stocks (Interactive Brokers)
  "AAPL","MSFT","NVDA","TSLA","AMZN","GOOG","META","IBM","ORCL","AMD",
  // ETFs (Interactive Brokers)
  "SPY","QQQ","DIA","IWM","ARKK","VOO","GLD","SLV",
  // indices (Yahoo)
  "^GSPC","^DJI","^IXIC","^RUT","^VIX",
  // FX (Interactive Brokers)
  "EURUSD=X","GBPUSD=X","USDJPY=X","AUDUSD=X","USDCAD=X","NZDUSD=X",
  // commodities (Yahoo)
  "GC=F","CL=F","SI=F","NG=F",
];

export const SYMBOL_GROUPS: { group: string; symbols: string[] }[] = [
  { group: "Crypto — Binance LIVE", symbols: ["BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT","XRPUSDT","ADAUSDT","DOGEUSDT","AVAXUSDT","DOTUSDT"] },
  { group: "Crypto pairs (Binance)", symbols: ["SOLBTC","BNBBTC","ETHBTC"] },
  { group: "Stocks — IB delayed", symbols: ["AAPL","MSFT","NVDA","TSLA","AMZN","GOOG","META","IBM","ORCL","AMD"] },
  { group: "ETFs — IB delayed", symbols: ["SPY","QQQ","DIA","IWM","ARKK","VOO","GLD","SLV"] },
  { group: "Indices — Yahoo delayed", symbols: ["^GSPC","^NDX","^US30","^DJI","^IXIC","^RUT","^VIX"] },
  { group: "Indices — TradingView tickers", symbols: ["SP:SPX","SP:NQ","SP:US30","TVC:DJI","TVC:IXIC","TVC:RUT","TVC:VIX"] },
  { group: "FX — IB live", symbols: ["EURUSD=X","GBPUSD=X","USDJPY=X","AUDUSD=X","USDCAD=X","NZDUSD=X"] },
  { group: "Commodities — Yahoo delayed", symbols: ["GC=F","CL=F","SI=F","NG=F"] },
];

/**
 * TradingView-style exchange tickers → the Yahoo ticker that carries the
 * same instrument. Yahoo has no ^US30/US30 feed, so SP:US30 resolves to the
 * Dow Jones Industrial Average (^DJI) — they track the same index.
 */
export const TV_TICKER_TO_YAHOO: Record<string, string> = {
  "SP:SPX": "^GSPC",
  "SP:NQ": "^NDX",
  "SP:US30": "^DJI",
  "TVC:DJI": "^DJI",
  "TVC:IXIC": "^IXIC",
  "TVC:RUT": "^RUT",
  "TVC:VIX": "^VIX",
};

/** Native Yahoo ticker → TradingView exchange ticker (used by the TV pane). */
export const YAHOO_TO_TV_TICKER: Record<string, string> = {
  "^GSPC": "SP:SPX",
  "^NDX": "SP:NQ",
  "^US30": "SP:US30",
  "^DJI": "TVC:DJI",
  "^IXIC": "TVC:IXIC",
  "^RUT": "TVC:RUT",
  "^VIX": "TVC:VIX",
};

/** Resolve any accepted spelling of an index to its Yahoo ticker. */
export function toYahooTicker(raw: string): string {
  const s = raw.trim().toUpperCase();
  return TV_TICKER_TO_YAHOO[s] ?? s;
}

export const INDICATOR_COLORS = {
  sma10: "#ffd200",
  sma30: "#3b7bff",
  ema12: "#b57bff",
  macd:  "#ff7a18",
  macdSignal: "#4dc3ff",
  macdHistUp: "#26a69a",
  macdHistDown: "#ef5350",
  rsi:   "#ffb86c",
};

export const STORAGE_KEY_LAYOUT = "multi-chart:layout:v1";
export const MAX_BARS = 2000;
// Panes whose data source is Yahoo get a short auto-poll instead of nothing;
// Binance panes keep the true live WebSocket. Yahoo freshness varies: near-real-time in active sessions, may lag minutes off-hours.
export const YAHOO_POLL_MS = 5000;
