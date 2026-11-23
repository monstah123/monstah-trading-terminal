# Repo guardrails for AI-assisted editing (applies to Copilot / Cursor / etc.)

Single-user, local, single-machine app. Everyone touching this repo assumes
the constraints below hold until the user (repo owner) explicitly revokes one.

## Hard rules

1. **Do not rewrite or "fix" the FX data path.** `src/feed.ts` →
   `updateFxBuckets`/`rebuildFxCandles`, `/api/ib/*` routes in `bin/serve.js`,
   and `bin/ib-bridge.js` are interdependent and were hand-verified
   in-session. Touch only with an explicit user request, and re-verify the FX
   chart after any change (open the FX pane; candles must render taller
   normal; flat wick-only 1m candles must expand via `expandFxFlats`;
   weekday alignment must hold for America/La_Paz UTC offsets).
2. **FX data is delay accepted.** The user wants the current IB ordinary
   delayed feed and has explicitly declined: (a) Binance EURUSDT as a real-time
   FX source, (b) ECB/currency-api substitutes, (c) changes to
   `IB_DATA_TYPE`. Do not re-propose any of these.
3. **`dist/` is gitignored and rebuilt locally** via `npm run build`. Never
   commit it. Never commit `node_modules/`. Never commit `.env*`, keys,
   tokens, credentials, or account numbers. Repo is private — keep it that
   way.
4. **Yahoo `/v7/finance/quote` returns 401 without auth; the app uses the
   spark endpoint.** Do not "upgrade" quote fetching to the plain quote
   endpoint.
5. **`bin/serve.js` and `bin/ib-bridge.js` require nothing external to
   start.** Do not add mandatory env files or new secrets; all config is
   optional env vars with safe loopback defaults (PORT=8080,
   IB_BRIDGE_PORT=8099, IB_HOST=127.0.0.1, IB_CLIENT_ID=32).
6. **FX / IB symbols chosen by the user are intentional.** `EURUSD=X`,
   `GBPJPY=X`, etc. stay. The list of subscribed symbols in `bin/ib-bridge.js`
   matches the user's subscriptions; don't trim or extend it unprompted.

## Build / run

