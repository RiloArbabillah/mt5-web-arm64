# Programs, backtests and live Expert Advisors over HTTP

Every call needs the header `Authorization: Bearer <MT5D_TOKEN>`. Errors are `{"error": "…"}`.
Times ending in `_ms` are milliseconds. Times of deals are in trade-server time, like in [PROTOCOL.md](PROTOCOL.md).

`mt5d` drives the MCP server of the terminal on `127.0.0.1:22346`. It calls a fixed list of tools, and no trade tool is on it.
The entrypoint turns the trade permission of that server off at every start. If it is on anyway, or the terminal does not answer,
the calls that need the terminal answer 503 with the reason. Stored results stay readable.

On a new volume MT5 first compiles its own programs, which takes about 4 minutes. Until then some of them are missing or refused.

## Programs

| Call | Answer |
|---|---|
| `GET /api/programs` | Own uploads, newest first, then the EAs that come with MT5 (`builtin`) |
| `POST /api/programs?name=My%20EA.mq5` | The raw file as body, `.mq5` or `.ex5`, at most 5 MB. 201, or 422 when it does not compile or load |
| `DELETE /api/programs/{id}` | `{}` |
| `GET /api/programs/{id}/inputs` | The inputs in the order of the program |

```json
{"id":"p1797499161894","name":"My EA","kind":"mq5","size":912,"uploaded_ms":1797499161894,"builtin":false}
```

- An upload answers with the same fields plus `messages`, the warnings. Compiling takes 5 to 20 seconds, at most 120.
- The same name, without regard to case, replaces the earlier upload and keeps its `id`. There are 20 places.
- A program in a running test or on a live chart can be neither replaced nor deleted: 409.
- `#include`, `#resource` and `#import` must stay inside `MQL5`. Own include files cannot be uploaded.
- The terminal does not tell a script or an indicator from an EA: as `.ex5` it is accepted, and its test ends `done` with 0 trades.

A file with errors, 422. `file` is `null` for the uploaded file, or names a library:

```json
{"error":"the program does not compile","messages":[
 {"severity":"error","file":null,"line":2,"column":31,"text":"256: undeclared identifier 'NoSuchFunction'"}]}
```

Inputs. `label` is the `// comment` behind the input line, only for an uploaded `.mq5`. `options` is empty unless `type` is `enum`:

```json
[{"name":"InpLots","type":"double","default":"0.1","label":"Lot size","group":"Trading","options":[]},
 {"name":"InpMode","type":"enum","default":"5","label":null,"group":null,"options":[{"value":"0","label":"First mode"},{"value":"5","label":"Second mode"}]}]
```

## Backtests

One test at a time. A second one gets 409; there is no queue.

| Call | Answer |
|---|---|
| `POST /api/backtests` | 201 `{"id":1797499171057}` |
| `GET /api/backtests` | Summaries, newest first. The latest 100 are kept |
| `GET /api/backtests/{id}` | The summary plus `deals` and `balance_curve` |
| `POST /api/backtests/{id}/stop` | `{}`. The test has ended once its `state` says so |
| `DELETE /api/backtests/{id}` | `{}`, or 409 while it runs |

```json
{"program":"examples-macd-macd-sample","symbol":"EURUSD","tf":"H1","model":"m1_ohlc","from":"2026-11-01","to":"2026-12-01",
 "deposit":10000,"leverage":100,"inputs":{"InpLots":0.2}}
```

- `symbol` is a name from `/api/symbols`, `tf` is `M1` to `MN1`, `model` is `open_prices`, `m1_ohlc`, `every_tick` or `real_ticks`.
- `to` is not in the future. `deposit` is in the currency of the account.
- `inputs` may be left out; missing ones keep their default. Enums take the `value` of an option, colors an integer, `datetime` seconds since 1970.
  Texts must not contain commas, `|` or line breaks.

