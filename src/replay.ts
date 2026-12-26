// replay.ts — manual FX bar-replay and virtual trade accounting.
//   Pure logic only: the native pane draws candles, markers and controls.
//   Virtual trades never touch IBKR — no order endpoints are called from here.
//   Scope: FX pairs with a USD leg (EURUSD=X, GBPUSD=X, USDJPY=X, AUDUSD=X,
//   USDCAD=X, NZDUSD=X, ...), 1 standard lot = 100,000 units of base currency.

import type { Candle, Timeframe } from "./types.js";

export interface ReplaySettings {
  /** standard lots per trade (0.01 = micro lot = 1,000 units) */
  lots: number;
  /** spread in pips paid on entry + exit combined (half on each fill) */
  spreadPips: number;
  /** round-turn commission in USD per standard lot */
  commissionPerLot: number;
  /** stop distance in pips from the entry fill; 0 = no stop */
  stopPips: number;
  /** target distance in pips from the entry fill; 0 = no target */
  targetPips: number;
  /** virtual account starting balance in USD */
  startBalance: number;
}

export const DEFAULT_REPLAY_SETTINGS: ReplaySettings = {
  lots: 0.1,
  spreadPips: 0.6,
  commissionPerLot: 4,
  stopPips: 20,
  targetPips: 40,
  startBalance: 10_000,
};

export type ReplaySide = "buy" | "sell";
export type ReplayReason = "manual" | "stop" | "target" | "end";

export interface ReplayTrade {
  id: number;
  side: ReplaySide;
  lots: number;
  units: number;
  /** spread (pips) and commission rate frozen at entry */
  spreadPips: number;
  commissionPerLot: number;
  entryTime: number;
  entryPrice: number;
  stop: number | null;
  target: number | null;
  exitTime: number | null;
  exitPrice: number | null;
  grossPnl: number | null;
  commission: number | null;
  pnl: number | null;
  pips: number | null;
  reason: ReplayReason | null;
}

export interface ReplayState {
  symbol: string;
  tf: Timeframe;
  /** deepest history fetch (candles from oldest to newest) */
  full: Candle[];
  /** index of the newest revealed bar (full[idx] is the current replay bar) */
  idx: number;
  /** where Reset returns to */
  startIdx: number;
  settings: ReplaySettings;
  trades: ReplayTrade[];
  position: ReplayTrade | null;
  nextId: number;
  playing: boolean;
  /** playback interval: milliseconds per bar */
  msPerBar: number;
  /** short description of the latest trade event (shown in the strip) */
  lastEvent: string | null;
}

// Counts how many panes are replaying each symbol so real IBKR order tickets can
// be blocked while a historical chart is on screen.
const activeReplays = new Map<string, number>();

export function markReplayActive(symbol: string): void {
  const s = String(symbol || "").toUpperCase();
  activeReplays.set(s, (activeReplays.get(s) ?? 0) + 1);
}

export function unmarkReplayActive(symbol: string): void {
  const s = String(symbol || "").toUpperCase();
  const n = (activeReplays.get(s) ?? 0) - 1;
  if (n > 0) activeReplays.set(s, n);
  else activeReplays.delete(s);
}

export function isReplayActive(symbol: string): boolean {
  return (activeReplays.get(String(symbol || "").toUpperCase()) ?? 0) > 0;
}

/** Replay supports spot FX pairs that have a USD leg (P&L reported in USD). */
export function replaySupported(symbol: string): boolean {
  const m = /^([A-Z]{3})([A-Z]{3})=X$/.exec(String(symbol || "").toUpperCase());
  return !!m && (m[1] === "USD" || m[2] === "USD");
}

/** JPY pairs quote in 0.01, all other majors in 0.0001. */
export function replayPipSize(symbol: string): number {
  return /^[A-Z]{3}JPY=X$/.test(String(symbol || "").toUpperCase()) ? 0.01 : 0.0001;
}

export function replayPriceDecimals(symbol: string): number {
  return replayPipSize(symbol) === 0.01 ? 3 : 5;
}

export function fmtReplayPrice(symbol: string, value: number): string {
  if (!Number.isFinite(value)) return "—";
  return value.toFixed(replayPriceDecimals(symbol));
}

