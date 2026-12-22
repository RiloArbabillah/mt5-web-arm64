# MT5 Web for Linux ARM64

**English** | [Bahasa Indonesia](README.id.md)

## About

This project runs the official MetaTrader 5 terminal on an ARM64 Linux server, in one Docker container, and puts a web page and an API in front of it. You trade, watch charts, run backtests and run Expert Advisors from a browser on a computer or a phone.

MT5 is a Windows program for x86_64. The container runs it with [Hangover](https://github.com/AndreRH/hangover) (Wine for ARM64 with an emulator). `mt5d`, a daemon written in Rust, starts one terminal for each MT5 account and serves the page and the API.

Orders and live Expert Advisors work on **demo accounts only**, and only after you turn trading on. This project is not affiliated with MetaQuotes.

## Screenshots

The account, prices and results in these pictures are made-up samples.

![Trading page with the watchlist, a candle chart with indicators, the order form, open positions and pending orders](docs/images/trading-en.png)

| Strategy Tester | Live Expert Advisors |
|---|---|
| ![Result of a backtest with its numbers and balance curve](docs/images/tester-en.png) | ![Three running Expert Advisors with their inputs and logs](docs/images/experts-en.png) |

**On a phone**

<img src="docs/images/phone-en.png" width="600" alt="The chart with the order form, and the open positions, on a phone">

## Features

**Trading page**
- Live prices, a watchlist and a candle chart with all 21 MT5 timeframes.
- 23 indicators, such as Moving Average, Bollinger Bands, Ichimoku, RSI, MACD and VWAP, with their own settings and colors.
- Market, limit and stop orders with SL and TP, and one-click trading after you agree to it once.
- SL and TP that you drag in the chart, with the expected result beside the line.
- Closing all positions, only the winning ones, or only the losing ones.
- The history of closed positions, with the net result per period.
- English and Indonesian, a light and a dark theme, and a layout for phones.

**Expert Advisors**
- Upload `.mq5` or `.ex5` files. MT5 compiles them, and the page shows the errors by line.
- Backtests with four price models: a balance curve, the numbers of the MT5 report, a list of deals, a CSV download, and a comparison of two tests.
- Up to 5 live Expert Advisors per account, with their logs. All of them can send orders at the same time; you allow it for each one. One button stops them all.

**Accounts and server**
- Web users with their own passwords. Every user sees only their own MT5 accounts.
- One separate terminal per MT5 account, with limits per user and for the whole server.
- MT5 passwords are used once to log in and are not stored.
- After 10 failed web logins from one address within 10 minutes, that address has to wait.
- A REST and WebSocket API for everything the page does: see [docs/API.md](docs/API.md).

## Requirements

| | Minimum, 1 MT5 account | Recommended, 3 MT5 accounts | Each further account |
|---|---|---|---|
| **CPU** | 3 cores | 4 cores | about 0.25 core |
| **RAM** | 4 GB | 8 GB | about 1.1 GB |
| **Disk** | 20 GB free | 30 GB free | about 1 GB, more with a lot of price history |

The last column comes from measurements of a connected account without Expert Advisors or backtests. A backtest needs more CPU, RAM and disk while it runs. The other columns are estimates based on it, with room for the build and the system.

| | Needed |
|---|---|
| **Processor** | 64-bit ARM, such as Ampere, AWS Graviton or Apple Silicon. x86_64 does not work |
| **Kernel** | Page size 4096. Check it with `getconf PAGESIZE` |
| **Software** | Docker with the Compose plugin, or a panel that brings it, such as Easypanel or Coolify |

`compose.yaml` limits the container to 3 CPUs (`cpus`) and 6 GB of RAM (`mem_limit`). Docker refuses to start it on a server with fewer CPUs than `cpus`. For more than 4 accounts, raise `mem_limit` and `MT5D_MAX_ACCOUNTS`.

## Settings

| Variable | Meaning | Default |
|---|---|---|
| `MT5D_TOKEN` | **Required.** The web password of the user `admin`, at least 16 characters. Create one with `openssl rand -hex 24` | |
| `MT5_TRADING` | `1` allows orders on demo accounts, from the page and from Expert Advisors | `0` |
| `MT5D_SYMBOLS` | Symbols in the watchlist at the start, separated by commas, with the exact names of the broker | empty |
| `MT5D_MAX_ACCOUNTS_PER_USER` | MT5 accounts for each web user | `1` |
| `MT5D_MAX_ACCOUNTS` | Terminals that run at the same time, for all users together | `3` |

MT5 accounts are not in the settings. You add them on the page.

## Installation

The image is not published, so each of these ways builds it from this repository. The first build takes a while. The first start then downloads the MT5 installer from MetaQuotes and prepares it, which takes a few minutes. **Until that is done the page does not answer, and the container can show as unhealthy.** The log says `template ready` when the page is about to start.

### Docker Compose

```bash
git clone https://github.com/RiloArbabillah/mt5-web-arm64.git
cd mt5-web-arm64
cp .env.example .env    # then set MT5D_TOKEN in it
docker compose up -d --build
docker compose logs -f
```

Open http://127.0.0.1:18080. `compose.override.yaml` publishes this port on the machine itself only.

On a server without a panel, leave the port that way and put a reverse proxy with HTTPS in front of it, such as Caddy or nginx. The proxy must pass WebSockets on and send the address of the visitor in `X-Forwarded-For`: Caddy does both by itself, nginx needs settings for them. Without that header, failed logins of one visitor block the login for everyone.

### Docker without Compose

```bash
docker build -f docker/Dockerfile -t mt5-web .
docker run -d --name mt5 --init --restart unless-stopped --stop-timeout 50 \
  --cpus 3 --memory 6g \
  -e MT5D_TOKEN='your-long-password' \
  -e MT5_TRADING=0 \
  -v mt5-data:/data \
  -p 127.0.0.1:18080:8080 \
  mt5-web
```

### Easypanel

1. In your project, choose **New Service**, then **Compose**.
2. Choose Git as the source and fill in:
   - **Repository URL**: `https://github.com/RiloArbabillah/mt5-web-arm64.git`. For a private repository use the SSH address, `git@github.com:RiloArbabillah/mt5-web-arm64.git`, and add the key that Easypanel shows to the repository on GitHub as a read-only deploy key.
   - **Branch**: `main`
   - **Build Path**: `/`
   - **Docker Compose File**: `compose.yaml`
3. Put the settings from the table above in the environment of the service, one `NAME=value` per line. `MT5D_TOKEN` is required.
4. Add a domain with HTTPS that points to the Compose service `mt5`, port `8080`, protocol HTTP.
5. Deploy, and follow the log until `template ready`.

### Coolify

The server that Coolify deploys to must be ARM64.

1. Choose **+ New** and the source: a public repository, or a deploy key or GitHub App for a private one. Choose the branch `main`.
2. Set the build strategy to **Compose** (called **Docker Compose** in some versions), and fill in:
   - **Base Directory**: `/`
   - **Docker Compose Location**: `/compose.yaml`
3. Under **Environment Variables**, set `MT5D_TOKEN`. Coolify reads the other variables from the Compose file and fills in their defaults.
4. Under **Domains**, add a domain for the service `mt5` with the port of the container, for example `https://mt5.example.com:8080`. The port only tells Coolify where to send the requests: visitors open `https://mt5.example.com`.
5. Deploy, and follow the log until `template ready`.

Neither panel needs a published port: their proxy reaches the container directly.

## First steps

1. Open the page and log in with the value of `MT5D_TOKEN`. You are now `admin`. The page follows the language of your browser; the **EN/ID** choice changes it.
2. To let others in, open **Users** and add a user with a password. The password alone decides who logs in, so every user needs a different one.
3. Under **MT5 accounts**, add an account with its number, MT5 password and broker name, exactly as in MT5, for example `Broker-Demo`. The first login to a server can take 2 minutes.
4. Choose **Open trading**.

## Good to know

- Everything is in the volume `data`: MT5, the accounts, uploaded Expert Advisors and test results. Deleting the volume deletes them.
- After a restart or an update of the container, all users log in again, and every MT5 account needs its password again. Live Expert Advisors stay stopped until you run them again.
- Positions and pending orders are kept by the broker. They stay open when the container stops.
- To update, run `git pull` and `docker compose up -d --build`, or deploy again in the panel.

## Development

```bash
cargo test                                   # the daemon, without MT5
node --test crates/mt5d/assets-test/*.mjs    # the indicators and the translations
```

The texts of the page are Indonesian in the code. Their English versions are in `crates/mt5d/assets/en.js`; the tests fail when one is missing.

- [docs/API.md](docs/API.md): the API.
- [docs/PROTOCOL.md](docs/PROTOCOL.md): the protocol between `mt5d` and its Expert Advisor in the terminal.

## Contributing

Bug reports, fixes and translations are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to report a problem, run the tests and open a pull request.

## Disclaimer

- **Do your own research (DYOR).** Nothing here is financial advice or a recommendation to trade. Backtests and past results do not predict future results, and trading can lose all of your money.
- **No liability.** The software comes as it is, without any warranty. To the extent the law allows, the author and contributors are not liable for losses or damage from using it, such as trading losses, wrong or repeated orders, downtime or lost data.
- **Misuse is your responsibility.** Follow the law, the terms of your broker and those of MetaQuotes. The author is not responsible for unlawful use, fraud, or access to accounts of others without permission.
- **Check every Expert Advisor before you run it.** The author does not check the ones that you upload.

The full text is in [NOTICE](NOTICE). Anyone who shares this project further has to include it.

## License

The code is available under the [Apache License 2.0 with the Commons Clause](LICENSE). You may use, change and share it for free, also for your own trading or inside a company. You may **not** sell it, for example as a product or as a paid hosting service whose value comes mainly from this software. This makes the project source-available, not open source. The text in `LICENSE` is what counts.

The license covers only the code of this project:

- **MetaTrader 5** is a product of MetaQuotes. It is not part of this repository or the image: the container downloads it from MetaQuotes at the first start, and you need to accept and follow its license terms.
- **[TradingView Lightweight Charts™](https://www.tradingview.com/)** draws the charts. Its license, Apache 2.0, is in `crates/mt5d/assets/lightweight-charts.LICENSE.txt`.
- **Hangover and Wine** are installed when the image is built, under their own licenses.
