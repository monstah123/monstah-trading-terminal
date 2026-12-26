// ────────────────────────────────────────────────────────────────────
// iborder.ts — IBKR execution glue for the Long/Short R:R drawing tool.
//   • polls the local bridge for open orders / positions
//   • confirmation modal (paper by default, live gated)
//   • helpers the native pane uses to draw live Entry / TP / SL lines
// ────────────────────────────────────────────────────────────────────

import type { Shape } from "./drawtools.js";
import { toast } from "./alerts.js";
import { isReplayActive } from "./replay.js";

export const IB_ORDERS_EVENT = "multi-chart:ib-orders";

export interface IbOrder {
  orderId: number;
  parentId: number;
  symbol: string | null;
  action: string;
  orderType: string;
  totalQuantity: number;
  lmtPrice: number | null;
  auxPrice: number | null;
  tif: string | null;
  status: string;
  filled: number;
  remaining: number;
  avgFillPrice: number;
  lastFillPrice: number;
  whyHeld: string;
  updatedAt: number;
}

export interface IbPosition {
  symbol: string;
  account: string;
  position: number;
  avgCost: number;
  updatedAt: number;
}

export interface IbOrderStatus {
  port: number;
  paperPort: number;
  livePort: number;
  mode: string;
  connected: boolean;
  connecting: boolean;
  clientId: number;
  account: string | null;
  accounts: string[];
  readOnly: boolean;
  allowLive: boolean;
  liveLocked: boolean;
  available: boolean;
  blocked: string | null;
  minUnits: number;
  stepUnits: number;
  equity: number | null;
  availableFunds: number | null;
  cash: number | null;
  buyingPower: number | null;
  excessLiquidity: number | null;
  nextOrderId: number | null;
  cryptoExchange?: string;
  cryptoMinQty?: number;
  currency: string;
  lastError: string | null;
  lastSyncAt: number;
  lastPositionsSyncAt: number;
}

export interface IbSnapshot extends IbOrderStatus {
  orders: IbOrder[];
  positions: IbPosition[];
}

const WORKING_STATUSES = new Set(["PendingSubmit", "ApiPending", "PreSubmitted", "Submitted", "PendingCancel"]);

export function ibWorkingStatus(status: string | null | undefined): boolean {
  return WORKING_STATUSES.has(String(status || ""));
}

export interface FxParts {
  base: string;
  quote: string;
}

export type IbExecKind = "fx" | "stock" | "crypto";

export interface IbExecSymbol {
  symbol: string;
  kind: IbExecKind;
  fx: FxParts | null;
}

export function fxPairParts(symbol: string): FxParts | null {
  const m = /^([A-Z]{3})([A-Z]{3})=X$/.exec(String(symbol || "").toUpperCase());
  return m ? { base: m[1], quote: m[2] } : null;
}

const US_STOCK_SYMBOL_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
// Mirrors feed.ts isBinanceSymbol: Binance spot pairs are market-data only.
const BINANCE_SYMBOL_RE = /^[A-Z0-9]{3,}(USDT|USDC|FDUSD|TUSD|PYUSD|BTC|ETH|BNB)$/;

// IBKR crypto execution: app pair -> coin + tick on IBKR's CRYPTO/USD contract.
// Mirrors bin/ib-bridge.js CRYPTO_INSTRUMENTS (BTC tick 0.25, ETH tick 0.05).
const IB_CRYPTO_EXEC: Record<string, { coin: string; tick: number; decimals: number }> = {
  BTCUSDT: { coin: "BTC", tick: 0.25, decimals: 2 },
  ETHUSDT: { coin: "ETH", tick: 0.05, decimals: 2 },
};
const IB_CRYPTO_MIN_QTY = 0.0001;
const IB_CRYPTO_QTY_DECIMALS = 8;
const IB_CRYPTO_DEFAULT_NOTIONAL = 100; // USD reference for the pre-filled crypto quantity

export function ibCryptoInfo(symbol: string): { coin: string; tick: number; decimals: number } | null {
  return IB_CRYPTO_EXEC[String(symbol || "").trim().toUpperCase()] ?? null;
}

/**
 * Symbols the IBKR order path can execute:
 *   - USD spot FX pairs (EURUSD=X, GBPUSD=X, USDJPY=X, AUDUSD=X, USDCAD=X, NZDUSD=X)
 *   - US stock tickers (NVDA, AAPL, MSFT, …) on SMART/USD
 */
export function ibExecSymbol(symbol: string): IbExecSymbol | null {
  const s = String(symbol || "").trim().toUpperCase();
  const fx = fxPairParts(s);
  if (fx) return fx.base === "USD" || fx.quote === "USD" ? { symbol: s, kind: "fx", fx } : null;
  if (IB_CRYPTO_EXEC[s]) return { symbol: s, kind: "crypto", fx: null };
  if (US_STOCK_SYMBOL_RE.test(s) && !s.endsWith("-USD") && !BINANCE_SYMBOL_RE.test(s)) {
    return { symbol: s, kind: "stock", fx: null };
  }
  return null;
}

export const IB_EXEC_UNSUPPORTED_MSG = "IBKR execution supports USD FX pairs (EURUSD=X, GBPUSD=X, USDJPY=X, AUDUSD=X, USDCAD=X, NZDUSD=X), US stocks (NVDA, AAPL, MSFT, …) and crypto (BTCUSDT, ETHUSDT)";

export function ibPriceDecimals(symbol: string): number {
  const c = IB_CRYPTO_EXEC[String(symbol || "").toUpperCase()];
  if (c) return c.decimals;
  const parts = fxPairParts(symbol);
  if (!parts) return 2; // US stock tick: $0.01
  return parts.quote === "JPY" ? 3 : 5;
}

export function ibTickSize(symbol: string): number {
  const c = IB_CRYPTO_EXEC[String(symbol || "").toUpperCase()];
  if (c) return c.tick;
  const parts = fxPairParts(symbol);
  if (!parts) return 0.01; // US stock tick: $0.01
  return parts.quote === "JPY" ? 0.005 : 0.00005;
}

/** Quantity floor/increments: FX uses bridge min/step units; US stocks whole shares; crypto fractional units. */
function ibExecQtyRange(
  kind: IbExecKind,
  status?: Pick<IbOrderStatus, "minUnits" | "stepUnits"> | null,
): { min: number; step: number } {
  if (kind === "stock") return { min: 1, step: 1 };
  if (kind === "crypto") return { min: IB_CRYPTO_MIN_QTY, step: IB_CRYPTO_MIN_QTY };
  return { min: ibMinUnits(status), step: ibStepUnits(status) };
}

export function fmtIbPrice(symbol: string, value: number): string {
  return Number.isFinite(value) ? value.toFixed(ibPriceDecimals(symbol)) : "—";
}

export function fmtIbUnits(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString("en-US") : "—";
}

/** Format an order/position size: whole units/shares, or up to 8 decimals for crypto. */
export function fmtIbQty(symbol: string, value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (ibExecSymbol(symbol)?.kind === "crypto") {
    return Number(value).toLocaleString("en-US", { maximumFractionDigits: IB_CRYPTO_QTY_DECIMALS });
  }
  return fmtIbUnits(value);
}

// Order-size defaults match the bridge (IB_MIN_UNITS / IB_STEP_UNITS). Sizes
// under IBKR's 25,000 IDEALPRO threshold are routed by IBKR as odd lots.
const DEFAULT_ORDER_MIN_UNITS = 1000;
const DEFAULT_ORDER_STEP_UNITS = 1000;
const IB_ODD_LOT_THRESHOLD = 25000;
const IB_ODD_LOT_NOTE = "Odd lot: IBKR routes orders under 25,000 units through its odd-lot venue — usually 1–2 bps wider spread, $2 minimum commission, and fills may take longer.";

function ibMinUnits(status?: Pick<IbOrderStatus, "minUnits"> | null): number {
  const n = Number(status?.minUnits);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_ORDER_MIN_UNITS;
}

function ibStepUnits(status?: Pick<IbOrderStatus, "stepUnits"> | null): number {
  const n = Number(status?.stepUnits);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_ORDER_STEP_UNITS;
}

export function fmtIbMoney(value: number | null | undefined, currency = "USD"): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const n = value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency === "USD" ? `$${n}` : `${currency} ${n}`;
}

function roundToTick(price: number, tick: number, decimals: number): number {
  return Number((Math.round(price / tick) * tick).toFixed(decimals));
}

// ─── shared snapshot (polled every 2s) ──────────────────────────────
let snapshot: IbSnapshot = {
  port: 4002,
  paperPort: 4002,
  livePort: 4001,
  mode: "paper",
  connected: false,
  connecting: false,
  clientId: 40,
  account: null,
  accounts: [],
  readOnly: false,
  allowLive: false,
  liveLocked: false,
  available: false,
  blocked: "Checking IB order gateway…",
  minUnits: DEFAULT_ORDER_MIN_UNITS,
  stepUnits: DEFAULT_ORDER_STEP_UNITS,
  equity: null,
  availableFunds: null,
  cash: null,
  buyingPower: null,
  excessLiquidity: null,
  nextOrderId: null,
  currency: "USD",
  lastError: null,
  lastSyncAt: 0,
  lastPositionsSyncAt: 0,
  orders: [],
  positions: [],
};
let lastSnapshotKey = "";
let pollTimer: number | null = null;
let pollInFlight = false;

// ─── spoken fill announcements ──────────────────────────────────────
// Track the last fill count per IB order so every execution is announced
// exactly once. The first connected poll seeds existing fills (old orders
// from earlier sessions must not speak when the page loads).
const ibFillCounts = new Map<number, number>();
let ibFillBaselineReady = false;
let ibAnnounceScope = "";

