use std::{sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{
        Path, Query, Request, State, WebSocketUpgrade,
        rejection::{JsonRejection, PathRejection, QueryRejection},
        ws::{CloseFrame, Message, WebSocket, close_code},
    },
    http::{
        StatusCode,
        header::{
            AUTHORIZATION, CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
            X_CONTENT_TYPE_OPTIONS, X_FRAME_OPTIONS,
        },
    },
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::time::timeout;
use tracing::info;

use crate::{
    lab::{self, Lab},
    state::{App, RequestError, Side, TradeError, clean_symbols},
};

pub const WS_AUTH_TIMEOUT: Duration = Duration::from_secs(5);
pub const WS_SEND_TIMEOUT: Duration = Duration::from_secs(5);
/// Clients only ever send the token.
pub const WS_MAX_MESSAGE: usize = 4096;
const MAX_BARS: u32 = 5000;
const MAX_DAYS: u32 = 365;
const MAX_HISTORY: u32 = 500;
pub const TIMEFRAMES: [&str; 21] = [
    "M1", "M2", "M3", "M4", "M5", "M6", "M10", "M12", "M15", "M20", "M30", "H1", "H2", "H3", "H4",
    "H6", "H8", "H12", "D1", "W1", "MN1",
];

const HTML: &str = "text/html; charset=utf-8";
const CSS: &str = "text/css; charset=utf-8";
const JS: &str = "text/javascript; charset=utf-8";
const TEXT: &str = "text/plain; charset=utf-8";
const CSP: &str = "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; \
                   frame-ancestors 'none'";

/// The status and the JSON body, which always has an `error` text.
pub struct ApiError(pub StatusCode, pub Value);

pub fn error(status: StatusCode, msg: impl ToString) -> ApiError {
    ApiError(status, json!({"error": msg.to_string()}))
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(self.1)).into_response()
    }
}

impl From<RequestError> for ApiError {
    fn from(e: RequestError) -> Self {
        match e {
            RequestError::Down => unavailable("bridge is down"),
            RequestError::Busy => unavailable("too many requests are waiting for the EA"),
            RequestError::Timeout => {
                error(StatusCode::GATEWAY_TIMEOUT, "the EA did not answer in time")
            }
            RequestError::Ea { code, msg } => {
                error(StatusCode::BAD_GATEWAY, format!("EA error {code}: {msg}"))
            }
        }
    }
}

impl From<TradeError> for ApiError {
    fn from(e: TradeError) -> Self {
        match e {
            TradeError::Off(msg) => ApiError(
                StatusCode::FORBIDDEN,
                json!({"error": msg, "outcome": "not_sent"}),
            ),
            TradeError::NotSent(e) => {
                let mut e = ApiError::from(e);
                e.1["outcome"] = "not_sent".into();
                e
            }
            TradeError::KeyReused => error(
                StatusCode::CONFLICT,
                "this key was already used for a different request",
            ),
            TradeError::Rejected { code, msg } => {
                let status = match code {
                    3 => StatusCode::SERVICE_UNAVAILABLE,
                    10 => StatusCode::FORBIDDEN,
                    1 | 11 => StatusCode::BAD_REQUEST,
                    2 | 12 => StatusCode::NOT_FOUND,
                    _ => StatusCode::BAD_GATEWAY,
                };
                let msg = format!("EA error {code}: {msg}");
                ApiError(status, json!({"error": msg, "code": code}))
            }
            TradeError::Unknown { code, reason } => {
                let msg = format!("the order may have been executed: {reason}");
                let mut body = json!({"error": msg, "outcome": "unknown"});
                if let Some(code) = code {
                    body["code"] = code.into();
                }
                ApiError(StatusCode::GATEWAY_TIMEOUT, body)
            }
        }
    }
}

pub fn unavailable(msg: &str) -> ApiError {
    error(StatusCode::SERVICE_UNAVAILABLE, msg)
}

pub fn bad_request(msg: impl ToString) -> ApiError {
    error(StatusCode::BAD_REQUEST, msg)
}

pub type ApiResult = Result<Json<Value>, ApiError>;
type AppState = State<Arc<App>>;

