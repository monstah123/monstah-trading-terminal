// ────────────────────────────────────────────────────────────────────
// Multi-Chart — orchestrator: toolbar, grid layout, hotkeys, import/export
// ────────────────────────────────────────────────────────────────────

import { ChartPane } from "./pane.js";
import { TVPane } from "./tvpane.js";
import { DEFAULT_SYMBOLS, SYMBOL_GROUPS, TF, STORAGE_KEY_LAYOUT } from "./constants.js";
import { PALETTE, WIDTHS, CLICK_COUNT } from "./drawtools.js";
import type { ToolId } from "./drawtools.js";
import { initWatchlist } from "./watchlist.js";
import { initAlertsPanel } from "./alerts.js";
import { initForexFactory } from "./forexfactory.js";
import { initTheme, setTheme, themeId, THEMES } from "./theme.js";
import type { PaneKind, Timeframe } from "./types.js";

/** Both pane engines expose the same small surface used by the workspace. */
type WorkspacePane = ChartPane | TVPane;

type Layout = { cols: number; rows: number; label: string };
const LAYOUTS: Record<string, Layout> = {
  "1×1": { cols: 1, rows: 1, label: "1 chart" },
  "2×1": { cols: 1, rows: 2, label: "2 charts stacked" },
  "1×2": { cols: 2, rows: 1, label: "2 charts side-by-side" },
  "2×2": { cols: 2, rows: 2, label: "4 charts (2×2)" },
  "3×2": { cols: 3, rows: 2, label: "6 charts (3×2)" },
};
const LAYOUT_ORDER = ["1×1", "2×1", "1×2", "2×2", "3×2"];

const state = {
  panes: [] as WorkspacePane[],
  layoutKey: "2×2",
  lastTimeframe: "1m" as Timeframe,
  status: "" as string,
};

const viewport = document.getElementById("viewport")!;
const symbolInput = document.getElementById("symbolInput") as HTMLInputElement;
const symbolList = document.getElementById("symbolList") as HTMLDataListElement;
const timeframeRow = document.getElementById("timeframeRow") as HTMLElement;
const layoutRow = document.getElementById("layoutRow") as HTMLElement;
const statusText = document.getElementById("statusText") as HTMLElement;

// Absolutely-positioned rails (drawing toolbar, watchlist, alerts) need the real
// topbar/footer heights: on a phone the topbar wraps to three rows.
const topbarEl = document.querySelector("header.topbar") as HTMLElement | null;
const statusbarEl = document.querySelector("footer.statusbar") as HTMLElement | null;
function syncChromeHeights(): void {
  const s = document.documentElement.style;
  if (topbarEl) s.setProperty("--topbar-h", `${Math.round(topbarEl.getBoundingClientRect().height)}px`);
  if (statusbarEl) s.setProperty("--statusbar-h", `${Math.round(statusbarEl.getBoundingClientRect().height)}px`);
}
syncChromeHeights();
window.addEventListener("resize", syncChromeHeights);
window.addEventListener("orientationchange", () => window.setTimeout(syncChromeHeights, 200));
if (typeof ResizeObserver !== "undefined") {
  const chromeRO = new ResizeObserver(syncChromeHeights);
  if (topbarEl) chromeRO.observe(topbarEl);
  if (statusbarEl) chromeRO.observe(statusbarEl);
}
const addPaneBtn = document.getElementById("addPaneBtn") as HTMLElement;
const exportBtn = document.getElementById("exportBtn") as HTMLButtonElement;
const importBtn = document.getElementById("importBtn") as HTMLButtonElement;
const importFile = document.getElementById("importFile") as HTMLInputElement;
// Global Matrix toggle lives with the other appearance controls (next to the
// theme picker) so the right-hand action group stays exactly as it was.
const matrixBtn = document.createElement("button");
matrixBtn.id = "matrixBtn";
matrixBtn.className = "btn sm";
matrixBtn.textContent = "M";
matrixBtn.title = "toggle Matrix neon-green colors on all native panes";
matrixBtn.setAttribute("aria-label", "toggle Matrix colors on all native panes");
matrixBtn.setAttribute("aria-pressed", "false");

// Watchlist is toggled from pane headers (WL button) by clicking the topbar
// button programmatically — reuses the existing handler, no API changes.
function toggleWatchlist(): void {
  const btn = document.getElementById("watchlistBtn") as HTMLButtonElement | null;
  btn?.click();
}
const panToggleBtn = document.createElement("button");
panToggleBtn.id = "panToggleBtn";
panToggleBtn.className = "btn";
panToggleBtn.title = "vertical price panning — left-drag up/down on the chart body; hold Shift to scroll horizontally instead";
panToggleBtn.textContent = "↕ Pan";
// vertical panning is on by default: left-click + drag up/down on any chart
panToggleBtn.classList.toggle("active", true);
for (const p of state.panes) p.setPricePanMode(true);

function setStatus(msg: string): void {
  state.status = msg;
  statusText.textContent = msg;
}

// ─── symbol datalist (kept — used by browser autocomplete as well) ────
for (const s of DEFAULT_SYMBOLS) {
  const opt = document.createElement("option");
  opt.value = s;
  symbolList.append(opt);
}

// ─── shared dropdown helper ───────────────────────────────────────────
function makeDropdown(toggleLabel: string, title: string, buildPanel: (panel: HTMLElement) => void): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "dd";
  const toggle = document.createElement("button");
  toggle.className = "btn dd-toggle";
  toggle.title = title;
  toggle.textContent = toggleLabel;
  toggle.setAttribute("aria-expanded", "false");
  const panel = document.createElement("div");
  panel.className = "dd-panel";
  panel.setAttribute("role", "menu");

  toggle.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = wrap.classList.toggle("open");
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    closeOtherDropdowns(open ? wrap : null);
  });
  wrap.append(toggle, panel);
  buildPanel(panel);
  return wrap;
}

const openDropdowns = (): HTMLElement[] => Array.from(document.querySelectorAll(".dd.open"));
function closeOtherDropdowns(except: HTMLElement | null): void {
  for (const d of openDropdowns()) {
    if (d !== except) { d.classList.remove("open"); d.querySelector(".dd-toggle")?.setAttribute("aria-expanded", "false"); }
  }
}
document.addEventListener("click", () => closeOtherDropdowns(null));