/** Speak an execution through the browser's built-in voice (no audio files). */
function speakIbExecution(text: string): void {
  try {
    if (typeof window.speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") return;
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "en-US";
    utter.rate = 1.02;
    utter.pitch = 1;
    utter.volume = 1;
    const voices = window.speechSynthesis.getVoices();
    const voice = voices.find((v) => /^en[-_]US/i.test(v.lang)) || voices.find((v) => /^en/i.test(v.lang));
    if (voice) utter.voice = voice;
    window.speechSynthesis.speak(utter);
  } catch { /* speech synthesis unavailable — keep trading UI silent-safe */ }
}

/** Compare the latest IB orders against the previous poll and speak new fills. */
function announceIbFills(orders: IbOrder[], connected: boolean): void {
  if (!connected) {
    // Bridge dropped: seed again on reconnect so we never speak stale fills.
    ibFillCounts.clear();
    ibFillBaselineReady = false;
    return;
  }
  if (!ibFillBaselineReady) {
    for (const o of orders) if (o.filled > 0) ibFillCounts.set(o.orderId, o.filled);
    ibFillBaselineReady = true;
    return;
  }
  const phrases: string[] = [];
  for (const o of orders) {
    const prev = ibFillCounts.get(o.orderId) ?? 0;
    const filled = Number(o.filled) || 0;
    if (filled > 0 && prev <= 0) {
      const side = o.action === "BUY" ? "Buy" : "Sell";
      phrases.push(`${side} order executed${o.symbol ? `, ${o.symbol}` : ""}`);
    }
    if (filled > 0) ibFillCounts.set(o.orderId, filled);
  }
  if (phrases.length) {
    const unique = [...new Set(phrases)];
    speakIbExecution(unique.join(". ") + ".");
  }
}

export function getIbOrdersSnapshot(): IbSnapshot {
  return snapshot;
}

// ─── account pill + detail card ─────────────────────────────────────
let acctPanelEl: HTMLElement | null = null;
let acctPanelOpen = false;

function fmtIbClock(ms: number): string {
  const t = ms > 0 ? ms : Date.now();
  return new Date(t).toLocaleTimeString("en-US", { hour12: false });
}

function renderIbAccountPanel(): void {
  const p = acctPanelEl;
  if (!p) return;
  const s = snapshot;
  const isLive = s.mode === "live";
  const connected = s.connected && !!s.account;
  p.className = `ib-acct-panel ${connected ? (isLive ? "live" : "paper") : "off"}`;
  const badge = p.querySelector<HTMLElement>(".ib-acct-badge");
  if (badge) {
    badge.className = `ib-badge ib-acct-badge ${connected ? (isLive ? "live" : "paper") : "off"}`;
    badge.textContent = connected ? `${isLive ? "LIVE" : "PAPER"} ${s.port}` : "IB OFFLINE";
  }
  const name = p.querySelector<HTMLElement>(".ib-acct-name");
  if (name) name.textContent = s.account ?? "No account";
  const state = p.querySelector<HTMLElement>(".ib-acct-state");
  if (state) {
    state.className = `ib-acct-state ${connected ? "ok" : "bad"}`;
    const em = state.querySelector("em");
    if (em) em.textContent = connected ? (s.readOnly ? "Read-only API" : "Connected") : "Offline";
  }
  const heroVal = p.querySelector<HTMLElement>(".ib-acct-hero-value");
  if (heroVal) heroVal.textContent = connected ? fmtIbMoney(s.equity, s.currency) : "—";
  const heroSub = p.querySelector<HTMLElement>(".ib-acct-hero-sub");
  if (heroSub) {
    heroSub.textContent = connected
      ? `${s.currency} · updated ${fmtIbClock(s.lastSyncAt)}`
      : `${isLive ? "LIVE" : "PAPER"} gateway · port ${s.port}`;
  }
  const set = (k: string, v: string): void => {
    const el = p.querySelector<HTMLElement>(`[data-k="${k}"]`);
    if (el) el.textContent = v;
  };
  set("availableFunds", connected ? fmtIbMoney(s.availableFunds, s.currency) : "—");
  set("buyingPower", connected ? fmtIbMoney(s.buyingPower, s.currency) : "—");
  set("excessLiquidity", connected ? fmtIbMoney(s.excessLiquidity, s.currency) : "—");
  set("cash", connected ? fmtIbMoney(s.cash, s.currency) : "—");
  const note = p.querySelector<HTMLElement>(".ib-acct-note");
  if (note) {
    const warn = s.readOnly || (!connected && !!s.blocked);
    note.className = `ib-acct-note${warn ? " warn" : ""}`;
    note.textContent = !connected
      ? (s.blocked || `IB Gateway offline on port ${s.port}`)
      : s.blocked
        ? s.blocked
        : s.readOnly
          ? "Read-only API is on — IBKR rejects orders until it is unchecked in Gateway → Configure → API → Settings"
          : `${isLive ? "Live" : "Paper"} gateway · port ${s.port} · API writable · refreshes every 2s`;
  }

  // ── trading mode box: PAPER ↔ LIVE switch ──
  const modeBox = p.querySelector<HTMLElement>(".ib-mode-box");
  const modeVal = p.querySelector<HTMLElement>(".ib-mode-value");
  const modeHint = p.querySelector<HTMLElement>(".ib-mode-hint");
  const modeBtn = p.querySelector<HTMLButtonElement>(".ib-mode-btn");
  if (modeBox && modeVal && modeHint && modeBtn) {
    modeBox.dataset.mode = isLive ? "live" : "paper";
    const livePort = s.livePort ?? 4001;
    modeVal.textContent = `${isLive ? "LIVE" : "PAPER"} · port ${s.port}`;
    modeBtn.hidden = false;
    if (isLive) {
      modeBtn.disabled = false;
      modeBtn.className = "ib-mode-btn paper";
      modeBtn.textContent = "Switch back to PAPER";
      modeHint.className = "ib-mode-hint live";
      modeHint.textContent = "LIVE trading is armed — orders are sent to your real IBKR account with real money.";
    } else if (s.allowLive) {
      const working = s.orders.filter((o) => ibWorkingStatus(o.status)).length;
      modeBtn.className = "ib-mode-btn live";
      modeBtn.textContent = `Switch to LIVE trading (port ${livePort})`;
      if (working > 0) {
        modeBtn.disabled = true;
        modeHint.className = "ib-mode-hint warn";
        modeHint.textContent = `Cancel the ${working} working order${working === 1 ? "" : "s"} on paper before switching to LIVE.`;
      } else {
        modeBtn.disabled = false;
        modeHint.className = "ib-mode-hint";
        modeHint.textContent = `Live routes orders to your real IBKR account via the live gateway on port ${livePort}. Off until you switch.`;
      }
    } else {
      modeBtn.disabled = true;
      modeBtn.className = "ib-mode-btn live";
      modeBtn.textContent = "Live trading locked";
      modeHint.className = "ib-mode-hint";
      modeHint.textContent = "Restart the bridge with ALLOW_LIVE_ORDERS=true to unlock live mode (Start-MultiChart.bat does this).";
    }
  }
}

function ensureIbAccountPanel(): HTMLElement {
  if (acctPanelEl) return acctPanelEl;
  const p = document.createElement("div");
  p.id = "ibAccountPanel";
  p.className = "ib-acct-panel";
  p.setAttribute("role", "dialog");
  p.setAttribute("aria-label", "IBKR account summary");
  p.hidden = true;
  p.innerHTML = `<div class="ib-acct-head">
      <span class="ib-badge ib-acct-badge paper">PAPER</span>
      <span class="ib-acct-name">—</span>
      <span class="ib-acct-state"><i></i><em>Offline</em></span>
      <button type="button" class="ib-acct-close" aria-label="Close IBKR account summary">×</button>
    </div>
    <div class="ib-acct-hero">
      <div class="ib-acct-hero-label">Equity · Net liquidation</div>
      <div class="ib-acct-hero-value">—</div>
      <div class="ib-acct-hero-sub">—</div>
    </div>
    <div class="ib-acct-grid">
      <span>Available funds</span><b data-k="availableFunds">—</b>
      <span>Buying power</span><b data-k="buyingPower">—</b>
      <span>Excess liquidity</span><b data-k="excessLiquidity">—</b>
      <span>Total cash value</span><b data-k="cash">—</b>
    </div>
    <div class="ib-acct-note">—</div>
    <div class="ib-mode-box" data-mode="paper">
      <div class="ib-mode-row">
        <span class="ib-mode-label">Trading mode</span>
        <b class="ib-mode-value">PAPER · port 4002</b>
      </div>
      <div class="ib-mode-hint">—</div>
      <button type="button" class="ib-mode-btn live">Switch to LIVE trading</button>
    </div>`;
  document.body.append(p);
  acctPanelEl = p;
  p.querySelector<HTMLElement>(".ib-acct-close")?.addEventListener("click", () => setIbAccountPanelOpen(false));
  p.querySelector<HTMLButtonElement>(".ib-mode-btn")?.addEventListener("click", () => {
    if (snapshot.mode === "live") openIbModeSwitchModal("paper");
    else openIbModeSwitchModal("live");
  });
  return p;
}

function setIbAccountPanelOpen(open: boolean): void {
  if (open) ensureIbAccountPanel();
  acctPanelOpen = open;
  if (acctPanelEl) {
    acctPanelEl.hidden = !open;
    if (open) renderIbAccountPanel();
  }
  const btn = document.getElementById("ibAccountBtn");
  if (btn) {
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    btn.classList.toggle("open", open);
  }
}

/** Topbar account block: mode + account + full equity & available funds. */
function updateIbAccountChip(): void {
  const btn = document.getElementById("ibAccountBtn") as HTMLButtonElement | null;
  const s = snapshot;
  const isLive = s.mode === "live";
  const connected = s.connected && !!s.account;
  if (btn) {
    const cls = `ib-account ${connected ? (isLive ? "live" : "paper") : "off"}${acctPanelOpen ? " open" : ""}`;
    if (btn.className !== cls) btn.className = cls;
    const modeEl = btn.querySelector<HTMLElement>(".ib-account-mode");
    const idEl = btn.querySelector<HTMLElement>(".ib-account-id");
    const eqEl = btn.querySelector<HTMLElement>(".ib-account-eq");
    const avEl = btn.querySelector<HTMLElement>(".ib-account-av");
    const modeTxt = isLive ? "LIVE" : "PAPER";
    const idTxt = connected ? s.account! : "offline";
    const eqTxt = connected ? fmtIbMoney(s.equity, s.currency) : "—";
    const avTxt = connected ? fmtIbMoney(s.availableFunds, s.currency) : "—";
    if (modeEl && modeEl.textContent !== modeTxt) modeEl.textContent = modeTxt;
    if (idEl && idEl.textContent !== idTxt) idEl.textContent = idTxt;
    if (eqEl && eqEl.textContent !== eqTxt) eqEl.textContent = eqTxt;
    if (avEl && avEl.textContent !== avTxt) avEl.textContent = avTxt;
    btn.setAttribute(
      "aria-label",
      `IBKR ${modeTxt.toLowerCase()} account ${idTxt}: equity ${eqTxt}, available funds ${avTxt} — open account summary`,
    );
    const title = connected
      ? `IBKR ${modeTxt} · port ${s.port}${s.readOnly ? " · READ-ONLY API (orders rejected)" : ""}\n`
        + `Account ${s.account}\nEquity ${eqTxt} · Available funds ${avTxt}\n`
        + `Buying power ${fmtIbMoney(s.buyingPower, s.currency)}\nClick for the full account summary`
      : (s.blocked || `IBKR order gateway offline (port ${s.port})`);
    if (btn.title !== title) btn.title = title;
  }
  if (acctPanelOpen) renderIbAccountPanel();
}

async function fetchIbJson<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { cache: "no-store", ...init });
  let data: unknown = null;
  try { data = await r.json(); } catch { /* ignore */ }
  if (!r.ok) {
    const msg = (data && typeof data === "object" && "error" in data)
      ? String((data as { error?: unknown }).error ?? "")
      : "";
    throw new Error(msg || `IB bridge HTTP ${r.status}`);
  }
  return data as T;
}

async function pollIbOrders(): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const data = await fetchIbJson<IbSnapshot>("/api/ib/orders");
    const next: IbSnapshot = {
      ...snapshot,
      ...data,
      orders: Array.isArray(data.orders) ? data.orders : [],
      positions: Array.isArray(data.positions) ? data.positions : [],
    };
    // Mode / port / account change = different gateway: re-seed so paper fills
    // can never be spoken as live fills (or vice versa).
    const scope = `${next.mode}|${next.port}|${next.account ?? ""}`;
    if (scope !== ibAnnounceScope) {
      ibAnnounceScope = scope;
      ibFillCounts.clear();
      ibFillBaselineReady = false;
    }
    announceIbFills(next.orders, next.connected === true);
    const key = JSON.stringify({
      mode: next.mode, port: next.port, account: next.account, connected: next.connected,
      readOnly: next.readOnly, blocked: next.blocked, blockedOrders: next.orders, positions: next.positions,
    });
    snapshot = next;
    updateIbAccountChip();
    if (key !== lastSnapshotKey) {
      lastSnapshotKey = key;
      window.dispatchEvent(new CustomEvent(IB_ORDERS_EVENT, { detail: snapshot }));
    }
  } catch {
    if (snapshot.connected) {
      snapshot = { ...snapshot, connected: false };
      lastSnapshotKey = "";
      window.dispatchEvent(new CustomEvent(IB_ORDERS_EVENT, { detail: snapshot }));
    }
    updateIbAccountChip();
  } finally {
    pollInFlight = false;
  }
}

