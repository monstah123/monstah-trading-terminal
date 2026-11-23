// ────────────────────────────────────────────────────────────────────
// forexfactory.ts — bottom-docked economic calendar.
// Current week uses Forex Factory's public weekly JSON; other weeks use
// TradingView's calendar (via local proxies, both cached for 5 minutes).
// Forex Factory publishes no historical feed and its calendar page sits
// behind Cloudflare, so TradingView covers past/future week navigation.
// ────────────────────────────────────────────────────────────────────

type Source = "Forex Factory" | "TradingView";
type WeekTab = "prev" | "this" | "next" | null;

interface FfEvent {
  title: string;
  country: string;
  date: string;
  impact: string;
  forecast: string;
  previous: string;
  actual: string;
}

const CURRENCIES = ["ALL", "USD", "EUR", "GBP", "JPY", "AUD", "CAD", "CHF", "CNY", "NZD"];
const IMPACTS = ["ALL", "High", "Medium", "Low"];
const COUNTRY_CCY: Record<string, string> = {
  US: "USD", EU: "EUR", GB: "GBP", JP: "JPY", AU: "AUD", CA: "CAD",
  CH: "CHF", NZ: "NZD", CN: "CNY", DE: "EUR", FR: "EUR", IT: "EUR", ES: "EUR",
};
const WEEK_TTL_MS = 5 * 60_000;

function startOfWeek(d: Date): Date {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - x.getDay()); // Sunday, matching Forex Factory weeks
  return x;
}
function addDays(d: Date, days: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
}
function weekKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function rangeLabel(d: Date): string {
  const end = addDays(d, 6);
  const fmt = (x: Date) => x.toLocaleDateString([], { month: "short", day: "numeric" });
  return `${fmt(d)} – ${fmt(end)}, ${end.getFullYear()}`;
}

const todayStart = startOfWeek(new Date());
let weekStart = new Date(todayStart);
// Default view: medium-impact US events — the usual day-trader shortlist.
let currency = "USD";
let impact = "Medium";
let events: FfEvent[] = [];
let source: Source = "Forex Factory";
let loading = false;
let error = "";
let loadSeq = 0;
const cache = new Map<string, { at: number; events: FfEvent[]; source: Source }>();

let panelEl: HTMLElement | null = null;
let bodyEl: HTMLElement | null = null;
let noteEl: HTMLElement | null = null;
let rangeEl: HTMLElement | null = null;

const asText = (v: unknown): string => (typeof v === "string" ? v : "");
const asEvent = (v: unknown): FfEvent | null => {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const title = asText(r.title);
  const date = asText(r.date);
  if (!title || !date || !Number.isFinite(new Date(date).getTime())) return null;
  return {
    title,
    country: asText(r.country),
    date,
    impact: asText(r.impact) || "Low",
    forecast: asText(r.forecast),
    previous: asText(r.previous),
    actual: asText(r.actual),
  };
};

/** TradingView's calendar has numbers + units instead of FF's strings. */
const tvValue = (value: unknown, unit: string): string => {
  if (value === null || value === undefined || value === "") return "";
  const text = typeof value === "number" ? String(Math.round(value * 100) / 100) : String(value);
  const u = unit.trim();
  return !u ? text : u === "%" ? `${text}%` : `${text} ${u}`;
};

const asTvEvent = (v: unknown): FfEvent | null => {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const title = asText(r.title);
  const date = asText(r.date);
  if (!title || !date || !Number.isFinite(new Date(date).getTime())) return null;
  const importance = Number(r.importance);
  const level = importance >= 1 ? "High" : importance === 0 ? "Medium" : "Low";
  return {
    title,
    country: asText(r.currency) || COUNTRY_CCY[asText(r.country)] || asText(r.country) || "ALL",
    date,
    impact: /holiday/i.test(title) ? "Holiday" : level,
    forecast: tvValue(r.forecast, asText(r.unit)),
    previous: tvValue(r.previous, asText(r.unit)),
    actual: tvValue(r.actual, asText(r.unit)),
  };
};

