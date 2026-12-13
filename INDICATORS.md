# Native chart indicators (51)

Every native chart pane has an **ƒx Ind** button in its header. Click it to open
the indicator picker:

- **Search** filters by name, short name, or category.
- **☆ / ★** on any row adds or removes it from **Favorites**. Starred indicators
  are grouped at the top of the picker, and the **★** button in the picker header
  switches to a favorites-only view. Favorites are saved globally in
  `localStorage` (`multi-chart:ind-favorites`) and shared by every chart pane.
- Click any row to **add** it to that chart; click it again to **remove** it.
- Active indicators appear as chips under the pane header. Click the **×** on a
  chip to remove it without opening the picker.
- Selections are saved per symbol in `localStorage`
  (`multi-chart:inds:<SYMBOL>`), so each chart remembers its own setup.
- Overlay indicators draw on the price chart. Oscillators each get their own
  strip below the price chart (stacked, scrollable chart height permitting).

## Editing indicator settings

Click the **⚙** on any active indicator chip to open its settings panel:

- **Number** fields (length, multiplier, level, line width, …) accept any value
  in the shown range and clamp on commit.
- **Color** fields have both a native swatch and a text input for any CSS color
  (hex, `rgb()`, `rgba()`, named colors).
- **Boolean** fields (e.g. VWAP session anchoring, showing the POC line) are
  checkboxes.
- Changes recompute and redraw the indicator immediately. The chip label and
  oscillator strip label update to show the new values (e.g. `EMA 14`).
- **Reset to defaults** restores the indicator's original parameters.
- **Done**, `Esc`, or clicking outside the panel closes it.

All parameter values are persisted per symbol alongside the active indicator
list. Saved data uses format `v2`: `{ v: 2, ids: [...], params: { id: {...} } }`.
Older `v1` arrays of ids are loaded automatically and migrated on next save.

## Overlays (21)

| # | Indicator | Default |
|---|-----------|---------|
| 1 | Simple Moving Average | SMA 20 |
| 2 | Exponential Moving Average | EMA 20 |
| 3 | Weighted Moving Average | WMA 20 |
| 4 | Hull Moving Average | HMA 20 |
| 5 | Double EMA | DEMA 20 |
| 6 | Triple EMA | TEMA 20 |
| 7 | Volume Weighted Moving Average | VWMA 20 |
| 8 | Volume Weighted Average Price | VWAP |
| 9 | Supertrend | 10, 3 |
| 10 | Parabolic SAR | 0.02 / 0.2 |
| 11 | Ichimoku Cloud | 9 / 26 / 52 |
| 12 | Bollinger Bands | 20, 2 |
| 13 | Keltner Channels | 20, 2 |
| 14 | Donchian Channels | 20 |
| 15 | Envelope | 20, 2.5% |
| 16 | Arnaud Legoux Moving Average | ALMA 9 |
| 17 | Linear Regression (LSMA) | 20 |
| 18 | McGinley Dynamic | 14 |
| 19 | Pivot Points Standard | P / R1 / S1 / R2 / S2 |
| 20 | Moving Average Ribbon | SMA 10/20/30/40 |
| 21 | Fixed Range Volume Profile | 24 rows, 35% width, 70% value area, POC/VAH/VAL on |

## Oscillators (30)

| # | Indicator | Default |
|---|-----------|---------|
| 22 | Relative Strength Index | RSI 14 |
| 23 | MACD | 12, 26, 9 |
| 24 | Stochastic | 14, 3, 3 |
| 25 | Stochastic RSI | 14, 3, 3 |
| 26 | Commodity Channel Index | CCI 20 |
| 27 | Williams %R | 14 |
| 28 | Average Directional Index | ADX / DMI 14 |
| 29 | Aroon | 14 |
| 30 | Awesome Oscillator | 5, 34 |
| 31 | Momentum | 10 |
| 32 | Rate of Change | ROC 9 |
| 33 | True Strength Index | 25, 13 |
| 34 | Ultimate Oscillator | 7, 14, 28 |
| 35 | Fisher Transform | 9 |
| 36 | TRIX | 15, 9 |
| 37 | Detrended Price Oscillator | DPO 21 |
| 38 | Chaikin Money Flow | CMF 20 |
| 39 | Money Flow Index | MFI 14 |
| 40 | On Balance Volume | OBV |
| 41 | Volume | per-bar colors |
| 42 | Volume Oscillator | 5, 10 |
| 43 | Average True Range | ATR 14 |
| 44 | Normalized ATR | NATR 14 |
| 45 | Bollinger Bands %B | 20, 2 |
| 46 | Bollinger Bands Width | 20, 2 |
| 47 | Choppiness Index | CHOP 14 |
| 48 | Vortex Indicator | 14 |
| 49 | Klinger Oscillator | 34, 55, 13 |
| 50 | Elder Ray Index | 13 |
| 51 | Coppock Curve | 10, 11, 14 |

## Fixed Range Volume Profile

The profile is a TradingView-style horizontal histogram drawn behind the
candles. Each row splits volume into **up** (green) and **down** (red) based on
bar direction; the brightest rows are the **value area**, and the POC / VAH /
VAL lines are labelled on the price axis. All of it is editable from the ⚙
panel: row count, histogram width, range length, value area %, the four
volume colors, histogram box, line colors, POC line thickness (1–5 px), value
labels, and left/right alignment.

## Defaults

New symbols start with **EMA 20**, **SMA 20**, and **RSI 14**. Removing all of
them is remembered too, so a chart can be left indicator-free.

## Implementation

- `src/indicatorlib.ts` — calculations, parameter schemas (`params`), the
  `defaultParams()` helper, and the indicator registry (`INDICATOR_DEFS`,
  `indicatorById`).
- `src/pane.ts` — per-pane picker, chips, settings popover, parameter storage,
  overlay drawing, and stacked oscillator strips.
- `styles.css` — `.ind-legend`, `.ind-chip`, `.ind-panel`, `.ind-settings`
  styling.

Run `npm run build` after changing any TypeScript.