// ─── IBKR order help popover (top-right ? button) ───────────────────
let ibHelpPanelEl: HTMLElement | null = null;

const onIbHelpPointerDown = (e: PointerEvent): void => {
  if (!ibHelpPanelEl) return;
  const t = e.target as Node | null;
  const btn = document.getElementById("ibHelpBtn");
  if (t && (ibHelpPanelEl.contains(t) || btn?.contains(t))) return;
  closeIbHelpPanel();
};

const onIbHelpKeyDown = (e: KeyboardEvent): void => {
  if (e.key !== "Escape" || !ibHelpPanelEl) return;
  e.stopPropagation();
  closeIbHelpPanel();
};

function closeIbHelpPanel(): void {
  document.removeEventListener("pointerdown", onIbHelpPointerDown, true);
  document.removeEventListener("keydown", onIbHelpKeyDown, true);
  ibHelpPanelEl?.remove();
  ibHelpPanelEl = null;
  const btn = document.getElementById("ibHelpBtn");
  if (btn) {
    btn.classList.remove("open");
    btn.setAttribute("aria-expanded", "false");
  }
}

function placeIbHelpPanel(panel: HTMLElement, btn: HTMLElement): void {
  const r = btn.getBoundingClientRect();
  const bar = document.querySelector<HTMLElement>("header.topbar")?.getBoundingClientRect();
  const margin = 8;
  panel.style.left = "0px";
  panel.style.top = `${Math.round(Math.max(r.bottom, bar?.bottom ?? 0) + 4)}px`;
  panel.style.right = "auto";
  document.body.append(panel);
  const pr = panel.getBoundingClientRect();
  let left = Math.min(r.right - pr.width, window.innerWidth - margin - pr.width);
  left = Math.max(margin, left);
  panel.style.left = `${Math.round(left)}px`;
  const placed = panel.getBoundingClientRect();
  if (placed.bottom > window.innerHeight - margin) {
    const top = Math.max(margin, window.innerHeight - margin - placed.height);
    panel.style.top = `${Math.round(top)}px`;
  }
}

function toggleIbHelpPanel(): void {
  if (ibHelpPanelEl) { closeIbHelpPanel(); return; }
  const btn = document.getElementById("ibHelpBtn");
  if (!btn) return;

  const panel = document.createElement("div");
  panel.id = "ibHelpPanel";
  panel.className = "ind-panel ib-help-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "IBKR order help");
  panel.innerHTML = `<div class="ind-panel-head">
      <span>IBKR Order Help</span>
      <button type="button" class="ind-panel-close" aria-label="Close IBKR order help">×</button>
    </div>
    <div class="ind-panel-body ib-help-body">
      <section class="ib-help-sec">
        <div class="ib-help-sec-head"><span class="ib-help-tag buy">BUY</span><b>Long · profit when price rises</b></div>
        <p>A long setup has take-profit above entry and stop-loss below. Executing BUY sends a bracket: Buy entry, Sell take-profit, Sell stop-loss.</p>
      </section>
      <section class="ib-help-sec">
        <div class="ib-help-sec-head"><span class="ib-help-tag sell">SELL</span><b>Short · profit when price falls</b></div>
        <p>A short setup has take-profit below entry and stop-loss above. Executing SELL sends a bracket: Sell entry, Buy take-profit, Buy stop-loss.</p>
      </section>
      <section class="ib-help-sec">
        <div class="ib-help-sec-head"><span class="ib-help-tag cancel">CANCEL ORDERS</span><b>Cancel working orders</b></div>
        <p>Cancels the working entry, TP and SL orders for this symbol only. Any open position stays open — just without TP/SL protection.</p>
      </section>
      <section class="ib-help-sec">
        <div class="ib-help-sec-head"><span class="ib-help-tag flatten">FLATTEN</span><b>Cancel orders + close position</b></div>
        <p>Cancels all working orders for this symbol, then closes the entire open position immediately with a market order. P&amp;L is realized and the close cannot be undone.</p>
      </section>
      <section class="ib-help-sec">
        <div class="ib-help-sec-head"><span class="ib-help-tag live">LIVE TRADING</span><b>Real account · off by default</b></div>
        <p>Orders start on the PAPER account. Open the topbar account card and click <b>Switch to LIVE trading</b> to route orders to your real IBKR account through the live gateway (port 4001).</p>
        <ul class="ib-help-list">
          <li><b>Armed per switch</b> — the bridge must run with ALLOW_LIVE_ORDERS=true (Start-MultiChart.bat does this); switching back to PAPER is one click.</li>
          <li><b>Type LIVE</b> — required to arm live trading and again for every live order.</li>
          <li><b>Fail-closed checks</b> — paper DU… accounts are refused on the live gateway, and multiple accounts need IB_ACCOUNT set.</li>
          <li><b>Working orders first</b> — cancel working orders before switching gateways.</li>
        </ul>
        <p class="ib-help-note">Open LIVE positions stay at IBKR when switching back to PAPER — switch to LIVE again to manage or flatten them. Cancel/Flatten in LIVE mode acts on real money.</p>
      </section>
      <section class="ib-help-sec">
        <div class="ib-help-sec-head"><span class="ib-help-tag crypto">CRYPTO</span><b>IBKR Crypto (BTCUSDT / ETHUSDT)</b></div>
        <p>Crypto orders are standalone Limit/Market only — no attached TP/SL brackets. Trades route through IBKR's crypto venue (ZEROHASH by default). Chart data is Binance live; fills happen on IBKR's crypto venue.</p>
        <ul class="ib-help-list">
          <li><b>Order types</b> — LMT (Limit) and MKT (Market) only; bracket SL/TP not supported.</li>
          <li><b>Crypto MKT BUY</b> — sized in USD dollars via <b>cashQty</b>; app sends <code>quantity: 0</code> and <code>cashQty: units × refPrice</code>.</li>
          <li><b>Crypto MKT SELL</b> — uses <b>totalQuantity</b>; long-only enforcement (no short selling).</li>
          <li><b>Crypto LMT</b> — TIF "Minutes" (rests ≤5 min, then auto-cancels); IOC also valid.</li>
          <li><b>Fractional sizing</b> — up to 8 decimal places; min 0.0001 BTC / 0.00001 ETH.</li>
          <li><b>Fees</b> — 0.12–0.18% (min $1.75, cap 1%); shown in order ticket calc hint.</li>
          <li><b>Long-only</b> — SELL > held position blocked both in app and at the bridge.</li>
          <li><b>Venue</b> — default ZEROHASH; env <code>IB_CRYPTO_EXCHANGE</code> can be set to ZEROHASHE or PAXOS.</li>
          <li><b>Explicit approval</b> — type <b>LIVE</b> to arm each order; required for real-money submission.</li>
        </ul>
        <p class="ib-help-note">Paper trading (4002) blocks all crypto with error 201 "Trading permissions for this product are not yet finalized". Live gateway 4001 required for crypto end-to-end.</p>
      </section>
      <section class="ib-help-sec">
        <div class="ib-help-sec-head"><span class="ib-help-tag backtest">BACKTEST</span><b>Replay / Backtesting Instruments</b></div>
        <p>Historical bar replay for price-action analysis — no indicators. Uses Binance chart data.</p>
        <ul class="ib-help-list">
          <li><b>FX Pairs</b> — EURUSD=X, GBPUSD=X, USDJPY=X, AUDUSD=X, USDCAD=X, NZDUSD=X; pattern <code>=X</code> suffix required.</li>
          <li><b>US Stocks</b> — NVDA, AAPL, MSFT, etc.; 15-min delayed quotes; real‑time execution on IBKR live gateway.</li>
          <li><b>Crypto</b> — BTCUSDT, ETHUSDT; paper trading blocks all crypto (error 201); live gateway 4001 + explicit <b>LIVE</b> approval required for real‑money backtest.</li>
        </ul>
        <p class="ib-help-note">Replay: manual price‑action only, no indicators. Speed presets, countdown, and 1M guard available in the replay control bar.</p>
      </section>
      <section class="ib-help-sec">
        <div class="ib-help-sec-head"><span class="ib-help-tag candle">CANDLE COLOR</span><b>Candle Color Themes</b></div>
        <p>Candle (bar) colors are determined by the active theme:</p>
        <ul class="ib-help-list">
          <li><b>Midnight (default)</b> — green candles (#26a69a) on dark navy background; down candles #ef5350.</li>
          <li><b>Black (OLED)</b> — identical candle colors to Midnight, on pure black panel for OLED savings.</li>
          <li><b>Daylight</b> — green candles (#0f8a6a) on white background; down candles #d93a3a.</li>
          <li><b>Matrix mode</b> — opt‑in per symbol via the <b>M</b> button; neon‑green candles (#00ff66/#00b34a) on dark panel.</li>
          <li>Candle colors are defined in the <b>up</b> and <b>down</b> palette entries (CSS/Canvas colors).</li>
          <li>Theme can be switched from the palette button in the topbar tools row (after Import) or via <code>setTheme()</code> programmatically.</li>
          <li><b>Custom colors</b> — click the <b>CC</b> button in a pane header to pick custom up/down candle colors for that symbol. The choice is saved in this browser per symbol and overrides the active theme (Midnight / Black / Daylight / Matrix) for candle bodies &amp; wicks only; the <b>Reset to theme</b> button and the <b>CC</b> button turn amber while active.</li>
        </ul>
        <p class="ib-help-note">Candle colors do not affect IBKR order execution or replay data — they are visual only.</p>
      </section>
      <section class="ib-help-sec ib-help-sec-order">
        <div class="ib-help-sec-head"><span class="ib-help-tag order">LIMIT / STOP</span><b>Buy &amp; Sell Limit / Stop orders</b></div>
        <p>Standalone orders with <b>no</b> attached take-profit or stop-loss. In a USD FX pane or a US stock pane click the amber <b>Trade</b> button, pick side (BUY / SELL) and type (Limit / Stop), set price and size, then place.</p>
        <ul class="ib-help-list">
          <li><b>Buy Limit</b> — below market; buys a pullback at your price or better.</li>
          <li><b>Sell Limit</b> — above market; sells a rally at your price or better.</li>
          <li><b>Buy Stop</b> — above market; buys a breakout as price rises through the stop.</li>
          <li><b>Sell Stop</b> — below market; sells a breakdown as price falls through the stop.</li>
          <li><b>Order size</b> — FX: default minimum 1,000 units (bridge <code>IB_MIN_UNITS</code> / <code>IB_STEP_UNITS</code>); orders under 25,000 are routed by IBKR as odd lots (slightly wider spread, $2 minimum commission). US stocks: whole shares, minimum 1 share.</li>
          <li><b>US stocks</b> — NVDA, AAPL, MSFT, … on SMART/USD. Stock quotes in the app are 15-min delayed; IBKR still executes in real time — read the live move on TradingView first.</li>
        </ul>
        <p class="ib-help-note">Prices round to the valid tick (IDEALPRO FX tick or $0.01 for stocks) · GTC until filled or cancelled · a warning shows if the price is marketable and may fill immediately.</p>
      </section>
      <div class="ib-help-foot">Chart lines: Entry amber · TP green · SL red. New fills speak “Buy/Sell order executed”.</div>
    </div>`;
  panel.addEventListener("click", (e) => e.stopPropagation());
  panel.querySelector<HTMLElement>(".ind-panel-close")?.addEventListener("click", closeIbHelpPanel);
  ibHelpPanelEl = panel;
  btn.classList.add("open");
  btn.setAttribute("aria-expanded", "true");
  placeIbHelpPanel(panel, btn);
  document.addEventListener("pointerdown", onIbHelpPointerDown, true);
  document.addEventListener("keydown", onIbHelpKeyDown, true);
}

