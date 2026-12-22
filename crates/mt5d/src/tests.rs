//! End-to-end tests: a fake EA on a real TCP socket, real HTTP and WebSocket clients.

mod hub;
mod lab;

use std::{net::SocketAddr, sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::{Instant, sleep, timeout},
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

use crate::{bridge, http, state::App};

const TOKEN: &str = "test-token-0123456789";
const WAIT: Duration = Duration::from_secs(3);

struct Daemon {
    app: Arc<App>,
    bridge: SocketAddr,
    http: SocketAddr,
}

async fn start(request_timeout: Duration) -> Daemon {
    start_with(false, request_timeout).await
}

async fn start_with(trading: bool, request_timeout: Duration) -> Daemon {
    let app = Arc::new(App::new(
        TOKEN.into(),
        vec!["EURUSD".into()],
        trading,
        request_timeout,
    ));
    let bridge = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let daemon = Daemon {
        app: app.clone(),
        bridge: bridge.local_addr().unwrap(),
        http: http.local_addr().unwrap(),
    };
    tokio::spawn(bridge::serve(bridge, app.clone()));
    let lab = lab::Fake::start().await.lab(app.clone());
    tokio::spawn(async move { axum::serve(http, http::router(app, lab)).await });
    daemon
}

impl Daemon {
    async fn call(&self, method: &str, path: &str, token: &str, body: &str) -> (u16, Value) {
        call(self.http, method, path, token, body).await
    }

    async fn send(&self, method: &str, path: &str, body: &Value) -> (u16, Value) {
        self.call(method, path, TOKEN, &body.to_string()).await
    }

    async fn open(&self, body: &Value) -> (u16, Value) {
        self.send("POST", "/api/orders", body).await
    }

    async fn get(&self, path: &str) -> (u16, Value) {
        self.call("GET", path, TOKEN, "").await
    }

    /// Polls until `path` answers with `status`.
    async fn until(&self, path: &str, status: u16) -> Value {
        timeout(WAIT, async {
            loop {
                let (got, body) = self.get(path).await;
                if got == status {
                    return body;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{path} never answered {status}"))
    }

    async fn ws(&self, token: &str) -> Ws {
        let (mut ws, _) = connect_async(format!("ws://{}/api/ws", self.http))
            .await
            .unwrap();
        ws.send(Message::text(json!({"token": token}).to_string()))
            .await
            .unwrap();
        ws
    }
}

async fn call(http: SocketAddr, method: &str, path: &str, token: &str, body: &str) -> (u16, Value) {
    let mut stream = TcpStream::connect(http).await.unwrap();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: test\r\nAuthorization: Bearer {token}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    let (head, body) = response.split_once("\r\n\r\n").unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn next_event(ws: &mut Ws) -> Value {
    let message = timeout(WAIT, ws.next()).await.unwrap().unwrap().unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}

struct Ea(BufReader<TcpStream>);

impl Ea {
    async fn open(daemon: &Daemon) -> Ea {
        Ea(BufReader::new(
            TcpStream::connect(daemon.bridge).await.unwrap(),
        ))
    }

    /// Connects, says hello and answers the subscription that follows.
    async fn join(daemon: &Daemon) -> (Ea, Value) {
        Ea::join_as(daemon, hello(1)).await
    }

    async fn join_as(daemon: &Daemon, hello: Value) -> (Ea, Value) {
        let mut ea = Ea::open(daemon).await;
        ea.send(hello).await;
        let sub = ea.recv().await;
        assert_eq!(sub["t"], "sub");
        ea.send(json!({"t": "result", "id": sub["id"], "ok": true, "code": 0, "msg": ""}))
            .await;
        (ea, sub)
    }

    async fn send(&mut self, message: Value) {
        self.raw(&format!("{message}\n")).await;
    }

    async fn raw(&mut self, text: &str) {
        self.0.get_mut().write_all(text.as_bytes()).await.unwrap();
    }

    async fn recv(&mut self) -> Value {
        let mut line = String::new();
        timeout(WAIT, self.0.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(&line).unwrap()
    }

    async fn reply(&mut self, request: &Value, ok: bool, code: i64, msg: &str, data: Value) {
        self.send(
            json!({"t": "result", "id": request["id"], "ok": ok, "code": code,
            "msg": msg, "data": data}),
        )
        .await;
    }

    /// Nothing more was sent to the EA.
    async fn assert_idle(&mut self) {
        let more = timeout(Duration::from_millis(200), self.0.fill_buf()).await;
        assert!(more.is_err(), "unexpected request: {more:?}");
    }

    async fn assert_closed(&mut self) {
        let mut rest = Vec::new();
        // A reset is as good as an orderly close.
        let _ = timeout(WAIT, self.0.read_to_end(&mut rest))
            .await
            .expect("mt5d kept the connection open");
    }
}

fn hello(v: u32) -> Value {
    json!({"t": "hello", "v": v, "build": 6380, "demo": true, "hedging": true,
           "currency": "USD", "trade_allowed": false})
}

fn tick(symbol: &str, bid: f64) -> Value {
    json!({"t": "tick", "s": symbol, "ms": 1, "bid": bid, "ask": bid + 1.0})
}

fn account() -> Value {
    json!({"t": "account", "balance": 1000, "equity": 1001.5, "margin": 0, "free": 1001.5})
}

#[tokio::test]
async fn serves_live_data() {
    let daemon = start(WAIT).await;
    let (status, body) = daemon.get("/api/status").await;
    assert_eq!((status, &body["bridge"]), (200, &json!(false)));
    for path in ["ticks", "account", "positions", "orders", "symbols"] {
        let (status, body) = daemon.get(&format!("/api/{path}")).await;
        assert_eq!(status, 503, "{path}");
        assert!(body["error"].is_string(), "{path}");
    }

    let (mut ea, sub) = Ea::join(&daemon).await;
    assert_eq!(sub["symbols"], json!(["EURUSD"]));
    let (_, body) = daemon.get("/api/status").await;
    assert_eq!(body["bridge"], true);
    assert_eq!(body["hello"]["build"], 6380);
    assert_eq!(daemon.get("/api/positions").await.0, 503, "not sent yet");

    let position = json!({"ticket": 7, "s": "EURUSD", "side": "buy", "vol": 0.1, "open": 1.1,
        "sl": 0.0, "tp": 0.0, "profit": -2.5, "ms": 5, "magic": 9});
    let order = json!({"ticket": 8, "s": "EURUSD", "type": "buy_limit", "vol": 0.1, "price": 1.0,
        "sl": 0.0, "tp": 0.0, "ms": 5, "magic": 9});
    ea.send(json!({"t": "future", "x": [1]})).await;
    ea.send(tick("EURUSD", 1.0)).await;
    ea.send(tick("EURUSD", 2.0)).await;
    ea.send(tick("GBPUSD", 3.0)).await; // Not subscribed.
    ea.send(account()).await;
    ea.send(json!({"t": "positions", "items": [position]}))
        .await;
    ea.send(json!({"t": "orders", "items": [order]})).await;

    assert_eq!(daemon.until("/api/orders", 200).await, json!([order]));
    assert_eq!(daemon.get("/api/positions").await.1, json!([position]));
    assert_eq!(daemon.get("/api/account").await.1["equity"], 1001.5);
    assert_eq!(
        daemon.get("/api/ticks").await.1,
        json!([{"s": "EURUSD", "ms": 1, "bid": 2.0, "ask": 3.0}])
    );
}

#[tokio::test]
async fn rejects_bad_first_line() {
    let daemon = start(WAIT).await;
    let (_ea, _) = Ea::join(&daemon).await;
    for first in [hello(2), json!({"t": "beat", "ms": 1}), json!(1)] {
        let mut bad = Ea::open(&daemon).await;
        bad.send(first).await;
        bad.assert_closed().await;
    }
    // None of them replaced the valid connection.
    assert_eq!(daemon.get("/api/ticks").await.0, 200);
}

#[tokio::test]
async fn drops_oversized_line() {
    let daemon = start(WAIT).await;
    let mut ea = Ea::open(&daemon).await;
    let _ =
        ea.0.get_mut()
            .write_all(&vec![b'x'; 4 * 1024 * 1024 + 1])
            .await;
    ea.assert_closed().await;
}

#[tokio::test]
async fn bars_round_trip() {
    let daemon = start(WAIT).await;
    let (mut ea, _) = Ea::join(&daemon).await;
    let bars = json!([[60, 1.0, 2.0, 0.5, 1.5, 42]]);

    let ((status, body), _) =
        tokio::join!(daemon.get("/api/bars?symbol=EURUSD&tf=M1&count=1"), async {
            let request = ea.recv().await;
            assert_eq!(
                request,
                json!({"t": "bars", "id": request["id"], "s": "EURUSD", "tf": "M1", "count": 1})
            );
            ea.send(json!({"t": "result", "id": 999, "ok": false, "code": 1, "msg": "other"}))
                .await;
            ea.send(
                json!({"t": "result", "id": request["id"], "ok": true, "code": 0, "msg": "",
                "data": bars}),
            )
            .await;
        });
    assert_eq!((status, body), (200, bars));

    let ((status, body), _) =
        tokio::join!(daemon.get("/api/bars?symbol=NOPE&tf=M1&count=1"), async {
            let id = ea.recv().await["id"].clone();
            ea.send(json!({"t": "result", "id": id, "ok": false, "code": 4301, "msg": "unknown"}))
                .await;
        });
    assert_eq!(
        (status, body),
        (502, json!({"error": "EA error 4301: unknown"}))
    );

    for query in [
        "",
        "symbol=EURUSD&tf=M1",
        "symbol=EURUSD&tf=M7&count=1",
        "symbol=EURUSD&tf=M1&count=0",
        "symbol=EURUSD&tf=M1&count=5001",
        "symbol=&tf=M1&count=1",
    ] {
        let (status, body) = daemon.get(&format!("/api/bars?{query}")).await;
        assert_eq!(status, 400, "{query}");
        assert!(body["error"].is_string(), "{query}");
    }
}

#[tokio::test]
async fn history_round_trip() {
    let daemon = start(WAIT).await; // Trading is off.
    assert_eq!(daemon.get("/api/history").await.0, 503);

    let (mut ea, _) = Ea::join(&daemon).await;
    let history = json!({"items": [{"ticket": 7, "s": "EURUSD", "side": "buy", "vol": 0.1,
        "open": 1.1, "close": 1.2, "open_ms": 5, "close_ms": 6, "profit": 10.0, "swap": -0.5,
        "fee": -0.2, "by": "tp", "magic": 9}], "more": true});
    for (query, days, count) in [
        ("", 30, 200),
        ("?days=1&count=1", 1, 1),
        ("?days=365&count=500", 365, 500),
    ] {
        let path = format!("/api/history{query}");
        let (response, _) = tokio::join!(daemon.get(&path), async {
            let request = ea.recv().await;
            assert_eq!(
                request,
                json!({"t": "history", "id": request["id"], "days": days, "count": count})
            );
            ea.reply(&request, true, 0, "", history.clone()).await;
        });
        assert_eq!(response, (200, history.clone()), "{query}");
    }

    let (response, _) = tokio::join!(daemon.get("/api/history"), async {
        let request = ea.recv().await;
        ea.reply(&request, false, 3, "not ready", Value::Null).await;
    });
    assert_eq!(response, (502, json!({"error": "EA error 3: not ready"})));

    for data in [
        Value::Null,
        json!([]),
        json!({"items": []}),
        json!({"items": {}, "more": false}),
        json!({"items": [], "more": 1}),
    ] {
        let ((status, body), _) = tokio::join!(daemon.get("/api/history"), async {
            let request = ea.recv().await;
            ea.reply(&request, true, 0, "", data.clone()).await;
        });
        assert_eq!(status, 502, "{data}");
        assert!(body["error"].is_string(), "{data}");
    }

    for query in [
        "days=0",
        "days=366",
        "days=-1",
        "days=x",
        "days=",
        "count=0",
        "count=501",
        "count=1.5",
    ] {
        let (status, body) = daemon.get(&format!("/api/history?{query}")).await;
        assert_eq!(status, 400, "{query}");
        assert!(body["error"].is_string(), "{query}");
    }
    ea.assert_idle().await;
}

#[tokio::test]
async fn request_times_out() {
    let daemon = start(Duration::from_millis(50)).await;
    let (_ea, _) = Ea::join(&daemon).await;
    let (status, body) = daemon.get("/api/symbols").await;
    assert_eq!(status, 504);
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn drop_fails_pending_and_clears_state() {
    let daemon = start(Duration::from_secs(60)).await;
    let (mut ea, _) = Ea::join(&daemon).await;
    ea.send(tick("EURUSD", 1.0)).await;
    ea.send(account()).await;
    daemon.until("/api/account", 200).await;

    let (response, _) = tokio::join!(timeout(WAIT, daemon.get("/api/symbols")), async {
        ea.recv().await;
        drop(ea);
    });
    assert_eq!(response.expect("pending request hung").0, 503);
    assert_eq!(daemon.get("/api/status").await.1["bridge"], false);

    // The next connection starts empty.
    let (_ea, _) = Ea::join(&daemon).await;
    assert_eq!(daemon.get("/api/ticks").await, (200, json!([])));
    assert_eq!(daemon.get("/api/account").await.0, 503);
}

#[tokio::test]
async fn malformed_message_drops_connection() {
    let daemon = start(WAIT).await;
    let (mut ea, _) = Ea::join(&daemon).await;
    ea.raw("{\"t\":\"account\",\"balance\":nan}\n").await;
    ea.assert_closed().await;
}

#[tokio::test]
async fn missing_beat_drops_connection() {
    let daemon = start(WAIT).await;
    let (mut ea, _) = Ea::join(&daemon).await;
    sleep(Duration::from_secs(3)).await;
    ea.send(json!({"t": "beat", "ms": 1})).await;
    let last_beat = Instant::now();
    // Other messages do not count as a beat.
    while last_beat.elapsed() < Duration::from_millis(4500) {
        ea.send(tick("EURUSD", 1.0)).await;
        sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(daemon.get("/api/status").await.1["bridge"], true);
    ea.assert_closed().await;
    assert!(last_beat.elapsed() >= Duration::from_millis(4900));
    assert_eq!(daemon.get("/api/ticks").await.0, 503);
}

#[tokio::test]
async fn new_connection_replaces_old() {
    let daemon = start(WAIT).await;
    let (mut old, _) = Ea::join(&daemon).await;
    old.send(account()).await;
    daemon.until("/api/account", 200).await;

    let (mut new, _) = Ea::join(&daemon).await;
    old.assert_closed().await;
    assert_eq!(daemon.get("/api/account").await.0, 503);
    new.send(account()).await;
    daemon.until("/api/account", 200).await;
}

#[tokio::test]
async fn resubscribes_on_reconnect() {
    let daemon = start(WAIT).await;
    let body = r#"{"symbols":["GBPUSD"," XAUUSD ","GBPUSD"]}"#;
    let put = || daemon.call("PUT", "/api/subscriptions", TOKEN, body);
    assert_eq!(put().await.0, 503);

    let (mut ea, sub) = Ea::join(&daemon).await;
    assert_eq!(sub["symbols"], json!(["EURUSD"]));
    ea.send(tick("EURUSD", 1.0)).await;
    ea.send(account()).await;
    daemon.until("/api/account", 200).await;

    let wanted = json!(["GBPUSD", "XAUUSD"]);
    let ((status, _), _) = tokio::join!(put(), async {
        let sub = ea.recv().await;
        assert_eq!((&sub["t"], &sub["symbols"]), (&json!("sub"), &wanted));
        ea.send(json!({"t": "result", "id": sub["id"], "ok": true, "code": 0, "msg": ""}))
            .await;
    });
    assert_eq!(status, 200);
    assert_eq!(daemon.get("/api/ticks").await.1, json!([]));

    drop(ea);
    let (_ea, sub) = Ea::join(&daemon).await;
    assert_eq!(sub["symbols"], wanted);

    for body in ["", "{}", r#"{"symbols":[""]}"#] {
        let (status, _) = daemon.call("PUT", "/api/subscriptions", TOKEN, body).await;
        assert_eq!(status, 400, "{body}");
    }
}

#[tokio::test]
async fn rest_requires_token() {
    let daemon = start(WAIT).await;
    for (method, path) in [
        ("GET", "status"),
        ("GET", "symbols"),
        ("GET", "ticks"),
        ("GET", "account"),
        ("GET", "positions"),
        ("GET", "orders"),
        ("GET", "bars"),
        ("GET", "history"),
        ("PUT", "subscriptions"),
        ("POST", "orders"),
        ("PUT", "orders/1"),
        ("DELETE", "orders/1"),
        ("PUT", "positions/1"),
        ("POST", "positions/1/close"),
    ] {
        for token in ["", "wrong-token-123456789", &TOKEN[1..]] {
            let (status, body) = daemon
                .call(method, &format!("/api/{path}"), token, "")
                .await;
            assert_eq!(status, 401, "{path}");
            assert!(body["error"].is_string(), "{path}");
        }
    }
}

#[tokio::test]
async fn serves_page_without_token() {
    let daemon = start(WAIT).await;
    for (path, status, kind) in [
        ("/", 200, "text/html"),
        ("/assets/app.css", 200, "text/css"),
        ("/assets/app.js", 200, "text/javascript"),
        ("/assets/chart-indicators.js", 200, "text/javascript"),
        ("/assets/indicators.js", 200, "text/javascript"),
        ("/assets/lightweight-charts.js", 200, "text/javascript"),
        ("/assets/ea-setup.js", 200, "text/javascript"),
        ("/assets/experts.js", 200, "text/javascript"),
        ("/assets/tester.js", 200, "text/javascript"),
        ("/assets/en.js", 200, "text/javascript"),
        ("/assets/lang.js", 200, "text/javascript"),
        ("/assets/nope.js", 404, ""),
        ("/assets/..%2Fsrc%2Fmain.rs", 404, ""),
    ] {
        let mut stream = TcpStream::connect(daemon.http).await.unwrap();
        let request = format!("GET {path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with(&format!("HTTP/1.1 {status} ")), "{path}");
        if status == 200 {
            for header in [
                &format!("content-type: {kind}; charset=utf-8"),
                "content-security-policy: default-src 'self';",
                "x-content-type-options: nosniff",
                "x-frame-options: DENY",
            ] {
                assert!(head.contains(header), "{path}: {header}");
            }
            assert!(!body.is_empty(), "{path}");
        }
        assert_eq!(body.starts_with("<!DOCTYPE html>"), path == "/", "{path}");
    }
}

#[tokio::test]
async fn ws_wrong_token_is_closed() {
    let daemon = start(WAIT).await;
    let mut ws = daemon.ws("wrong").await;
    let message = timeout(WAIT, ws.next()).await.unwrap();
    assert!(
        matches!(message, Some(Ok(Message::Close(_)))),
        "{message:?}"
    );
}

#[tokio::test]
async fn ws_sends_snapshot_then_events() {
    let daemon = start(WAIT).await;
    let (mut ea, _) = Ea::join(&daemon).await;
    ea.send(account()).await;
    daemon.until("/api/account", 200).await;

    let mut ws = daemon.ws(TOKEN).await;
    let snapshot = next_event(&mut ws).await;
    assert_eq!(snapshot["t"], "snapshot");
    assert_eq!(snapshot["status"]["bridge"], true);
    assert_eq!(snapshot["account"]["balance"], 1000.0);
    assert_eq!(snapshot["positions"], Value::Null);

    ea.send(tick("EURUSD", 1.0)).await;
    assert_eq!(next_event(&mut ws).await, tick("EURUSD", 1.0));

    drop(ea);
    let status = next_event(&mut ws).await;
    assert_eq!(
        (&status["t"], &status["bridge"]),
        (&json!("status"), &json!(false))
    );

    daemon.app.close();
    let message = timeout(WAIT, ws.next()).await.unwrap();
    assert!(
        matches!(message, Some(Ok(Message::Close(_)))),
        "{message:?}"
    );
}

#[tokio::test]
async fn ws_slow_client_is_disconnected() {
    let daemon = start(WAIT).await;
    let (mut ea, _) = Ea::join(&daemon).await;
    let mut slow = daemon.ws(TOKEN).await;
    let mut fast = daemon.ws(TOKEN).await;
    next_event(&mut slow).await;
    next_event(&mut fast).await;

    // Large events fill the socket buffers of the client that does not read.
    let order = json!({"ticket": 8, "s": "EURUSD", "type": "x".repeat(100_000), "vol": 0.1,
        "price": 1.0, "sl": 0.0, "tp": 0.0, "ms": 5, "magic": 9});
    let orders = json!({"t": "orders", "items": [order]});
    for _ in 0..100 {
        ea.send(orders.clone()).await;
        assert_eq!(next_event(&mut fast).await["t"], "orders");
    }
    ea.send(json!({"t": "beat", "ms": 1})).await;
    sleep(Duration::from_millis(5500)).await;

    let mut received = 0;
    while let Some(Ok(Message::Text(_))) = timeout(WAIT, slow.next()).await.unwrap() {
        received += 1;
    }
    assert!(received < 100, "the slow client was not disconnected");
}

fn trader(demo: bool, trade_allowed: bool) -> Value {
    let mut hello = hello(1);
    hello["demo"] = demo.into();
    hello["trade_allowed"] = trade_allowed.into();
    hello
}

async fn start_trading(request_timeout: Duration) -> (Daemon, Ea) {
    let daemon = start_with(true, request_timeout).await;
    let (ea, _) = Ea::join_as(&daemon, trader(true, true)).await;
    (daemon, ea)
}

fn market(key: &str) -> Value {
    json!({"key": key, "s": "EURUSD", "side": "buy", "type": "market", "vol": 0.1,
        "price": 0, "sl": 1.0, "tp": 0})
}

fn filled() -> Value {
    json!({"ticket": 77, "price": 1.1, "vol": 0.1})
}

#[tokio::test]
async fn trading_needs_env_demo_and_terminal() {
    for (env, demo, allowed) in [
        (false, true, true),
        (true, false, true),
        (true, true, false),
    ] {
        let daemon = start_with(env, WAIT).await;
        let (mut ea, _) = Ea::join_as(&daemon, trader(demo, allowed)).await;
        assert_eq!(daemon.get("/api/status").await.1["trading"], false);
        let sl_tp = json!({"sl": 0, "tp": 0});
        for (method, path, body) in [
            ("POST", "/api/orders", market("key-00001")),
            (
                "PUT",
                "/api/orders/5",
                json!({"sl": 0, "tp": 0, "price": 1}),
            ),
            ("DELETE", "/api/orders/5", Value::Null),
            ("PUT", "/api/positions/5", sl_tp),
            (
                "POST",
                "/api/positions/5/close",
                json!({"key": "key-00002", "vol": 0}),
            ),
        ] {
            let (status, body) = daemon.send(method, path, &body).await;
            assert_eq!((status, &body["outcome"]), (403, &json!("not_sent")));
        }
        ea.assert_idle().await;
    }
}

#[tokio::test]
async fn trading_follows_the_connection() {
    let daemon = start_with(true, WAIT).await;
    let mut ws = daemon.ws(TOKEN).await;
    assert_eq!(next_event(&mut ws).await["status"]["trading"], false);
    let (status, body) = daemon.open(&market("key-00001")).await;
    assert_eq!((status, &body["outcome"]), (503, &json!("not_sent")));

    let (mut ea, _) = Ea::join_as(&daemon, trader(true, true)).await;
    assert_eq!(next_event(&mut ws).await["trading"], true);
    // The key was never sent, so it is still usable.
    let body = market("key-00001");
    let ((status, _), _) = tokio::join!(daemon.open(&body), async {
        let request = ea.recv().await;
        ea.reply(&request, true, 0, "", filled()).await;
    });
    assert_eq!(status, 200);

    // Another account takes over.
    let (mut real, _) = Ea::join_as(&daemon, trader(false, true)).await;
    assert_eq!(daemon.open(&market("key-00002")).await.0, 403);
    // What was sent before is still answered with its outcome.
    assert_eq!(daemon.open(&body).await, (200, filled()));
    real.assert_idle().await;
}

#[tokio::test]
async fn trade_wire_format() {
    let (daemon, mut ea) = start_trading(WAIT).await;
    for (method, path, body, wire) in [
        (
            "POST",
            "/api/orders",
            market("key-00001"),
            json!({"t": "open", "s": "EURUSD", "side": "buy", "type": "market", "vol": 0.1,
                "price": 0.0, "sl": 1.0, "tp": 0.0}),
        ),
        (
            "POST",
            "/api/orders",
            json!({"key": "key-00002", "s": "EURUSD", "side": "sell", "type": "stop", "vol": 2,
                "price": 1.05, "sl": 0, "tp": 1.01}),
            json!({"t": "open", "s": "EURUSD", "side": "sell", "type": "stop", "vol": 2.0,
                "price": 1.05, "sl": 0.0, "tp": 1.01}),
        ),
        (
            "PUT",
            "/api/orders/5",
            json!({"sl": 1.0, "tp": 1.5, "price": 1.2}),
            json!({"t": "modify", "ticket": 5, "sl": 1.0, "tp": 1.5, "price": 1.2}),
        ),
        (
            "DELETE",
            "/api/orders/5",
            Value::Null,
            json!({"t": "cancel", "ticket": 5}),
        ),
        (
            "PUT",
            "/api/positions/6",
            json!({"sl": 1.0, "tp": 1.5}),
            json!({"t": "modify", "ticket": 6, "sl": 1.0, "tp": 1.5, "price": 0.0}),
        ),
        (
            "POST",
            "/api/positions/6/close",
            json!({"key": "key-00003", "vol": 0}),
            json!({"t": "close", "ticket": 6, "vol": 0.0}),
        ),
    ] {
        let (answer, _) = tokio::join!(daemon.send(method, path, &body), async {
            let mut request = ea.recv().await;
            ea.reply(&request, true, 0, "", filled()).await;
            assert!(request["id"].is_u64());
            request.as_object_mut().unwrap().remove("id");
            assert_eq!(request, wire);
        });
        assert_eq!(answer, (200, filled()));
    }
}

#[tokio::test]
async fn trade_errors() {
    let (daemon, mut ea) = start_trading(WAIT).await;
    for (code, status) in [
        (1, 400),
        (2, 404),
        (3, 503),
        (10, 403),
        (11, 400),
        (12, 404),
        (10019, 502),
        (13, 504),
        (10012, 504),
        (10031, 504),
        // Not a trade code of the protocol.
        (4, 504),
    ] {
        let body = market(&format!("key-{code:05}"));
        let (answer, _) = tokio::join!(daemon.open(&body), async {
            let request = ea.recv().await;
            ea.reply(&request, false, code, "No money", Value::Null)
                .await;
        });
        assert_eq!((answer.0, &answer.1["code"]), (status, &json!(code)));
        assert!(answer.1["error"].as_str().unwrap().contains("No money"));
        let outcome = answer.1.get("outcome");
        assert_eq!(outcome, (status == 504).then_some(&json!("unknown")));
        // The first outcome stands.
        assert_eq!(daemon.open(&body).await, answer);
    }
    ea.assert_idle().await;
}

#[tokio::test]
async fn trade_timeout_is_unknown() {
    let (daemon, mut ea) = start_trading(Duration::from_millis(100)).await;
    let body = market("key-00001");
    let answer = daemon.open(&body).await;
    assert_eq!((answer.0, &answer.1["outcome"]), (504, &json!("unknown")));
    ea.recv().await;
    assert_eq!(daemon.open(&body).await, answer);
    ea.assert_idle().await;

    let (status, body) = daemon.send("DELETE", "/api/orders/5", &Value::Null).await;
    assert_eq!((status, &body["outcome"]), (504, &json!("unknown")));
}

#[tokio::test]
async fn trade_drop_is_unknown() {
    let (daemon, mut ea) = start_trading(Duration::from_secs(60)).await;
    let body = market("key-00001");
    let (answer, _) = tokio::join!(timeout(WAIT, daemon.open(&body)), async {
        ea.recv().await;
        drop(ea);
    });
    let answer = answer.expect("pending trade hung");
    assert_eq!((answer.0, &answer.1["outcome"]), (504, &json!("unknown")));

    // Not resent to the next connection, neither by mt5d nor by a second submit.
    assert_eq!(daemon.open(&body).await, answer);
    let (mut ea, _) = Ea::join_as(&daemon, trader(true, true)).await;
    assert_eq!(daemon.open(&body).await, answer);
    ea.assert_idle().await;
}

#[tokio::test]
async fn same_key_is_sent_once() {
    let (daemon, mut ea) = start_trading(WAIT).await;
    let body = market("key-00001");
    let (first, second, _) = tokio::join!(daemon.open(&body), daemon.open(&body), async {
        let request = ea.recv().await;
        ea.assert_idle().await;
        ea.reply(&request, true, 0, "", filled()).await;
    });
    assert_eq!(first, (200, filled()));
    assert_eq!(second, first);
    assert_eq!(daemon.open(&body).await, first);

    let mut other = body.clone();
    other["vol"] = json!(0.2);
    assert_eq!(daemon.open(&other).await.0, 409);
    let close = json!({"key": "key-00001", "vol": 0});
    let (status, _) = daemon.send("POST", "/api/positions/77/close", &close).await;
    assert_eq!(status, 409);
    ea.assert_idle().await;
}

#[tokio::test]
async fn leaving_client_keeps_the_outcome() {
    let (daemon, mut ea) = start_trading(WAIT).await;
    let body = market("key-00001");
    let request = tokio::select! {
        _ = daemon.open(&body) => panic!("answered before the EA"),
        request = ea.recv() => request,
    };
    // The client's socket is closed now; let the server notice.
    sleep(Duration::from_millis(100)).await;
    ea.reply(&request, true, 0, "", filled()).await;
    assert_eq!(daemon.open(&body).await, (200, filled()));
    ea.assert_idle().await;
}

#[tokio::test]
async fn trade_validation() {
    let (daemon, mut ea) = start_trading(WAIT).await;
    let with = |field: &str, value: Value| {
        let mut body = market("key-00001");
        body[field] = value;
        body
    };
    let mut limit_at_0 = with("type", json!("limit"));
    limit_at_0["price"] = json!(0);
    let mut no_sl = market("key-00001");
    no_sl.as_object_mut().unwrap().remove("sl");
    let modify = |sl: f64, price: f64| json!({"sl": sl, "tp": 0, "price": price});
    let open = ("POST", "/api/orders");
    for ((method, path), body) in [
        (open, with("key", json!("short"))),
        (open, with("key", json!("x".repeat(65)))),
        (open, with("s", json!(""))),
        (open, with("side", json!("long"))),
        (open, with("type", json!("stop_limit"))),
        (open, with("vol", json!(0))),
        (open, with("vol", json!(-0.1))),
        (open, with("vol", json!("0.1"))),
        (open, with("price", json!(1.1))),
        (open, with("sl", json!(-1))),
        (open, with("tp", json!(null))),
        (open, with("magic", json!(1))),
        (open, limit_at_0),
        (open, no_sl),
        (("PUT", "/api/orders/5"), modify(0.0, 0.0)),
        (("PUT", "/api/orders/5"), modify(-1.0, 1.0)),
        (("PUT", "/api/orders/0"), modify(0.0, 1.0)),
        (("DELETE", "/api/orders/abc"), Value::Null),
        (("PUT", "/api/positions/5"), json!({"sl": 1})),
        (("PUT", "/api/positions/5"), modify(1.0, 1.0)),
        (("POST", "/api/positions/5/close"), json!({"vol": 0})),
        (
            ("POST", "/api/positions/5/close"),
            json!({"key": "key-00001", "vol": -1}),
        ),
    ] {
        let (status, answer) = daemon.send(method, path, &body).await;
        assert_eq!(status, 400, "{method} {path} {body}");
        assert!(answer["error"].is_string());
    }
    let huge = market("key-00001").to_string().replace("0.1", "1e999");
    assert_eq!(
        daemon.call("POST", "/api/orders", TOKEN, &huge).await.0,
        400
    );
    ea.assert_idle().await;
}