pub fn router(app: Arc<App>, lab: Arc<Lab>) -> Router {
    Router::new()
        .route("/api/status", get(status))
        .route("/api/symbols", get(symbols))
        .route("/api/ticks", get(ticks))
        .route("/api/account", get(account))
        .route("/api/positions", get(positions))
        .route("/api/orders", get(orders).post(open))
        .route("/api/orders/{ticket}", put(modify_order).delete(cancel))
        .route("/api/positions/{ticket}", put(modify_position))
        .route("/api/positions/{ticket}/close", post(close_position))
        .route("/api/bars", get(bars))
        .route("/api/history", get(history))
        .route("/api/subscriptions", put(subscribe))
        .merge(lab::routes(lab))
        .route_layer(middleware::from_fn_with_state(app.clone(), require_token))
        // Authenticates with its first message instead of a header.
        .route("/api/ws", get(ws))
        // The page holds no data; it asks for the token itself.
        .route("/", get(index))
        .route("/assets/{file}", get(asset))
        .with_state(app)
}

pub async fn index() -> Response {
    page(HTML, include_str!("../assets/index.html"))
}

pub async fn asset(Path(file): Path<String>) -> Response {
    let (kind, body) = match file.as_str() {
        "app.css" => (CSS, include_str!("../assets/app.css")),
        "app.js" => (JS, include_str!("../assets/app.js")),
        "chart-indicators.js" => (JS, include_str!("../assets/chart-indicators.js")),
        "icon.svg" => ("image/svg+xml", include_str!("../assets/icon.svg")),
        "indicators.js" => (JS, include_str!("../assets/indicators.js")),
        "lightweight-charts.js" => (JS, include_str!("../assets/lightweight-charts.js")),
        "lightweight-charts.LICENSE.txt" => (
            TEXT,
            include_str!("../assets/lightweight-charts.LICENSE.txt"),
        ),
        "lightweight-charts.NOTICE.txt" => (
            TEXT,
            include_str!("../assets/lightweight-charts.NOTICE.txt"),
        ),
        "ea-setup.js" => (JS, include_str!("../assets/ea-setup.js")),
        "experts.js" => (JS, include_str!("../assets/experts.js")),
        "en.js" => (JS, include_str!("../assets/en.js")),
        "lang.js" => (JS, include_str!("../assets/lang.js")),
        "tester.js" => (JS, include_str!("../assets/tester.js")),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    page(kind, body)
}

fn page(kind: &'static str, body: &'static str) -> Response {
    let headers = [
        (CONTENT_TYPE, kind),
        (CONTENT_SECURITY_POLICY, CSP),
        (X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (X_FRAME_OPTIONS, "DENY"),
        // A new binary may bring new files under the same names.
        (CACHE_CONTROL, "no-cache"),
    ];
    (headers, body).into_response()
}

async fn require_token(State(app): AppState, request: Request, next: Next) -> Response {
    let token = request
        .headers()
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    if token.is_some_and(|token| app.token_matches(token)) {
        next.run(request).await
    } else {
        error(StatusCode::UNAUTHORIZED, "missing or wrong token").into_response()
    }
}

async fn status(State(app): AppState) -> Json<Value> {
    Json(app.status())
}

async fn symbols(State(app): AppState) -> ApiResult {
    list(app.request(json!({"t": "symbols"})).await?)
}

async fn ticks(State(app): AppState) -> ApiResult {
    live(app.ticks())
}

async fn account(State(app): AppState) -> ApiResult {
    live(app.account())
}

async fn positions(State(app): AppState) -> ApiResult {
    live(app.positions())
}

async fn orders(State(app): AppState) -> ApiResult {
    live(app.orders())
}

fn live(data: Option<impl Serialize>) -> ApiResult {
    match data {
        Some(data) => Ok(Json(json!(data))),
        None => Err(unavailable("bridge is down or has not sent this data yet")),
    }
}

fn list(data: Value) -> ApiResult {
    if data.is_array() {
        Ok(Json(data))
    } else {
        Err(error(
            StatusCode::BAD_GATEWAY,
            "the EA answered without a list",
        ))
    }
}

#[derive(Deserialize)]
struct BarsQuery {
    symbol: String,
    tf: String,
    count: u32,
}

async fn bars(State(app): AppState, query: Result<Query<BarsQuery>, QueryRejection>) -> ApiResult {
    let Query(BarsQuery { symbol, tf, count }) = query.map_err(|e| bad_request(e.body_text()))?;
    let symbol = clean_symbols(vec![symbol]).map_err(bad_request)?.remove(0);
    if !TIMEFRAMES.contains(&tf.as_str()) {
        return Err(bad_request("unknown tf"));
    }
    if !(1..=MAX_BARS).contains(&count) {
        return Err(bad_request(format!("count must be 1 to {MAX_BARS}")));
    }
    let request = json!({"t": "bars", "s": symbol, "tf": tf, "count": count});
    list(app.request(request).await?)
}

#[derive(Deserialize)]
struct HistoryQuery {
    days: Option<u32>,
    count: Option<u32>,
}

async fn history(
    State(app): AppState,
    query: Result<Query<HistoryQuery>, QueryRejection>,
) -> ApiResult {
    let Query(query) = query.map_err(|e| bad_request(e.body_text()))?;
    let (days, count) = (query.days.unwrap_or(30), query.count.unwrap_or(200));
    if !(1..=MAX_DAYS).contains(&days) {
        return Err(bad_request(format!("days must be 1 to {MAX_DAYS}")));
    }
    if !(1..=MAX_HISTORY).contains(&count) {
        return Err(bad_request(format!("count must be 1 to {MAX_HISTORY}")));
    }
    let request = json!({"t": "history", "days": days, "count": count});
    let data = app.request(request).await?;
    if data["items"].is_array() && data["more"].is_boolean() {
        Ok(Json(data))
    } else {
        Err(error(
            StatusCode::BAD_GATEWAY,
            "the EA answered without a history",
        ))
    }
}

#[derive(Deserialize)]
struct Subscription {
    symbols: Vec<String>,
}

async fn subscribe(
    State(app): AppState,
    body: Result<Json<Subscription>, JsonRejection>,
) -> ApiResult {
    let Json(body) = body.map_err(|e| bad_request(e.body_text()))?;
    let symbols = clean_symbols(body.symbols).map_err(bad_request)?;
    app.subscribe(symbols.clone()).await?;
    Ok(Json(json!({"symbols": symbols})))
}

// Trade bodies have no defaults: a forgotten `sl` must not remove a stop loss.

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum OrderType {
    Market,
    Limit,
    Stop,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Open {
    key: String,
    s: String,
    side: Side,
    #[serde(rename = "type")]
    kind: OrderType,
    vol: f64,
    price: f64,
    sl: f64,
    tp: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModifyOrder {
    sl: f64,
    tp: f64,
    price: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModifyPosition {
    sl: f64,
    tp: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Close {
    key: String,
    vol: f64,
}

type Ticket = Result<Path<u64>, PathRejection>;
type Body<T> = Result<Json<T>, JsonRejection>;

async fn open(State(app): AppState, body: Body<Open>) -> ApiResult {
    let Json(b) = body.map_err(|e| bad_request(e.body_text()))?;
    check_key(&b.key)?;
    check_numbers(&[
        ("vol", b.vol),
        ("price", b.price),
        ("sl", b.sl),
        ("tp", b.tp),
    ])?;
    let symbol = clean_symbols(vec![b.s]).map_err(bad_request)?.remove(0);
    if b.vol == 0.0 {
        return Err(bad_request("vol must be above 0"));
    }
    if (b.kind == OrderType::Market) != (b.price == 0.0) {
        return Err(bad_request(
            "price must be 0 for market and above 0 for limit and stop",
        ));
    }
    let request = json!({"t": "open", "s": symbol, "side": b.side, "type": b.kind, "vol": b.vol,
        "price": b.price, "sl": b.sl, "tp": b.tp});
    Ok(Json(app.trade(Some(b.key), request).await?))
}

async fn modify_order(State(app): AppState, ticket: Ticket, body: Body<ModifyOrder>) -> ApiResult {
    let ticket = check_ticket(ticket)?;
    let Json(b) = body.map_err(|e| bad_request(e.body_text()))?;
    check_numbers(&[("sl", b.sl), ("tp", b.tp), ("price", b.price)])?;
    if b.price == 0.0 {
        return Err(bad_request("price must be above 0"));
    }
    let request =
        json!({"t": "modify", "ticket": ticket, "sl": b.sl, "tp": b.tp, "price": b.price});
    Ok(Json(app.trade(None, request).await?))
}

async fn cancel(State(app): AppState, ticket: Ticket) -> ApiResult {
    let request = json!({"t": "cancel", "ticket": check_ticket(ticket)?});
    Ok(Json(app.trade(None, request).await?))
}

async fn modify_position(
    State(app): AppState,
    ticket: Ticket,
    body: Body<ModifyPosition>,
) -> ApiResult {
    let ticket = check_ticket(ticket)?;
    let Json(b) = body.map_err(|e| bad_request(e.body_text()))?;
    check_numbers(&[("sl", b.sl), ("tp", b.tp)])?;
    let request = json!({"t": "modify", "ticket": ticket, "sl": b.sl, "tp": b.tp, "price": 0.0});
    Ok(Json(app.trade(None, request).await?))
}

async fn close_position(State(app): AppState, ticket: Ticket, body: Body<Close>) -> ApiResult {
    let ticket = check_ticket(ticket)?;
    let Json(b) = body.map_err(|e| bad_request(e.body_text()))?;
    check_key(&b.key)?;
    check_numbers(&[("vol", b.vol)])?;
    let request = json!({"t": "close", "ticket": ticket, "vol": b.vol});
    Ok(Json(app.trade(Some(b.key), request).await?))
}

fn check_ticket(ticket: Ticket) -> Result<u64, ApiError> {
    match ticket {
        Ok(Path(ticket)) if ticket > 0 => Ok(ticket),
        _ => Err(bad_request("the ticket must be a positive integer")),
    }
}

fn check_key(key: &str) -> Result<(), ApiError> {
    if (8..=64).contains(&key.chars().count()) {
        Ok(())
    } else {
        Err(bad_request("key must have 8 to 64 characters"))
    }
}

fn check_numbers(fields: &[(&str, f64)]) -> Result<(), ApiError> {
    for (name, value) in fields {
        if !value.is_finite() || value.is_sign_negative() {
            return Err(bad_request(format!(
                "{name} must be 0 or a positive number"
            )));
        }
    }
    Ok(())
}

async fn ws(State(app): AppState, upgrade: WebSocketUpgrade) -> Response {
    upgrade
        .max_message_size(WS_MAX_MESSAGE)
        .max_frame_size(WS_MAX_MESSAGE)
        .on_upgrade(|socket| stream(socket, app))
}

#[derive(Deserialize)]
struct WsAuth {
    token: String,
}

async fn stream(mut socket: WebSocket, app: Arc<App>) {
    let first = timeout(WS_AUTH_TIMEOUT, socket.recv()).await;
    let authorized = matches!(first, Ok(Some(Ok(Message::Text(text))))
        if serde_json::from_str::<WsAuth>(&text).is_ok_and(|auth| app.token_matches(&auth.token)));
    if !authorized {
        return close(socket, close_code::POLICY, "missing or wrong token").await;
    }

    let Some((snapshot, mut events)) = app.watch() else {
        return close(socket, close_code::AWAY, "shutting down").await;
    };
    let mut next = snapshot;
    loop {
        match timeout(WS_SEND_TIMEOUT, socket.send(Message::Text(next))).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => return,
            Err(_) => return info!("slow WebSocket client disconnected"),
        }
        next = loop {
            tokio::select! {
                event = events.recv() => match event {
                    Ok(event) => break event,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        info!("slow WebSocket client disconnected");
                        return close(socket, close_code::POLICY, "too slow").await;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        return close(socket, close_code::AWAY, "shutting down").await;
                    }
                },
                message = socket.recv() => match message {
                    Some(Ok(Message::Close(_)) | Err(_)) | None => return,
                    Some(Ok(_)) => {}
                },
            }
        };
    }
}

pub async fn close(mut socket: WebSocket, code: u16, reason: &'static str) {
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    let _ = timeout(WS_SEND_TIMEOUT, socket.send(Message::Close(Some(frame)))).await;
}
