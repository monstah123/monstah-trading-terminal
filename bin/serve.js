// ────────────────────────────────────────────────────────────────────
// serve.js — zero-dependency static file server with one proxy route.
//
//   /api/yahoo-history?symbol=AAPL&interval=1d&range=2y
//       ↓ server-side fetch to Yahoo Finance v8, returned as CORS-able JSON
//   /api/ff-calendar?week=this|next
//       ↓ server-side fetch to Forex Factory's public weekly calendar JSON
//   /api/tv-calendar?from=ISO&to=ISO
//       ↓ server-side fetch to TradingView's calendar for past/future weeks
//
// Why a proxy: Yahoo Finance's public chart endpoint doesn't send
// Access-Control-Allow-Origin for arbitrary origins, and the whole
// point is keeping this local — no third-party relay, no data leaving
// the machine except direct outgoing HTTPS to the data source.
//
// Everything else is served from this directory:
//   /              → index.html
//   /styles.css    → styles.css
//   /dist/main.js  → dist/main.js
// SECURITY: never log query strings (symbols are fine; tokens are not
// ever accepted), don't follow symlinks, don't accept path traversal.
// ────────────────────────────────────────────────────────────────────

import http from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, join, resolve, relative, dirname } from "node:path";
import { URL } from "node:url";
import { fileURLToPath } from "node:url";

const BIN_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(BIN_DIR, "..");
const PORT = Number(process.env.PORT || 8080);
// Default stays loopback. `--lan` (or HOST=0.0.0.0) exposes the app to the
// LAN / Tailscale interface; there is no authentication, so opt in explicitly.
const LAN = process.argv.includes("--lan");
const HOST = process.env.HOST || (LAN ? "0.0.0.0" : "127.0.0.1");
const IB_BRIDGE = `http://127.0.0.1:${Number(process.env.IB_BRIDGE_PORT || 8099)}`;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".js":   "application/javascript; charset=utf-8",
  ".map":  "application/json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg":  "image/svg+xml",
  ".png":  "image/png",
  ".ico":  "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

function isBinanceSymbol(symbol) {
  const s = String(symbol || "").trim().toUpperCase();
  return /^([A-Z0-9]{3,})(USDT|USDC|FDUSD|TUSD|PYUSD|BTC|ETH|BNB)$/.test(s);
}

// Binance REST hosts with automatic fallback. api.binance.com answers HTTP 451
// from restricted locations (US VPN, US IPs), so start with the official
// public market-data mirrors, which serve the same schema without geo-blocking.
const BINANCE_HOSTS = [
  "https://data-api.binance.vision",
  "https://api.binance.us",
  "https://api.binance.com",
];
let binanceHost = null;
async function binanceFetch(path, headers) {
  const order = binanceHost
    ? [binanceHost, ...BINANCE_HOSTS.filter((h) => h !== binanceHost)]
    : BINANCE_HOSTS;
  let lastErr = null;
  for (const host of order) {
    try {
      const r = await fetch(host + path, { headers });
      if (r.ok) { binanceHost = host; return r; }
      lastErr = new Error(`Binance ${r.status}`);
    } catch (err) { lastErr = err; }
  }
  throw lastErr ?? new Error("Binance unreachable");
}

function isIbSymbol(symbol) {
  const s = String(symbol || "").trim().toUpperCase();
  return !isBinanceSymbol(s) && (
    isIbFxSymbol(s)
    || (/^[A-Z][A-Z0-9.\-]{0,9}$/.test(s) && !s.endsWith("-USD"))
  );
}

function isIbFxSymbol(symbol) {
  return /^([A-Z]{3})([A-Z]{3})=X$/.test(String(symbol || "").trim().toUpperCase());
}

function safeJoin(root, rel) {
  const joined = resolve(join(root, rel));
  const re = relative(root, joined);
  if (re.startsWith("..") || re.includes("\0")) return null; // escaped root
  return joined;
}