// ─── timeframe buttons ────────────────────────────────────────────────
for (const t of TF) {
  const btn = document.createElement("button");
  btn.className = "btn tf-btn";
  btn.textContent = t.label;
  btn.dataset.tf = t.key;
  btn.setAttribute("aria-pressed", t.key === state.lastTimeframe ? "true" : "false");
  btn.addEventListener("click", () => {
    state.lastTimeframe = t.key;
    for (const b of Array.from(timeframeRow.querySelectorAll(".btn"))) {
      b.setAttribute("aria-pressed", (b as HTMLElement).dataset.tf === t.key ? "true" : "false");
    }
    for (const p of state.panes) p.setTimeframe(t.key);
  });
  timeframeRow.append(btn);
}

// ─── grouped symbol picker (choose-from dropdown next to the input) ───
{
  const picker = makeDropdown("▾", "Choose from default symbols", (panel) => {
    for (const grp of SYMBOL_GROUPS) {
      const h = document.createElement("div");
      h.className = "dd-group";
      h.textContent = grp.group;
      panel.append(h);
      for (const sym of grp.symbols) {
        const item = document.createElement("button");
        item.className = "dd-item";
        item.textContent = sym;
        item.addEventListener("click", (e) => {
          e.stopPropagation();
          chooseSymbol(sym);
          closeOtherDropdowns(null);
        });
        panel.append(item);
      }
    }
  });
  picker.style.marginLeft = "2px";
  symbolInput.parentElement?.append(picker);
}

// ─── layout dropdown ("pick how many charts", TradingView-style) ─────
function glyph(cols: number, rows: number, active: Record<string, boolean>): HTMLElement {
  const g = document.createElement("span");
  g.className = "layout-glyph";
  g.style.gridTemplateColumns = `repeat(${cols}, 12px)`;
  g.style.gridTemplateRows = `repeat(${rows}, 8px)`;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cell = document.createElement("span");
      if (active[`${r},${c}`]) cell.className = "on";
      g.append(cell);
    }
  }
  return g;
}

// Create a glyph for the current layout to show on the dropdown toggle
function currentLayoutGlyph(): HTMLElement {
  const { cols, rows } = LAYOUTS[state.layoutKey];
  let glyphActive: Record<string, boolean> = {};
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      glyphActive[`${r},${c}`] = true;
    }
  }
  return glyph(cols, rows, glyphActive);
}

{
  // Create the dropdown toggle with a glyph that updates
  const toggleLabel = document.createElement("span");
  toggleLabel.className = "layout-toggle-label";
  toggleLabel.style.display = "inline-flex";
  toggleLabel.style.alignItems = "center";
  toggleLabel.style.gap = "6px";
  toggleLabel.append(currentLayoutGlyph(), document.createTextNode("Charts ▾"));

  const layoutDD = makeDropdown("", "Choose how many charts to show", (panel) => {
    for (const key of LAYOUT_ORDER) {
      const L = LAYOUTS[key];
      const item = document.createElement("button");
      item.className = "dd-item layout-dd-item";
      item.dataset.layout = key;
      let glyphActive: Record<string, boolean> = {};
      if (key === "1×1") glyphActive = { "0,0": true };
      else if (key === "2×1") glyphActive = { "0,0": true, "1,0": true }; // stacked (vertical)
      else if (key === "1×2") glyphActive = { "0,0": true, "0,1": true }; // side-by-side (horizontal)
      else if (key === "2×2") glyphActive = { "0,0": true, "0,1": true, "1,0": true, "1,1": true };
      else if (key === "3×2") {
        for (let r = 0; r < 2; r++) for (let c = 0; c < 3; c++) glyphActive[`${r},${c}`] = true;
      }
      const g = glyph(L.cols, L.rows, glyphActive);
      const label = document.createElement("span");
      // Clearer labels showing orientation
      const orientationLabel = key === "1×2" ? " (horizontal)" : key === "2×1" ? " (vertical)" : "";
      label.textContent = L.label + orientationLabel;
      item.append(g, label);
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        // User explicitly chose a layout — reset expandedHidden so auto-layout works again
        expandedHidden = false;
        try { localStorage.setItem(VIS_KEY, "0"); } catch { /* ignore */ }
        applyLayout(key);
        // Update the toggle button glyph
        toggleLabel.innerHTML = "";
        toggleLabel.append(currentLayoutGlyph(), document.createTextNode("Charts ▾"));
        closeOtherDropdowns(null);
      });
      panel.append(item);
    }
  });
  // Replace the toggle button's content with our custom label
  const toggleBtn = layoutDD.querySelector(".dd-toggle") as HTMLButtonElement;
  toggleBtn.innerHTML = "";
  toggleBtn.append(toggleLabel);
  layoutRow.append(layoutDD);
}

// ─── whole-workspace fullscreen button ────────────────────────────────
{
  const fsBtn = document.createElement("button");
  fsBtn.className = "btn";
  fsBtn.id = "workspaceFsBtn";
  fsBtn.title = "fullscreen the whole workspace (F11)";
  fsBtn.textContent = "⛶";
  fsBtn.addEventListener("click", () => toggleWorkspaceFullscreen());
  layoutRow.append(fsBtn);
  // vertical price pan toggle
  panToggleBtn.addEventListener("click", () => {
    const on = state.panes.length > 0 ? !state.panes[0].isPricePanMode() : true;
    for (const p of state.panes) p.setPricePanMode(on);
    panToggleBtn.classList.toggle("active", on);
    panToggleBtn.textContent = on ? "↕ Pan ✓" : "↕ Pan";
    setStatus(on ? "Price-axis vertical panning enabled — left-drag up/down on any chart" : "Price-axis vertical panning disabled");
  });
  layoutRow.append(panToggleBtn);
}
function toggleWorkspaceFullscreen(): void {
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => setStatus("Could not exit fullscreen"));
  } else {
    void document.documentElement.requestFullscreen().catch(() => setStatus("Fullscreen request was denied"));
  }
}