function initIbHelpButton(): void {
  if (document.getElementById("ibHelpBtn")) return;
  const host = document.querySelector<HTMLElement>("header.topbar .tools-group")
    ?? document.querySelector<HTMLElement>("header.topbar");
  if (!host) return;
  const btn = document.createElement("button");
  btn.id = "ibHelpBtn";
  btn.type = "button";
  btn.className = "btn ib-help-btn";
  btn.textContent = "?";
  btn.title = "IBKR order help — Buy/Sell brackets, Limit & Stop orders, Cancel orders, Flatten";
  btn.setAttribute("aria-label", "IBKR order help");
  btn.setAttribute("aria-haspopup", "dialog");
  btn.setAttribute("aria-expanded", "false");
  btn.setAttribute("aria-controls", "ibHelpPanel");
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleIbHelpPanel();
  });
  host.append(btn);
}

export function initIbOrders(): void {
  if (pollTimer !== null) return;
  initIbHelpButton();
  document.getElementById("ibAccountBtn")?.addEventListener("click", () => {
    setIbAccountPanelOpen(!acctPanelOpen);
  });
  document.addEventListener("pointerdown", (e) => {
    if (!acctPanelOpen) return;
    const t = e.target as Node | null;
    if (t && (acctPanelEl?.contains(t) || document.getElementById("ibAccountBtn")?.contains(t))) return;
    setIbAccountPanelOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && acctPanelOpen) {
      e.stopPropagation();
      setIbAccountPanelOpen(false);
    }
  }, true);
  updateIbAccountChip();
  void pollIbOrders();
  pollTimer = window.setInterval(() => { void pollIbOrders(); }, 2000);
}

export async function refreshIbOrders(): Promise<void> {
  await pollIbOrders();
}

export async function cancelIbOrders(params: { symbol?: string; orderId?: number }): Promise<{ ok: boolean; cancelled: number[] }> {
  const res = await fetchIbJson<{ ok: boolean; cancelled: number[] }>("/api/ib/cancel-orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  void refreshIbOrders();
  return res;
}

export async function flattenIbSymbol(symbol: string): Promise<{ ok: boolean; closedQuantity: number; closeOrderId: number | null; note?: string }> {
  const res = await fetchIbJson<{ ok: boolean; closedQuantity: number; closeOrderId: number | null; note?: string }>("/api/ib/flatten", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ symbol: symbol.toUpperCase() }),
  });
  void refreshIbOrders();
  return res;
}

// ─── PAPER ↔ LIVE order gateway switch modal ────────────────────────
/** Confirm switching the order gateway between PAPER and LIVE. */
export function openIbModeSwitchModal(target: "live" | "paper"): void {
  const s = snapshot;
  const livePort = s.livePort ?? 4001;
  const paperPort = s.paperPort ?? 4002;
  const isLive = target === "live";

  const backdrop = document.createElement("div");
  backdrop.className = "ib-modal-backdrop";
  backdrop.addEventListener("pointerdown", (e) => e.stopPropagation());

  const modal = document.createElement("div");
  modal.className = "ib-modal ib-mode-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", isLive ? "Switch to LIVE trading" : "Switch back to PAPER trading");

  const head = document.createElement("div");
  head.className = "ib-modal-head";
  const title = document.createElement("span");
  title.className = "ib-modal-title";
  title.textContent = isLive ? "Switch to LIVE trading?" : "Switch back to PAPER trading?";
  const badge = document.createElement("span");
  badge.className = `ib-badge ${isLive ? "live" : "paper"}`;
  badge.textContent = isLive ? `LIVE ${livePort}` : `PAPER ${paperPort}`;
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "ib-modal-close";
  closeBtn.setAttribute("aria-label", "Close trading mode dialog");
  closeBtn.textContent = "×";
  head.append(title, badge, closeBtn);

  const body = document.createElement("div");
  body.className = "ib-modal-body";

  const box = document.createElement("div");
  box.className = `ib-mode-warning ${isLive ? "live" : "paper"}`;
  const boxTitle = document.createElement("b");
  boxTitle.textContent = isLive ? "⚠ REAL MONEY — live account" : "Paper trading — no real money";
  const boxText = document.createElement("span");
  boxText.textContent = isLive
    ? "Orders placed after switching go to your real IBKR account and can lose real funds."
    : "Orders will be routed back to the simulated paper account.";
  box.append(boxTitle, boxText);

  const list = document.createElement("ul");
  list.className = "ib-mode-list";
  const bullets = isLive
    ? [
        `Order gateway moves from PAPER port ${paperPort} to LIVE port ${livePort}.`,
        `Requires IB Gateway / TWS logged into your live account with the API enabled on port ${livePort}.`,
        "Fail-closed account check: paper DU… accounts are refused on the live gateway.",
        "Paper orders, fills and positions stay on the paper account — nothing moves across.",
        "Working orders must be cancelled first; every live order still asks you to type LIVE.",
      ]
    : [
        `Order gateway moves from LIVE port ${livePort} back to PAPER port ${paperPort}.`,
        "New orders go to the paper account (DU…) — no real money.",
        "Open LIVE positions stay open at IBKR and are not closed by switching; cancel working live orders first.",
        "Switch to LIVE again any time to manage or flatten them.",
      ];
  for (const line of bullets) {
    const li = document.createElement("li");
    li.textContent = line;
    list.append(li);
  }

  const errorBox = document.createElement("div");
  errorBox.className = "ib-error";
  errorBox.hidden = true;
  const showError = (msg: string | null): void => {
    errorBox.hidden = !msg;
    errorBox.textContent = msg ?? "";
  };

  // typed confirmation (live only)
  const confirmField = document.createElement("div");
  confirmField.className = "ib-field ib-live-confirm";
  confirmField.hidden = !isLive;
  const confirmLabel = document.createElement("label");
  confirmLabel.className = "ib-field-label";
  confirmLabel.htmlFor = "ib-mode-confirm-input";
  confirmLabel.textContent = "Type LIVE to arm live trading";
  const confirmInput = document.createElement("input");
  confirmInput.id = "ib-mode-confirm-input";
  confirmInput.className = "ib-input";
  confirmInput.type = "text";
  confirmInput.autocomplete = "off";
  confirmInput.placeholder = "LIVE";
  confirmField.append(confirmLabel, confirmInput);

  body.append(box, list, confirmField, errorBox);

  const foot = document.createElement("div");
  foot.className = "ib-modal-foot";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "ib-btn";
  cancelBtn.textContent = "Cancel";
  const goBtn = document.createElement("button");
  goBtn.type = "button";
  goBtn.className = `ib-btn ib-btn-primary${isLive ? " ib-btn-live" : ""}`;
  goBtn.textContent = isLive ? `Switch to LIVE · port ${livePort}` : `Switch to PAPER · port ${paperPort}`;
  foot.append(cancelBtn, goBtn);

  modal.append(head, body, foot);
  backdrop.append(modal);
  document.body.append(backdrop);

  let closed = false;
  let switching = false;
  const refreshGoState = (): void => {
    goBtn.disabled = switching || (isLive && confirmInput.value.trim().toUpperCase() !== "LIVE");
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    close();
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKeyDown, true);
    backdrop.remove();
  };
  document.addEventListener("keydown", onKeyDown, true);
  closeBtn.addEventListener("click", close);
  cancelBtn.addEventListener("click", close);
  backdrop.addEventListener("pointerdown", (e) => { if (e.target === backdrop) close(); });
  confirmInput.addEventListener("input", refreshGoState);

  goBtn.addEventListener("click", () => {
    if (switching || goBtn.disabled) return;
    switching = true;
    showError(null);
    goBtn.textContent = isLive ? "Switching to LIVE…" : "Switching to PAPER…";
    refreshGoState();
    void (async () => {
      try {
        const res = await fetchIbJson<IbOrderStatus & { ok?: boolean }>("/api/ib/order-mode", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: target }),
        });
        switching = false;
        close();
        toast(
          isLive
            ? `🔴 LIVE order gateway selected (port ${res.port}) — waiting for the live IB Gateway login…`
            : `🟡 PAPER order gateway selected (port ${res.port}) — reconnecting…`,
          isLive ? "alert" : "info",
          7000,
        );
        await refreshIbOrders();
      } catch (err) {
        switching = false;
        goBtn.textContent = isLive ? `Switch to LIVE · port ${livePort}` : `Switch to PAPER · port ${paperPort}`;
        refreshGoState();
        const message = err instanceof Error ? err.message : String(err);
        showError(message);
        toast(`Could not switch order gateway: ${message}`, "alert", 8000);
      }
    })();
  });

  refreshGoState();
  if (isLive) confirmInput.focus();
  else goBtn.focus();
}

// ─── confirmation modal ─────────────────────────────────────────────
export interface IbOrderModalOptions {
  symbol: string;
  shape: Shape;
  onPlaced?: () => void;
}

/** Options for a standalone Limit or Stop order (no attached TP/SL). */
export interface IbStandaloneOrderOptions {
  symbol: string;
  action: "BUY" | "SELL";
  orderType: "LMT" | "STP";
  price: number;      // prefilled from pane last price, or user-specified
  quantity?: number;  // manual override; defaults to the bridge's minimum order size
}

interface BracketResult {
  ok: boolean;
  mode: string;
  port: number;
  account: string | null;
  symbol: string;
  action: string;
  orderType: string;
  quantity: number;
  entryPrice: number;
  takeProfitPrice: number;
  stopLossPrice: number;
  tick: number;
  rr: number | null;
  bracket: { parentId: number; takeProfitId: number; stopLossId: number };
}

