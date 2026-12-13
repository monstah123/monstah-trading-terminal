// ────────────────────────────────────────────────────────────────────
// timezone.ts — one global chart timezone, TradingView-style.
//
//   pref = "local"  → the browser's zone (default)
//        = "utc"    → UTC
//        = IANA id  → e.g. "America/New_York"
//
// Persisted in localStorage; panes redraw when it changes. The clock in
// each chart's bottom-right corner opens the picker (which opens upward,
// exactly like TradingView's timezone menu).
// ────────────────────────────────────────────────────────────────────

export const TZ_EVENT = "multi-chart:tz-changed";
const KEY = "multi-chart:timezone:v1";

/** "local", "utc", or an IANA timezone id. */
export type TzPref = string;

let current: TzPref = "local";

function isValidZone(id: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: id }).format(0);
    return true;
  } catch {
    return false;
  }
}

function isPref(v: unknown): v is TzPref {
  return typeof v === "string" && (v === "local" || v === "utc" || isValidZone(v));
}

/** Call once at boot; applies the saved choice (defaults to local time). */
export function initTimezone(): void {
  try {
    const raw = localStorage.getItem(KEY);
    if (isPref(raw)) current = raw;
  } catch { /* private mode — keep local */ }
}

export function tzPref(): TzPref {
  return current;
}

export function setTzPref(pref: TzPref): void {
  if (!isPref(pref)) return;
  current = pref;
  try { localStorage.setItem(KEY, pref); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent(TZ_EVENT, { detail: { pref } }));
}

/** IANA zone used by Intl for the current choice (undefined = browser zone). */
function zoneId(): string | undefined {
  if (current === "local") return undefined;
  if (current === "utc") return "UTC";
  return current;
}

export function localZoneName(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Local";
  } catch {
    return "Local";
  }
}

// ─── formatting ──────────────────────────────────────────────────────
export function formatTime(ms: number, opts: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }): string {
  return new Intl.DateTimeFormat(undefined, { ...opts, timeZone: zoneId() }).format(new Date(ms));
}

export function formatClock(ms: number): string {
  return formatTime(ms, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
}

export function formatDate(ms: number, opts: Intl.DateTimeFormatOptions = { year: "2-digit", month: "short", day: "numeric" }): string {
  return new Intl.DateTimeFormat(undefined, { ...opts, timeZone: zoneId() }).format(new Date(ms));
}

export function formatDateTime(ms: number): string {
  return `${formatDate(ms, { month: "short", day: "numeric" })} ${formatTime(ms)}`;
}

// ─── UTC offsets ─────────────────────────────────────────────────────
const partsFmt = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(zone: string): Intl.DateTimeFormat {
  let f = partsFmt.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    partsFmt.set(zone, f);
  }
  return f;
}

/** Offset from UTC in minutes at `at` (east of UTC is positive). */
function offsetMinutes(pref: TzPref, at = Date.now()): number {
  if (pref === "local") return -new Date(at).getTimezoneOffset();
  const zone = pref === "utc" ? "UTC" : pref;
  const map: Record<string, string> = {};
  for (const p of partsFormatter(zone).formatToParts(new Date(at))) map[p.type] = p.value;
  const asUtc = Date.UTC(+map.year, +map.month - 1, +map.day, +map.hour, +map.minute, +map.second);
  return Math.round((asUtc - at) / 60_000);
}