async function handleYahoo(url, res) {
  const symbol = (url.searchParams.get("symbol") || "").trim();
  const interval = (url.searchParams.get("interval") || "1d").trim();
  const range = (url.searchParams.get("range") || "6mo").trim();
  // Yahoo does not serve these; map to the tickers it actually publishes.
  const yahooAliases = new Map([
    ["^US30", "^DJI"],
    ["SP:US30", "^DJI"],
    ["SP:SPX", "^GSPC"],
    ["SP:NQ", "^NDX"],
    ["SP:DJI", "^DJI"],
    ["TVC:DJI", "^DJI"],
    ["TVC:IXIC", "^IXIC"],
    ["TVC:RUT", "^RUT"],
    ["TVC:VIX", "^VIX"],
    ["TVC:SPX", "^GSPC"],
    ["TVC:NQ", "^NDX"],
    ["TVC:US30", "^DJI"],
  ]);
  const yahooSymbol = yahooAliases.get(symbol) ?? symbol;
  if (!/^[A-Za-z0-9.^=_-]{1,32}$/.test(yahooSymbol)) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid symbol" }));
    return;
  }
  if (isIbSymbol(symbol)) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `${symbol} is served by Interactive Brokers, not Yahoo Finance` }));
    return;
  }
  const allowedIntervals = new Set(["1m","5m","15m","30m","60m","90m","1h","4h","1d","1wk","1mo"]);
  const allowedRanges = new Set(["1d","5d","1mo","3mo","6mo","1y","2y","5y","10y","ytd","max"]);
  if (!allowedIntervals.has(interval) || !allowedRanges.has(range)) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unsupported interval or range" }));
    return;
  }
  const upstream = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=${interval}&range=${range}&includePrePost=false`;
  try {
    const r = await fetch(upstream, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; multi-chart/1.0)" },
      redirect: "follow",
    });
    const body = await r.text();
    res.writeHead(r.ok ? 200 : r.status, {
      "content-type": r.ok ? "application/json" : "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(body);
  } catch (err) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "yahoo fetch failed", detail: String(err).slice(0, 200) }));
  }
}

async function handleQuotes(url, res) {
  const ua = { "user-agent": "Mozilla/5.0 (compatible; multi-chart/1.0)" };
  const split = (raw) =>
    (raw || "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^[A-Za-z0-9.^=_-]{1,32}$|^[A-Za-z]{2,4}:[A-Za-z0-9.^!]{1,24}$/.test(s))
      .slice(0, 60);
  const requestedYahoo = split(url.searchParams.get("yahoo"));
  const requestedIb = split(url.searchParams.get("ib"));
  const requestedBinance = split(url.searchParams.get("binance"));
  // Yahoo does not serve these; map to the tickers it actually publishes.
  const yahooAliases = new Map([
    ["^US30", "^DJI"],          // Dow Jones Industrial Average
    ["SP:US30", "^DJI"],        // TradingView: Dow 30
    ["SP:SPX", "^GSPC"],        // TradingView: S&P 500
    ["SP:NQ", "^NDX"],          // TradingView: Nasdaq 100
    ["SP:DJI", "^DJI"],         // TradingView: Dow 30 alt
    ["TVC:DJI", "^DJI"],        // TVC: Dow 30
    ["TVC:IXIC", "^IXIC"],      // TVC: Nasdaq Composite
    ["TVC:RUT", "^RUT"],        // TVC: Russell 2000
    ["TVC:VIX", "^VIX"],        // TVC: VIX
    ["TVC:SPX", "^GSPC"],       // TVC: S&P 500
    ["TVC:NQ", "^NDX"],         // TVC: Nasdaq 100
    ["TVC:US30", "^DJI"],       // TVC: Dow 30
  ]);
  const allSymbols = [...requestedYahoo, ...requestedIb, ...requestedBinance];
  const binance = [...new Set(allSymbols.filter(isBinanceSymbol))];
  const ib = [...new Set(allSymbols.filter(isIbSymbol))];
  const yahoo = [...new Set(allSymbols.filter((s) => !isIbSymbol(s) && !isBinanceSymbol(s)))];
  const quotes = {};

  if (binance.length) {
    const take = (rows) => {
      for (const t of rows) {
        const price = Number(t.lastPrice);
        const pct = Number(t.priceChangePercent);
        if (Number.isFinite(price)) quotes[t.symbol] = { price, changePct: Number.isFinite(pct) ? pct : undefined };
      }
    };
    try {
      const q = encodeURIComponent(JSON.stringify(binance));
      const r = await binanceFetch(`/api/v3/ticker/24hr?symbols=${q}`, ua);
      take(await r.json());
    } catch {
      // one bad symbol rejects the whole batch, or the host failed — retry individually
      await Promise.allSettled(
        binance.map(async (sym) => {
          try {
            const rr = await binanceFetch(`/api/v3/ticker/24hr?symbol=${sym}`, ua);
            take([await rr.json()]);
          } catch { /* symbol unavailable */ }
        }),
      );
    }
  }

  // Yahoo Finance batch "spark" endpoint — the v7/quote endpoint now requires
  // auth (401), spark does not. Yahoo stores US class shares with a dash
  // (BRK.B → BRK-B), so a dotted symbol is retried with dashes and the result is
  // keyed back onto the requested ticker. Returns a Map of requested → {price, pct}.
  // Yahoo intermittently drops/429s a batch with no explanation, so retry once
  // after a short delay and keep batches small rather than failing wholesale.
  const fetchSparkMap = async (symbols, attempt = 1) => {
    const out = new Map();
    if (!symbols.length) return out;
    const doFetch = async (list) => {
      try {
        const syms = encodeURIComponent(list.join(","));
        const r = await fetch(`https://query1.finance.yahoo.com/v7/finance/spark?symbols=${syms}`, { headers: ua });
        if (!r.ok) return null;
        const j = await r.json();
        const m = new Map();
        for (const row of j?.spark?.result ?? []) {
          const meta = row?.response?.[0]?.meta;
          const price = typeof meta?.regularMarketPrice === "number" ? meta.regularMarketPrice : undefined;
          const pct = typeof meta?.regularMarketChangePercent === "number" ? meta.regularMarketChangePercent : undefined;
          if (row?.symbol && (Number.isFinite(price) || Number.isFinite(pct))) m.set(row.symbol, { price, pct });
        }
        return m;
      } catch (err) { return null; }
    };
    let m = await doFetch(symbols);
    if (!m && attempt < 2) { await new Promise((res) => setTimeout(res, 400)); m = await doFetch(symbols); }
    if (m) for (const [sym, q] of m) out.set(sym, q);
    // dotted symbols with no direct hit — retry as dashes
    const missing = symbols.filter((s) => !out.has(s) && s.includes("."));
    if (missing.length) {
      const alts = missing.map((s) => s.replace(/\./g, "-"));
      const m2 = await doFetch(alts);
      if (m2) for (let i = 0; i < missing.length; i++) {
        const hit = m2.get(alts[i]);
        if (hit) out.set(missing[i], hit);
      }
    }
    return out;
  };
  const fetchSpark = async (symbols) => {
    if (!symbols.length) return;
    // Translate requested symbols to their Yahoo ticker (^US30 → ^DJI) for
    // the actual request, then key the quote back onto the requested symbol
    // so the watchlist still shows ^US30.
    const pairs = symbols.map((sym) => [sym, yahooAliases.get(sym) ?? sym]);
    const m = await fetchSparkMap(pairs.map(([, y]) => y));
    for (const [sym, ySym] of pairs) {
      const q = m.get(ySym);
      if (q && Number.isFinite(q.price)) quotes[sym] = { price: q.price, changePct: q.pct };
    }
  };

  await fetchSpark(yahoo);

  // IB symbols stay on the bridge; missing or stale quotes are omitted rather
  // than silently substituting delayed Yahoo values.
  // Spot FX has no ticks between Friday's NY close and Sunday's open, so a
  // 3-minute cutoff blanked every pair all weekend. FX therefore stays usable
  // for a week (covers weekends/holidays) and is only *flagged* stale after
  // 3 minutes, so the UI can dim it instead of dropping the row.
  const FX_STALE_MS = 3 * 60_000;
  const FX_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
  const STOCK_STALE_MS = 24 * 60 * 60_000;
  if (ib.length) {
    try {
      const syms = encodeURIComponent(ib.join(","));
      const r = await fetch(`${IB_BRIDGE}/quotes?symbols=${syms}`, { headers: ua });
      if (r.ok) {
        const j = await r.json();
        const now = Date.now();
        for (const [sym, q] of Object.entries(j?.quotes ?? {})) {
          const price = typeof q?.price === "number" ? q.price : undefined;
          const changePct = typeof q?.changePct === "number" ? q.changePct : undefined;
          const t = typeof q?.t === "number" ? q.t : 0;
          const fx = isIbFxSymbol(sym);
          const maxAge = fx ? FX_MAX_AGE_MS : STOCK_STALE_MS;
          if (price === undefined || now - t > maxAge) continue;
          quotes[sym] = {
            price,
            changePct,
            delayed: q?.delayed === true,
            stale: fx && now - t > FX_STALE_MS,
          };
        }
      }
    } catch { /* bridge unreachable */ }
  }

  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ quotes }));
}

function readRequestBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isLoopbackAddr(addr) {
  const a = String(addr || "");
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}

// Order-mutating /api/ib POSTs (place, cancel, flatten, switch paper/live) are
// accepted only from this computer and only as same-origin JSON. The app can
// still be opened read-only over the LAN, but nobody on the network (and no
// other website the browser visits) can trade through the proxy.
function guardIbWrite(req, res) {
  const deny = (status, error) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error }));
  };
  if (!isLoopbackAddr(req.socket.remoteAddress)) {
    deny(403, "Order actions are only accepted on this computer (127.0.0.1). Market data stays available on the LAN.");
    return false;
  }
  const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (site && site !== "same-origin" && site !== "none") {
    deny(403, "Cross-site order request rejected.");
    return false;
  }
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try {
      const u = new URL(String(origin));
      const localHost = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]" || u.hostname === "::1";
      ok = u.protocol === "http:" && localHost && Number(u.port || 80) === PORT;
    } catch { ok = false; }
    if (!ok) {
      deny(403, "Order request origin rejected.");
      return false;
    }
  }
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  if (!ct.startsWith("application/json")) {
    deny(415, "Content-Type must be application/json");
    return false;
  }
  return true;
}

async function handleIb(req, url, res) {
  if (req.method === "POST" && !guardIbWrite(req, res)) return;
  const upstream = IB_BRIDGE + url.pathname.replace(/^\/api\/ib/, "") + (url.search || "");
  // Deep replay history pages IB historical requests and can take a while on a
  // cold cache; other bridge calls keep the tight 25 s timeout.
  const timeoutMs = url.pathname === "/api/ib/history/deep" ? 240_000 : 25_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const init = { method: req.method, signal: controller.signal };
    if (req.method === "POST") {
      init.headers = { "content-type": "application/json" };
      init.body = await readRequestBody(req);
    }
    const r = await fetch(upstream, init);
    const body = await r.text();
    res.writeHead(r.status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(body);
  } catch {
    const timedOut = controller.signal.aborted;
    res.writeHead(timedOut ? 504 : 503, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({
      connected: false,
      error: timedOut
        ? "IB bridge timed out — check the order gateway and the bridge log"
        : "IB bridge not running — start it with: npm run ib",
    }));
  } finally {
    clearTimeout(timer);
  }
}