export function openIbOrderModal(opts: IbOrderModalOptions): void {
  const symbol = opts.symbol.toUpperCase();
  if (isReplayActive(symbol)) {
    toast("Bar replay is on for this symbol — exit Replay before placing a real IBKR order.", "alert", 6500);
    return;
  }
  const exec = ibExecSymbol(symbol);
  const isStock = exec?.kind === "stock";
  const parts = exec?.fx ?? null;
  const pts = opts.shape.pts;
  if (!exec) {
    toast(IB_EXEC_UNSUPPORTED_MSG, "alert", 6500);
    return;
  }
  if (exec.kind === "crypto") {
    toast("IBKR crypto supports standalone Limit/Market orders only - no attached TP/SL brackets. Use the Trade button for BTCUSDT / ETHUSDT.", "alert", 7000);
    return;
  }
  if (opts.shape.kind !== "position" || !pts || pts.length < 3) {
    toast("IBKR execution needs a Long/Short R:R drawing", "alert", 6000);
    return;
  }

  const rawEntry = Number(pts[0].p);
  const rawStop = Number(pts[1].p);
  const rawTarget = Number(pts[2].p);
  if (![rawEntry, rawStop, rawTarget].every((v) => Number.isFinite(v) && v > 0)) {
    toast("This drawing has invalid price anchors — redraw it and try again", "alert", 6000);
    return;
  }
  // Direction is inferred exactly like the drawing renderer does.
  const action: "BUY" | "SELL" = rawTarget > rawEntry || (rawTarget === rawEntry && rawStop < rawEntry) ? "BUY" : "SELL";
  const sideValid = action === "BUY"
    ? rawTarget > rawEntry && rawStop < rawEntry
    : rawTarget < rawEntry && rawStop > rawEntry;
  if (!sideValid) {
    toast("Invalid R:R drawing — take profit must be beyond entry and stop loss on the other side", "alert", 7000);
    return;
  }

  const tick = ibTickSize(symbol);
  const decimals = ibPriceDecimals(symbol);
  const entry = roundToTick(rawEntry, tick, decimals);
  const target = roundToTick(rawTarget, tick, decimals);
  const stop = roundToTick(rawStop, tick, decimals);
  const roundedValid = action === "BUY"
    ? target > entry && stop < entry
    : target < entry && stop > entry;
  const riskDistance = Math.abs(entry - stop);
  const rewardDistance = Math.abs(target - entry);
  const rr = riskDistance > 0 ? rewardDistance / riskDistance : 0;

  // Risk per 1 share/USD-base unit expressed in USD (account currency).
  const riskPerUnitUsd = (): number => {
    if (isStock) return riskDistance; // 1 share: a $1 move risks $1 (USD-quoted)
    if (parts?.quote === "USD") return riskDistance;
    if (parts?.base === "USD") return entry > 0 ? riskDistance / entry : NaN;
    return riskDistance; // cross pair without a USD leg — distance treated as USD
  };
  const unitOne = isStock ? "share" : "unit";
  const unitMany = isStock ? "shares" : "units";
  const tickLabel = isStock ? "US stock tick" : "IDEALPRO tick";

  // ── DOM ──
  const backdrop = document.createElement("div");
  backdrop.className = "ib-modal-backdrop";
  backdrop.addEventListener("pointerdown", (e) => e.stopPropagation());

  const modal = document.createElement("div");
  modal.className = "ib-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", "Execute on IBKR");

  const head = document.createElement("div");
  head.className = "ib-modal-head";
  const title = document.createElement("span");
  title.className = "ib-modal-title";
  title.textContent = "Execute on IBKR";
  const badge = document.createElement("span");
  badge.className = "ib-badge paper";
  badge.textContent = "PAPER 4002";
  const acctEl = document.createElement("span");
  acctEl.className = "ib-modal-account";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "ib-modal-close";
  closeBtn.setAttribute("aria-label", "Close IBKR order dialog");
  closeBtn.textContent = "×";
  head.append(title, badge, acctEl, closeBtn);

  const body = document.createElement("div");
  body.className = "ib-modal-body";

  // summary grid
  const summary = document.createElement("div");
  summary.className = "ib-summary";
  const addRow = (label: string, value: string, cls = ""): HTMLElement => {
    const l = document.createElement("span");
    l.className = "ib-summary-label";
    l.textContent = label;
    const v = document.createElement("span");
    v.className = `ib-summary-value ${cls}`.trim();
    v.textContent = value;
    summary.append(l, v);
    return v;
  };
  const notePrice = (adj: number, raw: number): string => {
    const a = fmtIbPrice(symbol, adj);
    const r = fmtIbPrice(symbol, raw);
    return adj === raw ? a : `${a}  (drawing ${r})`;
  };
  addRow(isStock ? "Symbol" : "Pair", symbol);
  addRow("Side", action, action === "BUY" ? "buy" : "sell");
  addRow("Entry", notePrice(entry, rawEntry));
  addRow("Take profit", notePrice(target, rawTarget));
  addRow("Stop loss", notePrice(stop, rawStop));
  addRow("Reward : risk", rr > 0 ? `1 : ${rr.toFixed(2)}` : "—");
  addRow(tickLabel, isStock ? `$${tick.toFixed(2)}` : String(tick), "dim");
  const equityRow = addRow("Account equity", "—", "dim");
  const availRow = addRow("Available funds", "—", "dim");
  const bpRow = addRow("Buying power", "—", "dim");

  const roundedNote = document.createElement("div");
  roundedNote.className = "ib-hint";
  roundedNote.textContent = isStock
    ? `Prices rounded to the ${tickLabel} ($${tick.toFixed(2)}).`
    : `Prices rounded to the valid IDEALPRO tick (${tick}).`;

  const delayedNote = document.createElement("div");
  delayedNote.className = "ib-hint ib-delay-note";
  delayedNote.textContent = "US stock data is 15-min delayed — check the live price on TradingView before choosing your price. IBKR still executes orders in real time.";
  delayedNote.hidden = !isStock;

  const preflight = document.createElement("div");
  preflight.className = "ib-preflight";
  preflight.textContent = "Checking IB order gateway…";

  // entry type toggle
  const entryField = document.createElement("div");
  entryField.className = "ib-field";
  const entryLabel = document.createElement("div");
  entryLabel.className = "ib-field-label";
  entryLabel.textContent = "Entry order";
  const seg = document.createElement("div");
  seg.className = "ib-seg";
  const makeRadio = (value: "LMT" | "MKT", text: string, checked: boolean): { label: HTMLLabelElement; input: HTMLInputElement } => {
    const label = document.createElement("label");
    label.className = "ib-seg-item";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "ib-entry-type";
    input.value = value;
    input.checked = checked;
    const span = document.createElement("span");
    span.textContent = text;
    label.append(input, span);
    return { label, input };
  };
  const limitOpt = makeRadio("LMT", `Limit @ ${fmtIbPrice(symbol, entry)}`, true);
  const marketOpt = makeRadio("MKT", "Market entry", false);
  seg.append(limitOpt.label, marketOpt.label);
  entryField.append(entryLabel, seg);

  // risk + quantity
  const grid = document.createElement("div");
  grid.className = "ib-grid";

  const riskField = document.createElement("div");
  riskField.className = "ib-field";
  const riskLabel = document.createElement("label");
  riskLabel.className = "ib-field-label";
  riskLabel.htmlFor = "ib-risk-input";
  riskLabel.textContent = "Account risk";
  const riskRow = document.createElement("div");
  riskRow.className = "ib-risk-row";
  const riskInput = document.createElement("input");
  riskInput.id = "ib-risk-input";
  riskInput.className = "ib-input";
  riskInput.type = "number";
  riskInput.min = "0";
  riskInput.step = "any";
  riskInput.value = "100";
  const riskUnit = document.createElement("select");
  riskUnit.id = "ib-risk-unit";
  riskUnit.className = "ib-input ib-select";
  const usdOpt = new Option("$ USD", "usd");
  const pctOpt = new Option("% equity", "pct");
  riskUnit.append(usdOpt, pctOpt);
  riskRow.append(riskInput, riskUnit);
  riskField.append(riskLabel, riskRow);

  const qtyField = document.createElement("div");
  qtyField.className = "ib-field";
  const qtyLabel = document.createElement("label");
  qtyLabel.className = "ib-field-label";
  qtyLabel.htmlFor = "ib-qty-input";
  qtyLabel.textContent = isStock ? "Quantity (shares)" : "Quantity (base units)";
  const initRange = ibExecQtyRange(exec.kind, snapshot);
  const qtyInput = document.createElement("input");
  qtyInput.id = "ib-qty-input";
  qtyInput.className = "ib-input";
  qtyInput.type = "number";
  qtyInput.min = String(initRange.min);
  qtyInput.step = String(initRange.step);
  qtyInput.value = String(initRange.min);
  qtyField.append(qtyLabel, qtyInput);
  grid.append(riskField, qtyField);

  const calcHint = document.createElement("div");
  calcHint.className = "ib-hint ib-calc-hint";

  const oddLotNote = document.createElement("div");
  oddLotNote.className = "ib-hint ib-oddlot-note";
  oddLotNote.textContent = IB_ODD_LOT_NOTE;
  oddLotNote.hidden = true;

  // live confirmation (only shown for live mode)
  const liveConfirmField = document.createElement("div");
  liveConfirmField.className = "ib-field ib-live-confirm";
  liveConfirmField.hidden = true;
  const liveConfirmLabel = document.createElement("label");
  liveConfirmLabel.className = "ib-field-label";
  liveConfirmLabel.htmlFor = "ib-live-confirm-input";
  liveConfirmLabel.textContent = "Type LIVE to confirm a real-money order";
  const liveConfirmInput = document.createElement("input");
  liveConfirmInput.id = "ib-live-confirm-input";
  liveConfirmInput.className = "ib-input";
  liveConfirmInput.type = "text";
  liveConfirmInput.autocomplete = "off";
  liveConfirmInput.placeholder = "LIVE";
  liveConfirmField.append(liveConfirmLabel, liveConfirmInput);

  const errorBox = document.createElement("div");
  errorBox.className = "ib-error";
  errorBox.hidden = true;

  body.append(summary, roundedNote, delayedNote, preflight, entryField, grid, calcHint, oddLotNote, liveConfirmField, errorBox);

  const foot = document.createElement("div");
  foot.className = "ib-modal-foot";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "ib-btn";
  cancelBtn.textContent = "Close";
  const submitBtn = document.createElement("button");
  submitBtn.type = "button";
  submitBtn.className = "ib-btn ib-btn-primary";
  submitBtn.textContent = "Execute on IBKR";
  submitBtn.disabled = true;
  foot.append(cancelBtn, submitBtn);

  modal.append(head, body, foot);
  backdrop.append(modal);
  document.body.append(backdrop);

  // ── modal state ──
  let status: IbOrderStatus | null = null;
  let statusLoaded = false;
  let statusError: string | null = null;
  let submitting = false;
  let lastSubmitError: string | null = null;
  let unitsManual = false;
  let entryType: "LMT" | "MKT" = "LMT";

  const showError = (msg: string | null): void => {
    errorBox.hidden = !msg;
    errorBox.textContent = msg ?? "";
  };

  const readUnits = (): number => {
    const n = Number(qtyInput.value);
    return Number.isFinite(n) ? Math.round(n) : NaN;
  };

  const riskUsdNow = (): number | null => {
    const v = Number(riskInput.value);
    if (!Number.isFinite(v) || v <= 0) return null;
    if (riskUnit.value === "pct") {
      const eq = status?.equity;
      if (!Number.isFinite(eq) || !eq || eq <= 0) return null;
      return (eq * v) / 100;
    }
    return v;
  };

  const calcHintText = (): string => {
    const units = readUnits();
    const rpu = riskPerUnitUsd();
    const { min: minUnits, step } = ibExecQtyRange(exec.kind, status);
    if (!Number.isFinite(units) || units <= 0) {
      return isStock
        ? "Enter shares — minimum 1 share."
        : `Enter units — minimum ${fmtIbUnits(minUnits)} (${fmtIbUnits(step)} increments).`;
    }
    if (!Number.isFinite(rpu) || rpu <= 0) return "Cannot compute risk for this drawing.";
    const actualRisk = units * rpu;
    const eq = status?.equity;
    const pct = Number.isFinite(eq) && eq && eq > 0 ? ` (${((actualRisk / eq) * 100).toFixed(2)}% of equity)` : "";
    const badMin = units < minUnits
      ? (isStock ? " · below the 1-share minimum" : ` · below the ${fmtIbUnits(minUnits)} minimum`)
      : (units % step !== 0 ? ` · not a multiple of ${fmtIbUnits(step)}` : "");
    const minRisk = minUnits * rpu;
    const needsMinNote = !unitsManual && typeof riskUsdNow() === "number" && (riskUsdNow() as number) < minRisk
      ? ` · risk below minimum order — smallest bracket risks $${minRisk.toFixed(2)}`
      : "";
    return `${fmtIbUnits(units)} ${units === 1 ? unitOne : unitMany} · risk $${actualRisk.toFixed(2)}${pct}${badMin}${needsMinNote}`;
  };

  const updateSubmitState = (): void => {
    const units = readUnits();
    const { min: minUnits, step } = ibExecQtyRange(exec.kind, status);
    const problems: string[] = [];
    if (!statusLoaded) problems.push("Checking IB order gateway…");
    else if (statusError) problems.push(statusError);
    else if (status && status.blocked) problems.push(status.blocked);
    if (status && status.mode === "live" && liveConfirmInput.value.trim().toUpperCase() !== "LIVE") {
      problems.push("Type LIVE to enable real-money submission.");
    }
    if (!roundedValid) problems.push("Tick-rounded prices put the stop or target on the wrong side of entry. Adjust the drawing.");
    if (!Number.isFinite(units) || !Number.isInteger(units)) problems.push("Quantity must be a whole number.");
    else if (units < minUnits) problems.push(isStock ? "Quantity must be at least 1 share." : `Quantity must be at least ${fmtIbUnits(minUnits)} units.`);
    else if (units % step !== 0) problems.push(isStock ? "Quantity must be a whole number of shares." : `Quantity must be a multiple of ${fmtIbUnits(step)} units.`);

    calcHint.textContent = calcHintText();
    calcHint.classList.toggle("bad", problems.some((p) => p.startsWith("Quantity")));
    oddLotNote.hidden = !(!isStock && Number.isFinite(units) && Number.isInteger(units) && units >= minUnits && units < IB_ODD_LOT_THRESHOLD);
    submitBtn.disabled = submitting || problems.length > 0 || !status || !status.available;
    if (submitting) return;
    if (lastSubmitError) showError(lastSubmitError);
    else if (status?.blocked) showError(null); // already shown in the preflight box
    else if (problems.length && statusLoaded) showError(problems[0]);
    else showError(statusError);
  };

  const recalcFromRisk = (): void => {
    const riskUsd = riskUsdNow();
    const rpu = riskPerUnitUsd();
    const { min: minUnits, step } = ibExecQtyRange(exec.kind, status);
    unitsManual = false;
    if (riskUsd !== null && Number.isFinite(rpu) && rpu > 0) {
      const raw = riskUsd / rpu;
      const auto = Math.max(minUnits, Math.floor(raw / step) * step);
      qtyInput.value = String(auto);
    }
    updateSubmitState();
  };

  const recalcFromUnits = (): void => {
    unitsManual = true;
    updateSubmitState();
  };

  for (const input of [limitOpt.input, marketOpt.input]) {
    input.addEventListener("change", () => {
      entryType = marketOpt.input.checked ? "MKT" : "LMT";
      updateSubmitState();
    });
  }
  riskInput.addEventListener("input", recalcFromRisk);
  riskUnit.addEventListener("change", recalcFromRisk);
  qtyInput.addEventListener("input", recalcFromUnits);
  liveConfirmInput.addEventListener("input", updateSubmitState);

  const applyStatus = (s: IbOrderStatus): void => {
    status = s;
    const isLive = s.mode === "live";
    badge.className = `ib-badge ${isLive ? "live" : "paper"}`;
    badge.textContent = isLive ? `LIVE ${s.port}` : `PAPER ${s.port}`;
    acctEl.textContent = s.account ? `Account ${s.account}` : "";
    title.textContent = isLive ? "Execute on IBKR · LIVE" : "Execute on IBKR · PAPER";
    preflight.classList.toggle("ok", s.available);
    preflight.classList.toggle("bad", !s.available);
    preflight.textContent = s.available
      ? `Connected · ${isLive ? "LIVE" : "Paper"} gateway port ${s.port} · API writable · min ${isStock ? "1 share" : `${fmtIbUnits(s.minUnits)} units`}`
      : (s.blocked || "IB order gateway unavailable");
    liveConfirmField.hidden = !isLive;
    submitBtn.textContent = isLive ? "Place LIVE bracket" : "Place paper bracket";
    equityRow.textContent = fmtIbMoney(s.equity, s.currency);
    availRow.textContent = fmtIbMoney(s.availableFunds, s.currency);
    bpRow.textContent = fmtIbMoney(s.buyingPower, s.currency);

    if (!Number.isFinite(s.equity) || !s.equity || s.equity <= 0) {
      pctOpt.disabled = true;
      if (riskUnit.value === "pct") riskUnit.value = "usd";
    } else {
      pctOpt.disabled = false;
    }
    statusLoaded = true;
    statusError = null;
    const range = ibExecQtyRange(exec.kind, s);
    qtyInput.min = String(range.min);
    qtyInput.step = String(range.step);
    recalcFromRisk();
  };

  const loadStatus = async (): Promise<void> => {
    try {
      const s = await fetchIbJson<IbOrderStatus>("/api/ib/orders/status");
      applyStatus(s);
    } catch (err) {
      statusLoaded = true;
      statusError = `IB bridge unreachable: ${err instanceof Error ? err.message : String(err)}`;
      preflight.classList.remove("ok");
      preflight.classList.add("bad");
      preflight.textContent = statusError;
      badge.className = "ib-badge live";
      badge.textContent = "IB OFFLINE";
      submitBtn.disabled = true;
      showError(statusError);
    }
  };

  // ── close / submit ──
  let closed = false;
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKeyDown, true);
    backdrop.remove();
  };
  closeBtn.addEventListener("click", close);
  cancelBtn.addEventListener("click", close);
  backdrop.addEventListener("pointerdown", (e) => {
    if (e.target === backdrop) close();
  });
  document.addEventListener("keydown", onKeyDown, true);

  submitBtn.addEventListener("click", () => {
    if (submitting || submitBtn.disabled) return;
    const units = readUnits();
    submitting = true;
    lastSubmitError = null;
    submitBtn.disabled = true;
    submitBtn.textContent = status?.mode === "live" ? "Sending LIVE order…" : "Sending paper order…";
    showError(null);
    void (async () => {
      try {
        const result = await fetchIbJson<BracketResult>("/api/ib/bracket-order", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            symbol,
            action,
            entryPrice: rawEntry,
            takeProfitPrice: rawTarget,
            stopLossPrice: rawStop,
            orderType: entryType,
            quantity: units,
          }),
        });
        submitting = false;
        close();
        const qtyTxt = isStock
          ? `${fmtIbUnits(result.quantity)} ${symbol} ${result.quantity === 1 ? "share" : "shares"}`
          : `${fmtIbUnits(result.quantity)} ${symbol}`;
        toast(
          `✅ ${String(result.mode).toUpperCase()} bracket accepted: ${result.action} ${qtyTxt} · `
          + `${result.orderType} entry ${fmtIbPrice(symbol, result.entryPrice)} · TP ${fmtIbPrice(symbol, result.takeProfitPrice)} · SL ${fmtIbPrice(symbol, result.stopLossPrice)}`,
          "info",
          6500,
        );
        void refreshIbOrders();
        opts.onPlaced?.();
      } catch (err) {
        submitting = false;
        submitBtn.textContent = status?.mode === "live" ? "Place LIVE bracket" : "Place paper bracket";
        const message = err instanceof Error ? err.message : String(err);
        lastSubmitError = message;
        updateSubmitState();
        toast(`IBKR order rejected: ${message}`, "alert", 8000);
        void refreshIbOrders();
      }
    })();
  });

  riskInput.focus();
  void loadStatus();
}

