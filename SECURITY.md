# Security

## Supported version

Only the newest state of the `main` branch gets security fixes. Update before you report a problem, and check that it is still there.

## Report a vulnerability

**Please do not open a public issue.** Report it in private: open the **Security** tab of this repository and choose **Report a vulnerability**, or use [this form](https://github.com/RiloArbabillah/mt5-web-arm64/security/advisories/new). You need a GitHub account.

Include:

- what an attacker can do, and what they need for it, such as a web login or access to the network
- the steps to reproduce it, on a **demo account**
- the commit you tested, and how the server is set up: Docker, Easypanel, Coolify, and the proxy in front of it

Remove passwords, tokens, account numbers and IP addresses from logs and screenshots.

One person maintains this project in their free time, so there is no fixed time for an answer and no reward. Please give the fix a chance to come out before you publish details.

## What counts

Examples of problems to report:

- getting in without a password, or around the limit on failed logins
- seeing or controlling the MT5 accounts, Expert Advisors or results of another web user
- sending an order on an account that is not a demo account, or while trading is off
- MT5 passwords or the web password in logs, files or answers of the API
- scripts from others running in the page

Report problems in MetaTrader 5 to MetaQuotes, and those in Wine or Hangover to their own projects.

An Expert Advisor is a program that runs on your server. Upload only those you trust, and give a web login only to people you trust with that.
