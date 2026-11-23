// ────────────────────────────────────────────────────────────────────
// forexfactory.ts — bottom-docked Forex Factory economic calendar.
// Data comes from /api/ff-calendar (server-side proxy + 5-minute cache).
// ────────────────────────────────────────────────────────────────────

type Week = "this" | "next";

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
const WEEK_TTL_MS = 5 * 60_000;

let panelEl: HTMLElement | null = null;
let bodyEl: HTMLElement | null = null;
let noteEl: HTMLElement | null = null;
let currentWeek: Week = "this";
let currency = "ALL";
let impact = "ALL";
let events: FfEvent[] = [];
let loading = false;
let error = "";
let currentLoad = 0;
const seqByWeek: Record<Week, number> = { this: 0, next: 0 };
const cache = new Map<Week, { at: number; events: FfEvent[] }>();

const asText = (v: unknown): string => (typeof v === "string" ? v : "");
const asEvent = (v: unknown): FfEvent | null => {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const title = asText(r.title);
  const country = asText(r.country);
  const date = asText(r.date);
  if (!title || !country || !date || !Number.isFinite(new Date(date).getTime())) return null;
  return {
    title,
    country,
    date,
    impact: asText(r.impact) || "Low",
    forecast: asText(r.forecast),
    previous: asText(r.previous),
    actual: asText(r.actual),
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
  panelEl.querySelectorAll<HTMLElement>(".ff-tab").forEach((el) => {
    el.classList.toggle("active", el.dataset.week === currentWeek);
    el.setAttribute("aria-pressed", el.dataset.week === currentWeek ? "true" : "false");
  });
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
      : currentWeek === "next" && events.length === 0
        ? "Next week · not published yet"
        : `Economic calendar · ${filtered().length} of ${events.length} events`;
  }
  if (loading) {
    const el = document.createElement("div");
    el.className = "ff-loading";
    el.textContent = "Loading Forex Factory calendar…";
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
      ? currentWeek === "next"
        ? "Next week's calendar hasn't been published yet. Try again later."
        : "No events in this week's feed."
      : "No events match these filters.";
    bodyEl.append(el);
    return;
  }

  let lastDay = "";
  const now = Date.now();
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
    row.className = "ff-row" + (currentWeek === "this" && when.getTime() < now ? " past" : "");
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

async function loadWeek(target: Week, nextEl: HTMLElement | null, force = false): Promise<void> {
  const hit = cache.get(target);
  if (!force && hit && Date.now() - hit.at < WEEK_TTL_MS) {
    if (currentWeek === target) {
      events = hit.events;
      loading = false;
      error = "";
      render();
    }
    if (target === "this") updateNextBadge(hit.events, nextEl);
    return;
  }
  const seq = ++seqByWeek[target];
  if (currentWeek === target) {
    loading = true;
    error = "";
    render();
  }
  try {
    const r = await fetch(`/api/ff-calendar?week=${target}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`calendar ${r.status}`);
    const raw: unknown = await r.json();
    if (!Array.isArray(raw)) throw new Error("calendar feed was not a list");
    const list = raw.map(asEvent).filter((e): e is FfEvent => e !== null);
    if (seqByWeek[target] !== seq) return;
    cache.set(target, { at: Date.now(), events: list });
    if (target === "this") updateNextBadge(list, nextEl);
    if (currentWeek === target) {
      events = list;
      loading = false;
      error = "";
      render();
    }
  } catch (err) {
    if (seqByWeek[target] !== seq) return;
    if (currentWeek === target) {
      loading = false;
      error = (err as Error).message.slice(0, 120);
      render();
    }
  }
}

export function initForexFactory(opts: { button: HTMLButtonElement; next?: HTMLElement | null }): void {
  const button = opts.button;
  const nextEl = opts.next ?? null;

  const panel = document.createElement("aside");
  panel.className = "ff-panel";
  panel.id = "ffPanel";
  panel.setAttribute("aria-label", "Forex Factory economic calendar");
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
  for (const [week, label] of [["this", "This week"], ["next", "Next week"]] as const) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "ff-tab";
    tab.textContent = label;
    tab.dataset.week = week;
    tab.addEventListener("click", () => {
      if (currentWeek === week) return;
      currentWeek = week;
      events = [];
      void loadWeek(week, nextEl);
      render();
    });
    weekNav.append(tab);
  }

  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.className = "ff-icon-btn";
  refresh.textContent = "↻";
  refresh.title = "refresh Forex Factory calendar";
  refresh.addEventListener("click", () => {
    cache.delete(currentWeek);
    void loadWeek(currentWeek, nextEl, true);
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

  head.append(title, weekNav, refresh, link, close);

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
  foot.textContent = "Times shown in your local timezone · Source: Forex Factory weekly feed";

  panel.append(head, filters, bodyEl, foot);
  document.body.append(panel);
  panelEl = panel;

  const setOpen = (open: boolean): void => {
    panel.classList.toggle("open", open);
    button.classList.toggle("pressed", open);
    button.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      void loadWeek(currentWeek, nextEl); // cache-aware
      render();
    }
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
  void loadWeek("this", nextEl);
  render();
}
