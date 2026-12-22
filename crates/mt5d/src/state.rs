use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use axum::extract::ws::Utf8Bytes;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::{
    sync::{Notify, broadcast, mpsc, oneshot, watch},
    time::timeout,
};
use tracing::{debug, info, warn};

/// Events a WebSocket client may fall behind before it is disconnected.
const EVENT_BUFFER: usize = 1024;
/// Requests waiting to be written to the EA.
const REQUEST_BUFFER: usize = 64;
/// Trade keys remembered against double submits. A key is forgotten after this
/// many newer ones, or when the daemon restarts; using it again then sends a
/// new order.
const MAX_TRADES: usize = 1000;

#[derive(Clone, Serialize, Deserialize)]
pub struct Hello {
    pub v: u32,
    pub build: u32,
    pub demo: bool,
    pub hedging: bool,
    pub currency: String,
    pub trade_allowed: bool,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Tick {
    pub s: String,
    pub ms: i64,
    pub bid: f64,
    pub ask: f64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Account {
    pub balance: f64,
    pub equity: f64,
    pub margin: f64,
    pub free: f64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Buy,
    Sell,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Position {
    pub ticket: u64,
    pub s: String,
    pub side: Side,
    pub vol: f64,
    pub open: f64,
    pub sl: f64,
    pub tp: f64,
    pub profit: f64,
    pub ms: i64,
    pub magic: i64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Order {
    pub ticket: u64,
    pub s: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub vol: f64,
    pub price: f64,
    pub sl: f64,
    pub tp: f64,
    pub ms: i64,
    pub magic: i64,
}

#[derive(Deserialize)]
pub struct Reply {
    pub id: u64,
    pub ok: bool,
    #[serde(default)]
    pub code: i64,
    #[serde(default)]
    pub msg: String,
    #[serde(default)]
    pub data: Value,
}

/// A line from the EA after `hello`.
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Message {
    Tick(Tick),
    Account(Account),
    Positions {
        items: Vec<Position>,
    },
    Orders {
        items: Vec<Order>,
    },
    Beat,
    Result(Reply),
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug)]
pub enum RequestError {
    Down,
    Busy,
    Timeout,
    Ea { code: i64, msg: String },
}

#[derive(Clone, Debug)]
pub enum TradeError {
    /// Trading is off; nothing was sent.
    Off(&'static str),
    /// The request could not be queued; nothing was sent.
    NotSent(RequestError),
    /// The key was already used for a different request.
    KeyReused,
    Rejected {
        code: i64,
        msg: String,
    },
    /// The order may have been executed or may still be.
    Unknown {
        code: Option<i64>,
        reason: String,
    },
}

type Outcome = Result<Value, TradeError>;

/// A trade request that was queued for the EA, with its outcome once known.
struct Trade {
    key: String,
    request: Value,
    outcome: watch::Receiver<Option<Outcome>>,
}

/// The live EA connection. Dropping it ends the connection task (the request
/// queue closes) and fails every pending request (the reply senders drop).
struct Conn {
    id: u64,
    hello: Hello,
    requests: mpsc::Sender<String>,
    next_request: u64,
    pending: HashMap<u64, oneshot::Sender<Reply>>,
}

impl Conn {
    fn send(&mut self, mut request: Value) -> Result<oneshot::Receiver<Reply>, RequestError> {
        // Forget requests whose caller timed out or went away.
        self.pending.retain(|_, reply| !reply.is_closed());
        let id = self.next_request;
        self.next_request += 1;
        request["id"] = id.into();
        self.requests
            .try_send(format!("{request}\n"))
            .map_err(|e| match e {
                mpsc::error::TrySendError::Full(_) => RequestError::Busy,
                mpsc::error::TrySendError::Closed(_) => RequestError::Down,
            })?;
        let (tx, rx) = oneshot::channel();
        self.pending.insert(id, tx);
        Ok(rx)
    }
}

/// Everything in `live` comes from the current connection and dies with it.
#[derive(Default)]
struct Live {
    ticks: BTreeMap<String, Tick>,
    account: Option<Account>,
    positions: Option<Vec<Position>>,
    orders: Option<Vec<Order>>,
}

struct Inner {
    conn: Option<Conn>,
    last_conn: u64,
    live: Live,
    symbols: Vec<String>,
    /// Trading is allowed by the configuration.
    trading: bool,
    /// Oldest first, at most `MAX_TRADES`.
    trades: VecDeque<Trade>,
    /// `None` once the daemon is shutting down.
    events: Option<broadcast::Sender<Utf8Bytes>>,
}

impl Inner {
    fn emit(&self, event: Value) {
        if let Some(events) = &self.events {
            // An error only means that no WebSocket client is connected.
            let _ = events.send(event.to_string().into());
        }
    }

    fn status(&self) -> Value {
        json!({
            "bridge": self.conn.is_some(),
            "hello": self.conn.as_ref().map(|c| &c.hello),
            "symbols": self.symbols,
            "trading": self.trading_conn().is_ok(),
        })
    }

    /// Whether the current connection may trade.
    fn trading_conn(&self) -> Result<(), TradeError> {
        if !self.trading {
            return Err(TradeError::Off("trading is off (MT5_TRADING is not 1)"));
        }
        match &self.conn {
            None => Err(TradeError::NotSent(RequestError::Down)),
            Some(c) if !c.hello.demo => Err(TradeError::Off("not a demo account")),
            Some(c) if !c.hello.trade_allowed => {
                Err(TradeError::Off("trading is off in the terminal"))
            }
            Some(_) => Ok(()),
        }
    }

    fn emit_status(&self) {
        let mut event = self.status();
        event["t"] = "status".into();
        self.emit(event);
    }

    fn drop_conn(&mut self) {
        if self.conn.take().is_some() {
            self.live = Live::default();
            self.emit_status();
        }
    }
}

pub struct App {
    token: String,
    request_timeout: Duration,
    inner: Mutex<Inner>,
    /// Wakes the one that looks after the live Expert Advisors.
    pub connected: Notify,
}

impl App {
    pub fn new(
        token: String,
        symbols: Vec<String>,
        trading: bool,
        request_timeout: Duration,
    ) -> Self {
        App {
            token,
            request_timeout,
            inner: Mutex::new(Inner {
                conn: None,
                last_conn: 0,
                live: Live::default(),
                symbols,
                trading,
                trades: VecDeque::new(),
                events: Some(broadcast::Sender::new(EVENT_BUFFER)),
            }),
            connected: Notify::new(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap()
    }

    pub fn token_matches(&self, token: &str) -> bool {
        token.as_bytes().ct_eq(self.token.as_bytes()).into()
    }

    /// Makes a connection the live one, replacing any other, and subscribes it.
    /// Returns its id and the lines to write to it.
    pub fn connect(&self, hello: Hello) -> (u64, mpsc::Receiver<String>) {
        let (requests, queue) = mpsc::channel(REQUEST_BUFFER);
        let mut inner = self.lock();
        if inner.conn.is_some() {
            info!("a new EA connection replaces the old one");
        }
        inner.drop_conn();
        inner.last_conn += 1;
        let id = inner.last_conn;
        let mut conn = Conn {
            id,
            hello,
            requests,
            next_request: 1,
            pending: HashMap::new(),
        };
        let reply = conn.send(json!({"t": "sub", "symbols": inner.symbols}));
        inner.conn = Some(conn);
        inner.emit_status();
        drop(inner);
        self.connected.notify_one();

        if let Ok(reply) = reply {
            tokio::spawn(async move {
                if let Ok(reply) = reply.await
                    && !reply.ok
                {
                    warn!(code = reply.code, "EA rejected the subscription");
                }
            });
        }
        (id, queue)
    }

    pub fn disconnect(&self, conn: u64) {
        let mut inner = self.lock();
        if inner.conn.as_ref().is_some_and(|c| c.id == conn) {
            inner.drop_conn();
        }
    }

    /// Drops the EA connection and ends all event streams.
    pub fn close(&self) {
        let mut inner = self.lock();
        inner.drop_conn();
        inner.events = None;
    }

    pub fn apply(&self, conn: u64, message: Message) {
        let mut inner = self.lock();
        let Some(live) = inner.conn.as_mut().filter(|c| c.id == conn) else {
            return; // Already replaced.
        };
        match message {
            Message::Tick(tick) => {
                // Late ticks of a symbol that was just unsubscribed.
                if !inner.symbols.contains(&tick.s) {
                    return;
                }
                let mut event = json!(tick);
                event["t"] = "tick".into();
                inner.emit(event);
                inner.live.ticks.insert(tick.s.clone(), tick);
            }
            Message::Account(account) => {
                let mut event = json!(account);
                event["t"] = "account".into();
                inner.emit(event);
                inner.live.account = Some(account);
            }
            Message::Positions { items } => {
                inner.emit(json!({"t": "positions", "items": items}));
                inner.live.positions = Some(items);
            }
            Message::Orders { items } => {
                inner.emit(json!({"t": "orders", "items": items}));
                inner.live.orders = Some(items);
            }
            Message::Result(reply) => match live.pending.remove(&reply.id) {
                // An error only means that the caller stopped waiting.
                Some(pending) => drop(pending.send(reply)),
                None => debug!(id = reply.id, "result without a pending request"),
            },
            Message::Beat | Message::Unknown => {}
        }
    }

    /// Whether a program in the terminal may trade right now.
    pub fn may_trade(&self) -> Result<(), TradeError> {
        self.lock().trading_conn()
    }

    /// The trade mode of the account, `None` when the bridge is down. A new connection may
    /// belong to another account, so it has another number.
    pub fn demo(&self) -> Option<(u64, bool)> {
        let inner = self.lock();
        inner.conn.as_ref().map(|c| (c.id, c.hello.demo))
    }

    pub async fn request(&self, request: Value) -> Result<Value, RequestError> {
        let reply = match &mut self.lock().conn {
            Some(conn) => conn.send(request)?,
            None => return Err(RequestError::Down),
        };
        self.wait(reply).await
    }

    /// Replaces the subscription. Once sent it is kept for later connections,
    /// even when the EA rejects it or does not answer.
    pub async fn subscribe(&self, symbols: Vec<String>) -> Result<(), RequestError> {
        let reply = {
            let mut inner = self.lock();
            let conn = inner.conn.as_mut().ok_or(RequestError::Down)?;
            let reply = conn.send(json!({"t": "sub", "symbols": symbols}))?;
            inner.live.ticks.retain(|s, _| symbols.contains(s));
            inner.symbols = symbols;
            inner.emit_status();
            reply
        };
        self.wait(reply).await.map(drop)
    }

    /// Sends a trade request at most once and waits for its outcome. A repeated
    /// `key` gets the outcome of the first request instead.
    pub async fn trade(self: &Arc<Self>, key: Option<String>, request: Value) -> Outcome {
        let mut outcome = self
            .submit(key, &request)
            .inspect_err(|e| log_trade(&request, &format!("{e:?}")))?;
        match outcome.wait_for(Option::is_some).await {
            Ok(outcome) => outcome.clone().unwrap(),
            Err(_) => Err(TradeError::Unknown {
                code: None,
                reason: "the outcome was lost".into(),
            }),
        }
    }

    /// One lock covers the key, the permission and the queueing, so neither a
    /// second submit nor a reconnect to another account can come in between.
    fn submit(
        self: &Arc<Self>,
        key: Option<String>,
        request: &Value,
    ) -> Result<watch::Receiver<Option<Outcome>>, TradeError> {
        let mut inner = self.lock();
        // Before the permission: what was sent stays sent when trading goes off.
        if let Some(trade) = inner.trades.iter().find(|t| Some(&t.key) == key.as_ref()) {
            if trade.request != *request {
                return Err(TradeError::KeyReused);
            }
            log_trade(request, "repeated key, not sent again");
            return Ok(trade.outcome.clone());
        }
        inner.trading_conn()?;
        let conn = inner.conn.as_mut();
        let reply = conn
            .ok_or(RequestError::Down)
            .and_then(|conn| conn.send(request.clone()))
            .map_err(TradeError::NotSent)?;
        let (done, outcome) = watch::channel(None);
        if let Some(key) = key {
            if inner.trades.len() == MAX_TRADES {
                inner.trades.pop_front();
            }
            inner.trades.push_back(Trade {
                key,
                request: request.clone(),
                outcome: outcome.clone(),
            });
        }
        drop(inner);

        // A task of its own: the outcome is recorded even if the client leaves.
        let (app, request) = (self.clone(), request.clone());
        tokio::spawn(async move {
            let unknown = |code, reason: &str| TradeError::Unknown {
                code,
                reason: reason.into(),
            };
            let outcome = app.wait(reply).await.map_err(|e| match e {
                RequestError::Ea { code, msg } => match code {
                    // Timeout and no connection: the server may have executed it.
                    10012 | 10031 => unknown(Some(code), &msg),
                    1..=3 | 10..=12 | 10000.. => TradeError::Rejected { code, msg },
                    // 13, and codes the protocol does not define for trades.
                    _ => unknown(Some(code), &msg),
                },
                RequestError::Timeout => unknown(None, "the EA did not answer in time"),
                RequestError::Down | RequestError::Busy => {
                    unknown(None, "the bridge went down before the answer")
                }
            });
            match &outcome {
                Ok(data) => log_trade(&request, &format!("done, ticket {}", data["ticket"])),
                Err(e) => log_trade(&request, &format!("{e:?}")),
            }
            let _ = done.send(Some(outcome));
        });
        Ok(outcome)
    }

    async fn wait(&self, reply: oneshot::Receiver<Reply>) -> Result<Value, RequestError> {
        match timeout(self.request_timeout, reply).await {
            Err(_) => Err(RequestError::Timeout),
            Ok(Err(_)) => Err(RequestError::Down),
            Ok(Ok(reply)) if reply.ok => Ok(reply.data),
            Ok(Ok(Reply { code, msg, .. })) => Err(RequestError::Ea { code, msg }),
        }
    }

    pub fn status(&self) -> Value {
        self.lock().status()
    }

    /// `None` when the bridge is down.
    pub fn ticks(&self) -> Option<Vec<Tick>> {
        let inner = self.lock();
        inner.conn.as_ref()?;
        Some(inner.live.ticks.values().cloned().collect())
    }

    // `None` below: the bridge is down, or the EA has not sent the data yet.

    pub fn account(&self) -> Option<Account> {
        self.lock().live.account.clone()
    }

    pub fn positions(&self) -> Option<Vec<Position>> {
        self.lock().live.positions.clone()
    }

    pub fn orders(&self) -> Option<Vec<Order>> {
        self.lock().live.orders.clone()
    }

    /// The current state and every event after it, without a gap.
    /// `None` when the daemon is shutting down.
    pub fn watch(&self) -> Option<(Utf8Bytes, broadcast::Receiver<Utf8Bytes>)> {
        let inner = self.lock();
        let events = inner.events.as_ref()?.subscribe();
        let snapshot = json!({
            "t": "snapshot",
            "status": inner.status(),
            "ticks": inner.live.ticks.values().collect::<Vec<_>>(),
            "account": inner.live.account,
            "positions": inner.live.positions,
            "orders": inner.live.orders,
        });
        Some((snapshot.to_string().into(), events))
    }
}

fn log_trade(request: &Value, outcome: &str) {
    let subject = request.get("s").unwrap_or(&request["ticket"]);
    info!(action = %request["t"], %subject, vol = %request["vol"], "trade: {outcome}");
}

/// Trims and deduplicates symbol names; rejects empty or oversized ones.
pub fn clean_symbols(symbols: Vec<String>) -> Result<Vec<String>, String> {
    let mut clean: Vec<String> = Vec::new();
    for symbol in symbols {
        let symbol = symbol.trim();
        if symbol.is_empty() || symbol.len() > 64 {
            return Err("symbol names must have 1 to 64 bytes".into());
        }
        if !clean.iter().any(|s| s == symbol) {
            clean.push(symbol.into());
        }
    }
    Ok(clean)
}