// ─── theme picker ─────────────────────────────────────────────────────
initTheme();
{
  let themeDD!: HTMLElement;
  function markThemeChoice(): void {
    themeDD.querySelectorAll<HTMLElement>(".dd-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.theme === themeId());
    });
  }
  themeDD = makeDropdown("🎨", "chart theme", (panel) => {
    for (const t of THEMES) {
      const item = document.createElement("button");
      item.className = "dd-item";
      item.dataset.theme = t.id;
      item.textContent = t.label;
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        setTheme(t.id);
        markThemeChoice();
        closeOtherDropdowns(null);
        for (const p of state.panes) p.redraw();
        setStatus(`Theme: ${t.label}`);
      });
      panel.append(item);
    }
  });
  themeDD.addEventListener("click", () => markThemeChoice(), true);
  layoutRow.append(themeDD, matrixBtn);
  markThemeChoice();
}

// ─── Matrix (neon-green) — global toggle ──────────────────────────────
// Turns the Matrix palette on/off across every native pane at once. TV panes
// are skipped (their colors come from the TradingView widget). Individual M
// buttons stay independent and the choice is remembered per symbol.
function nativePanes(): ChartPane[] {
  return state.panes.filter((p): p is ChartPane => p.kind === "native");
}

/** Keep the toolbar button in sync with the panes' actual state. */
function syncMatrixBtn(): void {
  const natives = nativePanes();
  const on = natives.length > 0 && natives.every((p) => p.matrixMode);
  const anyOn = natives.some((p) => p.matrixMode);
  matrixBtn.classList.toggle("matrix-on", on);
  matrixBtn.setAttribute("aria-pressed", on ? "true" : "false");
  matrixBtn.title = on
    ? "Matrix colors ON for all native panes — click to turn off"
    : "toggle Matrix neon-green colors on all native panes";
  // the watchlist follows Matrix mode whenever at least one chart is green
  document.body.classList.toggle("matrix-mode", anyOn);
}

matrixBtn.addEventListener("click", () => {
  const natives = nativePanes();
  if (natives.length === 0) {
    setStatus("Add a native pane first — TradingView panes can't be re-colored.");
    return;
  }
  const turnOn = !natives.every((p) => p.matrixMode);
  for (const p of natives) p.setMatrix(turnOn);
  syncMatrixBtn();
  setStatus(turnOn ? "Matrix colors ON — all native panes" : "Matrix colors OFF — all native panes");
});

// ─── layout application ───────────────────────────────────────────────
// Default keeps the explicit spec rule: overflow panes stay alive but are HIDDEN.
// One affordance flips the hidden ones visible; the choice is remembered.
const VIS_KEY = "multi-chart:vis:v1";
let expandedHidden = false;
try { expandedHidden = localStorage.getItem(VIS_KEY) === "1"; } catch { /* private mode */ }
const hiddenToggle = document.createElement("button");
hiddenToggle.id = "hiddenToggle";
hiddenToggle.className = "btn";
hiddenToggle.title = "show hidden panes (off-grid), click again to re-hide them";
hiddenToggle.textContent = "👁 Panes";
hiddenToggle.addEventListener("click", () => {
  expandedHidden = !expandedHidden;
  try { localStorage.setItem(VIS_KEY, expandedHidden ? "1" : "0"); } catch { /* ignore */ }
  applyLayout(state.layoutKey);
  setStatus(expandedHidden ? "All panes visible (outside grid slots)" : "Overflow panes hidden again");
});
layoutRow.prepend(hiddenToggle);
function applyLayout(key: string): void {
  state.layoutKey = key;
  const { cols, rows } = LAYOUTS[key];
  // lets CSS tighten matting/header spacing in dense grids (6 charts)
  viewport.dataset.cols = String(cols);
  viewport.dataset.rows = String(rows);
  viewport.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  viewport.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
  viewport.style.gridAutoRows = "1fr";
  const slots = cols * rows;
  state.panes.forEach((p, i) => { p.wrap.style.display = (i < slots || expandedHidden) ? "" : "none"; });
  const overflow = Math.max(0, state.panes.length - slots);
  hiddenToggle.classList.toggle("pressed", expandedHidden);
  if (overflow === 0) {
    // nothing is hidden — don't offer a button that would do nothing
    expandedHidden = false;
    hiddenToggle.style.display = "none";
  } else {
    hiddenToggle.style.display = "";
    hiddenToggle.textContent = expandedHidden ? `👁 Hide ${overflow}` : `👁 Show ${overflow}`;
    hiddenToggle.title = expandedHidden
      ? `hide the ${overflow} pane(s) outside the grid`
      : `reveal the ${overflow} pane(s) outside the grid`;
  }
  saveSession();
}

// ─── panes ────────────────────────────────────────────────────────────
/** Load a symbol from the top-left picker/input. In fullscreen the visible
 *  pane must switch in place; adding a pane would put it behind the overlay. */
function chooseSymbol(symbol: string): void {
  const s = symbol.trim().toUpperCase();
  if (!s) return;
  symbolInput.value = s;
  const fullscreenPane = state.panes.find((p) => p.wrap.classList.contains("fullscreen"));
  if (fullscreenPane) {
    if (fullscreenPane.symbol !== s) fullscreenPane.setSymbol(s);
    saveSession();
    setStatus(`Loaded ${s} in the fullscreen chart`);
    return;
  }
  addPane(s, state.lastTimeframe);
}

function handlePaneRemoved(removedId: number): void {
  state.panes = state.panes.filter((p) => p.id !== removedId);
  if (focusedPane && focusedPane.id === removedId) focusedPane = null;
  if (state.panes.length === 0) setStatus("All panes removed. Press N or + Pane / + TV.");
  applyLayout(state.layoutKey); // unhide any previously hidden panes
  saveSession();
  syncMatrixBtn();
}

