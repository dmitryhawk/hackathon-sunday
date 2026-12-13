# Twelve Data API — практическая справка (worker, задача 001)

Источники: [time_series](https://twelvedata.com/docs/market-data/time-series) · [WS getting started](https://twelvedata.com/docs/websocket/websocket-getting-started) · [WS real-time price](https://twelvedata.com/docs/websocket/ws-real-time-price) · [errors](https://twelvedata.com/docs/introduction/errors) · [api_usage](https://twelvedata.com/docs/advanced/api-usage) · [WS FAQ](https://support.twelvedata.com/en/articles/5194610-websocket-faq) · [trial](https://support.twelvedata.com/en/articles/5335783-trial). Markdown-версии доки: `https://twelvedata.com/docs/llms.txt`.
Пометки: **[live]** — проверено запросом 13.12 ~08:48 UTC с `apikey=demo`; **[doc]** — только по доке.

## 1. REST `time_series`
`GET https://api.twelvedata.com/time_series?symbol=BTC/USD&interval=1min&outputsize=500&order=asc&timezone=UTC&apikey=KEY`
Ключ: `?apikey=` или заголовок `Authorization: apikey KEY`. 1 кредит за символ.

| Параметр | Значение |
|---|---|
| `symbol` | `BTC/USD`, `EUR/USD`, `AAPL`; несколько через запятую → ответ-объект `{"BTC/USD":{meta,values,status},…}` [live] |
| `interval` | `1min 5min 15min 30min 45min 1h 2h 4h 8h 1day 1week 1month` — других нет (секундных нет) |
| `outputsize` | 1…5000, по умолчанию 30; 5001 → HTTP 400 [live]. 5000 баров 1min = 531 КБ, 1.3 c [live] |
| `order` | `desc` по умолчанию (новые первыми!) — **всегда ставим `asc`** |
| `timezone` | по умолчанию `Exchange`; **всегда ставим `UTC`**. Для 1day/1week/1month игнорируется |
| `start_date`/`end_date` | `2026-12-13` или `2026-12-13T08:00:00`, в зоне `timezone`; обе границы включительно [live] |
| прочее | `previous_close=true`, `dp` (знаки), `format=CSV`, `date=today` |

Ответ [live]:
```json
{"meta":{"symbol":"BTC/USD","interval":"1min","currency_base":"Bitcoin","currency_quote":"US Dollar",
         "exchange":"Binance","type":"Digital Currency"},
 "values":[{"datetime":"2026-12-13 08:46:00","open":"48449.99","high":"48450","low":"48400","close":"48400"}],
 "status":"ok"}
```
- Все цены — **строки**, парсить в number. `datetime` — время **открытия** бара, строка без таймзоны:
  интрадей `"YYYY-MM-DD HH:MM:SS"`, дневные и старше — `"YYYY-MM-DD"` (неделя = понедельник) [live].
- **`volume` у крипты и форекса нет вообще** (поля нет); у акций есть (`"volume":"1014179"`) [live].
- В `meta` у крипты/форекса нет `exchange_timezone`; у акций есть (`America/New_York`).
- Глубина пагинации: листать назад через `end_date` = время самого старого бара (он придёт повторно — дедуп по времени).

Лимиты [doc]: кредиты считаются в минуту. Basic (free) 8/мин и 800/день; Grow 55–377/мин; Pro 610–1597/мин; Ultra 2584+/мин.
Проверка своего тарифа: `GET /api_usage?apikey=KEY` → `{"timestamp":"…","current_usage":0,"plan_limit":2584,"plan_category":"ultra"}`.

## 2. WebSocket
URL: `wss://ws.twelvedata.com/v1/quotes/price?apikey=KEY` (в браузере только так; заголовок `X-TD-APIKEY` — лишь для сервера).

```json
→ {"action":"subscribe","params":{"symbols":"BTC/USD,ETH/USD"}}
← {"event":"subscribe-status","status":"ok",
   "success":[{"symbol":"BTC/USD","exchange":"…","country":"","type":"Digital Currency"}],"fails":[]}
← {"event":"price","symbol":"BTC/USD","currency_base":"Bitcoin","currency_quote":"US Dollar",
   "type":"Digital Currency","timestamp":1797151566,"price":48400.5}
→ {"action":"unsubscribe","params":{"symbols":"BTC/USD"}}      → {"action":"reset"}      → {"action":"heartbeat"}
```
(формы сообщений — [doc], примеры из доки с подставленным символом; живьём не проверено — нет ключа)

- Это **тики цены, не бары**: `{timestamp, price}`. **OHLC по WS не отдаётся** (WS FAQ прямо говорит) — свечи агрегируем сами.
- `timestamp` — UNIX в **секундах** (в примере 10 цифр). `price` — **число** (в REST — строка).
- Объём: только `day_volume` (накопленный за день) и только у акций. У крипты/форекса объёма нет; иногда есть `bid`/`ask`.
- Heartbeat: слать `{"action":"heartbeat"}` каждые ~10 с, иначе соединение нестабильно.
- Лимиты: до 3 соединений на ключ (лишнее закрывает **самое старое**); до 100 клиентских событий (в FAQ — «в минуту»); сообщение ≤ 1 МБ.
- Тарифы: полный WS — с Pro/Venture. На Basic/Grow — **1 соединение и до 8 символов только из trial-списка**.
- Разрыв: автопереподключения и докачки пропущенного нет — после reconnect заново `subscribe` и **закрывать дыру через REST**.
- Плохой ключ: апгрейд не происходит, сервер отвечает HTTP 200 + JSON `{"code":401,…}` → в браузере это `onerror` + `close 1006` **без причины** [live]. Причину можно узнать, сделав `fetch` на `/api_usage`.

## 3. Что тикает в воскресенье
- Крипта 24/7: `BTC/USD` (биржа Binance), `ETH/USD` — основной кандидат на демо. BTC/USD 1min: 5000 баров подряд **без единого пропуска** [live].
- Акции закрыты (`/market_state?exchange=NASDAQ` → `is_market_open:false`, последний бар AAPL — пятница 15:59 NY) [live].
- Форекс по правилам закрыт до ~22:00 UTC вс, но REST по `EUR/USD` на demo-ключе отдавал свежие минутные бары в вс 08:47 UTC [live] — не полагаться, проверить с ключом.

## 4. Из браузера напрямую?
- REST: **CORS открыт** — `access-control-allow-origin: *`, методы `GET, OPTIONS`, разрешён заголовок `Authorization` [live]. `fetch` из браузера работает.
- WS: браузерный `WebSocket` не умеет заголовки → ключ только в query.
- Итог: технически прокси не нужен, но ключ **будет виден** в DevTools/бандле. Дока прямо говорит не светить ключ на клиенте. Честный вариант для демо: тонкий прокси (REST + WS relay) с ключом в env; библиотека графиков про ключ не знает вообще — получает данные через адаптер.
- Аргумент за прокси сверх секрета: лимит 3 WS-соединения на ключ — три вкладки судей выбьют друг друга, relay даёт одно соединение на всех.

## 5. Подводные камни
1. **Сортировка `desc` по умолчанию** — забыть `order=asc` = перевёрнутый график.
2. **Таймзона по умолчанию `Exchange`**: крипта — UTC, но `EUR/USD` без `timezone` пришёл со сдвигом +11 ч (Сидней), акции — NY [live]. С `timezone=UTC` парсить как `Date.parse(s.replace(' ','T')+'Z')`. Дневные бары — всегда в зоне биржи.
3. **Последний бар**: 1h/1day/1week — **частичный, незакрытый** (close = текущая цена) [live]. 1min — текущей минуты **нет**, закрытый бар появляется с лагом: в 08:49:07 последний был 08:47 [live]. ⇒ между историей и первым тиком WS всегда дыра 1–2 бара: тики копим с момента подписки, историю перезапрашиваем через ~1–2 мин и сливаем по времени бара (история авторитетнее тиков).
4. **Бар из тиков ≠ бар REST**: при ~1 тик/с наши high/low грубее биржевых. Закрытые бары стоит периодически сверять с REST (в пределах кредитов).
5. **Пропуски**: у неликвидных символов и вне сессии баров просто нет (не null, не нули). Ось времени нельзя строить как `start + i*interval` — только по реальным timestamp.
6. **Дубликаты/порядок в WS** не гарантированы докой: тик с `timestamp` ≤ последнего — возможен; правило «тот же ts — заменить, старше — влить в свой бар или отбросить».
7. **Ошибки**: `{"code":400,"message":"…","status":"error"}`. HTTP-статус совпадал с `code` для 400 и 401 [live]. Коды: 400 параметры, 401 ключ, 403 тариф, 404 нет данных, 414, 429 лимит, 500. Всегда проверять `status==="error"`, не только HTTP-код.
8. «Нет данных в диапазоне» — это **400**, а не пустой `values`: `"No data is available on the specified dates…"` [live].
9. Поля могут быть `null` [doc]. Знаков после запятой разное число (`"48450"` и `"48449.99"`) — точность цены брать из данных или `dp=`.
10. `apikey=demo` работает только для REST и узкого набора символов (BTC/USD, EUR/USD, AAPL — да; ETH/USD — 401) [live]; для WS — нет.

## Проверено вживую с ключом (13.12, 09:12–09:16 UTC, тариф Pro: 610 кредитов/мин, полный WS)
1. **`timestamp` в price-событии — это начало минуты, а не время тика.** За 100 с пришло 84 тика BTC/USD и всего 2 разных timestamp, оба кратны 60. Причём переключается он с опозданием: тики с меткой 09:13:00 начались в 09:13:16 по стене, с меткой 09:14:00 — в 09:14:01. ⇒ время внутри минуты из потока **не восстановить**; дубликат и новый тик по timestamp неразличимы; порядок внутри минуты — только порядок прихода. Для свечей ≥1m метки достаточно (тик попадает в «свой» бар по версии вендора). Секунды — да, 10 цифр.
2. Частота BTC/USD: **~0.84 тика/с** (интервалы 0.5–3.1 с, в среднем 1.2 с). 30 из 84 тиков — с той же ценой, что предыдущий. Назад по времени timestamp не ходил.
3. Реальное событие: `{"event":"price","symbol":"BTC/USD","currency_base":"Bitcoin","currency_quote":"US Dollar","exchange":"Binance","type":"Digital Currency","timestamp":1797153120,"price":48237.32}` — `price` число, объёма и bid/ask нет.
4. Подписка: `{"event":"subscribe-status","status":"warning","success":[{"symbol":"BTC/USD","exchange":"Binance","type":"DIGITAL_CURRENCY"},…],"fails":[{"symbol":"ZZZZZ"}]}` — при частичном провале `status:"warning"`, плохой символ в `fails`. Отписка: `{"event":"unsubscribe-status","status":"ok","success":[…],"fails":null}`.
5. Heartbeat отвечает: `{"event":"heartbeat","status":"ok"}`.
6. Невалидный JSON: `{"event":"message-processing","status":"error","messages":["Cant parse message"]}`; неизвестный action: `{"event":"connection","status":"error","messages":["Unknown event. bogus"]}`. Соединение при этом не рвётся.
7. **Форекс в воскресенье тикает**: EUR/USD — 14 событий за 28 с (цена почти стоит: 1.07896). ETH/USD — редко (5 за 20 с). AAPL подписывается, но молчит (рынок закрыт).
8. REST: последний 1m бар отстаёт на ~2 минуты (в 09:15:18 последний — 09:13). Плохой символ → `code 404` «symbol or figi parameter is missing or invalid». 5000 баров 1m BTC/USD — без пропусков.
9. Через наш сервер (`server/`) всё это работает: история, relay тиков, статусы; ключ в логи не попадает.

## Всё ещё не проверено
- [ ] 429: HTTP 429 или HTTP 200 с `code:429` в теле; есть ли `Retry-After` (жечь лимит не стал).
- [ ] 4-е соединение на ключ и коды закрытия; таймаут простоя без heartbeat.
- [ ] Проверка `Origin` на WS Twelve Data из браузера (нам не нужна — ходим через relay).