/** "UTC+2", "UTC-4:30", or just "UTC". */
export function offsetShort(pref: TzPref = current, at = Date.now()): string {
  const mins = offsetMinutes(pref, at);
  if (mins === 0) return "UTC";
  const sign = mins < 0 ? "-" : "+";
  const abs = Math.abs(mins);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

/** "UTC+02:00" — used inside the menu. */
export function offsetLong(pref: TzPref = current, at = Date.now()): string {
  const mins = offsetMinutes(pref, at);
  const sign = mins < 0 ? "-" : "+";
  const abs = Math.abs(mins);
  return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** Human label for the current choice ("Local (Europe/Berlin)", "UTC", …). */
export function prefLabel(pref: TzPref = current): string {
  if (pref === "local") return `Local (${localZoneName()})`;
  if (pref === "utc") return "UTC";
  return pref.replace(/_/g, " ");
}

/** Zone passed to the TradingView widget. */
export function widgetZone(): string {
  if (current === "utc") return "Etc/UTC";
  if (current === "local") {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Etc/UTC"; } catch { return "Etc/UTC"; }
  }
  return current;
}

// ─── zone catalogue ──────────────────────────────────────────────────
const FALLBACK_ZONES = [
  "Africa/Cairo", "Africa/Johannesburg", "Africa/Lagos", "Africa/Nairobi",
  "America/Anchorage", "America/Argentina/Buenos_Aires", "America/Bogota", "America/Chicago",
  "America/Denver", "America/Los_Angeles", "America/Mexico_City", "America/New_York",
  "America/Phoenix", "America/Sao_Paulo", "America/Toronto", "America/Vancouver",
  "Asia/Bangkok", "Asia/Dubai", "Asia/Hong_Kong", "Asia/Jakarta", "Asia/Jerusalem",
  "Asia/Karachi", "Asia/Kolkata", "Asia/Kuala_Lumpur", "Asia/Manila", "Asia/Riyadh",
  "Asia/Seoul", "Asia/Shanghai", "Asia/Singapore", "Asia/Taipei", "Asia/Tehran", "Asia/Tokyo",
  "Atlantic/Azores", "Atlantic/Reykjavik",
  "Australia/Adelaide", "Australia/Brisbane", "Australia/Melbourne", "Australia/Perth", "Australia/Sydney",
  "Europe/Amsterdam", "Europe/Athens", "Europe/Berlin", "Europe/Brussels", "Europe/Bucharest",
  "Europe/Budapest", "Europe/Copenhagen", "Europe/Dublin", "Europe/Helsinki", "Europe/Istanbul",
  "Europe/Lisbon", "Europe/London", "Europe/Madrid", "Europe/Milan", "Europe/Moscow", "Europe/Oslo",
  "Europe/Paris", "Europe/Prague", "Europe/Rome", "Europe/Stockholm", "Europe/Vienna", "Europe/Warsaw",
  "Europe/Zurich",
  "Pacific/Auckland", "Pacific/Fiji", "Pacific/Honolulu",
];

function allZoneIds(): string[] {
  try {
    const fn = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    if (fn) {
      const list = fn("timeZone").filter((z) => z !== "UTC" && z !== "Etc/UTC");
      if (list.length) return [...list].sort();
    }
  } catch { /* older browser — fall back */ }
  return [...FALLBACK_ZONES].sort();
}

const ALL_ZONES = allZoneIds();

function zoneRegion(id: string): string {
  return id.split("/")[0] || "Other";
}

function zoneCity(id: string): string {
  const rest = id.split("/").slice(1).join(" / ");
  return (rest || id).replace(/_/g, " ");
}

let grouped: Array<[string, string[]]> | null = null;
function groupedZones(): Array<[string, string[]]> {
  if (grouped) return grouped;
  const map = new Map<string, string[]>();
  for (const z of ALL_ZONES) {
    const region = zoneRegion(z);
    const arr = map.get(region);
    if (arr) arr.push(z); else map.set(region, [z]);
  }
  const order = ["Africa", "America", "Antarctica", "Arctic", "Asia", "Atlantic", "Australia", "Europe", "Indian", "Pacific"];
  const keys = [...map.keys()].sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    return a.localeCompare(b);
  });
  grouped = keys.map((k) => [k, map.get(k)!] as [string, string[]]);
  return grouped;
}

// ─── picker popover ──────────────────────────────────────────────────
const REFERENCE: Array<[TzPref, string]> = [
  ["local", `Local (${localZoneName()})`],
  ["utc", "UTC"],
];

function menuItem(pref: TzPref, label: string, onPick: (pref: TzPref) => void): HTMLElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "tz-item" + (pref === current ? " active" : "");
  btn.setAttribute("role", "menuitemradio");
  btn.setAttribute("aria-checked", pref === current ? "true" : "false");
  btn.title = pref;
  const name = document.createElement("span");
  name.className = "tz-item-name";
  name.textContent = label;
  const off = document.createElement("span");
  off.className = "tz-item-off";
  off.textContent = offsetShort(pref);
  btn.append(name, off);
  btn.addEventListener("click", () => onPick(pref));
  return btn;
}

/**
 * Open the timezone menu anchored to `anchor` (the clock button).
 * Returns a close function; `onClosed` runs once however it is dismissed.
 */