```json
{"id":1797499171057,"state":"done","created_ms":1797499171057,"ended_ms":1797499180104,"elapsed_ms":9047,"progress":1.0,
 "request":{"program":{"id":"examples-macd-macd-sample","name":"MACD Sample"},"symbol":"EURUSD","tf":"H1","model":"m1_ohlc",
  "from":"2026-11-01","to":"2026-12-01","deposit":10000.0,"currency":"USD","leverage":100,
  "inputs":{"InpLots":"0.2","InpTakeProfit":"50"},"changed":["InpLots"]},
 "error":null,"notes":[],
 "totals":{"profit":-39.8,"deals":4,"trades":2,"generated_ticks":119329,"history_quality":"100%"},
 "deals":[{"ms":1793901040000,"deal":3,"s":"EURUSD","type":"buy","direction":"out","vol":0.2,"price":1.12337,"order":3,
  "commission":0.0,"swap":0.0,"profit":9.8,"balance":10009.8,"comment":"sl 1.12337"}],
 "balance_curve":[[1793901040000,10009.8]]}
```

(Shortened: `request.inputs` holds all inputs and `totals` all numbers of the report.)

| `state` | Meaning |
|---|---|
| `queued`, `preparing`, `running` | Not ended. `progress` is 0 to 1, or `null` while data is downloaded |
| `done` | The result is valid, also with 0 trades |
| `failed` | No result, the reason is in `error` |
| `stopped` | By request, or because the container stopped |
| `lost` | The terminal or `mt5d` went away during the test |

- `balance_curve` is the balance after each deal, not the equity.
- `notes` holds remarks of the tester, such as `real ticks begin from …` (earlier ticks are made up) or an early end after a stop out.
- A test is stopped after 30 minutes.

The terminal reports success, with the numbers of an earlier test, when a test could not run. So `done` requires all of this:
the terminal's configuration equals the request; the journal has the final line of this very test, with the tick and bar counts of the report;
no refusal of `OnInit` is in the journal; and symbol, period, inputs and number of deals in the exported report match.

## Live Expert Advisors

An EA runs on a new chart of its own, on a demo account only. At most 5 run at a time, and the same program only once per `symbol` and `tf`.

| Call | Answer |
|---|---|
| `POST /api/experts` | 201 `{"id":1797518593562}`. It is `starting`; the list tells how it went |
| `GET /api/experts` | All that are active and the latest ended ones, 20 in total, newest first |
| `POST /api/experts/{id}/stop` | `{"id":…,"state":…,"error":…}` after at most 8 seconds. 409 when it has ended already |
| `POST /api/experts/stop-all` | A list of the same, for all that were active |

```json
{"program":"p1797517394232","symbol":"EURUSD","tf":"M5","inputs":{"InpLots":0.2},"trade":false}
```

`inputs` follow the rules of a backtest. `trade` is `false` when left out. `trade: true` gets 403 unless `MT5_TRADING` is `1`
and trading is on in the terminal. Any start gets 403 when the bridge or the MCP server says that the account is not a demo account.

```json
{"id":1797518593562,"state":"running","reason":null,"program":{"id":"p1797517394232","name":"My EA"},"symbol":"EURUSD","tf":"M5",
 "inputs":{"InpLots":"0.2"},"changed":["InpLots"],"trade":false,"started_ms":1797518593562,"ended_ms":null,"error":null,
 "log":[{"ms":1797518593901,"text":"started"}]}
```

| `state` | Meaning |
|---|---|
| `starting`, `running` | Active |
| `stopping` | Asked to stop, but **it may still run**. `mt5d` tries again every 5 seconds |
| `stopped` | Its chart is gone. `reason` is `request`, `restart` (of the terminal or `mt5d`), `account` (another or no demo account) or `ended` (by itself, also when `OnInit` failed) |
| `failed` | It did not start, the reason is in `error` |