const impactClass = (value: string): string => {
  const v = value.toLowerCase();
  return v === "high" || v === "medium" || v === "low" || v === "holiday" ? v : "low";
};

function formatTime(d: Date): string {
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function dayLabel(d: Date): string {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diff = Math.round((day.getTime() - start.getTime()) / 86_400_000);
  const date = d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  if (diff === 0) return `Today · ${date}`;
  if (diff === 1) return `Tomorrow · ${date}`;
  return date;
}

function currentTab(): WeekTab {
  const days = Math.round((weekStart.getTime() - todayStart.getTime()) / 86_400_000);
  return days === 0 ? "this" : days === 7 ? "next" : days === -7 ? "prev" : null;
}

function filtered(): FfEvent[] {
  return events
    .filter((e) => currency === "ALL" || e.country === currency)
    .filter((e) => {
      if (impact === "ALL") return true;
      const cls = impactClass(e.impact);
      return cls === impact.toLowerCase() || (impact === "Low" && cls === "holiday");
    })
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
}

function render(): void {
  if (!bodyEl || !panelEl) return;
  const tab = currentTab();
  panelEl.querySelectorAll<HTMLElement>(".ff-tab").forEach((el) => {
    const active = el.dataset.week === tab;
    el.classList.toggle("active", active);
    el.setAttribute("aria-pressed", active ? "true" : "false");
  });
  if (rangeEl) rangeEl.textContent = rangeLabel(weekStart);
  panelEl.querySelectorAll<HTMLElement>(".ff-filter").forEach((el) => {
    const group = el.dataset.group;
    const active = group === "ccy" ? el.dataset.value === currency : el.dataset.value === impact;
    el.classList.toggle("active", active);
    el.setAttribute("aria-pressed", active ? "true" : "false");
  });

  bodyEl.textContent = "";
  if (noteEl) {
    noteEl.textContent = loading
      ? "Loading weekly calendar…"
      : `${filtered().length} of ${events.length} events · ${source}`;
  }
  if (loading) {
    const el = document.createElement("div");
    el.className = "ff-loading";
    el.textContent = `Loading ${rangeLabel(weekStart)}…`;
    bodyEl.append(el);
    return;
  }
  if (error) {
    const el = document.createElement("div");
    el.className = "ff-error";
    el.textContent = `${error} — press ↻ to retry.`;
    bodyEl.append(el);
    return;
  }

  const list = filtered();
  if (list.length === 0) {
    const el = document.createElement("div");
    el.className = "ff-empty";
    el.textContent = events.length === 0
      ? "No events published for this week yet. Try again closer to the date."
      : "No events match these filters.";
    bodyEl.append(el);
    return;
  }

  let lastDay = "";
  const now = Date.now();
  const dimPast = weekKey(weekStart) === weekKey(new Date());
  for (const event of list) {
    const when = new Date(event.date);
    const key = dayLabel(when);
    if (key !== lastDay) {
      lastDay = key;
      const head = document.createElement("div");
      head.className = "ff-day";
      head.textContent = key;
      bodyEl.append(head);
    }

    const row = document.createElement("div");
    row.className = "ff-row" + (dimPast && when.getTime() < now ? " past" : "");
    row.title = `${event.country} · ${event.title} · ${event.impact} impact`;

    const time = document.createElement("span");
    time.className = "ff-time";
    time.textContent = formatTime(when);

    const ccy = document.createElement("span");
    ccy.className = "ff-ccy";
    ccy.textContent = event.country;

    const bars = document.createElement("span");
    bars.className = `ff-impact ${impactClass(event.impact)}`;
    bars.title = `${event.impact} impact`;
    bars.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));

    const title = document.createElement("span");
    title.className = "ff-event";
    title.textContent = event.title;

    const vals = document.createElement("span");
    vals.className = "ff-vals";
    const addValue = (label: string, value: string, cls?: string): void => {
      if (!value) return;
      const wrap = document.createElement("span");
      if (cls) wrap.className = cls;
      wrap.append(document.createTextNode(label));
      const b = document.createElement("b");
      b.textContent = value;
      wrap.append(b);
      vals.append(wrap);
    };
    addValue("A ", event.actual, "ff-actual");
    addValue("F ", event.forecast);
    addValue("P ", event.previous);

    row.append(time, ccy, bars, title, vals);
    bodyEl.append(row);
  }
}

