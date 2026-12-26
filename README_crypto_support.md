# IBKR Crypto Support - Summary

## Core Changes Made

### 1. Bridge Layer (`bin/ib-bridge.js`)
- Added `Crypto` class import from `@stoqey/ib`
- Added `IB_CRYPTO_EXCHANGE` environment variable (default `ZEROHASH`)
- Added `CRYPTO_INSTRUMENTS` mapping for BTC/ETH with correct tick sizes (BTC: 0.25, ETH: 0.05)
- Added crypto validation in `validateOrderQuantity` (8 decimal places, min 0.0001)
- Added crypto order rules in `validateBracketPayload` (LMT/MKT only, no brackets)
- Added crypto market order rules with `cashQty` for BUY and long-only SELL checks
- Added crypto position tracking and close rules
- Added crypto-specific order ID tracking in `withOrderLock`

### 2. Order Modal (`src/iborder.ts`)
- Added `cryptoCoin`, `isCrypto`, `kindTitle`, `unitOne`, `unitMany` variables for crypto context
- Added `cryptoNote` and `cryptoRulesNote` for user-facing explanations about crypto fees and rules
- Added `cryptoQtyOk` validation for fractional crypto orders
- Added `fmtQty` helper for crypto quantity formatting
- Added `heldQty` helper to check long-only crypto positions
- Added `typeText` helper to show "Market (MKT)" for crypto orders
- Added crypto order type logic in the modal (LMT/MK selector, price field hidden for MKT)
- Submit payload sends `cashQty` for MKT and `lmtPrice` for LMT; `quantity: 0` for MKT
- Market warnings show cashQty spending estimate and fee estimates (0.12-0.18%, min $1.75, cap 1%)

### 3. Trade Panel (`src/pane.ts`)
- Updated `openTradeTicket()` to show crypto context and correct title
- Updated order strip/overlay to use `fmtIbQty(sym, ...)` for crypto symbols
- Updated order status display to use `fmtIbQty` for crypto positions
- Updated flatten button message to use `fmtIbQty` for crypto positions
- Added IBKR crypto support to the unsupported message

### 4. Drawing R:R Execute Button
- Added crypto rejection: shows toast "R:R Execute is not available for crypto orders — use the Trade ticket for standalone LMT/MKT orders only."

### Key Implementation Details

- **Crypto Order Types**: LMT and MKT orders only (no bracket SL/TP)
- **Crypto Quantity**: Fractional units with up to 8 decimal places, min 0.0001 BTC/0.00001 ETH
- **Crypto Fees**: 0.12–0.18% (min $1.75, cap 1%) shown in UI
- **Crypto Position Rules**: Long-only (no shorting), must have held position to sell
- **Crypto Order Size**: BUY MKT uses dollar amount (`cashQty`), SELL uses quantity
- **Bridge Validation**: `validateSimpleOrderPayload` now derives quantity from `cashQty/price` for MKT BUY, passing validation

### Files Modified
- `E:\tradingview\chart/bin/ib-bridge.js` - Bridge crypto validation and order rules
- `E:\tradingview\chart/src/iborder.ts` - Order modal crypto support and UI
- `E:\tradingview\chart/src/pane.ts` - Quantity formatting, R:R crypto rejection, trade ticket

### Build Status
- `node --check bin/ib-bridge.js`: ✅ Syntax valid
- `npm run build` (tsc): ✅ Passes cleanly

### Important Notes
- Paper default (`4002`, `DUR443064`); live requires `ALLOW_LIVE_ORDERS=true`, port `4001`
- Crypto paths can't be end-to-end validated on paper (error 201 "Trading permissions for this product are not yet finalized"); only on live 4001 with explicit user approval
- Bridge on port 8099 needs restart to pick up new code; then verify `/api/ib/*` endpoints
- All existing FX/stock functionality remains unchanged
- App serves `dist/` with `cache-control: no-store`; browser Ctrl+F5 after builds