- **Nothing starts again by itself.** After a restart the EAs are `stopped` with their settings. To start one again, send its `inputs` in a new `POST`.
- A start is never repeated. When an answer is lost, the open chart decides: the EA runs, or its chart is closed.
- `trade: false` is enforced by the terminal: `MQL_TRADE_ALLOWED` is 0 for that EA. To change `trade`, stop it and start it again.
- Stopping an EA **does not close its positions and orders**. `mt5d` does not know which ones are its own: an EA chooses its magic itself.
- Stopping takes about 0.1 seconds. The terminal stops them one after the other and gives one that hangs 5 seconds, so the others can have to wait for it.
- `log` holds the last 200 lines of the EA in the Experts journal, which come up to 5 seconds late. It is `null` when the terminal does not answer. An EA can print account data.
- All EAs stop when the account changes, stops being a demo account, or cannot be checked for 60 seconds. `mt5d` notices a change when Mt5Bridge reports it, within about a second.
- `mt5d` closes the chart of any EA that it did not start, for example one that another EA opened, within about 5 seconds. Until then that EA runs, with the permission of the one that opened it.
- An EA is a program of somebody else inside the terminal. The limits here hold for mistakes, not for an EA written to attack `mt5d`.

## Hub: users and their accounts

`mt5d hub` is the public server. Every MT5 account runs its own terminal and its own `mt5d` (the calls above),
started by the hub with `mt5-account ID SLOT`. The UI and all clients talk only to the hub.

Log in with a web password: `POST /api/session {"password":"…"}` gives `{"session":"…","user":{"name":"alice","admin":false}}`,
or 401 after 1 second. After 10 failed logins from one address within 10 minutes, any login from it gets
429 `{"error":"too many failed logins","retry_s":412}` until `retry_s` seconds are over. `MT5D_TOKEN` is the password of the super admin, `admin`. The password alone selects the user.
Every other call needs `Authorization: Bearer <session>`. Sessions live in memory: a restart of the hub logs everyone out.

| Call | Answer |
|---|---|
| `DELETE /api/session` | `{}` |
| `GET /api/me` | `{"name":"alice","admin":false,"max_accounts":1,"trading":false}` |
| `GET /api/accounts` | The accounts of this user: `[{"id":"3f9a0c12be47","login":5012345,"server":"Broker-Demo","state":"connected","error":null}]` |
| `GET /api/brokers` | The broker names that an account has connected to, from any user and kept after the account is deleted: `["Broker-Demo"]` |
| `POST /api/accounts {"login","password","server"}` | 202 `{"id":…}`, and it starts |
| `POST /api/accounts/{id}/start {"password"}` | 202. Logs in again after a stop or a restart |
| `POST /api/accounts/{id}/stop` | `{}` once the terminal has stopped. Its files stay; positions stay at the broker |
| `DELETE /api/accounts/{id}` | `{}` once it has stopped and its files are deleted |
| `/api/a/{id}/…` | The calls above, for this account: `/api/a/{id}/positions` is `/api/positions` of its `mt5d` |
| `/api/a/{id}/ws` | The WebSocket of its `mt5d`. The first message is `{"session":"…"}` instead of the token |

- `state` is `stopped`, `starting`, `connected` or `failed`. `error` is `invalid-account`, `server-not-found`, `no-connection` or `error`
  when it failed, otherwise `null`. After a restart of the hub every account is `stopped`; its owner logs in to it again.
- 409 `exists`: this user has that login and server already. 409 `limit-user`: the user has `MT5D_MAX_ACCOUNTS_PER_USER` accounts
  (default 1), running or not. 503 `limit-total`: `MT5D_MAX_ACCOUNTS` terminals run already (default 3).
- `/api/a/{id}/…` answers 409 `not-connected` unless the account is `connected`. An account of another user is 404.
- The MT5 password is not stored. The hub hands it to the runner in a start file only it can read, and the runner deletes it.

Admin only, 403 for others:

| Call | Answer |
|---|---|
| `GET /api/admin/users` | `[{"name":"alice","accounts":1}]` |
| `POST /api/admin/users {"name","password"}` | 201. 409 `exists` when the name is taken |
| `PUT /api/admin/users/{name}/password {"password"}` | `{}` |
| `DELETE /api/admin/users/{name}` | `{}` once that user's accounts are stopped and deleted |

A name has 1 to 32 characters `a-z`, `0-9`, `_` or `-`, and is not `admin`. A password has at least 8 characters
and differs from `MT5D_TOKEN` and from the passwords of all other users. Users are stored in `users.json` with an argon2id hash.