export function fmtReplayUsd(value: number, signed = true): string {
  if (!Number.isFinite(value)) return "—";
  const sign = value < 0 ? "-" : signed && value > 0 ? "+" : "";
  const abs = Math.abs(value);
  const digits = abs >= 1000 ? 0 : 2;
  return `${sign}$${abs.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function fmtReplayPips(value: number, signed = true): string {
  if (!Number.isFinite(value)) return "—";
  const sign = value < 0 ? "-" : signed && value > 0 ? "+" : "";
  return `${sign}${Math.abs(value).toFixed(1)}p`;
}

export function clampReplaySettings(raw: Partial<ReplaySettings> | null | undefined): ReplaySettings {
  const r = raw ?? {};
  const num = (v: unknown, fb: number, min: number, max: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fb;
  };
  return {
    lots: Math.round(num(r.lots, DEFAULT_REPLAY_SETTINGS.lots, 0.01, 100) * 100) / 100,
    spreadPips: Math.round(num(r.spreadPips, DEFAULT_REPLAY_SETTINGS.spreadPips, 0, 50) * 100) / 100,
    commissionPerLot: Math.round(num(r.commissionPerLot, DEFAULT_REPLAY_SETTINGS.commissionPerLot, 0, 500) * 100) / 100,
    stopPips: Math.round(num(r.stopPips, DEFAULT_REPLAY_SETTINGS.stopPips, 0, 5000) * 10) / 10,
    targetPips: Math.round(num(r.targetPips, DEFAULT_REPLAY_SETTINGS.targetPips, 0, 5000) * 10) / 10,
    startBalance: num(r.startBalance, DEFAULT_REPLAY_SETTINGS.startBalance, 100, 1e9),
  };
}

export function createReplayState(
  symbol: string,
  tf: Timeframe,
  full: Candle[],
  settings: Partial<ReplaySettings>,
  startIdx: number,
): ReplayState {
  const idx = Math.max(0, Math.min(full.length - 1, Math.floor(startIdx)));
  return {
    symbol: symbol.toUpperCase(),
    tf,
    full,
    idx,
    startIdx: idx,
    settings: clampReplaySettings(settings),
    trades: [],
    position: null,
    nextId: 1,
    playing: false,
    msPerBar: 250,
    lastEvent: null,
  };
}

function pipOf(st: ReplayState): number {
  return replayPipSize(st.symbol);
}

function midPrice(st: ReplayState): number {
  const bar = st.full[st.idx];
  return bar && Number.isFinite(bar.c) ? bar.c : NaN;
}

/** Convert a price move over `units` of base currency into USD P&L. */
function tradePnlUsd(symbol: string, side: ReplaySide, units: number, entry: number, exit: number): number {
  const m = /^([A-Z]{3})([A-Z]{3})=X$/.exec(symbol);
  if (!m) return 0;
  const diff = side === "buy" ? exit - entry : entry - exit;
  const quotePnl = diff * units;
  if (m[2] === "USD") return quotePnl;                 // EURUSD, GBPUSD, AUDUSD, NZDUSD
  // USD is the base currency (USDJPY, USDCAD): quote P&L is converted at exit
  return exit > 0 ? quotePnl / exit : 0;
}

function finalizeTrade(st: ReplayState, trade: ReplayTrade, exitTime: number, exitPrice: number, reason: ReplayReason): void {
  const gross = tradePnlUsd(st.symbol, trade.side, trade.units, trade.entryPrice, exitPrice);
  const commission = trade.commissionPerLot * trade.lots;
  const pnl = gross - commission;
  const dir = trade.side === "buy" ? 1 : -1;
  trade.exitTime = exitTime;
  trade.exitPrice = exitPrice;
  trade.grossPnl = gross;
  trade.commission = commission;
  trade.pnl = pnl;
  trade.pips = ((exitPrice - trade.entryPrice) * dir) / pipOf(st);
  trade.reason = reason;
  if (st.position === trade) st.position = null;
  const tag = reason === "stop" ? "SL" : reason === "target" ? "TP" : reason === "end" ? "End" : "Closed";
  const sign = pnl >= 0 ? "+" : "-";
  st.lastEvent = `${tag} ${trade.side === "buy" ? "LONG" : "SHORT"} @ ${fmtReplayPrice(st.symbol, exitPrice)} · ${sign}$${Math.abs(pnl).toFixed(2)} · ${fmtReplayPips(trade.pips)}`;
}

/** Open a virtual market order at the current replay bar's close. */
export function openReplayTrade(st: ReplayState, side: ReplaySide): ReplayTrade | null {
  if (st.position) return null;
  const mid = midPrice(st);
  const bar = st.full[st.idx];
  if (!bar || !Number.isFinite(mid) || mid <= 0) return null;
  const s = clampReplaySettings(st.settings);
  st.settings = s;
  const p = pipOf(st);
  const half = (s.spreadPips * p) / 2;
  const entry = side === "buy" ? mid + half : mid - half;
  const stop = s.stopPips > 0 ? (side === "buy" ? entry - s.stopPips * p : entry + s.stopPips * p) : null;
  const target = s.targetPips > 0 ? (side === "buy" ? entry + s.targetPips * p : entry - s.targetPips * p) : null;
  const trade: ReplayTrade = {
    id: st.nextId++,
    side,
    lots: s.lots,
    units: Math.round(s.lots * 100_000),
    spreadPips: s.spreadPips,
    commissionPerLot: s.commissionPerLot,
    entryTime: bar.t,
    entryPrice: entry,
    stop,
    target,
    exitTime: null,
    exitPrice: null,
    grossPnl: null,
    commission: null,
    pnl: null,
    pips: null,
    reason: null,
  };
  st.trades.push(trade);
  st.position = trade;
  st.lastEvent = `Opened ${side === "buy" ? "LONG" : "SHORT"} ${trade.lots.toFixed(2)} lots @ ${fmtReplayPrice(st.symbol, entry)}`;
  return trade;
}

/** Close the open virtual position at the current replay bar's close. */
export function closeReplayTrade(st: ReplayState, reason: ReplayReason = "manual"): ReplayTrade | null {
  const pos = st.position;
  const mid = midPrice(st);
  const bar = st.full[st.idx];
  if (!pos || !bar || !Number.isFinite(mid) || mid <= 0) return null;
  const half = (pos.spreadPips * pipOf(st)) / 2;
  const exit = pos.side === "buy" ? mid - half : mid + half;
  finalizeTrade(st, pos, bar.t, exit, reason);
  return pos;
}

/**
 * Reveal the next bar and check stops/targets against it.
 * If one bar contains both the stop and the target, the stop is assumed to be
 * hit first (conservative, we cannot know the intrabar path from OHLC).
 */
export function advanceReplay(st: ReplayState): boolean {
  if (st.idx >= st.full.length - 1) return false;
  st.idx += 1;
  const bar = st.full[st.idx];
  const pos = st.position;
  if (!pos || !bar) return true;
  if (pos.side === "buy") {
    if (pos.stop != null && bar.l <= pos.stop) {
      finalizeTrade(st, pos, bar.t, Math.min(pos.stop, bar.o), "stop");
    } else if (pos.target != null && bar.h >= pos.target) {
      finalizeTrade(st, pos, bar.t, Math.max(pos.target, bar.o), "target");
    }
  } else {
    if (pos.stop != null && bar.h >= pos.stop) {
      finalizeTrade(st, pos, bar.t, Math.max(pos.stop, bar.o), "stop");
    } else if (pos.target != null && bar.l <= pos.target) {
      finalizeTrade(st, pos, bar.t, Math.min(pos.target, bar.o), "target");
    }
  }
  return true;
}

/**
 * Step backwards by `bars` revealed candles. Trades opened (or closed) in the
 * rewound region are discarded; refuses to rewind past an open trade's entry.
 */
export function rewindReplay(st: ReplayState, bars: number): boolean {
  const target = Math.max(st.startIdx, st.idx - Math.max(0, Math.floor(bars)));
  if (target >= st.idx) return true;
  const targetT = st.full[target].t;
  if (st.position && st.position.entryTime > targetT) return false;
  st.trades = st.trades.filter((t) => {
    if (t.entryTime > targetT) return false;
    if (t.exitTime != null && t.exitTime > targetT) return false;
    return true;
  });
  st.position = st.trades.find((t) => t.exitTime == null) ?? null;
  st.idx = target;
  st.lastEvent = null;
  return true;
}

/** Mark-to-market USD P&L of the open virtual trade (after its commission). */
export function openReplayPnl(st: ReplayState): number | null {
  const pos = st.position;
  const mid = midPrice(st);
  if (!pos || !Number.isFinite(mid) || mid <= 0) return null;
  const half = (pos.spreadPips * pipOf(st)) / 2;
  const exit = pos.side === "buy" ? mid - half : mid + half;
  const gross = tradePnlUsd(st.symbol, pos.side, pos.units, pos.entryPrice, exit);
  return gross - pos.commissionPerLot * pos.lots;
}

export interface ReplayStats {
  /** realized balance (start + closed P&L) */
  balance: number;
  /** balance + open trade marked to the current close */
  equity: number;
  netPnl: number;
  realized: number;
  unrealized: number;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  grossProfit: number;
  grossLoss: number;
  /** gross profit / gross loss; null = no losing trade yet */
  profitFactor: number | null;
  avgWin: number;
  avgLoss: number;
  maxDrawdown: number;
  totalPips: number;
}

export function replayStats(st: ReplayState): ReplayStats {
  const start = st.settings.startBalance;
  let realized = 0;
  let wins = 0, losses = 0;
  let grossProfit = 0, grossLoss = 0;
  let totalPips = 0;
  let trades = 0;
  let peak = start;
  let maxDrawdown = 0;
  for (const t of st.trades) {
    if (t.exitPrice == null || t.pnl == null) continue;
    trades++;
    realized += t.pnl;
    totalPips += t.pips ?? 0;
    if (t.pnl >= 0) { wins++; grossProfit += t.pnl; }
    else { losses++; grossLoss += Math.abs(t.pnl); }
    const eq = start + realized;
    if (eq > peak) peak = eq;
    maxDrawdown = Math.max(maxDrawdown, peak - eq);
  }
  const unrealized = openReplayPnl(st) ?? 0;
  const equity = start + realized + unrealized;
  if (equity > peak) peak = equity;
  maxDrawdown = Math.max(maxDrawdown, peak - equity);
  return {
    balance: start + realized,
    equity,
    netPnl: equity - start,
    realized,
    unrealized,
    trades,
    wins,
    losses,
    winRate: trades > 0 ? wins / trades : 0,
    grossProfit,
    grossLoss,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? null : 0),
    avgWin: wins > 0 ? grossProfit / wins : 0,
    avgLoss: losses > 0 ? -grossLoss / losses : 0,
    maxDrawdown,
    totalPips,
  };
}
