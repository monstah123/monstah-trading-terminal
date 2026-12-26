@echo off
cd /d "E:\tradingview\chart"
set ALLOW_LIVE_ORDERS=true
set IB_CRYPTO_EXCHANGE=ZEROHASH
echo Starting IB bridge with ALLOW_LIVE_ORDERS=%ALLOW_LIVE_ORDERS% and IB_CRYPTO_EXCHANGE=%IB_CRYPTO_EXCHANGE%
timeout /t 2 /nobreak
node bin\ib-bridge.js