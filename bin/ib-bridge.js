// ────────────────────────────────────────────────────────────────────
// ib-bridge.js — local HTTP bridge between this chart app and
// Interactive Brokers (TWS or IB Gateway) via the @stoqey/ib client.
//
//   Start:   npm run ib
//   Env:     IB_HOST=127.0.0.1          (gateway host)
//            IB_PORT=<port>             (optional: force a port,
//                                        else auto-detects 4001/4002/7496/7497)
//            IB_CLIENT_ID=32
//            IB_DATA_TYPE=1             (1 live · 2 frozen · 3 delayed · 4 delayed-frozen)
//            IB_BRIDGE_PORT=8099
//            IB_ORDER_PORT=4002         (initial order gateway: paper 4002 default; live 4001)
//            IB_ORDER_CLIENT_ID=40      ALLOW_LIVE_ORDERS=true enables live mode (in-app
//            IB_PAPER_ORDER_PORT=4002   switch via POST /order-mode, or start directly on live
//            IB_LIVE_ORDER_PORT=4001    with IB_ORDER_PORT=4001 + ALLOW_LIVE_ORDERS=true)
//            IB_ACCOUNT=<account id>    (optional in paper; required when a live gateway
//                                        exposes more than one account)
//            IB_MIN_UNITS=1000         (FX order size floor; default 1,000; sizes under
//            IB_STEP_UNITS=1000          25,000 are routed by IBKR as odd lots)
//            IB_CRYPTO_EXCHANGE=ZEROHASH  (crypto venue for BTCUSDT/ETHUSDT orders:
//                                          ZEROHASH | ZEROHASHE | PAXOS; default ZEROHASH)
//
// Endpoints (proxied by bin/serve.js under /api/ib/*):
//   GET /status                         → connection + mode info
//   GET /history?symbol=EURUSD=X&tf=1m  → { candles:[{t,o,h,l,c,v}] }
//   GET /quotes?symbols=AAPL,EURUSD=X   → { quotes:{sym:{price,bid,ask,changePct,t}} }
//   GET /candles?symbols=AAPL           → { candles:{sym:{t,o,h,l,c,v}}} (current 1m bar)
//   GET /orders/status                  → order-gateway preflight (mode, account, blocked)
//   GET /orders                         → { orders, positions, ...order status }
//   GET /positions                      → { positions, ...order status }
//   POST /bracket-order                 → atomic FX/stock bracket (parent + TP + SL)
//   POST /order                         → standalone FX/stock Limit|Stop or crypto Limit|Market
//   POST /order-mode                    → switch order gateway { mode: "paper" | "live" }
//   POST /cancel-orders                 → cancel { symbol } or { orderId } group
//   POST /flatten                       → cancel { symbol } orders + close position at MKT
//
// Safety: every POST above requires Content-Type: application/json and rejects
// non-local Origin / cross-site browser requests. Live mode is opt-in twice:
// the bridge must run with ALLOW_LIVE_ORDERS=true, and the app must switch the
// order gateway to live explicitly. A DU… (paper) account on a live port is
// refused, and switching is blocked while orders are working.
//
// Notes:
//  - FX → IDEAL_PRO CASH contracts (MIDPOINT); US stocks → SMART/USD (TRADES).
//  - Indices (^GSPC) and futures (GC=F) are not mapped; the app uses Yahoo.
//  - Historical requests are cached 60s and coalesced (IB pacing limits).
//  - The bridge retries every 15s and auto-picks whichever IB API port appears.
// ────────────────────────────────────────────────────────────────────

import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { IBApi, EventName, Forex, Stock, Crypto, BarSizeSetting } = require("@stoqey/ib");

const HOST = process.env.IB_HOST || "127.0.0.1";
const FORCED_PORT = process.env.IB_PORT ? Number(process.env.IB_PORT) : null;
const CLIENT_ID = Number(process.env.IB_CLIENT_ID || 32);
const STOCK_CLIENT_ID = CLIENT_ID + 1;
const BRIDGE_PORT = Number(process.env.IB_BRIDGE_PORT || 8099);
const DATA_TYPE = Number(process.env.IB_DATA_TYPE || 1);
const STOCK_DATA_TYPE = 3;
const CANDIDATE_PORTS = FORCED_PORT ? [FORCED_PORT] : [4001, 4002, 7496, 7497];

// ─── IBKR order execution (paper by default, live locked behind a flag) ───
// The order client is completely separate from the market-data clients above,
// so forcing orders onto the paper gateway never takes quotes down.
const ORDER_PAPER_PORT = Number(process.env.IB_PAPER_ORDER_PORT || 4002);
const ORDER_LIVE_PORT = Number(process.env.IB_LIVE_ORDER_PORT || 4001);
const ORDER_PORT = Number(process.env.IB_ORDER_PORT || ORDER_PAPER_PORT);
const ORDER_CLIENT_ID = Number(process.env.IB_ORDER_CLIENT_ID || 40);
const ORDER_ACCOUNT = process.env.IB_ACCOUNT ? String(process.env.IB_ACCOUNT).trim() : null;
const ALLOW_LIVE_ORDERS = String(process.env.ALLOW_LIVE_ORDERS || "").toLowerCase() === "true";
const ORDER_PAPER_PORTS = new Set([ORDER_PAPER_PORT, 7497]);
const ORDER_ACCOUNT_SUMMARY_REQ = 9001;
const ORDER_ACCOUNT_SUMMARY_TAGS = "NetLiquidation,AvailableFunds,TotalCashValue,BuyingPower,ExcessLiquidity";
const ORDER_PNL_REQ = 9002;
// Order size floor. IBKR's IDEALPRO venue starts at 25,000-equivalent, but
// smaller FX orders are valid: IBKR auto-routes anything under 25,000 to its
// odd-lot venue (slightly wider spread, $2 minimum commission). Default to
// 1,000-unit micro lots; override with IB_MIN_UNITS / IB_STEP_UNITS.
const envPositiveInt = (name, fallback) => {
  const raw = String(process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && Number.isInteger(n) && n > 0 ? n : fallback;
};
const ORDER_STEP_UNITS = envPositiveInt("IB_STEP_UNITS", 1_000);
const ORDER_MIN_UNITS = Math.ceil(envPositiveInt("IB_MIN_UNITS", 1_000) / ORDER_STEP_UNITS) * ORDER_STEP_UNITS;
const ORDER_STATUS_WORKING = new Set(["PendingSubmit", "ApiPending", "PreSubmitted", "Submitted", "PendingCancel"]);
const ORDER_MIN_PRICE = 1e-9;

const modeName = (port) => (port === 4001 || port === 7496 ? "live" : "paper");
/** Only the standard paper ports count as paper — anything else fails closed as live. */
const orderModeName = (port) => (ORDER_PAPER_PORTS.has(port) ? "paper" : "live");

const state = {
  connected: false,
  connecting: false,
  port: FORCED_PORT ?? CANDIDATE_PORTS[0],
  lastError: null,
  ib: null,
  stocksConnected: false,
  stocksConnecting: false,
  stocksPort: null,
  stocksLastError: null,
  stocksIb: null,
  stockCloseCache: new Map(), // "SYM|YYYYMMDD" → { close, expiresAt }
  stockClosePending: new Map(),
  stockCloseLastError: null,
  quotes: new Map(),      // symbol → { price, bid, ask, close, mid, t }
  stockQuotes: new Map(), // symbol → delayed IB quote, isolated from live FX bars
  liveBars: new Map(),    // symbol → current 1m bar
  subscribed: new Set(),  // every symbol ever requested — survives disconnects
  historical: new Map(),  // reqId → { symbol, tf, resolve, reject, timer, candles }
  historyCache: new Map(),// "SYM|tf" → { at, candles }
};

const orderState = {
  ib: null,
  connected: false,
  connecting: false,
  port: ORDER_PORT,
  account: null,
  accounts: [],
  accountValues: new Map(), // account → { equity, availableFunds, cash, buyingPower, excessLiquidity, currency }
  pnlAccount: null,         // account currently subscribed via reqPnL
  pnl: { daily: null, unrealized: null, realized: null, updatedAt: 0 },
  readOnly: false,
  readOnlyAt: 0,
  nextValidId: null,
  idWaiters: [],
  orders: new Map(),        // orderId → normalized order record
  pendingByParent: new Map(), // parentId → placement confirmation entry
  pendingOrderIds: new Map(), // leg orderId → parentId
  positions: new Map(),     // `${account}|${symbol}` → { account, symbol, position, avgCost, updatedAt }
  executions: [],           // last fills, newest last (bounded)
  equity: null,             // { value, currency } for the active order account
  availableFunds: null,
  lastError: null,
  lastSyncAt: 0,
  lastPositionsSyncAt: 0,
  syncingOrders: false,
  syncedOrderIds: new Set(),
  syncingPositions: false,
  syncedPositionKeys: new Set(),
};

function normalizeTimestampMs(value) {
  if (typeof value === "string") {
    const compact = /^(\d{4})(\d{2})(\d{2})(?:[T ](\d{2}):?(\d{2})(?::?(\d{2}))?)?$/.exec(value.trim());
    if (compact) {
      const [, year, month, day, hour = "0", minute = "0", second = "0"] = compact;
      const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
      return Number.isFinite(ms) ? ms : null;
    }
  }
  let t = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(t) || t <= 0) return null;
  if (t < 100_000_000_000) t *= 1000;
  else if (t > 100_000_000_000_000) t /= 1000;
  if (!Number.isFinite(t) || t < 946684800000 || t > 4102444800000) return null;
  return t;
}

let nextReqId = 1000;
let nextTickerId = 1;
const tickerIds = new Map();  // tickerId → symbol
const symbolTickers = new Map(); // symbol → tickerId
const stockTickerIds = new Map(); // delayed stock tickerId → symbol
const stockSymbolTickers = new Map(); // symbol → delayed stock tickerId
const contractCache = new Map();

function log(msg) { console.log(`[ib] ${msg}`); }

let lastLogAt = 0;
let lastLogMsg = "";
function logThrottled(msg, ms = 30_000) {
  const now = Date.now();
  if (msg === lastLogMsg && now - lastLogAt < ms) return;
  lastLogMsg = msg;
  lastLogAt = now;
  log(msg);
}

// ─── contracts ──────────────────────────────────────────────────────
function contractFor(symbol) {
  const sym = String(symbol || "").toUpperCase().trim();
  if (contractCache.has(sym)) return contractCache.get(sym);
  let contract = null;
  const fx = /^([A-Z]{3})([A-Z]{3})=X$/.exec(sym);
  if (fx) contract = new Forex(fx[1], fx[2]);
  else if (/^[A-Z][A-Z0-9.\-]{0,9}$/.test(sym) && !sym.endsWith("-USD")) {
    contract = new Stock(sym, "SMART", "USD");
  }
  contractCache.set(sym, contract);
  return contract;
}
const isFx = (symbol) => /^[A-Z]{6}=X$/.test(String(symbol).toUpperCase());

// ─── timeframe mapping ──────────────────────────────────────────────
const TF_MAP = {
  "1m": { bar: BarSizeSetting.MINUTES_ONE, duration: "5 D" },
  "5m": { bar: BarSizeSetting.MINUTES_FIVE, duration: "2 D" },
  "15m": { bar: BarSizeSetting.MINUTES_FIFTEEN, duration: "5 D" },
  "30m": { bar: BarSizeSetting.MINUTES_THIRTY, duration: "10 D" },
  "1h": { bar: BarSizeSetting.HOURS_ONE, duration: "1 M" },
  "4h": { bar: BarSizeSetting.HOURS_FOUR, duration: "3 M" },
  "1D": { bar: BarSizeSetting.DAYS_ONE, duration: "2 Y" },
  "1W": { bar: BarSizeSetting.WEEKS_ONE, duration: "5 Y" },
  "1M": { bar: BarSizeSetting.MONTHS_ONE, duration: "10 Y" },
  // internal: 5-second bars, used to backfill FX tick-volume counts
  "5s": { bar: BarSizeSetting.SECONDS_FIVE, duration: "7200 S" },
};