function makePane(id: number, symbol: string, timeframe: Timeframe, kind: PaneKind): WorkspacePane {
  const cb = {
    onStatus: setStatus,
    onRemoved: handlePaneRemoved,
    // TradingView-style: after the drawing is placed, snap back to cursor mode
    // so the new shape is immediately draggable instead of staying sticky
    onToolDone: () => applyTool("cross"),
    onConvert: (paneId: number, nextKind: PaneKind) => convertPane(paneId, nextKind),
    onMatrixChanged: () => syncMatrixBtn(),
    onToggleWatchlist: () => toggleWatchlist(),
  };
  return kind === "tv"
    ? new TVPane(id, symbol, timeframe, cb)
    : new ChartPane(id, symbol, timeframe, cb);
}

/** Swap a pane to the other engine in place, keeping id, symbol, timeframe,
 *  price-pan mode and fullscreen state. Drawings/alerts on the native side
 *  persist in localStorage, so switching back restores them. */
function convertPane(id: number, kind: PaneKind): void {
  const old = state.panes.find((p) => p.id === id);
  if (!old || old.kind === kind) return;
  const index = state.panes.indexOf(old);
  const wasFullscreen = old.wrap.classList.contains("fullscreen");
  const next = makePane(old.id, old.symbol, old.timeframe, kind);

  old.wrap.replaceWith(next.wrap);
  old.dispose();
  state.panes[index] = next;
  if (focusedPane === old) focusedPane = next;

  next.setDrawTool(activeTool);
  next.setStroke(currentColor(), currentWidth);
  next.setPricePanMode(old.isPricePanMode());
  void next.load();
  applyLayout(state.layoutKey);
  if (wasFullscreen) next.toggleFullscreen();
  saveSession();
  setStatus(kind === "tv"
    ? `${next.symbol} switched to the TradingView chart (TradingView's feed)`
    : `${next.symbol} switched to the built-in chart (local data feed)`);
  syncMatrixBtn();
}

let booting = true;

/** Find the smallest layout that can accommodate `count` panes. */
function findBestLayout(count: number): string {
  // Prefer layouts in order that make sense for the pane count
  // For 1: 1×1; 2: 1×2 (horizontal) or 2×1 (vertical); 3-4: 2×2; 5-6: 3×2
  if (count <= 1) return "1×1";
  if (count === 2) return "1×2"; // default to horizontal (side-by-side) for 2
  if (count <= 4) return "2×2";
  if (count <= 6) return "3×2";
  return "3×2"; // max supported
}

function addPane(
  symbol = symbolInput.value.trim().toUpperCase(),
  timeframe = state.lastTimeframe,
  kind: PaneKind = "native",
): void {
  const s = symbol || "BTCUSDT";
  const id = state.panes.length ? Math.max(...state.panes.map((p) => p.id)) + 1 : 1;
  symbolInput.value = s;
  const pane = makePane(id, s, timeframe, kind);
  viewport.append(pane.wrap);
  state.panes.push(pane);
  pane.setDrawTool(activeTool);
  pane.setStroke(currentColor(), currentWidth);
  // Apply current pan mode to new pane
  const panMode = state.panes[0]?.isPricePanMode() ?? false;
  pane.setPricePanMode(panMode);
  void pane.load();

  // Auto-switch to a layout that fits all panes when actively adding panes.
  // The user is explicitly requesting more charts, so give them a proper grid.
  // The "👁 Panes" button is for keeping a specific layout while seeing overflow.
  const currentSlots = LAYOUTS[state.layoutKey].cols * LAYOUTS[state.layoutKey].rows;
  const panesExceedLayout = state.panes.length > currentSlots;
  
  if (panesExceedLayout) {
    const bestLayout = findBestLayout(state.panes.length);
    if (bestLayout !== state.layoutKey) {
      applyLayout(bestLayout);
      // Update the toggle button glyph
      const toggleLabel = document.querySelector(".layout-toggle-label");
      if (toggleLabel) {
        toggleLabel.innerHTML = "";
        toggleLabel.append(currentLayoutGlyph(), document.createTextNode("Charts ▾"));
      }
      // Reset expandedHidden since we're now in a layout that fits everything
      expandedHidden = false;
      try { localStorage.setItem(VIS_KEY, "0"); } catch { /* ignore */ }
      hiddenToggle.style.display = "none";
      setStatus(`Auto-switched to ${LAYOUTS[bestLayout].label} for ${state.panes.length} chart(s)`);
    } else {
      applyLayout(state.layoutKey);
    }
  } else {
    applyLayout(state.layoutKey);
  }

  // phones stack panes vertically: bring the new chart into view
  if (!booting && window.matchMedia("(max-width: 640px)").matches) {
    pane.wrap.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  syncMatrixBtn();
}

// ─── saved chart setups (named workspaces) ────────────────────────────
const SAVED_KEY = "multi-chart:saved:v1";
interface SavedSetup {
  name: string;
  layoutKey: string;
  panes: { symbol: string; timeframe: Timeframe; kind?: PaneKind }[];
  savedAt: number;
}
function readSetups(): SavedSetup[] {
  try {
    const raw = localStorage.getItem(SAVED_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (s): s is SavedSetup =>
        !!s && typeof (s as SavedSetup).name === "string" && Array.isArray((s as SavedSetup).panes),
    );
  } catch { return []; }
}
function writeSetups(list: SavedSetup[]): void {
  try { localStorage.setItem(SAVED_KEY, JSON.stringify(list)); } catch { /* quota */ }
}

function loadSetup(s: SavedSetup): void {
  for (const p of [...state.panes]) p.remove();
  state.panes = [];
  state.layoutKey = LAYOUTS[s.layoutKey] ? s.layoutKey : "2×2";
  applyLayout(state.layoutKey);
  for (const cfg of s.panes) addPane(cfg.symbol, cfg.timeframe, cfg.kind === "tv" ? "tv" : "native");
  setStatus(`Loaded “${s.name}” — ${s.panes.length} chart(s)`);
}

const saveBtn = document.createElement("button");
saveBtn.className = "btn";
saveBtn.textContent = "💾 Save";
saveBtn.title = "save the current set of open charts under a name";
saveBtn.addEventListener("click", () => {
  if (state.panes.length === 0) { setStatus("No charts to save — add a pane first."); return; }
  const suggested = `Setup ${readSetups().length + 1}`;
  const name = window.prompt("Name this chart setup:", suggested)?.trim();
  if (!name) return;
  const list = readSetups().filter((s) => s.name !== name);
  list.push({
    name,
    layoutKey: state.layoutKey,
    panes: state.panes.map((p) => ({ symbol: p.symbol, timeframe: p.timeframe, kind: p.kind })),
    savedAt: Date.now(),
  });
  writeSetups(list);
  setStatus(`Saved “${name}” — ${state.panes.length} chart(s)`);
});

const savedWrap = document.createElement("div");
savedWrap.className = "dd";
const savedToggle = document.createElement("button");
savedToggle.className = "btn dd-toggle";
savedToggle.textContent = "📁 Saved";
savedToggle.title = "load or delete saved chart setups";
savedToggle.setAttribute("aria-expanded", "false");
const savedPanel = document.createElement("div");
savedPanel.className = "dd-panel";
savedPanel.setAttribute("role", "menu");

function renderSavedPanel(): void {
  savedPanel.textContent = "";
  const list = readSetups();
  if (list.length === 0) {
    const empty = document.createElement("div");
    empty.className = "dd-empty";
    empty.textContent = "No saved setups yet — arrange your charts, then click 💾 Save.";
    savedPanel.append(empty);
    return;
  }
  for (const s of [...list].sort((a, b) => b.savedAt - a.savedAt)) {
    const row = document.createElement("div");
    row.className = "saved-row";
    const nameBtn = document.createElement("button");
    nameBtn.className = "dd-item";
    nameBtn.textContent = `${s.name} · ${s.panes.length}`;
    nameBtn.title = `${s.layoutKey}: ${s.panes.map((p) => `${p.symbol} ${p.timeframe}`).join(", ")}`;
    nameBtn.addEventListener("click", (e) => { e.stopPropagation(); closeSaved(); loadSetup(s); });
    const del = document.createElement("button");
    del.className = "saved-del";
    del.textContent = "×";
    del.title = `delete “${s.name}”`;
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      writeSetups(readSetups().filter((x) => x.name !== s.name));
      renderSavedPanel();
      setStatus(`Deleted “${s.name}”`);
    });
    row.append(nameBtn, del);
    savedPanel.append(row);
  }
}