function updateNextBadge(list: FfEvent[], nextEl: HTMLElement | null): void {
  if (!nextEl) return;
  const now = Date.now();
  const next = list
    .filter((e) => new Date(e.date).getTime() >= now && ["high", "medium"].includes(impactClass(e.impact)))
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())[0];
  if (!next) {
    nextEl.textContent = "";
    nextEl.title = "";
    return;
  }
  const when = new Date(next.date);
  nextEl.textContent = `${next.country} ${formatTime(when)} · ${next.impact}`;
  nextEl.title = `Next market mover: ${next.country} ${next.title} — ${dayLabel(when)} ${formatTime(when)} (${next.impact} impact)`;
}

function apply(list: FfEvent[], from: Source, key: string, seq: number, nextEl: HTMLElement | null): void {
  if (seq !== loadSeq) return; // a newer week was selected while this loaded
  cache.set(key, { at: Date.now(), events: list, source: from });
  events = list;
  source = from;
  loading = false;
  error = "";
  if (key === weekKey(todayStart)) updateNextBadge(list, nextEl);
  render();
}

async function loadWeek(nextEl: HTMLElement | null, force = false): Promise<void> {
  const key = weekKey(weekStart);
  const seq = ++loadSeq;
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < WEEK_TTL_MS) {
    if (seq !== loadSeq) return;
    events = hit.events;
    source = hit.source;
    loading = false;
    error = "";
    render();
    return;
  }
  loading = true;
  error = "";
  render();

  // Only the live week has a Forex Factory feed. Try it first so the view the
  // user already knows stays identical, then fall back to TradingView.
  if (key === weekKey(todayStart)) {
    try {
      const r = await fetch("/api/ff-calendar?week=this", { cache: "no-store" });
      if (r.ok) {
        const raw: unknown = await r.json();
        if (Array.isArray(raw) && raw.length > 0) {
          apply(raw.map(asEvent).filter((e): e is FfEvent => e !== null), "Forex Factory", key, seq, nextEl);
          return;
        }
      }
    } catch { /* fall through to TradingView */ }
  }

  try {
    const from = weekStart.toISOString();
    const to = addDays(weekStart, 7).toISOString();
    const r = await fetch(`/api/tv-calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`calendar ${r.status}`);
    const raw: unknown = await r.json();
    const rows = (raw as { result?: unknown })?.result;
    if (!Array.isArray(rows)) throw new Error("calendar feed was not a list");
    apply(rows.map(asTvEvent).filter((e): e is FfEvent => e !== null), "TradingView", key, seq, nextEl);
  } catch (err) {
    if (seq !== loadSeq) return;
    loading = false;
    error = (err as Error).message.slice(0, 120);
    render();
  }
}

function goToWeek(nextEl: HTMLElement | null, days: number): void {
  weekStart = addDays(weekStart, days);
  void loadWeek(nextEl);
  render();
}

export function initForexFactory(opts: { button: HTMLButtonElement; next?: HTMLElement | null }): void {
  const button = opts.button;
  const nextEl = opts.next ?? null;

  const panel = document.createElement("aside");
  panel.className = "ff-panel";
  panel.id = "ffPanel";
  panel.setAttribute("aria-label", "Economic calendar");
  panel.addEventListener("click", (e) => e.stopPropagation());

  const head = document.createElement("div");
  head.className = "ff-head";
  const title = document.createElement("span");
  title.className = "ff-title";
  const note = document.createElement("small");
  noteEl = note;
  title.append(document.createTextNode("Forex Factory"), note);

  const weekNav = document.createElement("div");
  weekNav.className = "ff-week";
  const nav = (label: string, tip: string, days: number, cls = "ff-nav-btn"): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = label;
    b.title = tip;
    b.addEventListener("click", () => goToWeek(nextEl, days));
    return b;
  };
  weekNav.append(
    nav("«", "back 4 weeks", -28),
    nav("‹", "previous week", -7),
  );
  const range = document.createElement("button");
  range.type = "button";
  range.className = "ff-range";
  range.title = "jump to this week";
  range.addEventListener("click", () => goToWeek(nextEl, Math.round((todayStart.getTime() - weekStart.getTime()) / 86_400_000)));
  rangeEl = range;
  weekNav.append(
    range,
    nav("›", "next week", 7),
    nav("»", "forward 4 weeks", 28),
  );

  const tabs = document.createElement("div");
  tabs.className = "ff-week ff-tabs";
  for (const [week, label, days] of [["prev", "Last week", -7], ["this", "This week", 0], ["next", "Next week", 7]] as const) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "ff-tab";
    tab.textContent = label;
    tab.dataset.week = week;
    tab.addEventListener("click", () => goToWeek(nextEl, Math.round((todayStart.getTime() + days * 86_400_000 - weekStart.getTime()) / 86_400_000)));
    tabs.append(tab);
  }

  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.className = "ff-icon-btn";
  refresh.textContent = "↻";
  refresh.title = "refresh calendar";
  refresh.addEventListener("click", () => {
    cache.delete(weekKey(weekStart));
    void loadWeek(nextEl, true);
  });

  const link = document.createElement("a");
  link.className = "ff-link";
  link.href = "https://www.forexfactory.com/calendar";
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = "ForexFactory ↗";

  const close = document.createElement("button");
  close.type = "button";
  close.className = "ff-icon-btn";
  close.textContent = "×";
  close.title = "close calendar";

  head.append(title, weekNav, tabs, refresh, link, close);

  const filters = document.createElement("div");
  filters.className = "ff-filters";
  const addFilter = (group: "ccy" | "impact", label: string, value: string, cls = ""): void => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `ff-filter ${cls}`;
    b.textContent = label;
    b.dataset.group = group;
    b.dataset.value = value;
    b.addEventListener("click", () => {
      if (group === "ccy") currency = value;
      else impact = value;
      render();
    });
    filters.append(b);
  };
  const ccyLabel = document.createElement("span");
  ccyLabel.className = "ff-filter-label";
  ccyLabel.textContent = "Currency";
  filters.append(ccyLabel);
  for (const c of CURRENCIES) addFilter("ccy", c === "ALL" ? "All" : c, c);
  const impactLabel = document.createElement("span");
  impactLabel.className = "ff-filter-label";
  impactLabel.textContent = "Impact";
  impactLabel.style.marginLeft = "8px";
  filters.append(impactLabel);
  for (const i of IMPACTS) addFilter("impact", i === "ALL" ? "All" : i, i, `impact-${i.toLowerCase()}`);

  bodyEl = document.createElement("div");
  bodyEl.className = "ff-body";

  const foot = document.createElement("div");
  foot.className = "ff-foot";
  foot.textContent = "‹ / › step a week · « / » step a month · times shown in your local timezone";

  panel.append(head, filters, bodyEl, foot);
  document.body.append(panel);
  panelEl = panel;

  const setOpen = (open: boolean): void => {
    panel.classList.toggle("open", open);
    button.classList.toggle("pressed", open);
    button.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) void loadWeek(nextEl); // cache-aware
  };

  close.addEventListener("click", () => setOpen(false));
  button.addEventListener("click", () => setOpen(!panel.classList.contains("open")));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && panel.classList.contains("open")) setOpen(false);
  });
  document.addEventListener("pointerdown", (e) => {
    if (!panel.classList.contains("open")) return;
    const t = e.target;
    if (t instanceof Node && (panel.contains(t) || button.contains(t))) return;
    setOpen(false);
  });

  // Fetch once so the status-bar badge can show the next high/medium event.
  void loadWeek(nextEl);
  render();
}
