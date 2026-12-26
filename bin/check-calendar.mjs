// Live audit for the Forex Factory + TradingView calendar merge.
//   node bin/check-calendar.mjs
//   APP_URL=http://127.0.0.1:8080 node bin/check-calendar.mjs
//
// Fetches this week's real feeds through the app server (force refresh), runs
// the compiled matcher the calendar panel uses (dist/forexfactory.js), and
// fails if a past Forex Factory event is still missing its actual while
// TradingView plainly has a matching row. No saved/hardcoded calendar data.

import { mergeCalendarFeeds } from "../dist/forexfactory.js";

const APP = process.env.APP_URL || "http://127.0.0.1:8080";
const failures = [];
const check = (cond, msg) => {
  if (cond) {
    console.log(`  ok   ${msg}`);
  } else {
    console.log(`  FAIL ${msg}`);
    failures.push(msg);
  }
};

console.log("Live calendar audit — this week's Forex Factory vs TradingView");
const getJson = async (url) => {
  const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.json();
};

const startOfWeek = (d) => {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - x.getDay());
  return x;
};
const toTokens = (s) => String(s)
  .toLowerCase()
  .replace(/\bq\/q\b|\bqoq\b/g, "qq")
  .replace(/\by\/y\b|\byoy\b/g, "yy")
  .replace(/\bm\/m\b|\bmom\b/g, "mm")
  .replace(/[^a-z0-9]+/g, " ")
  .trim()
  .split(/\s+/)
  .filter(Boolean);
const ffNumber = (s) => {
  const m = /^\s*(-?[\d.,]+)\s*([KMBT]?)\s*%?\s*$/i.exec(String(s ?? "").trim());
  if (!m) return null;
  const v = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(v)) return null;
  const scale = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[m[2].toUpperCase()] ?? 1;
  return v * scale;
};
const closeNum = (a, b) => {
  if (a === null || b === null || b === undefined || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b), 1) * 0.12;
};
const COUNTRY_CCY = {
  US: "USD", EU: "EUR", GB: "GBP", JP: "JPY", AU: "AUD", CA: "CAD",
  CH: "CHF", NZ: "NZD", CN: "CNY", DE: "EUR", FR: "EUR", IT: "EUR", ES: "EUR",
};
const fmtNum = (v) => (v === null || v === undefined ? "-" : String(v));

try {
  const from = startOfWeek(new Date());
  const to = new Date(from);
  to.setDate(to.getDate() + 7);
  const qs = new URLSearchParams({ from: from.toISOString(), to: to.toISOString(), force: "1" });
  const [ffRaw, tvRaw] = await Promise.all([
    getJson(`${APP}/api/ff-calendar?week=this&force=1`),
    getJson(`${APP}/api/tv-calendar?${qs.toString()}`),
  ]);
  const ffRows = Array.isArray(ffRaw) ? ffRaw : [];
  const tvRows = Array.isArray(tvRaw?.result) ? tvRaw.result : [];
  check(ffRows.length > 0, `Forex Factory live feed returned ${ffRows.length} rows`);
  check(tvRows.length > 0, `TradingView live feed returned ${tvRows.length} rows`);

  const merged = mergeCalendarFeeds(ffRaw, tvRaw);

  const byMinute = new Map();
  for (const r of tvRows) {
    if (r.actual === null || r.actual === undefined || r.actual === "") continue;
    const ccy = r.currency || COUNTRY_CCY[r.country] || r.country || "";
    const t = new Date(r.date).getTime();
    if (!Number.isFinite(t)) continue;
    const key = `${ccy}|${t}`;
    const list = byMinute.get(key);
    if (list) list.push(r); else byMinute.set(key, [r]);
  }

  const cutoff = Date.now() - 5 * 60_000;
  const past = merged
    .filter((e) => new Date(e.date).getTime() < cutoff)
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  const missing = past.filter((e) => !e.actual);
  console.log(`  info ${past.length} past FF events · ${past.length - missing.length} with actual · ${missing.length} still blank`);

  // Show that the numbers on screen are the live TradingView actuals, merged
  // into Forex Factory's rows on every load.
  const sample = past
    .filter((e) => e.actual && e.country === "USD")
    .slice(-10);
  if (sample.length) {
    console.log("  info latest live USD actuals (FF row <- TV actual):");
    for (const e of sample) console.log(`       ${new Date(e.date).toISOString().slice(11, 16)}Z ${e.title} -> A ${e.actual} (F ${e.forecast || "-"} · P ${e.previous || "-"})`);
  }

  const likely = [];
  const review = [];
  for (const e of missing) {
    const t = new Date(e.date).getTime();
    const cands = byMinute.get(`${e.country}|${t}`) ?? [];
    const bt = new Set(toTokens(e.title));
    const f = ffNumber(e.forecast);
    const p = ffNumber(e.previous);
    const scored = cands.map((c) => {
      const ct = new Set(toTokens(c.title));
      const shared = [...bt].filter((tok) => ct.has(tok));
      const containment = shared.length / Math.max(1, Math.min(bt.size, ct.size));
      const fMatch = closeNum(f, c.forecastRaw);
      const pMatch = closeNum(p, c.previousRaw);
      return { c, shared, containment, fMatch, pMatch };
    }).filter((x) => x.shared.length > 0 || x.fMatch || x.pMatch)
      .sort((a, b) => (b.containment + (b.fMatch ? 1 : 0) + (b.pMatch ? 1 : 0)) - (a.containment + (a.fMatch ? 1 : 0) + (a.pMatch ? 1 : 0)));

    const strong = scored.filter((x) => x.containment >= 0.5 && (x.fMatch || x.pMatch || x.containment === 1));
    const line = `${new Date(e.date).toISOString()} ${e.country} ${e.title} (F ${fmtNum(e.forecast)} · P ${fmtNum(e.previous)})`;
    if (strong.length) {
      likely.push(line);
      console.log("  FAIL past FF row has no actual, but TradingView looks like a match:");
      console.log(`       ${line}`);
      for (const s of strong) {
        console.log(`       TV: ${s.c.title} | A ${s.c.actual}${s.c.unit ? " " + s.c.unit : ""} | match: ${s.fMatch ? "forecast " : ""}${s.pMatch ? "previous " : ""}tokens ${s.shared.join(",")}`);
      }
    } else if (scored.length) {
      review.push(line);
      console.log(`  review ${line} — possible TV row(s): ${scored.map((s) => s.c.title).join("; ")}`);
    }
  }
  console.log(`  info audit: ${likely.length} likely unmerged, ${review.length} to review, ${missing.length - likely.length - review.length} with no TV candidate`);
  check(likely.length === 0, "no likely live calendar actuals left unmerged");
} catch (err) {
  check(false, `live audit failed: ${err?.message || String(err)}`);
}

if (failures.length) {
  console.error(`\n${failures.length} calendar check(s) failed.`);
  process.exit(1);
}
console.log("\nAll live calendar checks passed.");