function closeSaved(): void {
  savedWrap.classList.remove("open");
  savedToggle.setAttribute("aria-expanded", "false");
}
savedToggle.addEventListener("click", (e) => {
  e.stopPropagation();
  const open = savedWrap.classList.toggle("open");
  savedToggle.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) { closeOtherDropdowns(savedWrap); renderSavedPanel(); } else closeOtherDropdowns(null);
});
savedWrap.append(savedToggle, savedPanel);
document.addEventListener("click", (e) => { if (!savedWrap.contains(e.target as Node)) closeSaved(); });

// insert the save/load controls just before the Export button
exportBtn.before(saveBtn, savedWrap);

// ─── export / import layout ───────────────────────────────────────────
exportBtn.addEventListener("click", exportLayout);
importBtn.addEventListener("click", () => importFile.click());
importFile.addEventListener("change", () => {
  const f = importFile.files?.[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const txt = String(reader.result);
      const parsed = JSON.parse(txt) as { layoutKey?: string; panes?: { symbol: string; timeframe: Timeframe; kind?: string }[] };
      for (const p of [...state.panes]) p.remove();
      state.panes = [];
      if (parsed.layoutKey && LAYOUTS[parsed.layoutKey]) state.layoutKey = parsed.layoutKey;
      if (parsed.panes?.length) {
        applyLayout(state.layoutKey);
        for (const cfg of parsed.panes) addPane(cfg.symbol, cfg.timeframe, cfg.kind === "tv" ? "tv" : "native");
      } else {
        addPane("BTCUSDT", "1m");
      }
      setStatus(`Imported ${parsed.panes?.length ?? 0} pane(s)`);
    } catch (err) {
      setStatus(`Import failed: ${(err as Error).message}`);
    }
  };
  reader.readAsText(f);
  importFile.value = "";
});

