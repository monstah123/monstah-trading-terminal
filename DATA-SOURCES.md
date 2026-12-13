# Data Sources

Where each symbol group gets its market data.

| Group | Examples | Source | Delay |
| --- | --- | --- | --- |
| **FX** | `EURUSD=X`, `GBPUSD=X`, `USDJPY=X`, `AUDUSD=X`, `USDCAD=X`, `NZDUSD=X`, `GBPJPY=X` | **Interactive Brokers** (local bridge) | Live |
| **US Stocks** | `AAPL`, `NVDA`, `MSFT`, `TSLA`, `SPY`, `QQQ` … | **Interactive Brokers** (local bridge) | ~15 min delayed |
| **Commodities** | `GC=F`, `CL=F`, `SI=F`, `NG=F` | Yahoo Finance (local proxy) | ~15 min delayed |
| **Indices** | `^GSPC`, `^DJI`, `^IXIC`, `^RUT`, `^VIX` | Yahoo Finance (local proxy) | Delayed |
| **Crypto** | `BTCUSDT`, `ETHUSDT`, `SOLUSDT` … | Binance REST + WebSocket | Live |

## Notes

- **FX and US stocks are IB-only.** Neither quotes nor chart history fall back
  to Yahoo when the bridge or IB Gateway is unavailable. FX remains on the
  primary live IB client; stock/ETF watchlist quotes use a separate IB client
  requesting delayed data, so stock quote mode does not change the FX feed.
- **Start both local services in separate terminals:** run `npm run serve` for
  the app/API server (default `http://127.0.0.1:8080`) and `npm run ib` for the
  IB bridge. Keep TWS / IB Gateway running with its API enabled. A static-only
  server such as `http-server` cannot provide the app's `/api/*` routes.
- The IB bridge (`bin/ib-bridge.js`) talks to IB Gateway / TWS on
  `127.0.0.1` (auto-detects ports `4001`, `4002`, `7496`, `7497`) and is
  proxied by `bin/serve.js` under `/api/ib/*`. Its port is configurable with
  `IB_BRIDGE_PORT` (default `8099`).
- The primary IB market data type is `IB_DATA_TYPE=1` (live) by default.
  The separate stock/ETF quote client requests delayed data type `3` (about
  15 minutes). IB also offers `2` frozen and `4` delayed-frozen; there is no
  5–10 second delayed mode in the IB API.
- **IB contract data:** FX uses `IDEAL_PRO` CASH contracts at `MIDPOINT`. US stocks use
  `SMART` / `USD` with `TRADES`.
- The watchlist calculates IB percentage change against the IB close tick when
  available. If a delayed stock quote omits that tick, the bridge uses the
  previous regular-session close from IB daily history; it does not use Yahoo.
- Commodities are intentionally left on Yahoo delayed (the bridge has no
  futures contract mapping for GC/CL/SI/NG).
- After editing TypeScript, rebuild with `node node_modules\typescript\bin\tsc`
  and hard-refresh the browser (`Ctrl+Shift+R`).
ame time