interface SimpleOrderResult {
  ok: boolean;
  mode: string;
  port: number;
  account: string | null;
  symbol: string;
  action: string;
  orderType: string;
  quantity: number;
  price: number;
  tick: number;
  orderId: number;
}

/** Open a standalone Limit or Stop order modal (no attached TP/SL legs). */
export function openIbSimpleOrderModal(
  opts: IbStandaloneOrderOptions & { onPlaced?: () => void },
): void {
  const symbol = opts.symbol.toUpperCase();
  if (isReplayActive(symbol)) {
    toast("Bar replay is on for this symbol — exit Replay before placing a real IBKR order.", "alert", 6500);
    return;
  }
  const exec = ibExecSymbol(symbol);
  if (!exec) {
    toast(IB_EXEC_UNSUPPORTED_MSG, "alert", 6500);
    return;
  }
  const isStock = exec.kind === "stock";
  const cryptoInfo = exec.kind === "crypto" ? ibCryptoInfo(symbol) : null;
  const isCrypto = cryptoInfo !== null;
  const cryptoCoin = cryptoInfo?.coin ?? "";
  const kindTitle = isCrypto ? "Crypto order on IBKR" : isStock ? "Stock order on IBKR" : "FX order on IBKR";
  const unitOne = isStock ? "share" : isCrypto ? cryptoCoin : "unit";
  const unitMany = isStock ? "shares" : isCrypto ? cryptoCoin : "units";
  const tickLabel = isStock ? "US stock tick" : isCrypto ? "IBKR crypto tick" : "IDEALPRO tick";

  const tick = ibTickSize(symbol);
  const decimals = ibPriceDecimals(symbol);
  const lastPrice = Number.isFinite(opts.price) && opts.price > 0 ? opts.price : null;
  const prefillPrice = lastPrice != null ? roundToTick(lastPrice, tick, decimals) : null;
  const requestedQty = Number(opts.quantity);
  const hasRequestedQty = Number.isFinite(requestedQty) && requestedQty > 0;
  const seedRange = ibExecQtyRange(exec.kind, snapshot);
  const seedMinUnits = seedRange.min;
  const seedStepUnits = seedRange.step;
  // Crypto has no natural "1 unit" lot: pre-fill roughly $100 worth at the pane price
  const seedCryptoQty = (px: number | null): number => {
    const ref = px != null && px > 0 ? px : 1;
    return Math.max(seedMinUnits, Math.round((IB_CRYPTO_DEFAULT_NOTIONAL / ref) / seedStepUnits) * seedStepUnits);
  };
  const seedQty = hasRequestedQty
    ? Math.max(seedMinUnits, Math.round(requestedQty / seedStepUnits) * seedStepUnits)
    : (isCrypto ? seedCryptoQty(lastPrice) : seedMinUnits);

  // ── DOM ──
  const backdrop = document.createElement("div");
  backdrop.className = "ib-modal-backdrop";
  backdrop.addEventListener("pointerdown", (e) => e.stopPropagation());

  const modal = document.createElement("div");
  modal.className = "ib-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", isCrypto ? "Place crypto order on IBKR" : isStock ? "Place stock order on IBKR" : "Place FX order on IBKR");

  const head = document.createElement("div");
  head.className = "ib-modal-head";
  const title = document.createElement("span");
  title.className = "ib-modal-title";
  title.textContent = kindTitle;
  const badge = document.createElement("span");
  badge.className = "ib-badge paper";
  badge.textContent = "PAPER 4002";
  const acctEl = document.createElement("span");
  acctEl.className = "ib-modal-account";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "ib-modal-close";
  closeBtn.setAttribute("aria-label", "Close IBKR order dialog");
  closeBtn.textContent = "×";
  head.append(title, badge, acctEl, closeBtn);

  const body = document.createElement("div");
  body.className = "ib-modal-body";

  // summary grid
  const summary = document.createElement("div");
  summary.className = "ib-summary";
  const addRow = (label: string, value: string, cls = ""): HTMLElement => {
    const l = document.createElement("span");
    l.className = "ib-summary-label";
    l.textContent = label;
    const v = document.createElement("span");
    v.className = `ib-summary-value ${cls}`.trim();
    v.textContent = value;
    summary.append(l, v);
    return v;
  };
  addRow(isStock || isCrypto ? "Symbol" : "Pair", symbol);
  const sideRow = addRow("Side", "—");
  const typeRow = addRow("Type", "Limit (LMT)");
  addRow(tickLabel, isStock ? `$${tick.toFixed(2)}` : String(tick), "dim");
  const heldRow = isCrypto ? addRow("Position held (long-only)", "—", "dim") : null;
  const equityRow = addRow("Account equity", "—", "dim");
  const availRow = addRow("Available funds", "—", "dim");
  const bpRow = addRow("Buying power", "—", "dim");

  const roundedNote = document.createElement("div");
  roundedNote.className = "ib-hint";
  roundedNote.textContent = isStock
    ? `Price rounded to the ${tickLabel} ($${tick.toFixed(2)}).`
    : isCrypto
      ? `Price rounded to the IBKR crypto tick (${tick}).`
      : `Price rounded to the valid IDEALPRO tick (${tick}).`;

  const delayedNote = document.createElement("div");
  delayedNote.className = "ib-hint ib-delay-note";
  delayedNote.textContent = "US stock data is 15-min delayed — check the live price on TradingView before choosing your price. IBKR still executes orders in real time.";
  delayedNote.hidden = !isStock;

  const cryptoNote = document.createElement("div");
  cryptoNote.className = "ib-hint ib-crypto-note";
  cryptoNote.hidden = !isCrypto;
  cryptoNote.textContent = isCrypto
    ? `IBKR crypto via ${snapshot.cryptoExchange || "Zero Hash"} (USD) — long-only, fractional ${cryptoCoin} (min ${IB_CRYPTO_MIN_QTY}), fees 0.12–0.18% (min $1.75, cap 1%). Crypto Plus orders need USD pre-funded at the crypto provider.`
    : "";

  const cryptoRulesNote = document.createElement("div");
  cryptoRulesNote.className = "ib-hint ib-crypto-note";
  cryptoRulesNote.hidden = !isCrypto;
  cryptoRulesNote.textContent = isCrypto
    ? "Limit orders rest 5 minutes then auto-cancel (Minutes TIF); market orders are IOC, and a market BUY is sent as a dollar amount (cashQty). Chart data is Binance live; fills happen on IBKR's crypto venue."
    : "";

  const preflight = document.createElement("div");
  preflight.className = "ib-preflight";
  preflight.textContent = "Checking IB order gateway…";

  // side selector: BUY / SELL
  const sideField = document.createElement("div");
  sideField.className = "ib-field";
  const sideLabel = document.createElement("div");
  sideLabel.className = "ib-field-label";
  sideLabel.textContent = "Side";
  const sideSeg = document.createElement("div");
  sideSeg.className = "ib-seg";
  const makeSideRadio = (value: "BUY" | "SELL", text: string, checked: boolean): { label: HTMLLabelElement; input: HTMLInputElement } => {
    const label = document.createElement("label");
    label.className = "ib-seg-item";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "ib-simple-side";
    input.value = value;
    input.checked = checked;
    const span = document.createElement("span");
    span.textContent = text;
    label.append(input, span);
    return { label, input };
  };
  const buyOpt = makeSideRadio("BUY", "BUY", opts.action === "BUY");
  const sellOpt = makeSideRadio("SELL", "SELL", opts.action !== "BUY");
  sideSeg.append(buyOpt.label, sellOpt.label);
  sideField.append(sideLabel, sideSeg);

  // order type selector: LMT / STP for FX & stocks; LMT / MKT for crypto
  const typeField = document.createElement("div");
  typeField.className = "ib-field";
  const typeLabel = document.createElement("div");
  typeLabel.className = "ib-field-label";
  typeLabel.textContent = "Order type";
  const typeSeg = document.createElement("div");
  typeSeg.className = "ib-seg";
  const makeTypeRadio = (value: "LMT" | "STP" | "MKT", text: string, checked: boolean): { label: HTMLLabelElement; input: HTMLInputElement } => {
    const label = document.createElement("label");
    label.className = "ib-seg-item";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "ib-simple-type";
    input.value = value;
    input.checked = checked;
    const span = document.createElement("span");
    span.textContent = text;
    label.append(input, span);
    return { label, input };
  };
  const initialKind: "LMT" | "STP" | "MKT" = isCrypto ? "LMT" : (opts.orderType === "STP" ? "STP" : "LMT");
  const lmtOpt = makeTypeRadio("LMT", "Limit (LMT)", initialKind === "LMT");
  const mktOpt = isCrypto ? makeTypeRadio("MKT", "Market (MKT)", false) : null;
  const stpOpt = isCrypto ? null : makeTypeRadio("STP", "Stop (STP)", initialKind === "STP");
  if (mktOpt) typeSeg.append(lmtOpt.label, mktOpt.label);
  else if (stpOpt) typeSeg.append(lmtOpt.label, stpOpt.label);
  typeField.append(typeLabel, typeSeg);

  // price + quantity grid
  const grid = document.createElement("div");
  grid.className = "ib-grid";

  const priceField = document.createElement("div");
  priceField.className = "ib-field";
  const priceLabel = document.createElement("label");
  priceLabel.className = "ib-field-label";
  priceLabel.htmlFor = "ib-simple-price";
  priceLabel.textContent = "Order price";
  const priceInput = document.createElement("input");
  priceInput.id = "ib-simple-price";
  priceInput.className = "ib-input";
  priceInput.type = "number";
  priceInput.min = "0";
  priceInput.step = "any";
  priceInput.placeholder = lastPrice != null ? String(prefillPrice) : "0";
  if (prefillPrice != null) priceInput.value = String(prefillPrice);
  priceField.append(priceLabel, priceInput);

  const qtyField = document.createElement("div");
  qtyField.className = "ib-field";
  const qtyLabel = document.createElement("label");
  qtyLabel.className = "ib-field-label";
  qtyLabel.htmlFor = "ib-simple-qty";
  qtyLabel.textContent = isStock ? "Quantity (shares)" : "Quantity (base units)";
  const qtyInput = document.createElement("input");
  qtyInput.id = "ib-simple-qty";
  qtyInput.className = "ib-input";
  qtyInput.type = "number";
  qtyInput.min = String(seedMinUnits);
  qtyInput.step = String(seedStepUnits);
  qtyInput.value = String(seedQty);
  qtyField.append(qtyLabel, qtyInput);

  grid.append(priceField, qtyField);

  const calcHint = document.createElement("div");
  calcHint.className = "ib-hint ib-calc-hint";

  const oddLotNote = document.createElement("div");
  oddLotNote.className = "ib-hint ib-oddlot-note";
  oddLotNote.textContent = IB_ODD_LOT_NOTE;
  oddLotNote.hidden = true;

  const marketWarn = document.createElement("div");
  marketWarn.id = "ibSimpleMarketWarn";
  marketWarn.className = "ib-preflight bad";
  marketWarn.hidden = true;

  // live confirmation (live mode only)
  const liveConfirmField = document.createElement("div");
  liveConfirmField.className = "ib-field ib-live-confirm";
  liveConfirmField.hidden = true;
  const liveConfirmLabel = document.createElement("label");
  liveConfirmLabel.className = "ib-field-label";
  liveConfirmLabel.htmlFor = "ib-simple-live-confirm";
  liveConfirmLabel.textContent = "Type LIVE to confirm a real-money order";
  const liveConfirmInput = document.createElement("input");
  liveConfirmInput.id = "ib-simple-live-confirm";
  liveConfirmInput.className = "ib-input";
  liveConfirmInput.type = "text";
  liveConfirmInput.autocomplete = "off";
  liveConfirmInput.placeholder = "LIVE";
  liveConfirmField.append(liveConfirmLabel, liveConfirmInput);

  const errorBox = document.createElement("div");
  errorBox.className = "ib-error";
  errorBox.hidden = true;

  body.append(summary, roundedNote, delayedNote, cryptoNote, cryptoRulesNote, preflight, sideField, typeField, grid, calcHint, oddLotNote, marketWarn, liveConfirmField, errorBox);

  const foot = document.createElement("div");
  foot.className = "ib-modal-foot";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "ib-btn";
  cancelBtn.textContent = "Close";
  const submitBtn = document.createElement("button");
  submitBtn.type = "button";
  submitBtn.className = "ib-btn ib-btn-primary";
  submitBtn.textContent = "Place order";
  submitBtn.disabled = true;
  foot.append(cancelBtn, submitBtn);

  modal.append(head, body, foot);
  backdrop.append(modal);
  document.body.append(backdrop);

  // ── modal state ──
  let status: IbOrderStatus | null = null;
  let statusLoaded = false;
  let statusError: string | null = null;
  let submitting = false;
  let lastSubmitError: string | null = null;
  let action: "BUY" | "SELL" = opts.action === "BUY" ? "BUY" : "SELL";
  let orderKind: "LMT" | "STP" | "MKT" = isCrypto ? "LMT" : (opts.orderType === "STP" ? "STP" : "LMT");
  let qtyDirty = false;

  const showError = (msg: string | null): void => {
    errorBox.hidden = !msg;
    errorBox.textContent = msg ?? "";
  };

  const readUnits = (): number => {
    const n = Number(qtyInput.value);
    return Number.isFinite(n) ? (isCrypto ? n : Math.round(n)) : NaN;
  };

  const readPrice = (): number => {
    const n = Number(priceInput.value);
    return Number.isFinite(n) ? n : NaN;
  };

  // crypto quantity is fractional: up to 8 decimal places, min 0.0001 coin
  const cryptoQtyOk = (n: number): boolean => {
    if (!Number.isFinite(n) || n <= 0) return false;
    const scaled = n * 1e8;
    return Math.abs(scaled - Math.round(scaled)) < 1e-3;
  };
  const fmtQty = (n: number): string => (isCrypto ? fmtIbQty(symbol, n) : fmtIbUnits(n));
  // Long-only: crypto SELL can never exceed the position held on the bridged account.
  const heldQty = (): number =>
    snapshot.positions
      .filter((p) => p.symbol === symbol)
      .reduce((sum, p) => sum + (Number(p.position) || 0), 0);

  const typeText = (): string =>
    (orderKind === "LMT" ? "Limit (LMT)" : orderKind === "MKT" ? "Market (MKT)" : "Stop (STP)");

  const updateSummary = (): void => {
    sideRow.textContent = action;
    sideRow.className = `ib-summary-value ${action === "BUY" ? "buy" : "sell"}`;
    typeRow.textContent = typeText();
  };

  const updateCalcHint = (): void => {
    const units = readUnits();
    const { min: minUnits, step } = ibExecQtyRange(exec.kind, status);
    const px = readPrice();
    if (!Number.isFinite(units) || units <= 0) {
      calcHint.textContent = isStock
        ? "Enter shares — minimum 1 share."
        : isCrypto
          ? `Enter ${cryptoCoin} amount — minimum ${fmtIbQty(symbol, minUnits)} (up to 8 decimals).`
          : `Enter units — minimum ${fmtIbUnits(minUnits)} (${fmtIbUnits(step)} increments).`;
      calcHint.classList.remove("bad", "ok");
      oddLotNote.hidden = true;
      return;
    }
    // crypto MKT orders have no price input: estimate the notional off the pane's last price
    const refPx = isCrypto && orderKind === "MKT" ? (lastPrice != null && lastPrice > 0 ? lastPrice : NaN) : px;
    const notional = Number.isFinite(refPx) && refPx > 0 ? units * refPx : NaN;
    const notionalNote = Number.isFinite(notional)
      ? (isStock || isCrypto
          ? ` · notional ≈ ${fmtIbMoney(notional)}`
          : ` · notional ≈ $${fmtIbUnits(Math.round(notional))}`)
      : "";
    const feeNote = isCrypto && Number.isFinite(notional) && notional > 0
      ? ` · IBKR fee est. ${fmtIbMoney(Math.min(Math.max(notional * 0.0012, 1.75), notional * 0.01))}–${fmtIbMoney(Math.min(Math.max(notional * 0.0018, 1.75), notional * 0.01))}`
      : "";
    let badMin = "";
    if (isCrypto) {
      if (!cryptoQtyOk(units)) badMin = " · up to 8 decimal places";
      else if (units < minUnits - 1e-12) badMin = ` · below the ${fmtIbQty(symbol, minUnits)} ${cryptoCoin} minimum`;
    } else if (units < minUnits) {
      badMin = isStock ? " · below the 1-share minimum" : ` · below the ${fmtIbUnits(minUnits)} minimum`;
    } else if (units % step !== 0) {
      badMin = ` · not a multiple of ${fmtIbUnits(step)}`;
    }
    calcHint.textContent = `${fmtQty(units)} ${isCrypto ? cryptoCoin : (units === 1 ? unitOne : unitMany)}${notionalNote}${feeNote}${badMin}`;
    calcHint.classList.toggle("bad", Boolean(badMin));
    calcHint.classList.toggle("ok", !badMin);
    oddLotNote.hidden = !(!isStock && !isCrypto && Number.isInteger(units) && units >= minUnits && units < IB_ODD_LOT_THRESHOLD);
  };

  const marketableWarning = (): string => {
    if (isCrypto && orderKind === "MKT") {
      if (action === "BUY") {
        if (lastPrice == null || !(lastPrice > 0)) return "";
        return `Market BUY is IOC and sent as a dollar amount (cashQty) — IBKR spends ≈ ${fmtIbMoney(readUnits() * lastPrice)} of USD at the best available ${cryptoCoin} price.`;
      }
      return `Market SELL is IOC — ${fmtQty(readUnits())} ${cryptoCoin} sells at the best available price on IBKR's crypto venue.`;
    }
    if (lastPrice == null || !(lastPrice > 0)) return "";
    const px = roundToTick(readPrice(), tick, decimals);
    if (!Number.isFinite(px) || px <= 0) return "";
    const lp = `${fmtIbPrice(symbol, lastPrice)}${isStock ? " (delayed)" : ""}`;
    if (orderKind === "STP") {
      if (action === "BUY" && px <= lastPrice) return `⚠ Buy Stop ${fmtIbPrice(symbol, px)} is at/below the last price ${lp} — it may trigger immediately as a market order.`;
      if (action === "SELL" && px >= lastPrice) return `⚠ Sell Stop ${fmtIbPrice(symbol, px)} is at/above the last price ${lp} — it may trigger immediately as a market order.`;
    } else {
      if (action === "BUY" && px >= lastPrice) return `⚠ Buy Limit ${fmtIbPrice(symbol, px)} is at/above the last price ${lp} — it may fill immediately.`;
      if (action === "SELL" && px <= lastPrice) return `⚠ Sell Limit ${fmtIbPrice(symbol, px)} is at/below the last price ${lp} — it may fill immediately.`;
    }
    return "";
  };

  const updateSubmitState = (): void => {
    const units = readUnits();
    const { min: minUnits, step } = ibExecQtyRange(exec.kind, status);
    const problems: string[] = [];
    if (!statusLoaded) problems.push("Checking IB order gateway…");
    else if (statusError) problems.push(statusError);
    else if (status && status.blocked) problems.push(status.blocked);
    if (status && status.mode === "live" && liveConfirmInput.value.trim().toUpperCase() !== "LIVE") {
      problems.push("Type LIVE to enable real-money submission.");
    }
    const px = readPrice();
    const priceBypass = isCrypto && orderKind === "MKT";
    if (!priceBypass && (!Number.isFinite(px) || px <= 0)) {
      problems.push(`${orderKind === "LMT" ? "Limit" : orderKind === "MKT" ? "Market" : "Stop"} price must be a positive number.`);
    }
    priceField.hidden = priceBypass;
    if (priceBypass && action === "BUY" && !(Number.isFinite(lastPrice) && lastPrice! > 0)) {
      problems.push("Market BUY needs the pane's live price to size the dollar amount (cashQty).");
    }
    if (isCrypto) {
      const held = heldQty();
      if (heldRow) heldRow.textContent = `${fmtIbQty(symbol, held)} ${cryptoCoin}`;
      if (!Number.isFinite(units) || units <= 0) problems.push(`Quantity must be a positive ${cryptoCoin} amount.`);
      else if (!cryptoQtyOk(units)) problems.push("Quantity supports at most 8 decimal places.");
      else if (units < minUnits - 1e-12) problems.push(`Quantity must be at least ${fmtIbQty(symbol, minUnits)} ${cryptoCoin}.`);
      else if (action === "SELL" && held <= 0) problems.push(`IBKR crypto is long-only: you hold no ${cryptoCoin} to sell.`);
      else if (action === "SELL" && units > held + 1e-9) problems.push(`IBKR crypto is long-only: you hold ${fmtIbQty(symbol, held)} ${cryptoCoin}, so the largest sell is ${fmtIbQty(symbol, held)}.`);
    } else if (!Number.isFinite(units) || !Number.isInteger(units)) {
      problems.push("Quantity must be a whole number.");
    } else if (units < minUnits) {
      problems.push(isStock ? "Quantity must be at least 1 share." : `Quantity must be at least ${fmtIbUnits(minUnits)} units.`);
    } else if (units % step !== 0) {
      problems.push(isStock ? "Quantity must be a whole number of shares." : `Quantity must be a multiple of ${fmtIbUnits(step)} units.`);
    }

    updateCalcHint();
    const warn = marketableWarning();
    marketWarn.hidden = !warn;
    marketWarn.textContent = warn;
    submitBtn.disabled = submitting || problems.length > 0 || !status || !status.available;
    if (submitting) return;
    if (lastSubmitError) showError(lastSubmitError);
    else if (status?.blocked) showError(null);
    else if (problems.length && statusLoaded) showError(problems[0]);
    else showError(statusError);
  };

  buyOpt.input.addEventListener("change", () => { action = "BUY"; updateSummary(); updateSubmitState(); });
  sellOpt.input.addEventListener("change", () => { action = "SELL"; updateSummary(); updateSubmitState(); });
  lmtOpt.input.addEventListener("change", () => { orderKind = "LMT"; updateSummary(); updateSubmitState(); });
  mktOpt?.input.addEventListener("change", () => { orderKind = "MKT"; updateSummary(); updateSubmitState(); });
  stpOpt?.input.addEventListener("change", () => { orderKind = "STP"; updateSummary(); updateSubmitState(); });
  priceInput.addEventListener("input", updateSubmitState);
  qtyInput.addEventListener("input", () => { qtyDirty = true; updateSubmitState(); });
  liveConfirmInput.addEventListener("input", updateSubmitState);

  const applyStatus = (s: IbOrderStatus): void => {
    status = s;
    const isLive = s.mode === "live";
    badge.className = `ib-badge ${isLive ? "live" : "paper"}`;
    badge.textContent = isLive ? `LIVE ${s.port}` : `PAPER ${s.port}`;
    acctEl.textContent = s.account ? `Account ${s.account}` : "";
    title.textContent = isLive ? `${kindTitle} · LIVE` : `${kindTitle} · PAPER`;
    preflight.classList.toggle("ok", s.available);
    preflight.classList.toggle("bad", !s.available);
    preflight.textContent = s.available
      ? (isCrypto
          ? `Connected · ${isLive ? "LIVE" : "Paper"} gateway port ${s.port} · API writable · ${cryptoCoin}/USD on ${s.cryptoExchange || "ZEROHASH"} · min ${fmtIbQty(symbol, IB_CRYPTO_MIN_QTY)} ${cryptoCoin}`
          : `Connected · ${isLive ? "LIVE" : "Paper"} gateway port ${s.port} · API writable · min ${isStock ? "1 share" : `${fmtIbUnits(s.minUnits)} units`}`)
      : (s.blocked || "IB order gateway unavailable");
    liveConfirmField.hidden = !isLive;
    submitBtn.textContent = isLive ? "Place LIVE order" : "Place paper order";
    equityRow.textContent = fmtIbMoney(s.equity, s.currency);
    availRow.textContent = fmtIbMoney(s.availableFunds, s.currency);
    bpRow.textContent = fmtIbMoney(s.buyingPower, s.currency);
    const range = ibExecQtyRange(exec.kind, s);
    const minUnits = range.min;
    const stepUnits = range.step;
    qtyInput.min = String(minUnits);
    qtyInput.step = isCrypto ? "any" : String(stepUnits);
    if (!qtyDirty) {
      if (isCrypto) {
        // fractional sizing: keep 8 clean decimals, no whole-unit stepping
        const seed = hasRequestedQty ? requestedQty : seedCryptoQty(lastPrice);
        qtyInput.value = String(Number(Math.max(minUnits, seed).toFixed(IB_CRYPTO_QTY_DECIMALS)));
      } else {
        const seed = hasRequestedQty ? requestedQty : minUnits;
        qtyInput.value = String(Math.max(minUnits, Math.round(seed / stepUnits) * stepUnits));
      }
    }
    statusLoaded = true;
    statusError = null;
    updateSubmitState();
  };

  void (async () => {
    try {
      const s = await fetchIbJson<IbOrderStatus>("/api/ib/orders/status");
      applyStatus(s);
    } catch (err) {
      statusLoaded = true;
      statusError = `IB bridge unreachable: ${err instanceof Error ? err.message : String(err)}`;
      preflight.classList.remove("ok");
      preflight.classList.add("bad");
      preflight.textContent = statusError;
      badge.className = "ib-badge live";
      badge.textContent = "IB OFFLINE";
      submitBtn.disabled = true;
      showError(statusError);
    }
  })();

  // ── close / submit ──
  let closed = false;
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKeyDown, true);
    backdrop.remove();
  };
  closeBtn.addEventListener("click", close);
  cancelBtn.addEventListener("click", close);
  backdrop.addEventListener("pointerdown", (e) => {
    if (e.target === backdrop) close();
  });
  document.addEventListener("keydown", onKeyDown, true);

  submitBtn.addEventListener("click", () => {
    if (submitting || submitBtn.disabled) return;
    const units = readUnits();
    const rawPrice = readPrice();
    // crypto MKT orders have no price input: the bridge sizes BUY market orders in
    // dollars off this reference price; SELL market orders ignore it entirely.
    const refPrice =
      isCrypto && orderKind === "MKT"
        ? roundToTick(Number.isFinite(lastPrice) && lastPrice! > 0 ? lastPrice! : rawPrice, tick, decimals)
        : roundToTick(rawPrice, tick, decimals);
    const price = refPrice;
    submitting = true;
    lastSubmitError = null;
    submitBtn.disabled = true;
    submitBtn.textContent = status?.mode === "live" ? "Sending LIVE order…" : "Sending paper order…";
    showError(null);
    void (async () => {
      try {
        const result = await fetchIbJson<SimpleOrderResult>("/api/ib/order", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            symbol,
            action,
            orderType: orderKind,
            price,
            // crypto MKT orders use cashQty (dollars), crypto LMT uses lmtPrice, others use quantity
            ...(isCrypto && orderKind === "MKT" ? { cashQty: Number((units * refPrice).toFixed(2)) } : {}),
            ...(isCrypto && orderKind === "LMT" ? { lmtPrice: price } : {}),
            quantity: isCrypto && orderKind === "MKT" ? 0 : units,
          }),
        });
        submitting = false;
        close();
        const qtyTxt = isStock
          ? `${fmtIbUnits(result.quantity)} ${symbol} ${result.quantity === 1 ? "share" : "shares"}`
          : `${fmtIbUnits(result.quantity)} ${symbol}`;
        toast(
          `✅ ${String(result.mode).toUpperCase()} ${result.orderType} accepted: ${result.action} ${qtyTxt} @ ${fmtIbPrice(symbol, result.price)}`,
          "info",
          6500,
        );
        void refreshIbOrders();
        opts.onPlaced?.();
      } catch (err) {
        submitting = false;
        submitBtn.textContent = status?.mode === "live" ? "Place LIVE order" : "Place paper order";
        const message = err instanceof Error ? err.message : String(err);
        lastSubmitError = message;
        updateSubmitState();
        toast(`IBKR order rejected: ${message}`, "alert", 8000);
        void refreshIbOrders();
      }
    })();
  });

  updateSummary();
  updateSubmitState();
  priceInput.focus();
}