function exportLayout(): void {
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    layoutKey: state.layoutKey,
    panes: state.panes.map((p) => ({ symbol: p.symbol, timeframe: p.timeframe, kind: p.kind })),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `multi-chart-layout-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
  setStatus("Exported layout JSON.");
}

function saveSession(): void {
  try {
    const payload = {
      layoutKey: state.layoutKey,
      panMode: state.panes.length > 0 ? state.panes[0].isPricePanMode() : true,
      panes: state.panes.map((p) => ({ symbol: p.symbol, timeframe: p.timeframe, kind: p.kind })),
    };
    localStorage.setItem(STORAGE_KEY_LAYOUT, JSON.stringify(payload));
  } catch { /* storage full or blocked — ignore */ }
}

function restoreSession(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_LAYOUT);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { layoutKey?: string; panMode?: boolean; panes?: { symbol: string; timeframe: Timeframe; kind?: string }[] };
    if (parsed.layoutKey && LAYOUTS[parsed.layoutKey]) applyLayout(parsed.layoutKey);
    if (Array.isArray(parsed.panes) && parsed.panes.length !== 0) {
      for (const cfg of parsed.panes) addPane(cfg.symbol, cfg.timeframe, cfg.kind === "tv" ? "tv" : "native");
      const panMode = parsed.panMode ?? true;
      for (const p of state.panes) p.setPricePanMode(panMode);
      panToggleBtn.classList.toggle("active", panMode);
      panToggleBtn.textContent = panMode ? "↕ Pan ✓" : "↕ Pan";
      setStatus(`Restored ${parsed.panes.length} pane(s) from local session.`);
      return true;
    }
  } catch { /* fall through */ }
  return false;
}

// ─── add-pane button + Enter on symbol input ──────────────────────────
addPaneBtn.addEventListener("click", () => addPane());

// An explicitly TV-backed pane, without converting an existing one.
const addTvPaneBtn = document.createElement("button");
addTvPaneBtn.id = "addTvPaneBtn";
addTvPaneBtn.className = "btn";
addTvPaneBtn.title = "add a pane powered by the official TradingView widget";
addTvPaneBtn.textContent = "+ TV";
addTvPaneBtn.addEventListener("click", () => addPane(undefined, undefined, "tv"));
addPaneBtn.after(addTvPaneBtn);

// Clear all charts — a one-click way back to an empty grid after adding panes.
const clearPanesBtn = document.getElementById("clearPanesBtn") as HTMLButtonElement | null;
function clearAllPanes(): void {
  const count = state.panes.length;
  if (count === 0) { setStatus("No charts to clear."); return; }
  for (const p of state.panes) p.dispose();
  state.panes = [];
  focusedPane = null;
  expandedHidden = false;
  applyLayout(state.layoutKey);
  saveSession();
  syncMatrixBtn();
  setStatus(`Cleared ${count} chart(s). Press N or + Pane to add one.`);
}
clearPanesBtn?.addEventListener("click", clearAllPanes);

symbolInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); chooseSymbol(symbolInput.value || "BTCUSDT"); }
});

// ─── hotkeys ──────────────────────────────────────────────────────────
window.addEventListener("keydown", (e: KeyboardEvent) => {
  const tag = document.activeElement?.tagName?.toLowerCase() ?? "";
  const inField = tag === "input" || tag === "select" || tag === "textarea";
  if (e.key === "n" || e.key === "N") {
    if (inField) return;
    e.preventDefault(); addPane(); return;
  }
  if (e.key === "Backspace") {
    if (inField) return;
    const last = state.panes[state.panes.length - 1];
    if (last) { e.preventDefault(); last.remove(); }
    return;
  }
  if (e.key === "Escape") {
    // close fullscreen pane(s), cancel in-progress drawings, close dropdowns
    let collapsed = false;
    cancelPendingDrawings();
    for (const p of state.panes) {
      if (p.wrap.classList.contains("fullscreen")) { p.toggleFullscreen(); collapsed = true; }
    }
    closeOtherDropdowns(null);
    if (!collapsed) (document.activeElement as HTMLElement | null)?.blur();
    return;
  }
  if (e.key === "F11") {
    e.preventDefault();
    toggleWorkspaceFullscreen();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
    e.preventDefault(); exportLayout(); return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") {
    e.preventDefault(); importFile.click(); return;
  }
});

// ─── drawing toolbar (left rail) ──────────────────────────────────────
// Anchors are time+price so drawings survive pan/zoom/timeframe switches.
// Icons follow TradingView's public toolbar visual language: 24×24 grid,
// 1.75px rounded strokes, center-dot anchors, clean geometric glyphs.
const TOOL_DEFS: { id: ToolId; svg: string; title: string }[] = [
  { id: "cross", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><line x1="12" y1="2.5" x2="12" y2="7.5"/><line x1="12" y1="16.5" x2="12" y2="21.5"/><line x1="2.5" y1="12" x2="7.5" y2="12"/><line x1="16.5" y1="12" x2="21.5" y2="12"/></svg>`, title: "cursor & pan (default)" },
  { id: "dot", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/></svg>`, title: "dot marker" },
  { id: "arrow", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="19" x2="19" y2="5"/><polyline points="11 5 19 5 19 13"/></svg>`, title: "arrow" },
  { id: "trend", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="20" x2="20" y2="4"/><circle cx="4" cy="20" r="1.5" fill="currentColor" stroke="none"/><circle cx="20" cy="4" r="1.5" fill="currentColor" stroke="none"/></svg>`, title: "trend line" },
  { id: "ray", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="20" x2="20" y2="4"/><polyline points="12 4 20 4 20 12"/></svg>`, title: "ray (extends right)" },
  { id: "hline", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="12" x2="21" y2="12"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/></svg>`, title: "horizontal line" },
  { id: "vline", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="3" x2="12" y2="21"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/></svg>`, title: "vertical line" },
  { id: "measure", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="7" x2="4" y2="17"/><line x1="20" y1="7" x2="20" y2="17"/><line x1="4" y1="12" x2="20" y2="12"/><polyline points="7 9 4 12 7 15"/><polyline points="17 9 20 12 17 15"/></svg>`, title: "measure move (%Δ)" },
  { id: "rect", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="14" rx="1.5"/></svg>`, title: "rectangle" },
  { id: "fib", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="5" x2="21" y2="5"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="3" y1="14.5" x2="21" y2="14.5"/><line x1="3" y1="19" x2="21" y2="19"/></svg>`, title: "fib retracement" },
  { id: "fibext", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="5" x2="21" y2="5"/><line x1="3" y1="9.5" x2="21" y2="9.5"/><line x1="3" y1="14" x2="21" y2="14"/><line x1="3" y1="19" x2="21" y2="19"/><line x1="14" y1="19" x2="21" y2="12"/></svg>`, title: "fibonacci extension (3 clicks)" },
  { id: "channel", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="17" x2="14" y2="4"/><line x1="10" y1="20" x2="21" y2="7"/></svg>`, title: "parallel channel (3 clicks)" },
  { id: "pitchfork", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="12" x2="20" y2="4"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="12" x2="20" y2="20"/></svg>`, title: "andrews pitchfork (3 clicks)" },
  { id: "volprofile", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="4" x2="4" y2="20"/><line x1="4" y1="6.5" x2="12" y2="6.5"/><line x1="4" y1="10" x2="19" y2="10"/><line x1="4" y1="14" x2="10" y2="14"/><line x1="4" y1="17.5" x2="16" y2="17.5"/></svg>`, title: "fixed range volume profile (click twice)" },
  { id: "position", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="6" width="16" height="12" rx="1.5"/><line x1="9" y1="6" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="18"/></svg>`, title: "long/short position tool (3 clicks)" },
  { id: "brush", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l4-1 11-11-3-3L5 16l-1 4z"/><line x1="13" y1="8" x2="16" y2="11"/></svg>`, title: "brush — freehand (drag)" },
  { id: "alert", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`, title: "price alert — click a level" },
  { id: "text", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 7 5 4.5 19 4.5 19 7"/><line x1="12" y1="4.5" x2="12" y2="19.5"/><line x1="9" y1="19.5" x2="15" y2="19.5"/></svg>`, title: "text label" },
  { id: "eraser", svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>`, title: "eraser (click a drawing or price alert)" },
];
const toolButtonsEl = document.getElementById("toolButtons") as HTMLElement;
const lineColorRow = document.getElementById("lineColorRow") as HTMLElement;
const lineWidthRow = document.getElementById("lineWidthRow") as HTMLElement;
const cursorInfo = document.getElementById("cursorInfo") as HTMLElement;
const toolBtns = new Map<ToolId, HTMLButtonElement>();
let activeTool: ToolId = "cross";
let focusedPane: WorkspacePane | null = null;

function applyTool(tool: ToolId): void {
  activeTool = tool;
  for (const p of state.panes) p.setDrawTool(tool);
  toolBtns.forEach((btn, id) => btn.classList.toggle("active", id === tool));
  cursorInfo.textContent = tool;
  const clicks = CLICK_COUNT[tool] ?? 0;
  if (tool === "cross") setStatus("Cursor mode — drag to pan, wheel to zoom, double-click to reset zoom.");
  else if (tool === "eraser") setStatus("Eraser — click any drawing or price-alert line to delete it.");
  else if (tool === "alert") setStatus("🔔 Alert — click a price level; you'll get a sound + browser notification when price crosses it.");
  else if (tool === "brush") setStatus("Brush — press and drag on the chart to draw freehand.");
  else if (clicks >= 2) setStatus(`${tool} — click the chart ${clicks} times. Right-click or Esc cancels.`);
  else if (tool === "text") setStatus("Text — click the chart, then type the label.");
  else setStatus(`${tool} — click once on the chart.`);
}

for (const def of TOOL_DEFS) {
  const b = document.createElement("button");
  b.className = "tool-btn";
  b.title = def.title;
  b.innerHTML = def.svg;
  b.addEventListener("click", () => applyTool(def.id));
  toolButtonsEl.append(b);
  toolBtns.set(def.id, b);
}

const undoBtn = document.createElement("button");
undoBtn.className = "tool-btn";
undoBtn.title = "undo last drawing or price alert on the active chart";
undoBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>`;
undoBtn.addEventListener("click", () => {
  const p = focusedPane ?? state.panes[0];
  const undone = p?.undoDrawing() ?? null;
  if (undone === "drawing") setStatus("Undid last drawing.");
  else if (undone === "alert") setStatus(`Removed last price alert on ${p?.symbol}.`);
  else setStatus("Nothing to undo on this chart.");
});
toolButtonsEl.append(undoBtn);

const redoBtn = document.createElement("button");
redoBtn.className = "tool-btn";
redoBtn.title = "redo last removed drawing on the active chart";
redoBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/></svg>`;
redoBtn.addEventListener("click", () => {
  const p = focusedPane ?? state.panes[0];
  const restored = p?.redoDrawing() ?? 0;
  if (restored === 0) setStatus("Nothing to redo on this chart.");
  else if (restored === 1) setStatus("Restored last drawing.");
  else setStatus(`Restored ${restored} drawings.`);
});
toolButtonsEl.append(redoBtn);

const clearBtn = document.createElement("button");
clearBtn.className = "tool-btn danger";
clearBtn.title = "delete every drawing on the active chart";
clearBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>`;
clearBtn.addEventListener("click", () => {
  const p = focusedPane ?? state.panes[0];
  const n = p?.clearDrawings() ?? 0;
  setStatus(n ? `Cleared ${n} drawing(s) on ${p?.symbol}.` : "No drawings on this chart.");
});
toolButtonsEl.append(clearBtn);

// color + width pickers
const colorDotEls: { el: HTMLElement; color: string }[] = [];
function applyStroke(color: string, width: number): void {
  for (const p of state.panes) p.setStroke(color, width);
  for (const c of colorDotEls) c.el.classList.toggle("active", c.color === color);
}
for (const color of PALETTE) {
  const dot = document.createElement("div");
  dot.className = "color-dot";
  dot.style.background = color;
  dot.title = color;
  dot.addEventListener("click", () => applyStroke(color, currentWidth));
  lineColorRow.append(dot);
  colorDotEls.push({ el: dot, color });
}
let currentWidth = 2;
const widthEls: { el: HTMLElement; w: number }[] = [];
function applyWidth(w: number): void {
  currentWidth = w;
  for (const p of state.panes) p.setStroke(currentColor(), w);
  for (const s of widthEls) s.el.classList.toggle("active", s.w === w);
}
function currentColor(): string {
  return colorDotEls.find((c) => c.el.classList.contains("active"))?.color ?? PALETTE[0];
}
for (const w of WIDTHS) {
  const sw = document.createElement("div");
  sw.className = "width-swatch";
  sw.title = `${w}px`;
  const bar = document.createElement("div");
  bar.style.height = `${w}px`;
  sw.append(bar);
  sw.addEventListener("click", () => applyWidth(w));
  lineWidthRow.append(sw);
  widthEls.push({ el: sw, w });
}
applyStroke(PALETTE[0], 2);
applyWidth(2);
applyTool("cross");

// drawing rail collapse — persisted, so the chart can use the full width
const RAIL_KEY = "multi-chart:rail:v1";
const railToggle = document.getElementById("railToggle") as HTMLButtonElement;
// On a phone the rail costs 82px of a ~390px screen, so start collapsed there.
// A stored preference always wins.
try {
  const saved = localStorage.getItem(RAIL_KEY);
  const phone = window.matchMedia("(max-width: 640px)").matches;
  if (saved === "1" || (saved === null && phone)) document.body.classList.add("rail-collapsed");
} catch { /* ignore */ }
function syncRailToggle(): void {
  const collapsed = document.body.classList.contains("rail-collapsed");
  railToggle.textContent = collapsed ? "»" : "«";
  railToggle.title = collapsed ? "show the drawing rail" : "hide the drawing rail (more chart space)";
}
syncRailToggle();
railToggle.addEventListener("click", () => {
  const collapsed = document.body.classList.toggle("rail-collapsed");
  try { localStorage.setItem(RAIL_KEY, collapsed ? "1" : "0"); } catch { /* ignore */ }
  syncRailToggle();
  setStatus(collapsed ? "Drawing rail collapsed — chart widened." : "Drawing rail expanded.");
});

// pressing Esc / right-click is handled per-pane; also clear pending anchors globally
function cancelPendingDrawings(): void {
  for (const p of state.panes) p.cancelPendingAnchor();
}

// track the chart the user last touched so Undo / Clear target it
viewport.addEventListener("pointerdown", (e) => {
  const paneEl = (e.target as HTMLElement).closest?.(".pane") as HTMLElement | null;
  if (!paneEl) return;
  const id = Number(paneEl.dataset.paneId);
  focusedPane = state.panes.find((p) => p.id === id) ?? null;
}, true);

// ─── phone action strip: fade the edge while there is more to scroll ──
const toolsGroup = document.querySelector("header .tools-group") as HTMLElement | null;
function syncToolsFade(): void {
  if (!toolsGroup) return;
  const more = toolsGroup.scrollWidth - toolsGroup.clientWidth - toolsGroup.scrollLeft > 2;
  toolsGroup.classList.toggle("can-scroll", more);
}
toolsGroup?.addEventListener("scroll", syncToolsFade, { passive: true });
window.addEventListener("resize", syncToolsFade);
syncToolsFade();

// ─── watchlist panel ──────────────────────────────────────────────────
const watchlistBtn = document.getElementById("watchlistBtn") as HTMLButtonElement;
const watchlist = initWatchlist({
  button: watchlistBtn,
  onPick: (sym, ev) => {
    const wantsNew = !!ev && (ev.shiftKey || ev.altKey);
    // In pane fullscreen the visible chart is the only pick target; loading
    // into a hidden grid pane behind the overlay looks like nothing happened.
    const fullscreenPane = state.panes.find((p) => p.wrap.classList.contains("fullscreen"));
    if (fullscreenPane && !wantsNew) {
      if (fullscreenPane.symbol !== sym) {
        fullscreenPane.setSymbol(sym);
        saveSession();
        setStatus(`Pane ${fullscreenPane.id} → ${sym} (fullscreen)`);
      } else {
        setStatus(`${sym} is already shown in the fullscreen chart`);
      }
      focusedPane = fullscreenPane;
      watchlist.refreshOpenMarks();
      return;
    }
    // already open somewhere? focus it instead of duplicating
    const existing = state.panes.find((p) => p.symbol === sym);
    if (existing && !wantsNew) {
      focusedPane = existing;
      setStatus(`${sym} is already open in pane ${existing.id}`);
      watchlist.refreshOpenMarks();
      return;
    }
    if (wantsNew) {
      addPane(sym, state.lastTimeframe);
      setStatus(`Opened ${sym} in a new pane`);
      watchlist.refreshOpenMarks();
      return;
    }
    const target =
      focusedPane && state.panes.includes(focusedPane)
        ? focusedPane
        : state.panes[state.panes.length - 1] ?? null;
    if (target) {
      target.setSymbol(sym);
      if (target.wrap.style.display === "none") {
        // the focused pane was an overflow pane hidden by the layout — reveal it
        expandedHidden = true;
        try { localStorage.setItem(VIS_KEY, "1"); } catch { /* ignore */ }
        applyLayout(state.layoutKey);
        setStatus(`Pane ${target.id} → ${sym} (revealed hidden pane)`);
      } else {
        setStatus(`Pane ${target.id} → ${sym}`);
      }
    } else {
      addPane(sym, state.lastTimeframe);
      setStatus(`Opened ${sym}`);
    }
    watchlist.refreshOpenMarks();
  },
  getOpenSymbols: () => new Set(state.panes.map((p) => p.symbol)),
  onNotice: (msg) => setStatus(msg),
});

// ─── price alerts panel ───────────────────────────────────────────────
const alertsBtn = document.getElementById("alertsBtn") as HTMLButtonElement;
initAlertsPanel({ button: alertsBtn, onNotice: (msg) => setStatus(msg) });

const ffBtn = document.getElementById("ffBtn") as HTMLButtonElement | null;
if (ffBtn) {
  initForexFactory({
    button: ffBtn,
    next: document.getElementById("ffNext"),
  });
}

// ─── global Indicators button ─────────────────────────────────────────
// Always-visible entry point: opens the same 51-indicator picker on the
// focused native pane (or the last visible native pane when none is focused).
{
  const indicatorsBtn = document.createElement("button");
  indicatorsBtn.id = "indicatorsBtn";
  indicatorsBtn.className = "btn";
  indicatorsBtn.textContent = "ƒx Indicators";
  indicatorsBtn.title = "add / remove / edit indicators on the focused native chart (51 built-in)";
  indicatorsBtn.addEventListener("click", () => {
    const focusedNative =
      focusedPane && focusedPane.kind === "native" && focusedPane.wrap.style.display !== "none"
        ? (focusedPane as ChartPane)
        : null;
    const visibleNative = state.panes.filter(
      (p): p is ChartPane => p.kind === "native" && p.wrap.style.display !== "none",
    );
    const target = focusedNative ?? visibleNative[visibleNative.length - 1] ?? null;
    if (!target) {
      setStatus("Add a native pane first — TradingView panes use their own indicator menu.");
      return;
    }
    target.wrap.scrollIntoView({ block: "nearest", behavior: "smooth" });
    target.openIndicatorPanel();
  });
  watchlistBtn.before(indicatorsBtn);
}

// ─── boot ─────────────────────────────────────────────────────────────
const restored = restoreSession();
if (!restored) {
  state.layoutKey = "2×2";
  applyLayout("2×2");
  addPane("BTCUSDT", "1m");
  addPane("ETHUSDT", "1m");
  addPane("AAPL", "1D");
  addPane("AAPL", "1m"); // intraday slot defaults to tech — hidden if 1D chart chosen instead
  }
booting = false;
// Initialize pan toggle button state after session restore — always on
for (const p of state.panes) p.setPricePanMode(true);
panToggleBtn.classList.toggle("active", true);
panToggleBtn.textContent = "↕ Pan ✓";