- Fresh clone → `npm install` first.
- Day to day: `npm run serve` (serves app at http://localhost:8080) and
  `npm run ib` (IB bridge, only if TWS or IB Gateway is running on a local
  port). Then just open http://localhost:8080.
- Rebuild after TS edits: `node node_modules\typescript\bin\tsc` (a no-op /
  silent output means a passing build). **The browser needs Ctrl+Shift+R
  afterward** to pick up the new `dist/`.
- Type-check only: `npm run typecheck`.

## What is NOT true of this repo

- It is not deployable to Vercel/Pages as a working app. A static deploy
  would render the UI but no market data (the IB bridge only reaches
  127.0.0.1). Hosting restructure requires an explicit user decision and is
  out of scope for casual edits.
- There is no CI yet. Builds are local. Tests are the browser.

## Quick human verification checklist (after any edit)

1. `node node_modules\typescript\bin\tsc` — exits silently.
2. Refresh (Ctrl+Shift+R): no console errors, all panes render.
3. Open an FX pane: candles look normal; right edge markers sit on the plot
   edge (intentional, do not move them).
4. Candle countdown pill (`O HH:mm:ss · C HH:mm:ss · ⏳ mm:ss`) is present in
   the bottom-of-price axis only on full-size views.
5. git status: no `.env*`, `dist/`, or `node_modules/` staged.

## Recent fixes (applied to this repo)

### Watchlist loads symbols in pane fullscreen

**Symptom:** clicking watchlist rows while a pane was fullscreen never changed
the visible chart. Clicking a symbol already open somewhere did nothing at all.

**Root cause:** `onPick` in `main.ts` targeted `focusedPane` (often null or a
hidden grid pane) or the last pane, and the "already open" branch only set
`focusedPane` without switching the fullscreen chart. The watchlist wiring
itself was fine.

**Files changed:** `src/main.ts` only — `src/watchlist.ts` untouched.
- `onPick` now checks for a pane with the `fullscreen` class before the
  "already open" branch. A normal pick switches that pane in place with
  `setSymbol()`, saves the session, and updates `focusedPane`; picking the
  symbol already on screen only refreshes the status.
- Shift/Alt-click still opens a new pane exactly as before.
- Grid-mode behavior is unchanged.

**Verify:** fullscreen a pane and click a watchlist row — the visible chart and
fullscreen badge switch in place with no extra pane (headless: pane count stays
4, session updates; an already-open symbol also switches the fullscreen pane
instead of being ignored). Exit fullscreen and click a row — the focused pane
still changes as before; shift-click still adds a pane.

### Symbol picker works in pane fullscreen

**Symptom:** choosing a symbol from the top-left grouped picker while a pane
was fullscreen changed nothing on screen. Grid mode worked.

**Root cause:** the picker always called `addPane()`. In pane fullscreen the new
pane was created in the grid *behind* the fixed fullscreen overlay, so the
visible chart never changed (and the pane count silently grew).

**Files changed:** `src/main.ts`
- Added `chooseSymbol()`: if a pane has the `fullscreen` class it switches that
  pane in place with `setSymbol()` and saves the session; otherwise it keeps the
  existing grid behavior of adding a pane.
- The grouped picker and the symbol-input Enter key both use `chooseSymbol()`.

**Verify:** fullscreen a pane, pick `SOLUSDT` from the top-left `▾` menu — the
visible chart and fullscreen badge switch to SOLUSDT with no extra pane behind
it (headless test: pane count stays 4, session symbol updates). Exit fullscreen,
pick another symbol — a new grid pane still opens as before.

### Price alerts ring for 10 seconds

**Request:** one short beep is too easy to miss; a fired alert should ring for
10 seconds.

**Files changed:** `src/alerts.ts`
- Replaced the one-shot 420ms beep with a repeating three-note chime
  (A5 → C6 → E6) every 0.9s for 10 seconds, scheduled up front on the Web Audio
  timeline so it keeps going even if the tab is busy.
- One shared `AudioContext` is created/resumed on the first pointerdown or
  keydown, which satisfies iOS Safari's user-gesture audio policy before an
  alert fires later.
- A new hit restarts the 10-second ring. The alert toast stays visible for the
  full ring and is clickable to stop the sound immediately.
- Toast text: `… · ringing 10s — tap to stop`.

**Verify:** trigger an alert (or call `checkPrice` across an alert level) — the
ascending triple chime repeats for ~10s; tapping the toast stops it at once.
Chrome headless test instruments `createOscillator`: 34 oscillators scheduled,
0→1 `GainNode.disconnect()` when the toast is tapped.

### Eraser and undo now remove price-alert lines

**Symptom:** on iPad Safari, horizontal price-alert lines could not be removed
with the eraser or Undo. Reloading kept them. Opening the same URL in Chrome
showed no lines — because alert storage is per-browser, not because they were
deleted.

**Root cause:** alert lines are rendered from `listAlerts()` separately from
`this.shapes`. The eraser only hit-tested drawings, and `undoDrawing()` only
popped drawings, so alert objects in `mc-alerts:v1` were untouched.

**Files changed:** `src/pane.ts`, `src/main.ts`, `src/drawtools.ts`
- Eraser now checks the nearest visible alert for the pane's symbol before
  checking drawings, then calls `removeAlert()` and redraws. Touch and pen get a
  24px hit radius (mouse 10px), so a finger does not need to land exactly on
  the dashed line.
- `undoDrawing()` now returns `"drawing" | "alert" | null` and removes whichever
  action is newer. Shapes gained an optional `createdAt` timestamp; older
  persisted shapes without one are treated as older than any live alert.
- Tool title and status text now say the eraser removes drawings **or** alerts.

**Verify:** create an alert with the bell tool, pick the eraser, tap the line —
it disappears and `mc-alerts:v1` loses the entry. Create an alert (no drawings)
and press Undo — the alert is removed. Create a drawing and an alert, then Undo
twice — the newer action goes first. Alerts remain browser-local by design:
Safari and Chrome have separate stores.

### Modern TradingView-style toolbar icons (left drawing rail)

**Symptom:** the left drawing-tool rail used plain 2px cross/line glyphs that
read as dated next to TradingView's modern toolbar.

**Change:** replaced all `TOOL_DEFS` SVGs in `src/main.ts` with a cleaner set
in TradingView's public visual language — 24×24 grid, 1.75px rounded strokes,
center-dot anchors (crosshair, H/V lines, trend endpoints), true diagonal
parallel channel, volume-profile histogram, pencil-style brush, bell with
clapper, and Lucide-style eraser. Undo and Clear buttons switched from text
glyphs (`↺`, `🗑`) to matching SVG icons.

**Files changed:** `src/main.ts` (icons + undo/clear), `styles.css`
(`.tool-btn`: 40×32, 7px radius, muted-2 idle color, subtle hover, softer
blue active state).

**Note:** icons are recreated from TradingView's publicly visible UI style,
not copied from their proprietary bundles (repo guardrail on bundle code).

**Verify:** rebuild, Ctrl+Shift+R, confirm every rail icon renders crisply at
20px and the active tool shows the blue accent.

### Redo removed drawings from the left rail

**Change:** added a Redo button directly under Undo. Every destructive path —
Undo, eraser, the hover delete button, and Clear — snapshots the shape list
before removing anything. Redo restores the newest snapshot (one drawing, or the
whole list after Clear) and saves it through the normal per-symbol drawing store.

**Files changed:** `src/pane.ts` (`redoStack`, `snapshotShapes`,
`redoDrawing()`), `src/main.ts` (rail icon + status text), `src/tvpane.ts`
(inert parity method).

**Verify:** draw a line, erase it, click Redo — it returns and survives reload.
Repeat with Undo and with Clear. Starting a new drawing clears the redo stack.

### Fixed-range volume profile — correctness overhaul

**Symptom:** the `volprofile` tool rendered but had real defects: it was
computed from the visible slice only (panning/zooming changed or hid it), the
histogram was anchored to the chart's right edge instead of the selection, the
value area used 70% of the *largest bucket* instead of 70% of total volume,
bars overlapped or left gaps depending on zoom, and the eraser couldn't hit it.

**Files changed:** `src/drawtools.ts`, `src/pane.ts`
- `volprofile` now reads full history via new optional `DrawCtx.allCandles`
  (populated from `this.candles` in `buildDrawCtx`) so the profile stays fixed
  when the range scrolls off-screen.
- Histogram anchored to the selected range's **left** edge, bars growing
  rightward (TradingView placement); width scales with the range.
- **TradingView up/down coloring:** each row is split into a green up-volume
  segment followed by a red down-volume segment (close ≥ open = up, else down),
  using the active theme's `palette().up`/`palette().down` so it matches the
  candles. Value-area rows draw at 0.9 alpha, tails at 0.45.
- Value area expands contiguously outward from the POC to 70% of total volume;
  POC/VAH/VAL lines only span the selection.
- Pixel-height rows from bucket size (no overlap/gaps); zero-height selection
  guarded; price labels use instrument-scaled decimals.
- `hitTest` gained a `volprofile` case (whole selection box) so the eraser
  works.

**Verify:** add `volprofile`, click twice over a range — green/red split bars
sit at the left edge of the selection growing right, POC/VAH/VAL label
correctly; pan away and it stays; eraser click inside the box deletes it.

### Fullscreen horizontal history slider

**Request:** in single-pane fullscreen, a horizontal slider at the bottom of
the chart (like the left rail's scrollbar) to slide through history.

**Files changed:** `src/pane.ts`, `styles.css`
- Every pane now builds a `.pane-hscroll` row with a native
  `<input type="range">` after the canvas. CSS hides it in grid view and shows
  it only under `.pane.fullscreen` (26px tall, `var(--pane-head)` background,
  thin `var(--border)` track, wide `var(--muted)` pill thumb that brightens on
  hover and turns accent-blue while dragging — matches the rail scrollbar).
- Slider maps left→older / right→newer: `max = bars - visibleBars`,
  `value = max - offsetBars`. Dragging sets `offsetBars` and zeroes
  `futureBars`; `syncHscroll()` runs on every `draw()` so mouse pans, wheel
  zoom and live bars keep the thumb current. Disabled when all bars fit.
- `fitCanvas()` now sizes the backing store from the canvas's own
  `getBoundingClientRect()` instead of `wrap.height - 26`; this keeps the
  drawing surface exact in fullscreen (borderless pane + slider row) with no
  2px vertical stretch.
- `toggleFullscreen()` explicitly refits so the canvas reserves/releases the
  slider row immediately; Esc path goes through the same method.

**Verify:** fullscreen a pane — slider appears at the bottom and the time axis
stays visible above it. Drag it: chart scrolls through history (screenshot
test: newest → 14h back). Mouse Shift+drag also moves the thumb; plain drag
stays vertical pan (`↕ Pan` default). Exit fullscreen — slider disappears.

### Forex Factory calendar drawer in the status bar

**Request:** a Forex Factory widget somewhere at the bottom so market events are
one click away.

**Files changed:** `bin/serve.js`, `src/forexfactory.ts` (new), `src/main.ts`,
`index.html`, `styles.css`
- `/api/ff-calendar?week=this` proxies
  `nfs.faireconomy.media/ff_calendar_thisweek.json` server-side (no CORS, no
  third-party relay) and caches it for 5 minutes.
- Status bar gets a `📅 Forex Factory` button; the gold badge shows the next
  high/medium event (`USD 11:00 · Medium`) and refreshes even while the drawer
  is closed.
- Drawer docks above the status bar with currency and impact filters, sticky
  day headers, local-time stamps, and actual/forecast/previous columns (actual
  in gold). Past rows dim. Mobile becomes a bottom sheet with the value columns
  hidden.
- All DOM is built with `createElement`, so feed titles can never inject HTML.
  Escape, the × button, and outside clicks close it.

**Verify:** open the drawer on localhost:8080 — the filter defaults to USD +
Medium, showing 5 of 75 current-week events; All restores the full list;
close/Escape works.

### Economic calendar: browse previous weeks and months

**Request:** the calendar only had This/Next week — add Last week and arbitrary
earlier weeks/months.

**Files changed:** `bin/serve.js`, `src/forexfactory.ts`, `styles.css`
- Forex Factory publishes no historical JSON and its calendar page returns a
  Cloudflare 403 to servers. New `/api/tv-calendar?from=ISO&to=ISO` proxies
  TradingView's public calendar (needs `origin`/`referer` headers), validates
  the span (max 62 days), and caches each range for 5 minutes.
- Drawer now has a week range label plus `« ‹ range › »`: one tap steps a week,
  `«`/`»` step four weeks (a month), and the range label jumps home. Last /
  This / Next tabs remain for quick jumps. Each week is cached client-side by
  local Sunday date; a generation counter discards stale responses.
- Current week still uses the original Forex Factory feed, so nothing about the
  verified view changed. Every other week (including Next week, whose FF file
  is published late) uses TradingView; the header note names the source.
- TradingView rows map `currency` → the currency filter, `importance`
  (1/0/-1) → High/Medium/Low, and numeric values + `unit` → the A/F/P columns.

**Verify:** Last week shows 284 events from TradingView; two `«` taps from there
reach September with 172 events; USD+High filters both; the range label returns
to 75 FF events; Next week now shows 245 events instead of "not published".

### Drag existing drawings to reposition them

**Request:** drag a horizontal line up/down on the chart without breaking the
existing drawing tools.

**Files changed:** `src/pane.ts`
- `pickMoveShape()` hit-tests ordinary drawings in cursor mode (topmost first).
  Touch/pen get a 16px proximity target; mouse uses the existing 6px hit test.
  `hline` moves only on the price axis, `vline` only on the time axis, everything
  else (trend, rect, fib, brush, text, volume profile…) moves on both.
- The drag offsets all anchors by the pointer's time/price delta from the
  original snapshot, keeps `a`/`b` and `pts` in sync, saves on pointer-up /
  pointer-leave, and cancels on two-finger pinch. Empty chart space still pans.
- Cursor feedback: `ns-resize` on horizontal lines, `ew-resize` on vertical
  lines, `move` on other drawings, `grabbing` while dragging. Position boxes
  keep their existing entry/stop/target/extend handles.
- Moving does not push a redo snapshot — undo still removes the drawing, and a
  restored drawing keeps its moved position.

**Verify:** draw a hline, drag it 100px down → only `p` changes; reload → new
price persists. Drag a trend line diagonally → both anchors move by the same
time/price delta. Undo/redo, eraser and hover × still work; zero console errors.

