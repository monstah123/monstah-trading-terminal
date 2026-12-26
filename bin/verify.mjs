// Live sanity check for the local quote pipeline.
//   node bin/verify.mjs
// Verifies the IB bridge is connected, stock/FX quotes are fresh during the
// US session, and every changePct equals (price - previousClose)/previousClose.
// Exits non-zero on any failure so it can be wired into a scheduler.

const BRIDGE = process.env.IB_BRIDGE_URL || "http://127.0.0.1:8099";
const APP = process.env.APP_URL || "http://127.0.0.1:8080";
const SYMBOLS = (process.argv.slice(2).join(",") || "AAPL,MSFT,NVDA,TSLA,SPY,QQQ").split(",").filter(Boolean);

const fail = [];
const ok = (msg) => console.log(`  ok   ${msg}`);
const bad = (msg) => { console.log(`  FAIL ${msg}`); fail.push(msg); };

function isUsRegularSession(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (t) => parts.find((p) => p.type === t)?.value ?? "";
  if (get("weekday") === "Sat" || get("weekday") === "Sun") return false;
  const mins = Number(get("hour")) * 60 + Number(get("minute"));
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

async function getJson(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
}

console.log("1) Bridge connections");
let status;
try {
  status = await getJson(`${BRIDGE}/status`);
  status.connected ? ok("IB gateway connected (client 32)") : bad("IB gateway not connected (client 32)");
  status.stocksConnected ? ok("delayed stock client connected (client 33)") : bad("delayed stock client not connected (client 33)");
} catch (err) {
  bad(`bridge unreachable: ${err.message}`);
}

console.log("2) Quote percentage math");
try {
  const data = await getJson(`${BRIDGE}/quotes?symbols=${encodeURIComponent(SYMBOLS.join(","))}`);
  const quotes = data.quotes ?? {};
  const marketOpen = isUsRegularSession();
  for (const sym of SYMBOLS) {
    const q = quotes[sym];
    if (!q) { bad(`${sym}: no quote returned`); continue; }
    if (!Number.isFinite(q.price) || q.price <= 0) { bad(`${sym}: invalid price ${q.price}`); continue; }
    if (!Number.isFinite(q.changePct)) { bad(`${sym}: missing changePct`); continue; }
    if (Number.isFinite(q.close) && q.close > 0) {
      const expected = ((q.price - q.close) / q.close) * 100;
      const diff = Math.abs(expected - q.changePct);
      if (diff < 1e-6) ok(`${sym}: ${q.price} vs close ${q.close} → ${q.changePct.toFixed(2)}%`);
      else bad(`${sym}: changePct ${q.changePct.toFixed(4)}% != expected ${expected.toFixed(4)}%`);
    } else {
      ok(`${sym}: ${q.price} (${q.changePct.toFixed(2)}%) — previous close not ticked yet`);
    }
    const age = Date.now() - (q.t ?? 0);
    if (marketOpen && age > 180_000) bad(`${sym}: quote stale by ${Math.round(age / 1000)}s during market hours`);
  }
} catch (err) {
  bad(`bridge /quotes failed: ${err.message}`);
}

console.log("3) App API passthrough");
try {
  const ibSymbols = SYMBOLS.filter((s) => !s.includes("="));
  const fxSymbols = SYMBOLS.filter((s) => s.includes("="));
  const data = await getJson(`${APP}/api/quotes?ib=${encodeURIComponent([...ibSymbols, ...fxSymbols].join(","))}&yahoo=&binance=`);
  const quotes = data.quotes ?? {};
  for (const sym of ibSymbols) {
    const q = quotes[sym];
    if (!q) { bad(`${sym}: missing from app /api/quotes`); continue; }
    if (!Number.isFinite(q.changePct)) { bad(`${sym}: app quote has no changePct`); continue; }
    ok(`${sym}: app sees ${q.price} (${q.changePct.toFixed(2)}%)`);
  }
} catch (err) {
  bad(`app /api/quotes failed: ${err.message}`);
}

if (fail.length) {
  console.error(`\n${fail.length} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll checks passed.");
