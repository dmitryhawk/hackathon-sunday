# Ликвидации: публичные источники без ключа (worker, задача 004)

Проверено вживую 13.12 ~09:17–09:22 UTC (воскресенье, тихий рынок) из Node 24 с этого мака. **[live]** — видел сам, **[doc]** — по памяти/доке, не подтверждено.

## Итог
**Берём OKX**, не Binance. Только у OKX есть и поток, и публичный REST с недавней историей — график показывает ликвидации сразу при открытии. Binance и Bybit подключаются без ключа, но за 170 с не прислали ни одного события, а истории у них публично нет.

| Источник | WS без ключа | Событий за 170 с | REST-история без ключа | Браузер напрямую |
|---|---|---|---|---|
| **OKX** `liquidation-orders` | да [live] | 7 (все альты/ETH, BTC — 0) | **да**, 100 событий BTC за последние ~20 мин [live] | WS: любой Origin → 101; REST: `access-control-allow-origin: *` [live] |
| Binance `btcusdt@forceOrder`, `!forceOrder@arr` | открывается [live] | **0** (в обоих) | нет: `/fapi/v1/allForceOrders` → 404, `/fapi/v1/forceOrders` → 401 «API-key format invalid» [live] | любой Origin → 101 [live] |
| Bybit `allLiquidation.BTCUSDT` | да, `{"success":true,"op":"subscribe"}` [live] | **0** (BTC, ETH, SOL) | не нашёл | любой Origin → 101 [live] |

Формат события Binance/Bybit вживую **не подтверждён** — ни одного события не пришло.

## OKX — точные адреса и формат [live]
**История:** `GET https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&instFamily=BTC-USDT&state=filled&limit=100`
```json
{"code":"0","data":[{"instFamily":"BTC-USDT","instId":"BTC-USDT-SWAP","instType":"SWAP","uly":"BTC-USDT","totalLoss":"0",
  "details":[{"bkPx":"48116.8","posSide":"long","side":"sell","sz":"10.79","bkLoss":"0","ccy":"","time":1797152519771,"ts":"1797152519771"}]}]}
```
**Поток:** `wss://ws.okx.com/ws/v5/public` (порт 8443 объявлен устаревшим — сервер сам прислал notice 64010, берём 443)
```json
→ {"op":"subscribe","args":[{"channel":"liquidation-orders","instType":"SWAP"}]}
← {"arg":{"channel":"liquidation-orders","instType":"SWAP"},"data":[{"instFamily":"ETH-USDT","instId":"ETH-USDT-SWAP","instType":"SWAP","uly":"ETH-USDT",
   "details":[{"bkPx":"1482.75","posSide":"long","side":"sell","sz":"2.43","bkLoss":"0","ccy":"","ts":"1797152430708"}]}]}
```
- `bkPx` — цена банкротства (уровень на графике), строка. `ts` — **миллисекунды**, строка.
- `posSide`: `long` = ликвидирован лонг (принудительная продажа, `side:"sell"`), `short` — наоборот.
- `sz` — в **контрактах**; у `BTC-USDT-SWAP` контракт = 0.01 BTC (`ctVal` из `/public/instruments`) [live]. `10.79` → 0.1079 BTC ≈ $5.2k.
- Подписка только на весь `instType` (все SWAP-инструменты), фильтровать по `instId` самим. Keep-alive: текстовый `ping` → `pong` раз в <30 с.
- Частота: BTC идёт **каскадами**, а не ровно. За 170 с — 0 событий BTC, при этом в REST 100 событий уместились в ~3 минуты около 09:00 UTC, все `long` (рынок падал), суммарно 7.2 BTC.

## Честные оговорки
- Это ликвидации **одной биржи (OKX, бессрочный BTC-USDT)**, а цена на графике — спот Binance через Twelve Data. Уровни близки, но не идентичны; подписать источник в UI.
- Это **случившиеся** ликвидации (лента событий), а не «карта ликвидаций» в смысле прогноза, где стоят чужие стопы. Прогнозная карта требует данных об открытых позициях/плечах — публично их нет. Называть фичу «liquidation events / heat», не «liquidation map».
- В тихий час поток по BTC может молчать минутами → без REST-истории фича выглядит мёртвой. С REST — всегда есть что показать.
- OKX может отдавать события пачками и с задержкой до ~секунд; повторов между REST и WS не проверял — дедуп по `ts+bkPx+sz`.
- Пагинация REST (`before`/`after` по ts) и лимит запросов (документально 2 запроса / 2 с) — [doc].

## Не проверено
- Формат событий Binance/Bybit (не дождался ни одного). Реальная частота в активный рынок. Доступность OKX из сети жюри/прода (у меня — ок).