// ─── IB client lifecycle ────────────────────────────────────────────
function createClient(port) {
  const ib = new IBApi({ host: HOST, port, clientId: CLIENT_ID });

  ib.on(EventName.connected, () => {
    if (ib !== state.ib) return;
    state.connected = true;
    state.connecting = false;
    state.lastError = null;
    log(`connected → ${HOST}:${port} (${modeName(port)}) clientId=${CLIENT_ID}`);
    try { ib.reqMarketDataType(DATA_TYPE); } catch { /* older gateway */ }
    if ([...state.subscribed].some((sym) => !isFx(sym))) connectStockClient(port);
    // Re-subscribe after every reconnect. Ticker ids are socket-local, so the
    // maps were cleared in the disconnected handler below.
    for (const sym of state.subscribed) subscribeMarketData(ib, sym);
  });

  ib.on(EventName.disconnected, () => {
    if (ib !== state.ib) return;
    state.connected = false;
    state.connecting = false;
    // Old ticker ids are dead with the old socket. Clearing them is what makes
    // the reconnect handler actually issue fresh reqMktData calls (otherwise
    // subscribeMarketData sees the symbol in symbolTickers and does nothing).
    tickerIds.clear();
    symbolTickers.clear();
    logThrottled("disconnected — retrying");
  });

  ib.on(EventName.error, (err, code, reqId) => {
    if (ib !== state.ib) return;
    const c = Number(code);
    const msg = err?.message ?? String(err);
    if ([2104, 2106, 2158, 2108].includes(c)) return; // farm status OK
    if (c === 1101) {
      // Farm connectivity restored with data lost: IB drops market-data
      // subscriptions, so re-request them instead of sitting on dead tickers.
      tickerIds.clear();
      symbolTickers.clear();
      for (const sym of state.subscribed) {
        if (isFx(sym)) subscribeMarketData(ib, sym);
      }
      state.lastError = "market data connection restored — resubscribed";
      logThrottled(state.lastError, 60_000);
      return;
    }
    if (c === 10167 || c === 10168) {
      state.lastError = "market data not subscribed — try IB_DATA_TYPE=3 (delayed)";
      logThrottled(state.lastError, 120_000);
      return;
    }
    state.lastError = `${c}: ${msg}`;
    logThrottled(`error ${c}: ${msg}`, 60_000);
    if (reqId != null) {
      const h = state.historical.get(reqId);
      if (h) finishHistorical(reqId, new Error(msg));
    }
  });

  ib.on(EventName.historicalData, (reqId, date, open, high, low, close, volume) => {
    if (ib !== state.ib) return;
    const h = state.historical.get(reqId);
    if (!h) return;
    if (Number(open) === -1) { finishHistorical(reqId); return; } // completion marker
    const t = normalizeTimestampMs(date);
    const o = Number(open), hi = Number(high), lo = Number(low), c = Number(close);
    if (t === null || ![o, hi, lo, c].every(Number.isFinite)) return;
    h.candles.push({ t, o, h: hi, l: lo, c, v: Math.max(0, Number(volume) || 0) });
  });

  ib.on(EventName.tickPrice, (tickerId, tickType, price) => {
    if (ib !== state.ib) return;
    const symbol = tickerIds.get(tickerId);
    if (!symbol || !Number.isFinite(price) || price <= 0) return;
    switch (tickType) {
      case 1: case 66: updateLiveQuote(symbol, { bid: price, delayed: tickType === 66 }); break;
      case 2: case 67: updateLiveQuote(symbol, { ask: price, delayed: tickType === 67 }); break;
      case 4: case 68: updateLiveQuote(symbol, { price, delayed: tickType === 68 }); break;
      case 9: case 75: {                                                // CLOSE / DELAYED_CLOSE
        const previous = state.quotes.get(symbol);
        const useCloseAsPrice = !Number.isFinite(previous?.mid) || Date.now() - previous.t > 3 * 60_000;
        const delayed = tickType === 73;
        updateLiveQuote(symbol, { close: price, delayed });
        if (useCloseAsPrice) updateLiveQuote(symbol, { price, delayed });
        break;
      }
      default: break;
    }
  });

  return ib;
}

function createStockClient(port) {
  const ib = new IBApi({ host: HOST, port, clientId: STOCK_CLIENT_ID });

  ib.on(EventName.connected, () => {
    if (ib !== state.stocksIb) return;
    state.stocksConnected = true;
    state.stocksConnecting = false;
    state.stocksLastError = null;
    log(`delayed stocks connected → ${HOST}:${port} (${modeName(port)}) clientId=${STOCK_CLIENT_ID}`);
    try { ib.reqMarketDataType(STOCK_DATA_TYPE); } catch (err) {
      state.stocksLastError = `reqMarketDataType ${STOCK_DATA_TYPE}: ${err?.message ?? err}`;
      logThrottled(state.stocksLastError, 60_000);
    }
    for (const sym of state.subscribed) subscribeStockMarketData(ib, sym);
  });

  ib.on(EventName.disconnected, () => {
    if (ib !== state.stocksIb) return;
    state.stocksConnected = false;
    state.stocksConnecting = false;
    stockTickerIds.clear();
    stockSymbolTickers.clear();
    logThrottled("delayed stock client disconnected — retrying");
  });

  ib.on(EventName.error, (err, code) => {
    if (ib !== state.stocksIb) return;
    const c = Number(code);
    const msg = err?.message ?? String(err);
    if ([2104, 2106, 2158, 2108].includes(c)) return;
    if (c === 1101) {
      // Same recovery for the delayed stock client: re-subscribe every stock
      // symbol when the farm comes back without its previous subscriptions.
      stockTickerIds.clear();
      stockSymbolTickers.clear();
      for (const sym of state.subscribed) {
        if (!isFx(sym)) subscribeStockMarketData(ib, sym);
      }
      state.stocksLastError = "market data connection restored — resubscribed";
      logThrottled(state.stocksLastError, 60_000);
      return;
    }
    state.stocksLastError = `${c}: ${msg}`;
    logThrottled(`delayed stock error ${c}: ${msg}`, 60_000);
  });

  ib.on(EventName.tickPrice, (tickerId, tickType, price) => {
    if (ib !== state.stocksIb) return;
    const symbol = stockTickerIds.get(tickerId);
    if (!symbol || !Number.isFinite(price) || price <= 0) return;
    switch (tickType) {
      case 1: case 66: updateStockQuote(symbol, { bid: price }); break;   // BID / DELAYED_BID
      case 2: case 67: updateStockQuote(symbol, { ask: price }); break;   // ASK / DELAYED_ASK
      case 4: case 68: updateStockQuote(symbol, { price }); break;        // LAST / DELAYED_LAST
      case 9: case 75: {                                                  // CLOSE / DELAYED_CLOSE
        const previous = state.stockQuotes.get(symbol);
        const useCloseAsPrice = !Number.isFinite(previous?.mid) || Date.now() - previous.t > 15 * 60_000;
        updateStockQuote(symbol, { close: price });
        if (useCloseAsPrice) updateStockQuote(symbol, { price });
        break;
      }
      default: break;
    }
  });

  return ib;
}

function connectStockClient(port) {
  if (state.stocksConnected || state.stocksConnecting) return;
  state.stocksConnecting = true;
  if (!state.stocksIb || state.stocksPort !== port) {
    try { state.stocksIb?.disconnect(); } catch { /* ignore */ }
    stockTickerIds.clear();
    stockSymbolTickers.clear();
    state.stocksPort = port;
    state.stocksIb = createStockClient(port);
    logThrottled(`connecting delayed stock client to ${HOST}:${port} (${modeName(port)})…`);
  }
  try {
    state.stocksIb.connect();
    setTimeout(() => { if (!state.stocksConnected) state.stocksConnecting = false; }, 8000).unref?.();
  } catch (err) {
    state.stocksConnecting = false;
    state.stocksLastError = String(err?.message ?? err);
    logThrottled(`delayed stock connect failed: ${state.stocksLastError}`, 30_000);
  }
}

function finishHistorical(reqId, err) {
  const h = state.historical.get(reqId);
  if (!h) return;
  clearTimeout(h.timer);
  state.historical.delete(reqId);
  if (err) h.reject(err);
  else {
    if (h.cache !== false) state.historyCache.set(`${h.symbol}|${h.tf}`, { at: Date.now(), candles: h.candles });
    state.lastError = null;
    h.resolve(h.candles);
  }
  // only abort on failure — cancelling a finished request makes IB emit error 366
  if (err) { try { state.ib?.cancelHistoricalData(reqId); } catch { /* ignore */ } }
}

// ─── market data ────────────────────────────────────────────────────
function subscribeMarketData(ib, symbol) {
  state.subscribed.add(symbol);
  if (!isFx(symbol)) {
    if (state.port) connectStockClient(state.port);
    if (state.stocksConnected) subscribeStockMarketData(state.stocksIb, symbol);
    return;
  }
  if (symbolTickers.has(symbol)) return;
  const contract = contractFor(symbol);
  if (!contract) return;
  const id = nextTickerId++;
  tickerIds.set(id, symbol);
  symbolTickers.set(symbol, id);
  try { ib.reqMktData(id, contract, "", false, false); }
  catch (err) { state.lastError = `reqMktData ${symbol}: ${err?.message ?? err}`; }
}

function subscribeStockMarketData(ib, symbol) {
  if (isFx(symbol) || stockSymbolTickers.has(symbol)) return;
  const contract = contractFor(symbol);
  if (!contract) return;
  const id = nextTickerId++;
  stockTickerIds.set(id, symbol);
  stockSymbolTickers.set(symbol, id);
  try { ib.reqMktData(id, contract, "", false, false); }
  catch (err) {
    state.stocksLastError = `reqMktData ${symbol}: ${err?.message ?? err}`;
    logThrottled(state.stocksLastError, 30_000);
  }
}

function updateLiveQuote(symbol, patch) {
  const cur = state.quotes.get(symbol) ?? { price: null, bid: null, ask: null, close: null, mid: null, t: 0, delayed: null };
  Object.assign(cur, patch, { t: Date.now() });
  const bidAskMid = Number.isFinite(cur.bid) && Number.isFinite(cur.ask)
    ? (cur.bid + cur.ask) / 2
    : null;
  let price = isFx(symbol) && bidAskMid !== null
    ? bidAskMid
    : Number.isFinite(cur.price) ? cur.price : null;
  if (price === null && bidAskMid !== null) price = bidAskMid;
  if (price !== null && Number.isFinite(price)) {
    cur.mid = price;
    const bucket = Math.floor(Date.now() / 60_000) * 60_000;
    const bar = state.liveBars.get(symbol);
    if (!bar || bar.t !== bucket) {
      state.liveBars.set(symbol, { t: bucket, o: price, h: price, l: price, c: price, v: 1, delayed: cur.delayed });
    } else {
      if (price > bar.h) bar.h = price;
      if (price < bar.l) bar.l = price;
      bar.c = price;
      bar.delayed = cur.delayed;
      // spot FX has no volume; count ticks as an honest activity proxy
      bar.v = (Number(bar.v) || 0) + 1;
    }
  }
  state.quotes.set(symbol, cur);
}

function updateStockQuote(symbol, patch) {
  const cur = state.stockQuotes.get(symbol) ?? { price: null, bid: null, ask: null, close: null, mid: null, t: 0 };
  Object.assign(cur, patch, { t: Date.now() });
  let price = Number.isFinite(cur.price) ? cur.price : null;
  if (price === null && Number.isFinite(cur.bid) && Number.isFinite(cur.ask)) price = (cur.bid + cur.ask) / 2;
  if (price !== null && Number.isFinite(price)) cur.mid = price;
  state.stockQuotes.set(symbol, cur);
}

// ─── history ────────────────────────────────────────────────────────
const TF_BUCKET_MS = {
  "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
  "1h": 3_600_000, "4h": 14_400_000,
};

function requestBars(symbol, durationStr, barSize, whatToShow, useRTH, label, cache = true, endDateTime = "") {
  const contract = contractFor(symbol);
  if (!contract) return Promise.reject(new Error(`unsupported symbol: ${symbol}`));
  const ib = state.ib;
  if (!ib || !state.connected) return Promise.reject(new Error("IB gateway not connected"));
  const reqId = nextReqId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finishHistorical(reqId, new Error("IB historical timeout")), 30_000);
    state.historical.set(reqId, { symbol, tf: label, cache, resolve, reject, timer, candles: [] });
    try {
      ib.reqHistoricalData(reqId, contract, endDateTime, durationStr, barSize, whatToShow, useRTH, 2, false);
    } catch (err) { finishHistorical(reqId, err); }
  });
}

