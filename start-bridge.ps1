cd 'E:\tradingview\chart'
$env:ALLOW_LIVE_ORDERS = "true"
$env:IB_CRYPTO_EXCHANGE = "ZEROHASH"
& node bin\ib-bridge.js