# Bridge protocol v1 (EA <-> mt5d)

TCP. `mt5d` listens on loopback, the EA connects (MQL5 sockets are client only).
One JSON object per line, UTF-8, `\n` terminated. `t` is the message type.
Times are milliseconds in trade-server time, as MT5 reports them. They are not UTC.

## EA to mt5d

| `t` | Fields | When |
|---|---|---|
| `hello` | `v` (1), `build`, `demo` (bool), `hedging` (bool), `currency`, `trade_allowed` (bool) | First line of every connection |
| `tick` | `s`, `ms`, `bid`, `ask` | Every new tick of a subscribed symbol |
| `account` | `balance`, `equity`, `margin`, `free` | On change, at most 1/s |
| `positions` | `items`: `ticket`, `s`, `side` (`buy`/`sell`), `vol`, `open`, `sl`, `tp`, `profit`, `ms`, `magic` | Full list, on change, at most 1/s |
| `orders` | `items`: `ticket`, `s`, `type`, `vol`, `price`, `sl`, `tp`, `ms`, `magic` | Full list, on change |
| `beat` | `ms` | Every second |
| `result` | `id`, `ok`, `code`, `msg`, `data` | Exactly one per request |

`sl` and `tp` are 0 when unset.

## mt5d to EA

Every request carries `id` (integer, unique per connection).

| `t` | Fields | `data` in the result |
|---|---|---|
| `sub` | `symbols` (replaces the whole list) | none |
| `symbols` | none | list of `s`, `desc`, `digits`, `vol_min`, `vol_step`, `vol_max` |
| `bars` | `s`, `tf` (`M1`...`MN1`), `count` (max 5000) | list of `[sec, open, high, low, close, tick_volume]`, oldest first |
| `history` | `days` (1 to 365), `count` (1 to 500) | `{"items":[…],"more":bool}`, see History |


## Rules

- `mt5d` drops a connection whose first line is not `hello` with `v` = 1.
- One EA at a time: a new valid connection replaces the old one.
- No `beat` for 5 seconds means the bridge is down.
- Unknown `t` values are ignored.
- The EA sends `account`, `positions` and `orders` once right after `hello`, even when the lists are empty. Until then `mt5d` reports them as unavailable.
- A malformed line or a known `t` with bad fields drops the connection. Numbers must be finite.
- `mt5d` closes the socket when the bridge is down, so the EA must reconnect by itself. Only `beat` counts: the EA must not block for 5 seconds, for example while loading `bars`.
- `sub` is always the first request after `hello`, even with an empty list. Ticks use the subscribed name exactly.
- `orders.type` is one of `buy_limit`, `sell_limit`, `buy_stop`, `sell_stop`, `buy_stop_limit`, `sell_stop_limit`.

## History

`history` lists positions with at least one closing deal in the last `days` days, one item per position, latest close first. `more` is true when `count` cut the list.

Item: `ticket` (position), `s`, `side` (`buy`/`sell`, the side of the opened position), `vol` (closed volume), `open`, `close` (volume-weighted prices), `open_ms`, `close_ms` (first entry, last exit), `profit`, `swap`, `fee` (commission plus fee), `by` (`sl`, `tp`, `so` for a stop out, or `other`, from the last closing deal), `magic`.

- All numbers of a position cover its whole life, also when it was opened before the period.
- Deposits, withdrawals and other deals without a position are not listed.
- A partly closed position is listed with the volume closed so far; the rest stays in `positions`.
- Read only: it works with trading off. The 5 second rule for `beat` holds here too.

## Trading

Off by default. `MT5_TRADING=1` in `.env` turns it on: the entrypoint then sets `Enabled=1`, and `mt5d` accepts trade calls. Any other value keeps both off.

Two independent checks, for every request:

- `mt5d` forwards a trade request only when `MT5_TRADING` is `1` and the current `hello` has `demo` and `trade_allowed` true.
- The EA reads the trade mode itself right before sending. If the account is not a demo account, it refuses with code 10.

Requests from `mt5d`, each with an integer `id` and answered by exactly one `result`:

| `t` | Fields |
|---|---|
| `open` | `s`, `side` (`buy`/`sell`), `type` (`market`/`limit`/`stop`), `vol`, `price` (0 for `market`), `sl`, `tp` (0 = none) |
| `modify` | `ticket`, `sl`, `tp`, `price` (0 for a position, the new price for a pending order) |
| `close` | `ticket` of a position, `vol` (0 = all) |
| `cancel` | `ticket` of a pending order |
| `expert` | `chart`, the id of a chart without an EA. Starts the EA of the template `mt5d-expert.tpl` on it, with permission to trade. `data` is `null` |

A successful `data` is `{"ticket":…,"price":…,"vol":…}`: the position or order ticket, the executed or pending price, the volume.

| `code` | Meaning |
|---|---|
| 1 | Malformed request; nothing was sent |
| 2 | Unknown symbol; nothing was sent |
| 3 | No price yet, the chart is not ready, or the EA was busy for over 1.5 seconds; nothing was sent |
| 10 | Trading refused: not a demo account, or trading is off in the terminal |
| 11 | Invalid volume, price, SL or TP for this symbol; nothing was sent |
| 12 | Unknown ticket |
| 13 | Outcome unknown: the server did not confirm in time. The order may still be executed |
| 10012, 10031 | Timeout or no connection, from the trade server or the terminal: outcome unknown, like 13 |
| Other 10000 and up | The retcode of the trade server or the terminal; `msg` holds its text |

Rules:

- Nothing is ever retried or resent automatically, by any side, because a retry can open a second position. After code 13, a timeout or a dropped connection, the truth is in `positions` and `orders`.
- The EA must not wait for the trade server: it uses `OrderSendAsync` and answers from `OnTradeTransaction`, or with code 13 after 8 seconds.
- A volume is never rounded or changed silently. A wrong one is refused.
- The EA sends the changed `positions` and `orders` right after a trade transaction, without waiting for the 1 second cycle.
- Orders from `mt5d` carry magic 47391.
- `expert` is refused like an order, and for the chart of Mt5Bridge itself. `mt5d` writes the template and removes it afterwards. After an `ok` the EA appears within a second; only the chart shows whether it did.
- An unknown `t` with a usable `id` gets an error `result`.