// Forex Factory publishes a clean weekly JSON calendar used by many terminals.
// Cache it briefly so opening the panel + refreshing doesn't hammer the feed.
const FF_URLS = {
  this: "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
  next: "https://nfs.faireconomy.media/ff_calendar_nextweek.json",
};
const ffCache = new Map(); // week -> { at, body }
const FF_TTL_MS = 15 * 60_000;
const TV_TTL_MS = 5 * 60_000;

async function handleFfCalendar(url, res) {
  const week = url.searchParams.get("week") === "next" ? "next" : "this";
  const force = url.searchParams.get("force") === "1";
  const hit = ffCache.get(week);
  if (!force && hit && Date.now() - hit.at < FF_TTL_MS) {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=60" });
    res.end(hit.body);
    return;
  }
  try {
    const r = await fetch(FF_URLS[week], {
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; multi-chart/1.0)",
        accept: "application/json",
      },
      redirect: "follow",
    });
    const body = await r.text();
    if (!r.ok) {
      // The next-week file is published late; a 404 means "not available yet",
      // not a broken widget. Serve an empty list so the UI can say so.
      if (week === "next" && r.status === 404) {
        ffCache.set(week, { at: Date.now(), body: "[]" });
        res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=60" });
        res.end("[]");
        return;
      }
      throw new Error(`upstream ${r.status}`);
    }
    JSON.parse(body); // reject an HTML error page before caching it
    ffCache.set(week, { at: Date.now(), body });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=60" });
    res.end(body);
  } catch (err) {
    if (hit) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=60" });
      res.end(hit.body);
      return;
    }
    res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "forex factory fetch failed", detail: String(err).slice(0, 200) }));
  }
}

