# Contributing

Thank you for helping. Bug reports, fixes, translations and documentation are all welcome, in English or Indonesian.

## Report a bug or suggest something

Search the open issues first, then open a new one. For a bug, include:

- what you did, what you expected and what happened instead
- the host: processor, Linux distribution, output of `getconf PAGESIZE`, and Docker, Easypanel or Coolify
- the browser, when it is about the page
- the lines of `docker compose logs` around the problem

**Remove account numbers, broker names, passwords, tokens and IP addresses from logs and screenshots.** Use a demo account for them.

**Security problems do not belong in a public issue.** Report them in private: open the **Security** tab of this repository and choose **Report a vulnerability**. [SECURITY.md](SECURITY.md) says what to include.

## Set up

You need a current stable [Rust](https://rustup.rs) and Node.js 22 or later. The page has no build step and no npm packages.

```bash
git clone https://github.com/RiloArbabillah/mt5-web-arm64.git
cd mt5-web-arm64
cargo test
node --test crates/mt5d/assets-test/*.mjs
```

These tests use a fake MT5, so they need no account and no ARM64 machine. To try a change with the real terminal, start the container on an ARM64 machine as described in the [README](README.md#docker-compose), and use a **demo account**.

## Where things are

| Path | Content |
|---|---|
| `crates/mt5d/src` | The server: web login and accounts (`hub.rs`), API (`http.rs`), backtests (`tester.rs`), live Expert Advisors (`experts.rs`) |
| `crates/mt5d/assets` | The page: plain HTML, CSS and JavaScript modules, built into the program |
| `crates/mt5d/src/tests`, `crates/mt5d/assets-test` | The tests |
| `mql5` | The programs that run inside MT5 |
| `docker` | The image, the installation of MT5, and the script that runs one account |
| `docs` | The [API](docs/API.md) and the [protocol](docs/PROTOCOL.md) between the server and MT5 |

## Make a change

1. For anything bigger than a small fix, open an issue first, so that we agree on it before you spend time.
2. Fork the repository and create a branch from `main`.
3. Keep the change small and about one thing. Follow the style of the code around it.
4. Add a test for a fix or a new behavior, and update the docs when they no longer match.
5. Run all checks:

   ```bash
   cargo fmt --check
   cargo clippy --all-targets
   cargo test
   node --test crates/mt5d/assets-test/*.mjs
   ```

6. Open a pull request. Say what changes and why, how you tested it, and whether you tried it with the real MT5. Add a screenshot for a change of the page.

### Texts of the page

The code holds the Indonesian text, and `crates/mt5d/assets/en.js` its English version. Wrap a new text in `tr`, and add the English one:

```js
tr('Keluar')                // en.js: 'Keluar': 'Log out',
tr`${count} EA jalan`       // en.js: '{0} EA jalan': (n) => `${n} EA${s(n)} running`,
```

The tests fail when an English text is missing. If you do not speak Indonesian, write your best guess and say so in the pull request. When you change `README.md`, change `README.id.md` too, or ask for help with it.

### Please keep

- **Orders and live Expert Advisors stay on demo accounts only.** A change that weakens this check will not be merged.
- **An order is never sent twice.** When the answer to an order is lost, the outcome is unknown, and the code must not try again by itself.
- **Passwords of MT5 accounts are never stored or logged.**
- **No inline scripts or styles, and nothing loaded from other sites.** The page has a strict content security policy.
- **Nothing that belongs to MetaQuotes.** Do not add files of MT5, such as `terminal64.exe` or `servers.dat`, or code and notes from decompiling it.

## License of your contribution

By opening a pull request you agree that your contribution is available under the [license of this project](LICENSE), Apache License 2.0 with the Commons Clause, and you confirm that you have the right to submit it. Name the source and license of code that you did not write yourself.