let activeClose: (() => void) | null = null;

export function openTimezoneMenu(anchor: HTMLElement, onClosed?: () => void): () => void {
  activeClose?.();

  const panel = document.createElement("div");
  panel.id = "tzMenu";
  panel.className = "tz-menu";
  panel.setAttribute("role", "menu");
  panel.setAttribute("aria-label", "chart timezone");

  const head = document.createElement("div");
  head.className = "tz-menu-head";
  const title = document.createElement("span");
  title.textContent = "Timezone";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "tz-menu-close";
  closeBtn.textContent = "×";
  closeBtn.title = "close";
  head.append(title, closeBtn);

  const search = document.createElement("input");
  search.type = "search";
  search.className = "tz-menu-search";
  search.placeholder = "Search city, zone or UTC offset…";
  search.spellcheck = false;
  search.setAttribute("aria-label", "search timezones");

  const list = document.createElement("div");
  list.className = "tz-menu-list";

  panel.append(head, search, list);

  const pick = (pref: TzPref): void => {
    setTzPref(pref);
    closeMenu();
  };

  const render = (query: string): void => {
    list.replaceChildren();
    const q = query.trim().toLowerCase();
    if (!q) {
      const refHead = document.createElement("div");
      refHead.className = "tz-group";
      refHead.textContent = "Reference";
      list.append(refHead);
      for (const [pref, label] of REFERENCE) list.append(menuItem(pref, label, pick));
      for (const [region, zones] of groupedZones()) {
        const gh = document.createElement("div");
        gh.className = "tz-group";
        gh.textContent = region;
        list.append(gh);
        for (const z of zones) list.append(menuItem(z, zoneCity(z), pick));
      }
      return;
    }
    const matches: Array<[TzPref, string]> = [];
    for (const [pref, label] of REFERENCE) {
      if (`${label} ${pref} ${offsetShort(pref)}`.toLowerCase().includes(q)) matches.push([pref, label]);
    }
    for (const z of ALL_ZONES) {
      if (`${z} ${zoneCity(z)} ${offsetShort(z)}`.toLowerCase().includes(q)) matches.push([z, zoneCity(z)]);
      if (matches.length >= 120) break;
    }
    if (!matches.length) {
      const empty = document.createElement("div");
      empty.className = "tz-empty";
      empty.textContent = `No timezone matches “${query.trim()}”`;
      list.append(empty);
      return;
    }
    for (const [pref, label] of matches) list.append(menuItem(pref, label, pick));
  };

  render("");
  search.addEventListener("input", () => render(search.value));
  closeBtn.addEventListener("click", () => closeMenu());

  let closed = false;
  const closeMenu = (): void => {
    if (closed) return;
    closed = true;
    panel.remove();
    document.removeEventListener("pointerdown", onDoc, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", closeMenu);
    window.removeEventListener("scroll", onScroll, true);
    if (activeClose === closeMenu) activeClose = null;
    onClosed?.();
  };
  const onDoc = (e: PointerEvent): void => {
    const t = e.target as Node | null;
    if (t && (panel.contains(t) || anchor.contains(t))) return;
    closeMenu();
  };
  const onKey = (e: KeyboardEvent): void => { if (e.key === "Escape") closeMenu(); };
  const onScroll = (e: Event): void => {
    const t = e.target;
    if (t === document || t === document.documentElement || t === document.body) closeMenu();
  };

  document.body.append(panel);
  // "drop up" like TradingView's clock menu; only drop down when there is
  // clearly more room below the anchor.
  const r = anchor.getBoundingClientRect();
  const pw = panel.offsetWidth;
  const ph = panel.offsetHeight;
  const roomAbove = r.top - 8;
  const roomBelow = window.innerHeight - r.bottom - 8;
  const openUp = roomAbove >= ph || roomAbove >= roomBelow;
  let left = r.right - pw;
  left = Math.max(4, Math.min(left, window.innerWidth - pw - 4));
  let top = openUp ? r.top - ph - 6 : r.bottom + 6;
  top = Math.max(4, Math.min(top, window.innerHeight - ph - 4));
  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.round(top)}px`;

  document.addEventListener("pointerdown", onDoc, true);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", closeMenu);
  window.addEventListener("scroll", onScroll, true);

  activeClose = closeMenu;
  return closeMenu;
}