function newYorkDateKey(timestamp) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}${values.month}${values.day}`;
}

function dailyBarDateKey(timestamp) {
  const date = String(Math.trunc(timestamp / 1000));
  return /^\d{8}$/.test(date) ? date : newYorkDateKey(timestamp);
}

function getStockPreviousClose(symbol, quoteTimestamp) {
  const sessionDate = newYorkDateKey(quoteTimestamp);
  const key = `${symbol}|${sessionDate}`;
  const cached = state.stockCloseCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.close);
  if (cached) state.stockCloseCache.delete(key);
  const pending = state.stockClosePending.get(key);
  if (pending) return pending;

  const request = requestBars(
    symbol, "10 D", BarSizeSetting.DAYS_ONE, "TRADES", 1, "stock-close", false,
  ).then((candles) => {
    const previousBars = candles.filter((bar) =>
      dailyBarDateKey(bar.t) < sessionDate && Number.isFinite(bar.c) && bar.c > 0,
    );
    previousBars.sort((a, b) => a.t - b.t);
    const previous = previousBars[previousBars.length - 1];
    if (!previous) throw new Error(`IB returned no daily close before ${sessionDate}`);
    state.stockCloseCache.set(key, { close: previous.c, expiresAt: Date.now() + 6 * 60 * 60_000 });
    state.stockCloseLastError = null;
    return previous.c;
  }).catch((err) => {
    state.stockCloseLastError = `${symbol}: ${err?.message ?? String(err)}`;
    logThrottled(`IB previous close ${state.stockCloseLastError}`, 60_000);
    state.stockCloseCache.set(key, { close: null, expiresAt: Date.now() + 60_000 });
    return undefined;
  }).finally(() => {
    state.stockClosePending.delete(key);
  });
  state.stockClosePending.set(key, request);
  return request;
}

/** Previous daily close for spot FX. IB sends tick type 9 (CLOSE) for CASH
 *  contracts as the live price, which makes the daily change come out as
 *  exactly 0.00% — so derive the prior close from the last completed daily bar
 *  instead, and cache it per New York session date. */
const fxCloseCache = new Map();   // "SYM|YYYYMMDD" -> { close, expiresAt }
const fxClosePending = new Map();

function getFxPreviousClose(symbol, quoteTimestamp) {
  const sessionDate = newYorkDateKey(quoteTimestamp);
  const key = `${symbol}|${sessionDate}`;
  const cached = fxCloseCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.close);
  if (cached) fxCloseCache.delete(key);
  const pending = fxClosePending.get(key);
  if (pending) return pending;

  const request = requestBars(
    symbol, "10 D", BarSizeSetting.DAYS_ONE, "MIDPOINT", 0, "fx-close", false,
  ).then((candles) => {
    const prior = candles
      .filter((bar) => dailyBarDateKey(bar.t) < sessionDate && Number.isFinite(bar.c) && bar.c > 0)
      .sort((a, b) => a.t - b.t);
    const previous = prior[prior.length - 1];
    if (!previous) throw new Error(`IB returned no daily close before ${sessionDate}`);
    fxCloseCache.set(key, { close: previous.c, expiresAt: Date.now() + 6 * 60 * 60_000 });
    return previous.c;
  }).catch((err) => {
    logThrottled(`IB FX previous close ${symbol}: ${err?.message ?? String(err)}`, 60_000);
    fxCloseCache.set(key, { close: undefined, expiresAt: Date.now() + 60_000 });
    return undefined;
  }).finally(() => {
    fxClosePending.delete(key);
  });
  fxClosePending.set(key, request);
  return request;
}

/** Recent 5-second bars (cached) used to derive FX tick-volume counts. */
let fiveSecChain = Promise.resolve();
const tickVolumeCache = new Map(); // symbol ? { at, map: minuteTs ? moved 5s bars }

function getTickVolumeMap(symbol) {
  const cached = tickVolumeCache.get(symbol);
  if (cached && Date.now() - cached.at < 300_000) return Promise.resolve(cached.map);
  const run = async () => {
    let bars;
    try {
      bars = await requestBars(symbol, TF_MAP["5s"].duration, BarSizeSetting.SECONDS_FIVE, "MIDPOINT", 0, "5s", false);
    } catch {
      // IB sometimes cancels a heavy historical query (162/100x) — retry once
      await new Promise((r) => setTimeout(r, 2000));
      bars = await requestBars(symbol, TF_MAP["5s"].duration, BarSizeSetting.SECONDS_FIVE, "MIDPOINT", 0, "5s", false);
    }
    const map = new Map();
    for (const b of bars) {
      const moved = b.h !== b.l || b.c !== b.o;
      const minute = Math.floor(b.t / 60_000) * 60_000;
      map.set(minute, (map.get(minute) || 0) + (moved ? 1 : 0));
    }
    tickVolumeCache.set(symbol, { at: Date.now(), map });
    for (const k of [...state.historyCache.keys()]) if (k.startsWith(`${symbol}|`)) state.historyCache.delete(k);
    return map;
  };
  const p = fiveSecChain.then(run, run);
  fiveSecChain = p.then(() => undefined, () => undefined);
  return p;
}

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((resolve) => { setTimeout(() => resolve(fallback), ms).unref?.(); }),
  ]);
}

/**
 * Spot FX has no traded volume: approximate TradingView-style tick volume by
 * counting how many 5-second bars actually moved inside each candle.
 */
function applyTickVolume(candles, minuteMoves, bucketMs) {
  if (!minuteMoves || minuteMoves.size === 0) return;
  for (const c of candles) {
    let sum = 0;
    for (let m = c.t; m < c.t + bucketMs; m += 60_000) sum += minuteMoves.get(m) || 0;
    c.v = sum;
  }
}

function getHistory(symbol, tf) {
  const key = `${symbol}|${tf}`;
  const cached = state.historyCache.get(key);
  if (cached && Date.now() - cached.at < (cached.ttl ?? 60_000)) return Promise.resolve(cached.candles);
  const spec = TF_MAP[tf];
  const bucket = TF_BUCKET_MS[tf];
  if (!contractFor(symbol) || !spec) return Promise.reject(new Error(`unsupported symbol/timeframe: ${symbol} ${tf}`));

  return requestBars(
    symbol, spec.duration, spec.bar,
    isFx(symbol) ? "MIDPOINT" : "TRADES",
    isFx(symbol) ? 0 : 1,
    tf,
    false,
  ).then(async (candles) => {
    let ttl = 60_000;
    if (isFx(symbol) && bucket) {
      const known = tickVolumeCache.get(symbol);
      const map = known && Date.now() - known.at < 300_000
        ? known.map
        : await withTimeout(getTickVolumeMap(symbol).catch(() => null), 8000, null);
      if (map) applyTickVolume(candles, map, bucket);
      else ttl = 10_000;
    }
    state.historyCache.set(key, { at: Date.now(), candles, ttl });
    return candles;
  });
}
// ── deep FX history for the bar-replay backtester ──────────────────────────
// Pages reqHistoricalData backwards (paced) and caches the assembled series on
// disk. Chunk durations match what the regular chart requests already use, so
// IB accepts them; maxPages decides how far back each timeframe reaches.
const DEEP_HISTORY = {
  "1m":  { chunk: "5 D",  chunkMs: 5 * 86400000,  maxPages: 12, bar: BarSizeSetting.MINUTES_ONE },     // ~60 days
  "5m":  { chunk: "2 D",  chunkMs: 2 * 86400000,  maxPages: 30, bar: BarSizeSetting.MINUTES_FIVE },    // ~60 days
  "15m": { chunk: "5 D",  chunkMs: 5 * 86400000,  maxPages: 24, bar: BarSizeSetting.MINUTES_FIFTEEN }, // ~120 days
  "30m": { chunk: "10 D", chunkMs: 10 * 86400000, maxPages: 24, bar: BarSizeSetting.MINUTES_THIRTY },  // ~240 days
  "1h":  { chunk: "1 M",  chunkMs: 31 * 86400000, maxPages: 24, bar: BarSizeSetting.HOURS_ONE },       // ~2 years
  "4h":  { chunk: "3 M",  chunkMs: 92 * 86400000, maxPages: 8,  bar: BarSizeSetting.HOURS_FOUR },      // ~2 years
  "1D":  { chunk: "2 Y",  chunkMs: 731 * 86400000, maxPages: 3, bar: BarSizeSetting.DAYS_ONE },        // ~6 years
  "1W":  { chunk: "5 Y",  chunkMs: 1827 * 86400000, maxPages: 2, bar: BarSizeSetting.WEEKS_ONE },      // ~10 years
};
const DEEP_CACHE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".ib-history-cache");
const DEEP_MAX_BARS = 60000;
const DEEP_PAGE_GAP_MS = 350; // IB allows at most 6 historical requests per 2 s per contract
const deepCache = new Map();  // "SYM|tf" -> { at, ttl, candles }
const deepPending = new Map(); // "SYM|tf" -> Promise

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deepCacheTtl = (tf) => (["1m", "5m", "15m", "30m", "1h", "4h"].includes(tf) ? 6 * 3600_000 : 24 * 3600_000);
const deepCacheFile = (symbol, tf) => path.join(DEEP_CACHE_DIR, `${symbol.replace(/[^A-Z0-9]/gi, "_")}_${tf}.json`);

/** IB UTC endDateTime format: YYYYMMDD-hh:mm:ss */
function ibUtcStamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function readDeepDisk(symbol, tf) {
  try {
    const j = JSON.parse(fs.readFileSync(deepCacheFile(symbol, tf), "utf8"));
    if (j && Array.isArray(j.candles) && j.candles.length > 0) return j;
  } catch { /* no cache yet */ }
  return null;
}

function writeDeepDisk(symbol, tf, candles) {
  try {
    fs.mkdirSync(DEEP_CACHE_DIR, { recursive: true });
    fs.writeFileSync(deepCacheFile(symbol, tf), JSON.stringify({ at: Date.now(), candles }));
  } catch (err) {
    logThrottled(`deep history cache write failed: ${err?.message ?? err}`, 60_000);
  }
}

function getDeepHistory(symbol, tf) {
  const spec = DEEP_HISTORY[tf];
  if (!spec) return Promise.reject(new Error(`deep history does not support timeframe ${tf}`));
  if (!isFx(symbol) || !contractFor(symbol)) return Promise.reject(new Error(`deep history is FX only: ${symbol}`));
  const key = `${symbol}|${tf}`;
  const mem = deepCache.get(key);
  if (mem && Date.now() - mem.at < (mem.ttl ?? deepCacheTtl(tf))) {
    return Promise.resolve({ candles: mem.candles, cached: true, pages: 0 });
  }
  const pending = deepPending.get(key);
  if (pending) return pending;

  const task = (async () => {
    if (!state.ib || !state.connected) throw new Error("IB gateway not connected");
    const now = Date.now();
    const disk = readDeepDisk(symbol, tf);
    if (disk && now - Number(disk.at || 0) < deepCacheTtl(tf)) {
      const candles = disk.candles;
      deepCache.set(key, { at: Number(disk.at) || now, candles });
      return { candles, cached: true, pages: 0 };
    }

    const byT = new Map();
    let end = now;
    let pages = 0;
    let complete = true;
    let lastErr = null;
    for (let p = 0; p < spec.maxPages; p++) {
      const endStr = ibUtcStamp(end);
      let bars = null;
      let pageErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          bars = await requestBars(symbol, spec.chunk, spec.bar, "MIDPOINT", 0, `deep-${tf}`, false, endStr);
          break;
        } catch (err) {
          pageErr = err;
          const msg = String(err?.message ?? err);
          const noData = /no data|not subscribed|not available|no market data/i.test(msg);
          if (attempt < 2 && !noData) { await sleep(2200 + attempt * 1500); continue; }
          break;
        }
      }
      pages++;
      if (!bars) {
        lastErr = pageErr;
        const msg = String(pageErr?.message ?? pageErr ?? "");
        if (byT.size === 0 && p === 0) throw pageErr || new Error("IB returned no deep history");
        if (/no data|not subscribed|not available|no market data/i.test(msg)) {
          end -= spec.chunkMs;
          await sleep(300);
          continue;
        }
        complete = false;
        break;
      }
      let oldest = Infinity;
      for (const b of bars) {
        if (!b || !Number.isFinite(b.t) || !Number.isFinite(b.c) || b.c <= 0) continue;
        if (!byT.has(b.t)) byT.set(b.t, b);
        if (b.t < oldest) oldest = b.t;
      }
      if (!Number.isFinite(oldest)) { end -= spec.chunkMs; await sleep(300); continue; }
      end = Math.min(end - 1000, oldest - 1000);
      if (byT.size >= DEEP_MAX_BARS + 5000) break;
      await sleep(DEEP_PAGE_GAP_MS);
    }

    if (byT.size === 0) {
      if (disk && disk.candles.length) return { candles: disk.candles, cached: true, pages };
      throw lastErr || new Error("IB returned no deep history");
    }
    let candles = [...byT.values()].sort((a, b) => a.t - b.t);
    if (candles.length > DEEP_MAX_BARS) candles = candles.slice(-DEEP_MAX_BARS);
    const at = Date.now();
    deepCache.set(key, { at, candles, ttl: complete ? deepCacheTtl(tf) : 5 * 60_000 });
    if (complete) writeDeepDisk(symbol, tf, candles);
    return { candles, cached: false, pages, partial: !complete };
  })().finally(() => { deepPending.delete(key); });
  deepPending.set(key, task);
  return task;
}

function probePort(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function connect() {
  if (state.connected || state.connecting) return;
  state.connecting = true;
  try {
    let port = FORCED_PORT;
    if (!port) {
      for (const p of CANDIDATE_PORTS) {
        if (await probePort(p)) { port = p; break; }
      }
    }
    if (!port) {
      logThrottled(`no IB gateway listening on ${CANDIDATE_PORTS.join("/")} — start TWS or IB Gateway and enable the API`, 60_000);
      state.connecting = false;
      return;
    }
    if ([...state.subscribed].some((sym) => !isFx(sym))) connectStockClient(port);
    if (!state.ib || state.port !== port) {
      try { state.ib?.disconnect(); } catch { /* ignore */ }
      tickerIds.clear();
      symbolTickers.clear();
      state.port = port;
      state.ib = createClient(port);
      logThrottled(`connecting to ${HOST}:${port} (${modeName(port)})…`);
    }
    state.ib.connect();
    // if handshake stalls, allow a retry
    setTimeout(() => { if (!state.connected) state.connecting = false; }, 8000).unref?.();
  } catch (err) {
    state.connecting = false;
    state.lastError = String(err?.message ?? err);
    logThrottled(`connect failed: ${state.lastError}`, 30_000);
  }
}

// ─── IBKR order execution client ────────────────────────────────────
class OrderError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const isWorkingOrderStatus = (status) => ORDER_STATUS_WORKING.has(String(status || ""));

/** Map an IB contract back to the app's Yahoo-style symbol (EURUSD=X …). */
function contractToSymbol(contract) {
  const secType = String(contract?.secType ?? "").toUpperCase();
  const symbol = String(contract?.symbol ?? "").toUpperCase();
  const currency = String(contract?.currency ?? "").toUpperCase();
  if (secType === "CASH" && /^[A-Z]{3}$/.test(symbol) && /^[A-Z]{3}$/.test(currency)) {
    return `${symbol}${currency}=X`;
  }
  if (secType === "CRYPTO") {
    // IBKR reports the coin alone ("BTC"); the app's crypto panes are Binance-style pairs.
    const appSym = `${symbol}USDT`;
    return CRYPTO_INSTRUMENTS[appSym] ? appSym : symbol;
  }
  return symbol;
}

function orderPriceSanitize(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > ORDER_MIN_PRICE && n < 1e12 ? n : null;
}

/** IB error 321 ("Read-Only API") blocks for 60s — long enough for the preflight
 *  to show it cleanly, short enough that a retry succeeds once the checkbox is off. */
function orderReadOnly() {
  if (!orderState.readOnly) return false;
  if (Date.now() - orderState.readOnlyAt > 60_000) {
    orderState.readOnly = false;
    return false;
  }
  return true;
}

function orderBlockedReason() {
  const mode = orderModeName(orderState.port);
  if (mode === "live" && !ALLOW_LIVE_ORDERS) {
    return "Live order execution is locked. Restart the bridge with ALLOW_LIVE_ORDERS=true (Start-MultiChart.bat sets it) to enable the PAPER → LIVE switch; the bridge starts on the paper gateway (port 4002).";
  }
  if (!orderState.connected) {
    const which = mode === "paper" ? "Paper Trading" : "Live";
    return `IB order gateway not connected on port ${orderState.port} (${mode}). Start IB Gateway (${which}) with the API enabled on port ${orderState.port}.`;
  }
  if (orderReadOnly()) {
    return "IB Gateway API is in Read-Only mode. Uncheck 'Read-only API' in Gateway → Configure → API → Settings, then restart Gateway.";
  }
  if (!orderState.account) return "Waiting for IB account info from the order gateway…";
  if (
    mode === "live"
    && orderState.accounts.length > 1
    && !(ORDER_ACCOUNT && orderState.accounts.includes(ORDER_ACCOUNT))
  ) {
    return `Multiple IB accounts (${orderState.accounts.join(", ")}) are visible on the live gateway. Set IB_ACCOUNT=<account id> when starting the bridge so live orders cannot hit the wrong account.`;
  }
  const isPaperAccount = /^DU/i.test(orderState.account);
  if (mode === "paper" && !isPaperAccount) {
    return `Connected account ${orderState.account} is not a paper account (DU…). Refusing to trade through paper port ${orderState.port}. Check IB_ORDER_PORT / IB_ACCOUNT.`;
  }
  if (mode === "live" && isPaperAccount) {
    return `Connected account ${orderState.account} is a paper account (DU…), but order port ${orderState.port} is a live port. Check IB_ORDER_PORT.`;
  }
  return null;
}

function accountValuesFor(account) {
  return orderState.accountValues.get(account || orderState.account || "") ?? null;
}

function accountSummaryFor(account) {
  const v = accountValuesFor(account);
  return {
    account: orderState.account,
    accounts: [...orderState.accounts],
    equity: v?.equity ?? null,
    availableFunds: v?.availableFunds ?? null,
    cash: v?.cash ?? null,
    buyingPower: v?.buyingPower ?? null,
    excessLiquidity: v?.excessLiquidity ?? null,
    currency: v?.currency ?? "USD",
  };
}

function cleanPnlNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) < 1e100 ? n : null;
}

/** Subscribe the order client to IB's real-time account PnL stream (open/realized/daily). */
function subscribeOrderPnl(ib) {
  if (!ib || ib !== orderState.ib || !orderState.connected || !orderState.account) return;
  if (orderState.pnlAccount === orderState.account) return;
  try {
    if (orderState.pnlAccount) {
      try { ib.cancelPnL(ORDER_PNL_REQ); } catch { /* ignore */ }
    }
    orderState.pnl = { daily: null, unrealized: null, realized: null, updatedAt: 0 };
    ib.reqPnL(ORDER_PNL_REQ, orderState.account, "");
    orderState.pnlAccount = orderState.account;
    log(`order client PnL subscription → ${orderState.account}`);
  } catch (err) {
    orderState.pnlAccount = null;
    logThrottled(`order client PnL subscribe failed: ${err?.message ?? err}`, 30_000);
  }
}

function orderStatusSnapshot() {
  const blocked = orderBlockedReason();
  return {
    port: orderState.port,
    paperPort: ORDER_PAPER_PORT,
    livePort: ORDER_LIVE_PORT,
    mode: orderModeName(orderState.port),
    connected: orderState.connected,
    connecting: orderState.connecting,
    clientId: ORDER_CLIENT_ID,
    account: orderState.account,
    accounts: [...orderState.accounts],
    readOnly: orderReadOnly(),
    allowLive: ALLOW_LIVE_ORDERS,
    liveLocked: orderModeName(orderState.port) === "live" && !ALLOW_LIVE_ORDERS,
    available: blocked === null,
    blocked,
    minUnits: ORDER_MIN_UNITS,
    stepUnits: ORDER_STEP_UNITS,
    ...accountSummaryFor(orderState.account),
    unrealizedPnl: orderState.pnl.unrealized,
    realizedPnl: orderState.pnl.realized,
    dailyPnl: orderState.pnl.daily,
    pnlUpdatedAt: orderState.pnl.updatedAt,
    nextOrderId: orderState.nextValidId,
    cryptoExchange: CRYPTO_EXCHANGE,
    cryptoMinQty: CRYPTO_MIN_QTY,
    lastError: orderState.lastError,
    lastSyncAt: orderState.lastSyncAt,
    lastPositionsSyncAt: orderState.lastPositionsSyncAt,
  };
}

function failOrderIdWaiters(message) {
  const waiters = orderState.idWaiters.splice(0);
  for (const w of waiters) {
    clearTimeout(w.timer);
    w.reject(new Error(message));
  }
}

/**
 * IB assigns sequential order ids starting at the nextValidId it sends on
 * connect (and on reqIds). Reserve the block locally instead of waiting for a
 * fresh reqIds round-trip on every order — some Gateways do not answer reqIds
 * again once connected, which used to surface as "Timed out waiting for IB
 * order id". reqIds is still used as a retrying fallback if no id is cached.
 */
function requestNextOrderIds(ib, count) {
  const cached = Number(orderState.nextValidId);
  if (Number.isFinite(cached) && cached > 0) {
    orderState.nextValidId = cached + count;
    return Promise.resolve(cached);
  }
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const MAX_ATTEMPTS = 4;
    const waiter = { resolve, reject, timer: null, count };
    const finish = (err, value) => {
      const idx = orderState.idWaiters.indexOf(waiter);
      if (idx >= 0) orderState.idWaiters.splice(idx, 1);
      clearTimeout(waiter.timer);
      if (err) reject(err); else resolve(value);
    };
    waiter.fail = (err) => finish(err);
    const send = () => {
      attempts++;
      try {
        ib.reqIds(count);
      } catch (err) {
        finish(err);
        return;
      }
      waiter.timer = setTimeout(() => {
        if (attempts >= MAX_ATTEMPTS) {
          finish(new Error("Timed out waiting for IB order id (is the order gateway connected?)"));
        } else {
          send();
        }
      }, 2500);
      if (waiter.timer.unref) waiter.timer.unref();
    };
    orderState.idWaiters.push(waiter);
    send();
  });
}

function cancelLegsQuietly(ib, ids) {
  for (const id of ids) {
    try { ib?.cancelOrder(id); } catch { /* ignore */ }
  }
}

function settlePlacement(parentId, err, result) {
  const entry = orderState.pendingByParent.get(parentId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  orderState.pendingByParent.delete(parentId);
  for (const id of entry.ids) orderState.pendingOrderIds.delete(id);
  if (err) {
    // Legs IB never acknowledged must not linger as "working" in the UI.
    for (const id of entry.ids) {
      const rec = orderState.orders.get(id);
      if (rec && isWorkingOrderStatus(rec.status) && !entry.seen.has(id)) {
        rec.status = "Inactive";
        rec.note = err.message;
        rec.updatedAt = Date.now();
      }
    }
    entry.reject(err);
  } else {
    entry.resolve(result);
  }
  return true;
}

/** Wait until IB confirms every leg of a bracket (openOrder callbacks). */
function awaitPlacement(parentId, ids, ib, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const entry = {
      parentId,
      ids: [...ids],
      seen: new Set(),
      ib,
      resolve,
      reject,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      const seenIds = [...entry.seen];
      if (settlePlacement(parentId, new Error("IB did not confirm all bracket legs in time (check Gateway → API and the order log)"))) {
        if (seenIds.length) cancelLegsQuietly(ib, seenIds);
      }
    }, timeoutMs);
    if (entry.timer.unref) entry.timer.unref();
    orderState.pendingByParent.set(parentId, entry);
    for (const id of ids) orderState.pendingOrderIds.set(id, parentId);
  });
}

function rejectPlacementByOrderId(orderId, message) {
  const parentId = orderState.pendingOrderIds.get(orderId);
  if (parentId === undefined) return false;
  const entry = orderState.pendingByParent.get(parentId);
  const seen = entry ? [...entry.seen] : [];
  const ok = settlePlacement(parentId, new Error(message));
  if (ok && seen.length) cancelLegsQuietly(entry.ib, seen);
  return ok;
}

function rejectAllPendingPlacements(message) {
  for (const parentId of [...orderState.pendingByParent.keys()]) {
    const entry = orderState.pendingByParent.get(parentId);
    const seen = entry ? [...entry.seen] : [];
    if (settlePlacement(parentId, new Error(message)) && seen.length) cancelLegsQuietly(entry.ib, seen);
  }
}

function notePlacementSeen(orderId) {
  const parentId = orderState.pendingOrderIds.get(orderId);
  if (parentId === undefined) return;
  const entry = orderState.pendingByParent.get(parentId);
  if (!entry) return;
  entry.seen.add(orderId);
  if (entry.seen.size >= entry.ids.length) {
    settlePlacement(parentId, null, { parentId, ids: [...entry.ids] });
  }
}

function createOrderClient(port) {
  const ib = new IBApi({ host: HOST, port, clientId: ORDER_CLIENT_ID });

  ib.on(EventName.connected, () => {
    if (ib !== orderState.ib) return;
    orderState.connected = true;
    orderState.connecting = false;
    orderState.readOnly = false;
    orderState.readOnlyAt = 0;
    orderState.lastError = null;
    orderState.nextValidId = null;
    orderState.account = null;
    orderState.accounts = [];
    orderState.accountValues.clear();
    orderState.pnlAccount = null;
    orderState.pnl = { daily: null, unrealized: null, realized: null, updatedAt: 0 };
    orderState.syncingOrders = true;
    orderState.syncedOrderIds = new Set();
    orderState.syncingPositions = true;
    orderState.syncedPositionKeys = new Set();
    log(`order client connected → ${HOST}:${port} (${orderModeName(port)}) clientId=${ORDER_CLIENT_ID}`);
    try { ib.reqAccountSummary(ORDER_ACCOUNT_SUMMARY_REQ, "All", ORDER_ACCOUNT_SUMMARY_TAGS); } catch { /* ignore */ }
    try { ib.reqIds(1); } catch { /* ignore */ }
    // Resync every time the order client (re)connects, including after a Gateway restart.
    try { ib.reqAllOpenOrders(); } catch { /* ignore */ }
    try { ib.reqPositions(); } catch { /* ignore */ }
    subscribeOrderPnl(ib);
  });

  ib.on(EventName.disconnected, () => {
    if (ib !== orderState.ib) return;
    orderState.connected = false;
    orderState.connecting = false;
    orderState.pnlAccount = null;
    failOrderIdWaiters("IB order client disconnected");
    rejectAllPendingPlacements("IB order client disconnected before IB confirmed the bracket");
    logThrottled("order client disconnected — retrying");
  });

  ib.on(EventName.managedAccounts, (list) => {
    if (ib !== orderState.ib) return;
    const accounts = String(list || "").split(",").map((s) => s.trim()).filter(Boolean);
    orderState.accounts = accounts;
    orderState.account = ORDER_ACCOUNT && accounts.includes(ORDER_ACCOUNT)
      ? ORDER_ACCOUNT
      : (accounts[0] ?? null);
    subscribeOrderPnl(ib);
  });

  ib.on(EventName.pnl, (reqId, dailyPnL, unrealizedPnL, realizedPnL) => {
    if (ib !== orderState.ib || Number(reqId) !== ORDER_PNL_REQ) return;
    orderState.pnl = {
      daily: cleanPnlNumber(dailyPnL),
      unrealized: cleanPnlNumber(unrealizedPnL),
      realized: cleanPnlNumber(realizedPnL),
      updatedAt: Date.now(),
    };
  });

  ib.on(EventName.nextValidId, (id) => {
    if (ib !== orderState.ib) return;
    const n = Number(id);
    if (!Number.isFinite(n) || n <= 0) return;
    const waiters = orderState.idWaiters.splice(0);
    let cursor = n;
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve(cursor);
      cursor += Math.max(1, Number(w.count) || 1);
    }
    const current = Number(orderState.nextValidId);
    const next = waiters.length ? cursor : n;
    orderState.nextValidId = Number.isFinite(current) && current > 0 ? Math.max(current, next) : next;
  });

  ib.on(EventName.accountSummary, (reqId, account, tag, value, currency) => {
    if (ib !== orderState.ib || Number(reqId) !== ORDER_ACCOUNT_SUMMARY_REQ) return;
    const acct = String(account || "");
    const num = Number(value);
    if (!acct || !Number.isFinite(num)) return;
    const entry = orderState.accountValues.get(acct) ?? {
      equity: null, availableFunds: null, cash: null, buyingPower: null, excessLiquidity: null, currency: String(currency || "USD"),
    };
    if (tag === "NetLiquidation") entry.equity = num;
    else if (tag === "AvailableFunds") entry.availableFunds = num;
    else if (tag === "TotalCashValue") entry.cash = num;
    else if (tag === "BuyingPower") entry.buyingPower = num;
    else if (tag === "ExcessLiquidity") entry.excessLiquidity = num;
    if (currency) entry.currency = String(currency);
    orderState.accountValues.set(acct, entry);
  });

  ib.on(EventName.openOrder, (orderId, contract, order, info) => {
    if (ib !== orderState.ib) return;
    const id = Number(orderId);
    if (!Number.isFinite(id)) return;
    const existing = orderState.orders.get(id) ?? {};
    const symbol = contractToSymbol(contract) || existing.symbol || null;
    const prevTerminal = existing.status && !isWorkingOrderStatus(existing.status);
    const rec = {
      ...existing,
      orderId: id,
      parentId: Number(order?.parentId) || 0,
      symbol,
      action: String(order?.action ?? existing.action ?? "").toUpperCase(),
      orderType: String(order?.orderType ?? existing.orderType ?? ""),
      // crypto BUY MKT orders are sent with cashQty and no totalQuantity — keep the
      // unit size seeded from the app so the order strip still shows the amount
      totalQuantity: Number(order?.totalQuantity ?? 0) > 0
        ? Number(order.totalQuantity)
        : (Number(existing.totalQuantity) > 0 ? Number(existing.totalQuantity) : 0),
      lmtPrice: orderPriceSanitize(order?.lmtPrice) ?? existing.lmtPrice ?? null,
      auxPrice: orderPriceSanitize(order?.auxPrice) ?? existing.auxPrice ?? null,
      tif: order?.tif ?? existing.tif ?? null,
      account: order?.account || existing.account || orderState.account || null,
      status: prevTerminal ? existing.status : (info?.status || existing.status || "Submitted"),
      filled: Number(existing.filled ?? 0),
      remaining: Number.isFinite(Number(existing.remaining)) && existing.remaining !== undefined
        ? Number(existing.remaining)
        : Number(order?.totalQuantity ?? 0),
      avgFillPrice: Number(existing.avgFillPrice ?? 0),
      updatedAt: Date.now(),
    };
    orderState.orders.set(id, rec);
    if (orderState.syncingOrders) orderState.syncedOrderIds.add(id);
    notePlacementSeen(id);
  });

  ib.on(EventName.orderStatus, (orderId, status, filled, remaining, avgFillPrice, permId, parentId, lastFillPrice, clientId, whyHeld) => {
    if (ib !== orderState.ib) return;
    const id = Number(orderId);
    if (!Number.isFinite(id)) return;
    const existing = orderState.orders.get(id);
    const rec = existing ?? {
      orderId: id,
      parentId: Number(parentId) || 0,
      symbol: null,
      action: "",
      orderType: "",
      totalQuantity: Number(filled) + Number(remaining) || 0,
      lmtPrice: null,
      auxPrice: null,
      tif: null,
      account: orderState.account,
    };
    Object.assign(rec, {
      status: String(status ?? ""),
      filled: Number(filled) || 0,
      remaining: Number(remaining) || 0,
      avgFillPrice: Number(avgFillPrice) || 0,
      lastFillPrice: Number(lastFillPrice) || 0,
      permId: Number(permId) || rec.permId || 0,
      whyHeld: whyHeld || rec.whyHeld || "",
      updatedAt: Date.now(),
    });
    orderState.orders.set(id, rec);
  });

  ib.on(EventName.execDetails, (reqId, contract, execution) => {
    if (ib !== orderState.ib) return;
    const symbol = contractToSymbol(contract);
    const exec = {
      orderId: Number(execution?.orderId) || 0,
      symbol: symbol || null,
      side: String(execution?.side ?? "").toUpperCase(),
      shares: Number(execution?.shares) || 0,
      price: Number(execution?.price) || 0,
      time: String(execution?.time ?? ""),
      execId: String(execution?.execId ?? ""),
      at: Date.now(),
    };
    orderState.executions.push(exec);
    if (orderState.executions.length > 100) orderState.executions.splice(0, orderState.executions.length - 100);
    if (exec.orderId) {
      const rec = orderState.orders.get(exec.orderId);
      if (rec && !rec.symbol && exec.symbol) rec.symbol = exec.symbol;
    }
  });

  ib.on(EventName.position, (account, contract, pos, avgCost) => {
    if (ib !== orderState.ib) return;
    const sym = contractToSymbol(contract);
    if (!sym) return;
    const acct = String(account || orderState.account || "");
    const key = `${acct}|${sym}`;
    const quantity = Number(pos) || 0;
    if (orderState.syncingPositions) orderState.syncedPositionKeys.add(key);
    if (quantity === 0) {
      orderState.positions.delete(key);
      return;
    }
    orderState.positions.set(key, {
      account: acct,
      symbol: sym,
      position: quantity,
      avgCost: Number(avgCost) || 0,
      updatedAt: Date.now(),
    });
  });

  ib.on(EventName.openOrderEnd, () => {
    if (ib !== orderState.ib) return;
    if (orderState.syncingOrders) {
      for (const rec of orderState.orders.values()) {
        if (isWorkingOrderStatus(rec.status) && !orderState.syncedOrderIds.has(rec.orderId)) {
          rec.status = "Inactive";
          rec.note = "not open at reconnect sync";
          rec.updatedAt = Date.now();
        }
      }
      orderState.syncingOrders = false;
    }
    orderState.lastSyncAt = Date.now();
  });

  ib.on(EventName.positionEnd, () => {
    if (ib !== orderState.ib) return;
    if (orderState.syncingPositions) {
      for (const key of [...orderState.positions.keys()]) {
        if (!orderState.syncedPositionKeys.has(key)) orderState.positions.delete(key);
      }
      orderState.syncingPositions = false;
    }
    orderState.lastPositionsSyncAt = Date.now();
  });

  ib.on(EventName.error, (err, code, reqId) => {
    if (ib !== orderState.ib) return;
    const c = Number(code);
    const msg = err?.message ?? String(err);
    if ([2104, 2106, 2158, 399].includes(c)) return; // farm OK / benign order warning
    if (c === 321) {
      // "Read-Only API": every order request will bounce until the Gateway setting is flipped.
      orderState.readOnly = true;
      orderState.readOnlyAt = Date.now();
      orderState.lastError = `Read-only API: ${c}: ${msg}`;
      rejectAllPendingPlacements("IB Gateway API is in Read-Only mode — uncheck 'Read-only API' in Gateway → Configure → API → Settings, then retry");
      log(`order client READ-ONLY (${c}): ${msg}`);
      return;
    }
    const rid = Number(reqId);
    if (Number.isFinite(rid) && rid > 0 && rejectPlacementByOrderId(rid, `${c}: ${cleanIbMessage(msg)}`)) {
      orderState.lastError = `${c}: ${cleanIbMessage(msg)}`;
      log(`order rejected (${rid}) — ${c}: ${cleanIbMessage(msg)}`);
      return;
    }
    orderState.lastError = `${c}: ${msg}`;
    logThrottled(`order client error ${c}: ${msg}`, 30_000);
  });

  return ib;
}

let orderProbeBusy = false;
function connectOrderClient() {
  if (orderState.connected || orderState.connecting || orderProbeBusy) return;
  if (orderModeName(orderState.port) === "live" && !ALLOW_LIVE_ORDERS) return; // live locked: never even open the socket
  if (!orderState.ib) {
    orderProbeBusy = true;
    void probePort(orderState.port).then((listening) => {
      orderProbeBusy = false;
      if (!listening) {
        orderState.lastError = `no IB gateway listening on port ${orderState.port}`;
        return;
      }
      startOrderClientConnect();
    });
    return;
  }
  startOrderClientConnect();
}

function startOrderClientConnect() {
  if (orderState.connected || orderState.connecting) return;
  if (orderModeName(orderState.port) === "live" && !ALLOW_LIVE_ORDERS) return;
  orderState.connecting = true;
  try {
    if (!orderState.ib) {
      orderState.ib = createOrderClient(orderState.port);
      log(`order client connecting → ${HOST}:${orderState.port} (${orderModeName(orderState.port)}) clientId=${ORDER_CLIENT_ID}`);
    }
    orderState.ib.connect();
    setTimeout(() => { if (!orderState.connected) orderState.connecting = false; }, 8000).unref?.();
  } catch (err) {
    orderState.connecting = false;
    orderState.lastError = String(err?.message ?? err);
    logThrottled(`order client connect failed: ${orderState.lastError}`, 30_000);
  }
}

/** Tear down the active order gateway client and clear all per-gateway state. */
function clearOrderClientState() {
  const old = orderState.ib;
  failOrderIdWaiters("IB order gateway changed");
  rejectAllPendingPlacements("IB order gateway changed before IB confirmed the order");
  orderState.ib = null; // any late events from the old socket are ignored from here on
  if (old) {
    try { old.disconnect(); } catch { /* ignore */ }
  }
  orderProbeBusy = false;
  orderState.connected = false;
  orderState.connecting = false;
  orderState.account = null;
  orderState.accounts = [];
  orderState.accountValues.clear();
  orderState.pnlAccount = null;
  orderState.pnl = { daily: null, unrealized: null, realized: null, updatedAt: 0 };
  orderState.readOnly = false;
  orderState.readOnlyAt = 0;
  orderState.nextValidId = null;
  orderState.orders.clear();
  orderState.positions.clear();
  orderState.executions.length = 0;
  orderState.lastError = null;
  orderState.lastSyncAt = 0;
  orderState.lastPositionsSyncAt = 0;
  orderState.syncingOrders = false;
  orderState.syncedOrderIds.clear();
  orderState.syncingPositions = false;
  orderState.syncedPositionKeys.clear();
}

/**
 * Switch the order gateway between PAPER (4002) and LIVE (4001) without restarting
 * the bridge. Live requires ALLOW_LIVE_ORDERS=true. Refuses to switch while any
 * order is still working so live orders can never be orphaned on the old gateway.
 */
async function switchOrderMode(body) {
  return withOrderLock(async () => {
    const mode = String(body?.mode || "").trim().toLowerCase();
    if (mode !== "paper" && mode !== "live") {
      throw new OrderError("mode must be 'paper' or 'live'", 400);
    }
    if (mode === "live" && !ALLOW_LIVE_ORDERS) {
      throw new OrderError("Live trading is disabled on the bridge. Restart it with ALLOW_LIVE_ORDERS=true to enable live mode.", 403);
    }
    const targetPort = mode === "live" ? ORDER_LIVE_PORT : ORDER_PAPER_PORT;
    const fromPort = orderState.port;
    if (targetPort === fromPort) {
      return { ok: true, unchanged: true, ...orderStatusSnapshot() };
    }
    const working = [...orderState.orders.values()].filter((o) => isWorkingOrderStatus(o.status));
    if (working.length) {
      throw new OrderError(
        `Cancel the ${working.length} working order${working.length === 1 ? "" : "s"} on the ${orderModeName(fromPort).toUpperCase()} gateway before switching to ${mode.toUpperCase()}.`,
        409,
      );
    }
    clearOrderClientState();
    orderState.port = targetPort;
    log(`order gateway switched ${orderModeName(fromPort).toUpperCase()} ${fromPort} → ${mode.toUpperCase()} ${targetPort}`);
    connectOrderClient();
    return {
      ok: true,
      unchanged: false,
      from: { mode: orderModeName(fromPort), port: fromPort },
      ...orderStatusSnapshot(),
    };
  });
}

// ─── FX / US stock order helpers ────────────────────────────────────
const FX_SYMBOL_RE = /^([A-Z]{3})([A-Z]{3})=X$/;
const US_STOCK_SYMBOL_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
const BINANCE_SYMBOL_RE = /^[A-Z0-9]{3,}(USDT|USDC|FDUSD|TUSD|PYUSD|BTC|ETH|BNB)$/;

function fxSymbolParts(symbol) {
  const m = FX_SYMBOL_RE.exec(String(symbol || "").toUpperCase());
  return m ? { base: m[1], quote: m[2] } : null;
}

function fxPriceSpec(symbol) {
  const parts = fxSymbolParts(symbol);
  const jpy = parts?.quote === "JPY";
  return {
    tick: jpy ? 0.005 : 0.00005,
    decimals: jpy ? 3 : 5,
    jpy,
  };
}

function roundFxPrice(price, spec) {
  const steps = Math.round(price / spec.tick);
  return Number((steps * spec.tick).toFixed(spec.decimals));
}

// ── IBKR crypto execution (Crypto Plus; USD, long-only, fractional units) ─────
// App symbols BTCUSDT / ETHUSDT map to IBKR CRYPTO contracts (secType CRYPTO,
// USD) on the account's crypto venue. Override the venue with IB_CRYPTO_EXCHANGE
// (ZEROHASH default for individual accounts; ZEROHASHE for IB-IE; or PAXOS).
const CRYPTO_EXCHANGE = (() => {
  const v = String(process.env.IB_CRYPTO_EXCHANGE || "ZEROHASH").trim().toUpperCase();
  return ["ZEROHASH", "ZEROHASHE", "PAXOS"].includes(v) ? v : "ZEROHASH";
})();
// Tick sizes mirror IBKR reqContractDetails (BTC 0.25, ETH 0.05).
const CRYPTO_INSTRUMENTS = {
  BTCUSDT: { coin: "BTC", tick: 0.25, decimals: 2 },
  ETHUSDT: { coin: "ETH", tick: 0.05, decimals: 2 },
};
const CRYPTO_MIN_QTY = 0.0001;
const CRYPTO_MAX_DECIMALS = 8;

function cryptoSpec(symbol) {
  const spec = CRYPTO_INSTRUMENTS[String(symbol || "").trim().toUpperCase()];
  return spec ? { ...spec, exchange: CRYPTO_EXCHANGE } : null;
}

function cryptoHeld(symbol, account) {
  return findPositionsForSymbol(symbol, account).reduce((sum, p) => sum + (Number(p.position) || 0), 0);
}

/** IBKR reject text arrives with <br> breaks — keep toasts and errors on one clean line. */
function cleanIbMessage(msg) {
  return String(msg ?? "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Resolve an order symbol to its IB contract + price/quantity rules:
 *   - USD spot FX pairs (EURUSD=X, USDJPY=X, …) → IDEALPRO Forex, FX unit lots
 *   - US stock tickers (NVDA, AAPL, MSFT, …) → SMART/USD Stock, whole shares, $0.01 tick
 *   - crypto pairs (BTCUSDT, ETHUSDT) → IBKR CRYPTO/USD, fractional units, long-only
 */
function orderInstrument(symbol) {
  const sym = String(symbol || "").trim().toUpperCase();
  const crypto = cryptoSpec(sym);
  if (crypto) {
    return {
      kind: "crypto", symbol: sym, parts: null, crypto,
      contract: new Crypto(crypto.coin, crypto.exchange, "USD"),
      tick: crypto.tick, decimals: crypto.decimals,
    };
  }
  const fx = fxSymbolParts(sym);
  if (fx) {
    if (fx.base !== "USD" && fx.quote !== "USD") {
      throw new OrderError(`IBKR execution supports USD FX pairs only (${sym} has no USD leg)`, 400);
    }
    const spec = fxPriceSpec(sym);
    return {
      kind: "fx", symbol: sym, parts: fx, contract: new Forex(fx.base, fx.quote),
      tick: spec.tick, decimals: spec.decimals,
    };
  }
  if (US_STOCK_SYMBOL_RE.test(sym) && !sym.endsWith("-USD") && !BINANCE_SYMBOL_RE.test(sym)) {
    return {
      kind: "stock", symbol: sym, parts: null, contract: new Stock(sym, "SMART", "USD"),
      tick: 0.01, decimals: 2,
    };
  }
  throw new OrderError("symbol must be a USD spot FX pair (EURUSD=X), a US stock ticker (NVDA) or an IBKR crypto pair (BTCUSDT, ETHUSDT)", 400);
}

function normalizeOrder(action) {
  return String(action || "").trim().toUpperCase();
}

/** Serialize order-mutating operations so reqIds / brackets / flatten never interleave. */
let orderQueue = Promise.resolve();
function withOrderLock(fn) {
  const run = orderQueue.then(fn, fn);
  orderQueue = run.then(() => undefined, () => undefined);
  return run;
}

function findPositionsForSymbol(symbol, account) {
  return [...orderState.positions.values()].filter((p) =>
    p.symbol === symbol && (account ? p.account === account : true),
  );
}

function workingOrdersForSymbol(symbol) {
  return [...orderState.orders.values()].filter((o) =>
    o.symbol === symbol && isWorkingOrderStatus(o.status),
  );
}

function listOrdersForApi() {
  return [...orderState.orders.values()]
    .sort((a, b) => a.orderId - b.orderId)
    .map((o) => ({
      orderId: o.orderId,
      parentId: o.parentId || 0,
      symbol: o.symbol,
      action: o.action,
      orderType: o.orderType,
      totalQuantity: o.totalQuantity,
      lmtPrice: o.lmtPrice ?? null,
      auxPrice: o.auxPrice ?? null,
      tif: o.tif ?? null,
      status: o.status,
      filled: o.filled ?? 0,
      remaining: o.remaining ?? 0,
      avgFillPrice: o.avgFillPrice ?? 0,
      lastFillPrice: o.lastFillPrice ?? 0,
      whyHeld: o.whyHeld ?? "",
      updatedAt: o.updatedAt ?? 0,
    }));
}

function listPositionsForApi() {
  const account = orderState.account;
  return [...orderState.positions.values()]
    .filter((p) => !account || p.account === account)
    .map((p) => ({
      symbol: p.symbol,
      account: p.account,
      position: p.position,
      avgCost: p.avgCost,
      updatedAt: p.updatedAt,
    }));
}

/** Quantity rules: FX unit floor/increments, integer shares for US stocks, fractional units for crypto. */
function validateOrderQuantity(raw, kind = "fx") {
  const quantityRaw = Number(raw);
  if (kind === "crypto") {
    if (!Number.isFinite(quantityRaw) || quantityRaw <= 0) {
      throw new OrderError("quantity must be a positive crypto amount", 400);
    }
    const scale = 10 ** CRYPTO_MAX_DECIMALS;
    const scaled = quantityRaw * scale;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-3) {
      throw new OrderError(`quantity supports at most ${CRYPTO_MAX_DECIMALS} decimal places`, 400);
    }
    const clean = Math.round(scaled) / scale;
    if (clean < CRYPTO_MIN_QTY) {
      throw new OrderError(`quantity must be at least ${CRYPTO_MIN_QTY} (crypto minimum order size)`, 400);
    }
    return clean;
  }
  if (kind === "stock") {
    if (!Number.isFinite(quantityRaw) || !Number.isInteger(quantityRaw)) {
      throw new OrderError("quantity must be a whole number of shares", 400);
    }
    if (quantityRaw < 1) {
      throw new OrderError("quantity must be at least 1 share", 400);
    }
    return quantityRaw;
  }
  if (!Number.isFinite(quantityRaw) || !Number.isInteger(quantityRaw)) {
    throw new OrderError("quantity must be a whole number of base-currency units", 400);
  }
  if (quantityRaw < ORDER_MIN_UNITS) {
    throw new OrderError(`quantity must be at least ${ORDER_MIN_UNITS.toLocaleString("en-US")} units (minimum order size; override with IB_MIN_UNITS / IB_STEP_UNITS)`, 400);
  }
  if (ORDER_STEP_UNITS > 1 && quantityRaw % ORDER_STEP_UNITS !== 0) {
    throw new OrderError(`quantity must be a multiple of ${ORDER_STEP_UNITS.toLocaleString("en-US")} units (override with IB_STEP_UNITS)`, 400);
  }
  return quantityRaw;
}

function validateBracketPayload(body) {
  const symbol = String(body?.symbol || "").trim().toUpperCase();
  const inst = orderInstrument(symbol);
  if (inst.kind === "crypto") {
    throw new OrderError("IBKR crypto supports standalone Limit/Market orders only — no attached TP/SL brackets. Use the Trade ticket instead.", 400);
  }

  const action = normalizeOrder(body?.action);
  if (action !== "BUY" && action !== "SELL") throw new OrderError("action must be BUY or SELL", 400);

  const orderType = String(body?.orderType || "LMT").trim().toUpperCase();
  if (orderType !== "LMT" && orderType !== "MKT") throw new OrderError("orderType must be LMT or MKT", 400);

  const entryRaw = Number(body?.entryPrice);
  const tpRaw = Number(body?.takeProfitPrice);
  const slRaw = Number(body?.stopLossPrice);
  for (const [label, v] of [["entryPrice", entryRaw], ["takeProfitPrice", tpRaw], ["stopLossPrice", slRaw]]) {
    if (!Number.isFinite(v) || v <= 0 || v > 1e9) throw new OrderError(`${label} must be a positive number`, 400);
  }

  const quantityRaw = validateOrderQuantity(body?.quantity, inst.kind);

  const spec = { tick: inst.tick, decimals: inst.decimals };
  const entryPrice = roundFxPrice(entryRaw, spec);
  const takeProfitPrice = roundFxPrice(tpRaw, spec);
  const stopLossPrice = roundFxPrice(slRaw, spec);

  if (action === "BUY") {
    if (takeProfitPrice <= entryPrice) throw new OrderError(`Take-profit ${takeProfitPrice} must be above entry ${entryPrice} for a BUY (after rounding to tick ${spec.tick})`, 400);
    if (stopLossPrice >= entryPrice) throw new OrderError(`Stop-loss ${stopLossPrice} must be below entry ${entryPrice} for a BUY (after rounding to tick ${spec.tick})`, 400);
  } else {
    if (takeProfitPrice >= entryPrice) throw new OrderError(`Take-profit ${takeProfitPrice} must be below entry ${entryPrice} for a SELL (after rounding to tick ${spec.tick})`, 400);
    if (stopLossPrice <= entryPrice) throw new OrderError(`Stop-loss ${stopLossPrice} must be above entry ${entryPrice} for a SELL (after rounding to tick ${spec.tick})`, 400);
  }
  if (takeProfitPrice === stopLossPrice) throw new OrderError("Take-profit and stop-loss cannot be the same price", 400);

  return {
    symbol, inst, parts: inst.parts, action, orderType, quantity: quantityRaw,
    entryPrice, takeProfitPrice, stopLossPrice, spec,
  };
}

async function submitFxBracket(body) {
  return withOrderLock(async () => {
    const blocked = orderBlockedReason();
    if (blocked) throw new OrderError(blocked, 409);
    const ib = orderState.ib;
    if (!ib || !orderState.connected) throw new OrderError("IB order gateway is not connected", 503);

    const v = validateBracketPayload(body);
    const contract = v.inst.contract;
    const account = orderState.account;
    const parentId = await requestNextOrderIds(ib, 3);
    const tpId = parentId + 1;
    const slId = parentId + 2;
    const ids = [parentId, tpId, slId];
    const entryAction = v.action;
    const exitAction = entryAction === "BUY" ? "SELL" : "BUY";
    const quantity = v.quantity;
    // MKT entries only accept DAY in IBKR; attached TP/SL legs stay GTC.
    const entryTif = v.orderType === "MKT" ? "DAY" : "GTC";
    const exitTif = "GTC";

    const parentOrder = {
      action: entryAction,
      orderType: v.orderType,
      totalQuantity: quantity,
      tif: entryTif,
      transmit: false,
      ...(account ? { account } : {}),
      ...(v.orderType === "LMT" ? { lmtPrice: v.entryPrice } : {}),
    };
    const takeProfitOrder = {
      action: exitAction,
      orderType: "LMT",
      totalQuantity: quantity,
      lmtPrice: v.takeProfitPrice,
      parentId,
      tif: exitTif,
      transmit: false,
      ...(account ? { account } : {}),
    };
    const stopLossOrder = {
      action: exitAction,
      orderType: "STP",
      totalQuantity: quantity,
      auxPrice: v.stopLossPrice,
      parentId,
      tif: exitTif,
      transmit: true, // last leg transmitted → IB activates the whole bracket atomically
      ...(account ? { account } : {}),
    };

    // Seed local records so orderStatus/execDetails arriving before openOrder still map to this symbol.
    const now = Date.now();
    const seed = (orderId, parent, order) => {
      orderState.orders.set(orderId, {
        orderId,
        parentId: parent,
        symbol: v.symbol,
        action: order.action,
        orderType: order.orderType,
        totalQuantity: quantity,
        lmtPrice: order.lmtPrice ?? null,
        auxPrice: order.auxPrice ?? null,
        tif: order.tif,
        account,
        status: "PendingSubmit",
        filled: 0,
        remaining: quantity,
        avgFillPrice: 0,
        updatedAt: now,
      });
    };
    seed(parentId, 0, parentOrder);
    seed(tpId, parentId, takeProfitOrder);
    seed(slId, parentId, stopLossOrder);

    const confirmation = awaitPlacement(parentId, ids, ib);
    const sent = [];
    try {
      ib.placeOrder(parentId, contract, parentOrder);
      sent.push(parentId);
      ib.placeOrder(tpId, contract, takeProfitOrder);
      sent.push(tpId);
      ib.placeOrder(slId, contract, stopLossOrder);
      sent.push(slId);
    } catch (err) {
      cancelLegsQuietly(ib, sent);
      settlePlacement(parentId, err instanceof Error ? err : new Error(String(err)));
    }
    const confirmed = await confirmation;

    const risk = Math.abs(v.entryPrice - v.stopLossPrice);
    const reward = Math.abs(v.takeProfitPrice - v.entryPrice);
    return {
      ok: true,
      mode: orderModeName(orderState.port),
      port: orderState.port,
      account,
      symbol: v.symbol,
      assetClass: v.inst.kind,
      action: entryAction,
      orderType: v.orderType,
      quantity,
      entryPrice: v.entryPrice,
      takeProfitPrice: v.takeProfitPrice,
      stopLossPrice: v.stopLossPrice,
      tick: v.spec.tick,
      rr: risk > 0 ? Number((reward / risk).toFixed(3)) : null,
      bracket: {
        parentId: confirmed.parentId,
        takeProfitId: confirmed.ids[1],
        stopLossId: confirmed.ids[2],
      },
    };
  });
}

function validateSimpleOrderPayload(body) {
  const symbol = String(body?.symbol || "").trim().toUpperCase();
  const inst = orderInstrument(symbol);

  const action = normalizeOrder(body?.action);
  if (action !== "BUY" && action !== "SELL") throw new OrderError("action must be BUY or SELL", 400);

  const orderType = String(body?.orderType || "").trim().toUpperCase();
  if (inst.kind === "crypto") {
    if (orderType !== "LMT" && orderType !== "MKT") {
      throw new OrderError("IBKR crypto supports LMT (limit) and MKT (market) orders only", 400);
    }
  } else if (orderType !== "LMT" && orderType !== "STP") {
    throw new OrderError("orderType must be LMT (limit) or STP (stop)", 400);
  }

  // A crypto SELL market order is sized by units only — no price is needed
  const priceOptional = inst.kind === "crypto" && action === "SELL" && orderType === "MKT";
  const priceRaw = Number(body?.price);
  if (!priceOptional && (!Number.isFinite(priceRaw) || priceRaw <= 0 || priceRaw > 1e9)) {
    throw new OrderError("price must be a positive number", 400);
  }

  // For crypto MKT BUY, the app sends quantity: 0 and relies on cashQty instead.
  // Skip strict quantity validation for this case, but ensure cashQty is present and positive.
  const isCryptoMarketBuy = inst.kind === "crypto" && orderType === "MKT" && action === "BUY";
  let quantityRaw;
  if (isCryptoMarketBuy) {
    // Validate that cashQty is provided for crypto MKT BUY
    const cashQtyFromBody = Number(body?.cashQty);
    if (!Number.isFinite(cashQtyFromBody) || cashQtyFromBody <= 0) {
      throw new OrderError("market buy notional must be positive for crypto MKT BUY", 400);
    }
    // Use a minimal positive value to pass quantity validation; actual amount comes from cashQty
    quantityRaw = 0.01; 
  } else {
    quantityRaw = validateOrderQuantity(body?.quantity, inst.kind);
  }

  const spec = { tick: inst.tick, decimals: inst.decimals };
  const price = priceOptional ? 0 : roundFxPrice(priceRaw, spec);
  if (!priceOptional && !(price > 0)) throw new OrderError("price rounds to zero at the minimum tick", 400);

  return { symbol, inst, parts: inst.parts, action, orderType, quantity: quantityRaw, price, spec };
}

/** Standalone Limit or Stop order (FX or US stock) — a single transmitted leg with no attached TP/SL. */
async function submitFxOrder(body) {
  return withOrderLock(async () => {
    const blocked = orderBlockedReason();
    if (blocked) throw new OrderError(blocked, 409);
    const ib = orderState.ib;
    if (!ib || !orderState.connected) throw new OrderError("IB order gateway is not connected", 503);

    const v = validateSimpleOrderPayload(body);
    const contract = v.inst.contract;
    const account = orderState.account;
    const isCrypto = v.inst.kind === "crypto";
    const cryptoMarket = isCrypto && v.orderType === "MKT";
    // IBKR crypto rules (validated live against Gateway):
    //   - LMT: TIF "Minutes" (rests up to 5 minutes, then auto-cancels) — IOC also allowed
    //   - MKT: TIF must be IOC; a BUY market order is sized in dollars via cashQty
    //   - SELL market orders use totalQuantity; there are no crypto short sales
    if (isCrypto && v.action === "SELL") {
      const held = cryptoHeld(v.symbol, account);
      const held8 = Math.round(held * 1e8);
      const qty8 = Math.round(v.quantity * 1e8);
      if (held8 <= 0) {
        throw new OrderError(`IBKR crypto is long-only: you hold no ${v.inst.crypto.coin} to sell (short selling is not supported).`, 409);
      }
      if (qty8 > held8) {
        throw new OrderError(`IBKR crypto is long-only: selling ${v.quantity} ${v.inst.crypto.coin} but you only hold ${held8 / 1e8}.`, 409);
      }
    }
    const cryptoCashQty = cryptoMarket && v.action === "BUY"
      ? Number(body?.cashQty ?? (v.quantity * v.price).toFixed(2))
      : null;
    if (cryptoCashQty !== null && !(cryptoCashQty > 0)) {
      throw new OrderError("market buy notional rounds to $0 — increase quantity or check the reference price", 400);
    }
    const orderId = await requestNextOrderIds(ib, 1);
    const orderTif = isCrypto ? (cryptoMarket ? "IOC" : "Minutes") : "GTC";
    const order = isCrypto
      ? {
          action: v.action,
          orderType: v.orderType,
          ...(cryptoCashQty !== null
            ? { cashQty: cryptoCashQty }
            : { totalQuantity: v.quantity, ...(v.orderType === "LMT" ? { lmtPrice: v.price } : {}) }),
          tif: orderTif,
          transmit: true,
          ...(account ? { account } : {}),
        }
      : {
          action: v.action,
          orderType: v.orderType,
          totalQuantity: v.quantity,
          tif: "GTC",
          transmit: true,
          ...(account ? { account } : {}),
          ...(v.orderType === "LMT" ? { lmtPrice: v.price } : { auxPrice: v.price }),
        };
    orderState.orders.set(orderId, {
      orderId,
      parentId: 0,
      symbol: v.symbol,
      action: v.action,
      orderType: v.orderType,
      totalQuantity: v.quantity,
      lmtPrice: order.lmtPrice ?? null,
      auxPrice: order.auxPrice ?? null,
      tif: order.tif,
      account,
      status: "PendingSubmit",
      filled: 0,
      remaining: v.quantity,
      avgFillPrice: 0,
      updatedAt: Date.now(),
    });

    const confirmation = awaitPlacement(orderId, [orderId], ib);
    try {
      ib.placeOrder(orderId, contract, order);
    } catch (err) {
      settlePlacement(orderId, err instanceof Error ? err : new Error(String(err)));
    }
    await confirmation;

    return {
      ok: true,
      mode: orderModeName(orderState.port),
      port: orderState.port,
      account,
      symbol: v.symbol,
      assetClass: v.inst.kind,
      action: v.action,
      orderType: v.orderType,
      quantity: v.quantity,
      price: v.price,
      tick: v.spec.tick,
      orderId,
      ...(isCrypto ? {
        tif: orderTif,
        exchange: v.inst.crypto.exchange,
        ...(cryptoCashQty !== null ? { cashQty: cryptoCashQty } : {}),
      } : {}),
    };
  });
}

async function cancelOrders(body) {
  return withOrderLock(async () => {
    const ib = orderState.ib;
    if (!ib || !orderState.connected) throw new OrderError("IB order gateway is not connected", 503);
    const symbol = body?.symbol ? String(body.symbol).trim().toUpperCase() : null;
    const orderId = body?.orderId !== undefined ? Number(body.orderId) : null;

    let targets = [];
    if (symbol) {
      targets = workingOrdersForSymbol(symbol);
    } else if (Number.isFinite(orderId)) {
      const one = orderState.orders.get(orderId);
      if (!one) throw new OrderError(`Unknown order id ${orderId}`, 404);
      const root = one.parentId > 0 ? one.parentId : one.orderId;
      targets = [...orderState.orders.values()].filter((o) =>
        isWorkingOrderStatus(o.status) && (o.orderId === root || o.parentId === root),
      );
    } else {
      throw new OrderError("Provide { symbol } or { orderId }", 400);
    }

    // Children first, then the parent — avoids IB complaining about already-cancelled children.
    targets.sort((a, b) => (b.parentId > 0 ? 1 : 0) - (a.parentId > 0 ? 1 : 0) || a.orderId - b.orderId);
    const cancelled = [];
    for (const o of targets) {
      try {
        ib.cancelOrder(o.orderId);
        cancelled.push(o.orderId);
      } catch (err) {
        orderState.lastError = `cancelOrder ${o.orderId}: ${err?.message ?? err}`;
      }
    }
    return { ok: true, cancelled, symbol: symbol ?? null };
  });
}

async function waitForOrdersIdle(ids, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stillWorking = ids.filter((id) => isWorkingOrderStatus(orderState.orders.get(id)?.status));
    if (stillWorking.length === 0) return [];
    await new Promise((r) => setTimeout(r, 100));
  }
  return ids.filter((id) => isWorkingOrderStatus(orderState.orders.get(id)?.status));
}

async function flattenSymbol(body) {
  return withOrderLock(async () => {
    const blocked = orderBlockedReason();
    if (blocked) throw new OrderError(blocked, 409);
    const ib = orderState.ib;
    if (!ib || !orderState.connected) throw new OrderError("IB order gateway is not connected", 503);
    const symbol = String(body?.symbol || "").trim().toUpperCase();
    const inst = orderInstrument(symbol);
    const account = orderState.account;

    // 1) Cancel every working order on this symbol and wait until IB confirms they are dead.
    const working = workingOrdersForSymbol(symbol);
    const cancelled = [];
    working.sort((a, b) => (b.parentId > 0 ? 1 : 0) - (a.parentId > 0 ? 1 : 0) || a.orderId - b.orderId);
    for (const o of working) {
      try { ib.cancelOrder(o.orderId); cancelled.push(o.orderId); } catch { /* ignore */ }
    }
    const stuck = await waitForOrdersIdle(working.map((o) => o.orderId));
    if (stuck.length) {
      throw new OrderError(`Flatten aborted — orders ${stuck.join(", ")} are still working after 5s. Cancel them in TWS, then retry.`, 409);
    }

    // 2) Re-read the position AFTER cancels so a fill that happened meanwhile is respected.
    const open = findPositionsForSymbol(symbol, account).reduce((sum, p) => sum + (Number(p.position) || 0), 0);
    const isCrypto = inst.kind === "crypto";
    const flatEpsilon = isCrypto ? CRYPTO_MIN_QTY / 2 : 1;
    if (!Number.isFinite(open) || Math.abs(open) < flatEpsilon) {
      return { ok: true, symbol, cancelled, closedQuantity: 0, closeOrderId: null, note: "no open position — orders cancelled" };
    }
    if (isCrypto && open < 0) {
      throw new OrderError(`Crypto position is short (${open}) — IBKR crypto cannot short; close it in TWS.`, 409);
    }
    const closeQty = isCrypto ? Math.round(Math.abs(open) * 1e8) / 1e8 : Math.round(Math.abs(open));
    if (!isCrypto && (!Number.isInteger(closeQty) || closeQty < 1)) {
      throw new OrderError(`Position size ${open} cannot be closed with a whole-unit market order; close it manually in TWS.`, 409);
    }
    if (closeQty <= 0) {
      throw new OrderError(`Position size ${open} is too small to close with a market order; close it manually in TWS.`, 409);
    }
    const closeAction = open > 0 ? "SELL" : "BUY";
    const contract = inst.contract;
    const closeId = await requestNextOrderIds(ib, 1);
    const closeTif = isCrypto ? "IOC" : "DAY";
    const closeOrder = {
      action: closeAction,
      orderType: "MKT",
      totalQuantity: closeQty,
      tif: closeTif,
      transmit: true,
      ...(account ? { account } : {}),
    };
    orderState.orders.set(closeId, {
      orderId: closeId, parentId: 0, symbol, action: closeAction, orderType: "MKT",
      totalQuantity: closeQty, lmtPrice: null, auxPrice: null, tif: closeTif, account,
      status: "PendingSubmit", filled: 0, remaining: closeQty, avgFillPrice: 0, updatedAt: Date.now(),
    });
    const confirmation = awaitPlacement(closeId, [closeId], ib);
    try {
      ib.placeOrder(closeId, contract, closeOrder);
    } catch (err) {
      settlePlacement(closeId, err instanceof Error ? err : new Error(String(err)));
    }
    await confirmation;
    return {
      ok: true,
      symbol,
      cancelled,
      closedQuantity: closeQty,
      closeSide: closeAction,
      closeOrderId: closeId,
    };
  });
}

// ─── HTTP API ───────────────────────────────────────────────────────
function json(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new OrderError("request body too large", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        reject(new OrderError("invalid JSON body", 400));
      }
    });
    req.on("error", (err) => reject(err));
  });
}

const ORDER_WRITE_PATHS = new Set(["/bracket-order", "/order", "/order-mode", "/cancel-orders", "/flatten"]);
const LOCAL_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/**
 * CSRF guard for order-mutating routes. The bridge speaks plain JSON to local
 * tools and sends no CORS headers, so requiring a JSON content type forces
 * cross-origin browser pages into a preflight that is never granted. Rejecting
 * non-local Origin / cross-site fetch metadata adds a second layer.
 */
function assertLocalWriteRequest(req) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  if (!ct.startsWith("application/json")) {
    throw new OrderError("Content-Type must be application/json", 415);
  }
  const origin = req.headers.origin;
  if (origin && !LOCAL_ORIGIN_RE.test(String(origin))) {
    throw new OrderError("cross-origin order request rejected", 403);
  }
  const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (site && site !== "same-origin" && site !== "none") {
    throw new OrderError("cross-site order request rejected", 403);
  }
}

const server = http.createServer((req, res) => {
  void (async () => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const path = url.pathname;

      if (path === "/status") {
        return json(res, 200, {
          connected: state.connected,
          host: HOST,
          port: state.port,
          mode: modeName(state.port),
          clientId: CLIENT_ID,
          marketDataType: DATA_TYPE,
          symbols: [...symbolTickers.keys()],
          lastError: state.lastError,
          stocksConnected: state.stocksConnected,
          stocksClientId: STOCK_CLIENT_ID,
          stocksMarketDataType: STOCK_DATA_TYPE,
          stockSymbols: [...stockSymbolTickers.keys()],
          stocksLastError: state.stocksLastError,
          stockCloseLastError: state.stockCloseLastError,
        });
      }

      if (path === "/history/deep") {
        const symbol = String(url.searchParams.get("symbol") || "").toUpperCase();
        const tf = String(url.searchParams.get("tf") || "1h");
        if (!state.connected) return json(res, 503, { error: "IB gateway not connected" });
        try {
          const r = await getDeepHistory(symbol, tf);
          return json(res, 200, {
            source: "ib",
            cached: r.cached === true,
            partial: r.partial === true,
            pages: r.pages ?? 0,
            bars: r.candles.length,
            candles: r.candles,
          });
        } catch (err) {
          return json(res, 502, { error: err?.message ?? String(err) });
        }
      }

      if (path === "/history") {
        const symbol = String(url.searchParams.get("symbol") || "").toUpperCase();
        const tf = String(url.searchParams.get("tf") || "1m");
        if (!contractFor(symbol)) return json(res, 400, { error: `IB cannot serve ${symbol}` });
        if (!state.connected) return json(res, 503, { error: "IB gateway not connected" });
        try {
          const candles = await getHistory(symbol, tf);
          subscribeMarketData(state.ib, symbol);
          return json(res, 200, { source: "ib", candles });
        } catch (err) {
          return json(res, 502, { error: err?.message ?? String(err) });
        }
      }

      if (path === "/quotes") {
        const symbols = String(url.searchParams.get("symbols") || "")
          .split(",").map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 60);
        const quotes = {};
        for (const sym of symbols) {
          if (!contractFor(sym)) continue;
          if (isFx(sym)) {
            if (state.connected) subscribeMarketData(state.ib, sym);
            else state.subscribed.add(sym);
          } else {
            state.subscribed.add(sym);
            if (state.connected) subscribeMarketData(state.ib, sym);
            else if (state.stocksConnected) subscribeStockMarketData(state.stocksIb, sym);
          }
          const q = isFx(sym) ? state.quotes.get(sym) : state.stockQuotes.get(sym);
          if (q && Number.isFinite(q.mid)) {
            let close;
            if (isFx(sym)) {
              // Spot FX: IB's tick 9 is the live price, not the prior close.
              const fxKey = `${sym}|${newYorkDateKey(q.t)}`;
              const cachedFx = fxCloseCache.get(fxKey);
              if (cachedFx && cachedFx.expiresAt > Date.now()) close = cachedFx.close;
              else void getFxPreviousClose(sym, q.t);
            } else {
              close = q.close;
              if (!Number.isFinite(close) || close <= 0) {
                const closeKey = `${sym}|${newYorkDateKey(q.t)}`;
                const cachedClose = state.stockCloseCache.get(closeKey);
                if (cachedClose && cachedClose.expiresAt > Date.now()) close = cachedClose.close;
                else void getStockPreviousClose(sym, q.t);
              }
            }
            const changePct = Number.isFinite(close) && close > 0
              ? ((q.mid - close) / close) * 100
              : undefined;
            quotes[sym] = { price: q.mid, bid: q.bid, ask: q.ask, close, changePct, delayed: isFx(sym) ? q.delayed : true, t: q.t };
          }
        }
        return json(res, 200, { connected: state.connected, quotes });
      }

      if (path === "/candles") {
        const symbols = String(url.searchParams.get("symbols") || "")
          .split(",").map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 60);
        const candles = {};
        for (const sym of symbols) {
          if (!contractFor(sym)) continue;
          if (state.connected) subscribeMarketData(state.ib, sym);
          const bar = state.liveBars.get(sym);
          if (bar) candles[sym] = bar;
        }
        return json(res, 200, { connected: state.connected, candles });
      }

      // ── IBKR order execution (paper 4002 default; live 4001 opt-in) ──
      if (req.method === "POST" && ORDER_WRITE_PATHS.has(path)) {
        try {
          assertLocalWriteRequest(req);
        } catch (err) {
          return json(res, err?.status || 403, { ok: false, error: String(err?.message ?? err) });
        }
      }

      if (path === "/orders/status" && req.method === "GET") {
        return json(res, 200, orderStatusSnapshot());
      }

      if (path === "/orders" && req.method === "GET") {
        return json(res, 200, {
          ...orderStatusSnapshot(),
          orders: listOrdersForApi(),
          positions: listPositionsForApi(),
        });
      }

      if (path === "/positions" && req.method === "GET") {
        return json(res, 200, {
          ...orderStatusSnapshot(),
          positions: listPositionsForApi(),
        });
      }

      if (path === "/bracket-order" && req.method === "POST") {
        try {
          const body = await readJsonBody(req);
          const result = await submitFxBracket(body);
          return json(res, 200, result);
        } catch (err) {
          const msg = String(err?.message ?? err);
          log(`bracket order failed: ${msg}`);
          return json(res, err?.status || 500, { ok: false, error: msg });
        }
      }

      if (path === "/order" && req.method === "POST") {
        try {
          const body = await readJsonBody(req);
          const result = await submitFxOrder(body);
          return json(res, 200, result);
        } catch (err) {
          const msg = String(err?.message ?? err);
          log(`order failed: ${msg}`);
          return json(res, err?.status || 500, { ok: false, error: msg });
        }
      }

      if (path === "/order-mode" && req.method === "POST") {
        try {
          const body = await readJsonBody(req);
          const result = await switchOrderMode(body);
          return json(res, 200, result);
        } catch (err) {
          const msg = String(err?.message ?? err);
          log(`order-mode failed: ${msg}`);
          return json(res, err?.status || 500, { ok: false, error: msg });
        }
      }

      if (path === "/cancel-orders" && req.method === "POST") {
        try {
          const body = await readJsonBody(req);
          const result = await cancelOrders(body);
          return json(res, 200, result);
        } catch (err) {
          return json(res, err?.status || 500, { ok: false, error: String(err?.message ?? err) });
        }
      }

      if (path === "/flatten" && req.method === "POST") {
        try {
          const body = await readJsonBody(req);
          const result = await flattenSymbol(body);
          return json(res, 200, result);
        } catch (err) {
          return json(res, err?.status || 500, { ok: false, error: String(err?.message ?? err) });
        }
      }

      json(res, 404, { error: "not found" });
    } catch (err) {
      json(res, 500, { error: String(err?.message ?? err) });
    }
  })();
});

server.listen(BRIDGE_PORT, "127.0.0.1", () => {
  log(`bridge on http://127.0.0.1:${BRIDGE_PORT}`);
  log(`gateway: ${HOST} · ports ${CANDIDATE_PORTS.join(", ")} · clientId ${CLIENT_ID} · dataType ${DATA_TYPE}`);
  log("waiting for TWS / IB Gateway (API must be enabled)…");
});