// Forex Factory's public JSON only covers the current week (next week is
// published late). TradingView's calendar answers arbitrary date ranges, which
// is what powers previous weeks/months in the bottom drawer. Requires the
// browser origin/referer headers or its CDN returns 403.
const TV_CAL_URL = "https://economic-calendar.tradingview.com/events";
const tvCache = new Map(); // from|to -> { at, body }

async function handleTvCalendar(url, res) {
  const force = url.searchParams.get("force") === "1";
  const from = new Date(url.searchParams.get("from") || "");
  const to = new Date(url.searchParams.get("to") || "");
  const span = to.getTime() - from.getTime();
  if (!Number.isFinite(span) || span <= 0 || span > 62 * 86_400_000) {
    res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "invalid calendar range (max 62 days)" }));
    return;
  }
  const fromIso = from.toISOString(), toIso = to.toISOString();
  const key = `${fromIso}|${toIso}`;
  const hit = tvCache.get(key);
  if (!force && hit && Date.now() - hit.at < TV_TTL_MS) {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=60" });
    res.end(hit.body);
    return;
  }
  try {
    const target = `${TV_CAL_URL}?${new URLSearchParams({
      from: fromIso, to: toIso, countries: "US,EU,GB,JP,AU,CA,CH,NZ,CN",
    })}`;
    const r = await fetch(target, {
      headers: {
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        accept: "application/json",
        origin: "https://www.tradingview.com",
        referer: "https://www.tradingview.com/",
      },
      redirect: "follow",
    });
    const body = await r.text();
    if (!r.ok) throw new Error(`upstream ${r.status}`);
    const parsed = JSON.parse(body); // reject HTML error pages before caching
    if (!Array.isArray(parsed.result)) throw new Error("calendar result was not a list");
    tvCache.set(key, { at: Date.now(), body });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=60" });
    res.end(body);
  } catch (err) {
    if (hit) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=60" });
      res.end(hit.body);
      return;
    }
    res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "calendar history fetch failed", detail: String(err).slice(0, 200) }));
  }
}

const server = http.createServer((req, res) => {
  void (async () => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (url.pathname === "/api/yahoo-history" && req.method === "GET") {
        await handleYahoo(url, res);
        return;
      }
      if (url.pathname === "/api/quotes" && req.method === "GET") {
        await handleQuotes(url, res);
        return;
      }
      if (url.pathname === "/api/ff-calendar" && req.method === "GET") {
        await handleFfCalendar(url, res);
        return;
      }
      if (url.pathname === "/api/tv-calendar" && req.method === "GET") {
        await handleTvCalendar(url, res);
        return;
      }
      if (url.pathname.startsWith("/api/ib/") && (req.method === "GET" || req.method === "POST")) {
        await handleIb(req, url, res);
        return;
      }
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204).end();
        return;
      }
      const rel = url.pathname === "/" ? "/index.html" : url.pathname;
      const fp = safeJoin(ROOT, decodeURIComponent(rel));
      if (!fp) { res.writeHead(404).end("not found"); return; }
      let st;
      try { st = statSync(fp); } catch { res.writeHead(404).end("not found"); return; }
      if (!st.isFile()) { res.writeHead(404).end("not found"); return; }
      const ct = MIME[extname(fp).toLowerCase()] || "application/octet-stream";
      res.writeHead(200, { "content-type": ct, "content-length": st.size, "cache-control": "no-store" });
      createReadStream(fp).pipe(res);
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("server error: " + String(err).slice(0, 200));
    }
  })();
});

server.listen(PORT, HOST, () => {
  console.log(`Multi-Chart local: http://localhost:${PORT}`);
  if (HOST === "0.0.0.0") console.log(`LAN / Tailscale:   http://<this-machine-ip>:${PORT}  (no auth — trusted networks only)`);
  console.log(`Data: Binance REST/WS (realtime crypto) · IBKR Pro via bridge for stocks/FX · Yahoo spark for indices/commodities`);
});