connect();
setInterval(connect, 15_000).unref?.();
connectOrderClient();
setInterval(connectOrderClient, 15_000).unref?.();

// Drop old terminal order records so the orders map stays small across sessions.
setInterval(() => {
  const cutoff = Date.now() - 30 * 60_000;
  for (const [id, rec] of orderState.orders) {
    if (!isWorkingOrderStatus(rec.status) && (rec.updatedAt ?? 0) < cutoff) orderState.orders.delete(id);
  }
}, 60_000).unref?.();

function shutdown() {
  try { state.ib?.disconnect(); } catch { /* ignore */ }
  try { state.stocksIb?.disconnect(); } catch { /* ignore */ }
  try { orderState.ib?.disconnect(); } catch { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref?.();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

setInterval(() => {
  if ([...state.subscribed].some((sym) => !isFx(sym))) {
    connectStockClient(state.port);
  }
}, 15_000).unref?.();

// ─── stale stock-stream watchdog ────────────────────────────────────
// IB Gateway can silently keep the API socket open after its market-data farm
// connection blips (e.g. PC sleep or Gateway restart), leaving delayed stock
// subscriptions dead while history requests still work. During the US regular
// session, reconnect the stock client when no subscribed stock has ticked for
// 3 minutes so quotes recover on their own instead of sticking at an old price.
function isUsRegularSession(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (type) => parts.find((p) => p.type === type)?.value ?? "";
  const wd = get("weekday");
  if (wd === "Sat" || wd === "Sun") return false;
  const mins = Number(get("hour")) * 60 + Number(get("minute"));
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

const STOCK_STALE_MS = 3 * 60_000;
let lastStockReconnectAt = 0;
setInterval(() => {
  if (!state.stocksConnected || !isUsRegularSession()) return;
  const symbols = [...stockSymbolTickers.keys()];
  if (!symbols.length) return;
  const now = Date.now();
  const latestTick = Math.max(0, ...symbols.map((s) => state.stockQuotes.get(s)?.t ?? 0));
  if (now - latestTick < STOCK_STALE_MS) return;
  if (now - lastStockReconnectAt < 60_000) return;
  lastStockReconnectAt = now;
  log("stock quote stream stale — reconnecting delayed stock client");
  const old = state.stocksIb;
  state.stocksIb = null;
  state.stocksConnected = false;
  state.stocksConnecting = false;
  state.stocksPort = null;
  stockTickerIds.clear();
  stockSymbolTickers.clear();
  try { old?.disconnect(); } catch { /* ignore */ }
  connectStockClient(state.port);
}, 30_000).unref?.();
