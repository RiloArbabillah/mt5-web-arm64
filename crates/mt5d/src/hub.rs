//! `mt5d hub`: web users, their MT5 accounts, and a proxy to the `mt5d` of each running account.
//!
//! Every account runs its own terminal and child `mt5d`, started and stopped through
//! `$MT5D_ACCOUNT_CMD ID SLOT`. The hub never writes an MT5 password anywhere but the start
//! file that the runner deletes.

use std::{
    collections::{BTreeSet, HashMap},
    env,
    error::Error,
    fs,
    io::{self, Write},
    net::{IpAddr, Ipv6Addr, SocketAddr},
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use argon2::{Argon2, PasswordHasher, PasswordVerifier};
use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{
        ConnectInfo, Path, Request, State, WebSocketUpgrade,
        connect_info::IntoMakeServiceWithConnectInfo,
        rejection::JsonRejection,
        ws::{CloseFrame, Message, WebSocket, close_code},
    },
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{
            AUTHORIZATION, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, HOST, TRANSFER_ENCODING,
        },
    },
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{any, delete, get, post, put},
};
use futures_util::{SinkExt, StreamExt};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::{
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    signal::unix::{SignalKind, signal},
    sync::{oneshot, watch},
    time::{Instant, sleep, timeout},
};
use tokio_tungstenite::{connect_async, tungstenite::Message as ChildMessage};
use tracing::{info, warn};

use crate::{
    http::{
        self, ApiError, ApiResult, WS_AUTH_TIMEOUT, WS_MAX_MESSAGE, WS_SEND_TIMEOUT, bad_request,
        error,
    },
    programs::{storage, write_atomic},
};

/// A failed web login answers after this, so that guessing is slow.
const LOGIN_DELAY: Duration = Duration::from_secs(1);
/// So many failed logins are allowed to one address in `LOGIN_WINDOW`.
const MAX_FAILED: u32 = 10;
const LOGIN_WINDOW: Duration = Duration::from_secs(600);
/// The time a runner has to stop before it is killed.
const STOP_TIMEOUT: Duration = Duration::from_secs(30);
const ADMIN: &str = "admin";

pub struct Config {
    /// The password of the super admin.
    pub token: String,
    pub data: PathBuf,
    /// Where the start files go.
    pub shm: PathBuf,
    pub account_cmd: String,
    pub max_per_user: usize,
    pub max_total: usize,
    pub trading: bool,
    /// The child `mt5d` of slot N listens on this port + N.
    pub child_port: u16,
}

impl Config {
    fn from_env() -> Result<Config, String> {
        let token = env::var("MT5D_TOKEN").unwrap_or_default();
        if token.chars().count() < 16 {
            return Err("MT5D_TOKEN must be set to at least 16 characters".into());
        }
        let count = |name, default| match env::var(name) {
            Err(_) => Ok(default),
            Ok(value) => value
                .parse()
                .ok()
                .filter(|n| *n >= 1)
                .ok_or(format!("{name} must be a positive integer")),
        };
        let path = |name, default: &str| PathBuf::from(env::var(name).unwrap_or(default.into()));
        Ok(Config {
            token,
            data: path("MT5D_DATA_DIR", "/data"),
            shm: path("MT5D_SHM_DIR", "/dev/shm"),
            account_cmd: env::var("MT5D_ACCOUNT_CMD").unwrap_or("mt5-account".into()),
            max_per_user: count("MT5D_MAX_ACCOUNTS_PER_USER", 1)?,
            max_total: count("MT5D_MAX_ACCOUNTS", 3)?,
            trading: env::var("MT5_TRADING").is_ok_and(|v| v == "1"),
            child_port: match env::var("MT5D_CHILD_PORT") {
                Err(_) => 8080,
                Ok(value) => value
                    .parse()
                    .map_err(|_| "MT5D_CHILD_PORT must be a port number")?,
            },
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct User {
    name: String,
    /// argon2id, in PHC format.
    hash: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct Stored {
    id: String,
    user: String,
    login: u64,
    server: String,
}

enum Run {
    Stopped,
    Failed(String),
    Running {
        slot: usize,
        /// What the child `mt5d` takes as `MT5D_TOKEN`.
        token: String,
        stop: Option<oneshot::Sender<()>>,
        /// Closes once the runner has ended and its slot is free.
        done: watch::Receiver<()>,
    },
}

struct Account {
    stored: Stored,
    run: Run,
}

struct Inner {
    users: Vec<User>,
    accounts: Vec<Account>,
    /// Session -> user name.
    sessions: HashMap<String, String>,
    /// The slots of the runners that have not ended yet.
    slots: Vec<usize>,
}

pub struct Hub {
    config: Config,
    inner: Mutex<Inner>,
    /// The broker names that an account has connected to, from any user. Locked after `inner`.
    brokers: Mutex<BTreeSet<String>>,
    /// Failed logins and those on their way, by address, since the first one.
    attempts: Mutex<HashMap<IpAddr, (u32, Instant)>>,
}

#[derive(Clone)]
struct Session {
    name: String,
}

impl Session {
    fn admin(&self) -> Result<(), ApiError> {
        if self.name == ADMIN {
            Ok(())
        } else {
            Err(error(StatusCode::FORBIDDEN, "only the admin may do this"))
        }
    }
}

pub async fn serve() -> Result<(), Box<dyn Error>> {
    let config = Config::from_env()?;
    let addr = env::var("MT5D_HTTP_ADDR").unwrap_or("0.0.0.0:8080".into());
    let mut sigterm = signal(SignalKind::terminate())?;
    let mut sigint = signal(SignalKind::interrupt())?;

    let hub = Arc::new(Hub::load(config)?);
    let listener = TcpListener::bind(&addr).await?;
    info!("hub on {addr}");
    let (stop, stopped) = oneshot::channel::<()>();
    let server = axum::serve(listener, service(hub.clone()))
        .with_graceful_shutdown(async { drop(stopped.await) });
    let server = tokio::spawn(async move { server.await });

    tokio::select! {
        _ = sigterm.recv() => {}
        _ = sigint.recv() => {}
    }
    info!("shutting down");
    hub.shutdown().await;
    let _ = stop.send(());
    match timeout(crate::SHUTDOWN_TIMEOUT, server).await {
        Ok(result) => result??,
        Err(_) => warn!("open HTTP connections did not finish in time"),
    }
    Ok(())
}

pub fn service(hub: Arc<Hub>) -> IntoMakeServiceWithConnectInfo<Router, SocketAddr> {
    router(hub).into_make_service_with_connect_info()
}

fn router(hub: Arc<Hub>) -> Router {
    Router::new()
        .route("/api/me", get(me))
        .route("/api/brokers", get(brokers))
        .route("/api/accounts", get(accounts).post(add_account))
        .route("/api/accounts/{id}", delete(delete_account))
        .route("/api/accounts/{id}/start", post(start_account))
        .route("/api/accounts/{id}/stop", post(stop_account))
        .route("/api/a/{id}/{*rest}", any(proxy))
        .route("/api/admin/users", get(users).post(add_user))
        .route("/api/admin/users/{name}", delete(delete_user))
        .route("/api/admin/users/{name}/password", put(set_password))
        .route_layer(middleware::from_fn_with_state(hub.clone(), require_session))
        // Logging out checks the session itself.
        .route("/api/session", post(login).delete(logout))
        // Authenticates with its first message instead of a header.
        .route("/api/a/{id}/ws", get(ws))
        .route("/", get(http::index))
        .route("/assets/{file}", get(http::asset))
        .with_state(hub)
}

impl Hub {
    pub fn load(config: Config) -> io::Result<Hub> {
        fs::create_dir_all(&config.data)?;
        let users = load(&config.data.join("users.json"))?;
        let accounts = load::<Stored>(&config.data.join("accounts.json"))?;
        let accounts = accounts
            .into_iter()
            .map(|stored| Account {
                stored,
                run: Run::Stopped,
            })
            .collect();
        let brokers = load::<String>(&config.data.join("brokers.json"))?;
        Ok(Hub {
            config,
            brokers: Mutex::new(brokers.into_iter().collect()),
            attempts: Mutex::default(),
            inner: Mutex::new(Inner {
                users,
                accounts,
                sessions: HashMap::new(),
                slots: Vec::new(),
            }),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Stops every runner, all at once, and waits for them.
    pub async fn shutdown(&self) {
        let done = {
            let mut inner = self.lock();
            inner.accounts.iter_mut().filter_map(stop).collect()
        };
        wait(done).await;
    }

    fn user_of(&self, session: &str) -> Option<String> {
        self.lock().sessions.get(session).cloned()
    }

    fn save_users(&self, inner: &Inner) -> Result<(), ApiError> {
        let text = serde_json::to_vec_pretty(&inner.users).map_err(storage)?;
        write_atomic(&self.config.data.join("users.json"), &text).map_err(storage)
    }

    fn save_accounts(&self, inner: &Inner) -> Result<(), ApiError> {
        let stored: Vec<_> = inner.accounts.iter().map(|a| &a.stored).collect();
        let text = serde_json::to_vec_pretty(&stored).map_err(storage)?;
        write_atomic(&self.config.data.join("accounts.json"), &text).map_err(storage)
    }

    fn dir(&self, id: &str) -> PathBuf {
        self.config.data.join("accounts").join(id)
    }

    fn start_file(&self, id: &str) -> PathBuf {
        self.config.shm.join(format!("mt5-account-{id}.ini"))
    }

    /// The state and the error, as the API shows them.
    fn state(&self, account: &Account) -> (&'static str, Option<String>) {
        match &account.run {
            Run::Stopped => ("stopped", None),
            Run::Failed(reason) => ("failed", Some(reason.clone())),
            Run::Running { .. } => {
                let state = fs::read_to_string(self.dir(&account.stored.id).join("state"));
                let state = state.unwrap_or_default();
                match state.trim().strip_prefix("failed ") {
                    Some(reason) => ("failed", Some(reason.into())),
                    None if state.trim() == "connected" => {
                        self.learn(&account.stored.server);
                        ("connected", None)
                    }
                    None => ("starting", None),
                }
            }
        }
    }

    /// Remembers the name of a broker that an account has connected to.
    fn learn(&self, name: &str) {
        let mut brokers = self.brokers.lock().unwrap_or_else(|e| e.into_inner());
        if brokers.contains(name) {
            return;
        }
        let mut next = brokers.clone();
        next.insert(name.into());
        let saved = serde_json::to_vec_pretty(&next)
            .map_err(io::Error::other)
            .and_then(|text| write_atomic(&self.config.data.join("brokers.json"), &text));
        match saved {
            Ok(()) => *brokers = next,
            Err(e) => warn!("brokers.json: {e}"),
        }
    }

    /// The port and the token of the child of a connected account of this user.
    fn connected(&self, user: &str, id: &str) -> Result<(u16, String), ApiError> {
        let inner = self.lock();
        let account = &inner.accounts[owned(&inner, user, id)?];
        match &account.run {
            Run::Running { slot, token, .. } if self.state(account).0 == "connected" => {
                let slot = u16::try_from(*slot).expect("slots are small");
                Ok((self.config.child_port + slot, token.clone()))
            }
            _ => Err(error(StatusCode::CONFLICT, "not-connected")),
        }
    }

    /// Writes the start file and starts the runner of an account in a free slot.
    fn launch(
        self: &Arc<Self>,
        inner: &mut Inner,
        index: usize,
        password: &str,
    ) -> Result<(), ApiError> {
        let slot = (1..=self.config.max_total)
            .find(|slot| !inner.slots.contains(slot))
            .ok_or_else(|| error(StatusCode::SERVICE_UNAVAILABLE, "limit-total"))?;
        let account = &mut inner.accounts[index];
        let id = account.stored.id.clone();
        let token = random_hex(32);
        let child = match self.spawn(&account.stored, slot, password, &token) {
            Ok(child) => child,
            Err(e) => {
                let _ = fs::remove_file(self.start_file(&id));
                warn!(account = %id, "the runner did not start: {e}");
                account.run = Run::Failed("error".into());
                return Err(error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "the account runner did not start",
                ));
            }
        };
        let (stop, stopped) = oneshot::channel();
        let (ended, done) = watch::channel(());
        account.run = Run::Running {
            slot,
            token,
            stop: Some(stop),
            done,
        };
        inner.slots.push(slot);
        info!(account = %id, slot, "runner started");
        tokio::spawn(self.clone().supervise(id, slot, child, stopped, ended));
        Ok(())
    }

    fn spawn(
        &self,
        account: &Stored,
        slot: usize,
        password: &str,
        token: &str,
    ) -> io::Result<Child> {
        let Stored {
            id, login, server, ..
        } = account;
        let dir = self.dir(id);
        fs::create_dir_all(&dir)?;
        // The state of an earlier run.
        match fs::remove_file(dir.join("state")) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let start_file = self.start_file(id);
        let _ = fs::remove_file(&start_file);
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&start_file)?;
        write!(
            file,
            "[Common]\nLogin={login}\nPassword={password}\nServer={server}\n"
        )?;
        Command::new(&self.config.account_cmd)
            .arg(id)
            .arg(slot.to_string())
            // The runner needs no way into the hub.
            .env_remove("MT5D_TOKEN")
            .env("MT5D_CHILD_TOKEN", token)
            .env("MT5D_DATA_DIR", &self.config.data)
            .env("MT5D_SHM_DIR", &self.config.shm)
            .kill_on_drop(true)
            .spawn()
    }

    /// Waits for the runner to end, or stops it, then records how it ended.
    async fn supervise(
        self: Arc<Self>,
        id: String,
        slot: usize,
        mut child: Child,
        stopped: oneshot::Receiver<()>,
        // Dropped last, so that waiters see the new state.
        _ended: watch::Sender<()>,
    ) {
        let exit = tokio::select! {
            status = child.wait() => status.ok(),
            // A dropped sender stops the runner too.
            _ = stopped => {
                terminate(&mut child, &id).await;
                None
            }
        };
        // In case the runner died before it deleted it.
        let _ = fs::remove_file(self.start_file(&id));
        let state = fs::read_to_string(self.dir(&id).join("state")).unwrap_or_default();
        let run = match (exit, state.trim().strip_prefix("failed ")) {
            (None, _) => Run::Stopped,
            (Some(_), Some(reason)) => Run::Failed(reason.into()),
            (Some(status), None) if status.success() => Run::Stopped,
            (Some(_), None) => Run::Failed("error".into()),
        };
        match &run {
            Run::Failed(reason) => warn!(account = %id, "runner ended: failed {reason}"),
            _ => info!(account = %id, "runner ended"),
        }
        let mut inner = self.lock();
        inner.slots.retain(|s| *s != slot);
        if let Some(account) = inner.accounts.iter_mut().find(|a| a.stored.id == id) {
            account.run = run;
        }
    }
}

/// Asks the runner to stop; it has `STOP_TIMEOUT`, then it is killed.
async fn terminate(child: &mut Child, id: &str) {
    if let Some(pid) = child.id().and_then(|pid| libc::pid_t::try_from(pid).ok()) {
        // SAFETY: sends a signal to our own child, which has not been reaped yet.
        unsafe { libc::kill(pid, libc::SIGTERM) };
    }
    if timeout(STOP_TIMEOUT, child.wait()).await.is_err() {
        warn!(account = %id, "the runner did not stop in time, killing it");
        let _ = child.kill().await;
    }
}

/// Tells a running account to stop. Returns what closes once it has.
fn stop(account: &mut Account) -> Option<watch::Receiver<()>> {
    match &mut account.run {
        Run::Running { stop, done, .. } => {
            if let Some(stop) = stop.take() {
                let _ = stop.send(());
            }
            Some(done.clone())
        }
        _ => None,
    }
}

async fn wait(done: Vec<watch::Receiver<()>>) {
    for mut done in done {
        // Fails once the sender is gone, which is the only thing it waits for.
        let _ = done.changed().await;
    }
}

fn load<T: DeserializeOwned>(path: &std::path::Path) -> io::Result<Vec<T>> {
    match fs::read(path) {
        Ok(text) => serde_json::from_slice(&text).map_err(io::Error::other),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0; bytes];
    getrandom::fill(&mut buf).expect("the system has random numbers");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// The index of an account of this user.
fn owned(inner: &Inner, user: &str, id: &str) -> Result<usize, ApiError> {
    inner
        .accounts
        .iter()
        .position(|a| a.stored.id == id && a.stored.user == user)
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "no such account"))
}

type HubState = State<Arc<Hub>>;
type JsonBody<T> = Result<Json<T>, JsonRejection>;

fn bearer(request: &Request) -> Option<&str> {
    let value = request.headers().get(AUTHORIZATION)?.to_str().ok()?;
    value.strip_prefix("Bearer ")
}

async fn require_session(State(hub): HubState, mut request: Request, next: Next) -> Response {
    match bearer(&request).and_then(|session| hub.user_of(session)) {
        Some(name) => {
            request.extensions_mut().insert(Session { name });
            next.run(request).await
        }
        None => error(StatusCode::UNAUTHORIZED, "missing or wrong session").into_response(),
    }
}

#[derive(Deserialize)]
struct Password {
    password: String,
}

/// Who is logging in. A proxy has a private address and adds the one of the visitor as the
/// last. What a visitor sends directly is not believed.
pub fn visitor(peer: IpAddr, headers: &HeaderMap) -> IpAddr {
    let peer = peer.to_canonical();
    let proxy = match peer {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_private(),
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local(),
    };
    let last = headers.get_all("x-forwarded-for").iter().next_back();
    let forwarded = last
        .and_then(|value| value.to_str().ok()?.rsplit(',').next()?.trim().parse().ok())
        .filter(|_| proxy);
    match forwarded.unwrap_or(peer).to_canonical() {
        // One visitor has a whole /64.
        IpAddr::V6(ip) => Ipv6Addr::from_bits((ip.to_bits() >> 64) << 64).into(),
        ip => ip,
    }
}

impl Hub {
    /// Counts a login before its password is checked, so that many at once do not get past.
    fn count_login(&self, visitor: IpAddr) -> Result<(), ApiError> {
        let mut attempts = self.attempts.lock().unwrap();
        attempts.retain(|_, (_, since)| since.elapsed() < LOGIN_WINDOW);
        let (count, since) = attempts.entry(visitor).or_insert((0, Instant::now()));
        if *count >= MAX_FAILED {
            let left = LOGIN_WINDOW.saturating_sub(since.elapsed()).as_secs() + 1;
            let body = json!({"error": "too many failed logins", "retry_s": left});
            return Err(ApiError(StatusCode::TOO_MANY_REQUESTS, body));
        }
        *count += 1;
        Ok(())
    }

    /// Takes back only this one: a user could otherwise go on guessing the admin password.
    fn login_worked(&self, visitor: IpAddr) {
        if let Some((count, _)) = self.attempts.lock().unwrap().get_mut(&visitor) {
            *count = count.saturating_sub(1);
        }
    }
}

async fn login(
    State(hub): HubState,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: JsonBody<Password>,
) -> ApiResult {
    let Json(Password { password }) = body.map_err(|e| bad_request(e.body_text()))?;
    let visitor = visitor(peer.ip(), &headers);
    hub.count_login(visitor)?;
    let name = if password
        .as_bytes()
        .ct_eq(hub.config.token.as_bytes())
        .into()
    {
        Some(ADMIN.to_string())
    } else {
        let users = hub.lock().users.clone();
        tokio::task::spawn_blocking(move || {
            let argon2 = Argon2::default();
            let user = users.into_iter().find(|user| {
                argon2
                    .verify_password(password.as_bytes(), user.hash.as_str())
                    .is_ok()
            });
            user.map(|user| user.name)
        })
        .await
        .map_err(storage)?
    };
    let Some(name) = name else {
        info!(%visitor, "failed web login");
        sleep(LOGIN_DELAY).await;
        return Err(error(StatusCode::UNAUTHORIZED, "wrong password"));
    };
    hub.login_worked(visitor);
    let session = random_hex(32);
    hub.lock().sessions.insert(session.clone(), name.clone());
    info!(user = %name, "logged in");
    let admin = name == ADMIN;
    Ok(Json(
        json!({"session": session, "user": {"name": name, "admin": admin}}),
    ))
}

async fn logout(State(hub): HubState, request: Request) -> ApiResult {
    let session = bearer(&request).unwrap_or_default();
    match hub.lock().sessions.remove(session) {
        Some(name) => {
            info!(user = %name, "logged out");
            Ok(Json(json!({})))
        }
        None => Err(error(StatusCode::UNAUTHORIZED, "missing or wrong session")),
    }
}

async fn me(State(hub): HubState, Extension(session): Extension<Session>) -> Json<Value> {
    Json(json!({
        "name": session.name,
        "admin": session.name == ADMIN,
        "max_accounts": hub.config.max_per_user,
        "trading": hub.config.trading,
    }))
}

async fn accounts(State(hub): HubState, Extension(session): Extension<Session>) -> Json<Value> {
    let inner = hub.lock();
    let list: Vec<_> = inner
        .accounts
        .iter()
        .filter(|a| a.stored.user == session.name)
        .map(|a| {
            let (state, error) = hub.state(a);
            let Stored {
                id, login, server, ..
            } = &a.stored;
            json!({"id": id, "login": login, "server": server, "state": state, "error": error})
        })
        .collect();
    Json(json!(list))
}

async fn brokers(State(hub): HubState) -> Json<Value> {
    let brokers = hub.brokers.lock().unwrap_or_else(|e| e.into_inner());
    Json(json!(*brokers))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewAccount {
    login: u64,
    password: String,
    server: String,
}

/// The values go into an ini file, one per line.
fn check_line(name: &str, value: &str) -> Result<(), ApiError> {
    if (1..=128).contains(&value.chars().count()) && !value.chars().any(char::is_control) {
        Ok(())
    } else {
        Err(bad_request(format!(
            "{name} must have 1 to 128 characters and no line breaks"
        )))
    }
}

async fn add_account(
    State(hub): HubState,
    Extension(session): Extension<Session>,
    body: JsonBody<NewAccount>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let Json(b) = body.map_err(|e| bad_request(e.body_text()))?;
    let server = b.server.trim().to_string();
    if b.login == 0 {
        return Err(bad_request("login must be a positive number"));
    }
    check_line("password", &b.password)?;
    check_line("server", &server)?;

    let mut inner = hub.lock();
    let mine = inner
        .accounts
        .iter()
        .filter(|a| a.stored.user == session.name);
    if mine
        .clone()
        .any(|a| a.stored.login == b.login && a.stored.server == server)
    {
        return Err(error(StatusCode::CONFLICT, "exists"));
    }
    if mine.count() >= hub.config.max_per_user {
        return Err(error(StatusCode::CONFLICT, "limit-user"));
    }
    if inner.slots.len() >= hub.config.max_total {
        return Err(error(StatusCode::SERVICE_UNAVAILABLE, "limit-total"));
    }
    let id = random_hex(6);
    inner.accounts.push(Account {
        stored: Stored {
            id: id.clone(),
            user: session.name.clone(),
            login: b.login,
            server,
        },
        run: Run::Stopped,
    });
    if let Err(e) = hub.save_accounts(&inner) {
        inner.accounts.pop();
        return Err(e);
    }
    info!(user = %session.name, account = %id, "account added");
    let index = inner.accounts.len() - 1;
    hub.launch(&mut inner, index, &b.password)?;
    Ok((StatusCode::ACCEPTED, Json(json!({"id": id}))))
}

async fn start_account(
    State(hub): HubState,
    Extension(session): Extension<Session>,
    Path(id): Path<String>,
    body: JsonBody<Password>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut inner = hub.lock();
    let index = owned(&inner, &session.name, &id)?;
    let Json(Password { password }) = body.map_err(|e| bad_request(e.body_text()))?;
    check_line("password", &password)?;
    if matches!(inner.accounts[index].run, Run::Running { .. }) {
        return Err(error(StatusCode::CONFLICT, "running"));
    }
    info!(user = %session.name, account = %id, "account starting");
    hub.launch(&mut inner, index, &password)?;
    Ok((StatusCode::ACCEPTED, Json(json!({}))))
}

async fn stop_account(
    State(hub): HubState,
    Extension(session): Extension<Session>,
    Path(id): Path<String>,
) -> ApiResult {
    let done = {
        let mut inner = hub.lock();
        let index = owned(&inner, &session.name, &id)?;
        stop(&mut inner.accounts[index])
    };
    info!(user = %session.name, account = %id, "account stopping");
    wait(done.into_iter().collect()).await;
    Ok(Json(json!({})))
}

async fn delete_account(
    State(hub): HubState,
    Extension(session): Extension<Session>,
    Path(id): Path<String>,
) -> ApiResult {
    let done = {
        let mut inner = hub.lock();
        let index = owned(&inner, &session.name, &id)?;
        let mut account = inner.accounts.remove(index);
        hub.save_accounts(&inner)?;
        stop(&mut account)
    };
    info!(user = %session.name, account = %id, "account deleted");
    wait(done.into_iter().collect()).await;
    remove_dirs(&hub, &[id]);
    Ok(Json(json!({})))
}

fn remove_dirs(hub: &Hub, ids: &[String]) {
    for id in ids {
        match fs::remove_dir_all(hub.dir(id)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => {
                warn!(account = %id, "its directory was not removed: {e}");
            }
            _ => {}
        }
    }
}

async fn proxy(
    State(hub): HubState,
    Extension(session): Extension<Session>,
    Path((id, _)): Path<(String, String)>,
    request: Request,
) -> Result<Response, ApiError> {
    let (port, token) = hub.connected(&session.name, &id)?;
    let (parts, body) = request.into_parts();
    // The raw path: the extracted one is decoded.
    let prefix = format!("/api/a/{id}/");
    let rest = parts.uri.path().strip_prefix(&prefix).unwrap_or_default();
    let uri = match parts.uri.query() {
        Some(query) => format!("/api/{rest}?{query}"),
        None => format!("/api/{rest}"),
    };
    let addr = format!("127.0.0.1:{port}");
    let mut auth = HeaderValue::try_from(format!("Bearer {token}")).map_err(storage)?;
    auth.set_sensitive(true);
    let mut forward = Request::builder()
        .method(parts.method)
        .uri(uri)
        .header(HOST, &addr)
        .header(AUTHORIZATION, auth);
    for name in [CONTENT_TYPE, CONTENT_LENGTH] {
        if let Some(value) = parts.headers.get(&name) {
            forward = forward.header(name, value);
        }
    }
    let forward = forward.body(body).map_err(bad_request)?;

    let gateway = |e: hyper::Error| error(StatusCode::BAD_GATEWAY, e);
    let stream = TcpStream::connect(&addr)
        .await
        .map_err(|e| error(StatusCode::BAD_GATEWAY, e))?;
    let (mut sender, conn) = http1::handshake(TokioIo::new(stream))
        .await
        .map_err(gateway)?;
    // Ends when `sender` and the response body are dropped.
    tokio::spawn(conn);
    let response = sender.send_request(forward).await.map_err(gateway)?;
    let (mut parts, body) = response.into_parts();
    parts.headers.remove(CONNECTION);
    parts.headers.remove(TRANSFER_ENCODING);
    Ok(Response::from_parts(parts, Body::new(body)))
}

async fn ws(State(hub): HubState, Path(id): Path<String>, upgrade: WebSocketUpgrade) -> Response {
    upgrade
        .max_message_size(WS_MAX_MESSAGE)
        .max_frame_size(WS_MAX_MESSAGE)
        .on_upgrade(move |socket| pipe(socket, hub, id))
}

#[derive(Deserialize)]
struct WsAuth {
    session: String,
}

/// Authenticates the client, then passes messages both ways between it and the child.
async fn pipe(mut socket: WebSocket, hub: Arc<Hub>, id: String) {
    let first = timeout(WS_AUTH_TIMEOUT, socket.recv()).await;
    let user = match first {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<WsAuth>(&text)
            .ok()
            .and_then(|auth| hub.user_of(&auth.session)),
        _ => None,
    };
    let Some(user) = user else {
        return http::close(socket, close_code::POLICY, "missing or wrong session").await;
    };
    let Ok((port, token)) = hub.connected(&user, &id) else {
        return http::close(socket, close_code::POLICY, "not-connected").await;
    };
    let Ok((mut child, _)) = connect_async(format!("ws://127.0.0.1:{port}/api/ws")).await else {
        return http::close(socket, close_code::AWAY, "not-connected").await;
    };
    let auth = json!({"token": token}).to_string();
    if child.send(ChildMessage::text(auth)).await.is_err() {
        return http::close(socket, close_code::AWAY, "not-connected").await;
    }
    loop {
        tokio::select! {
            message = socket.recv() => {
                let message = match message {
                    Some(Ok(Message::Text(text))) => ChildMessage::text(text.as_str()),
                    Some(Ok(Message::Binary(data))) => ChildMessage::binary(data),
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => {
                        let _ = child.close(None).await;
                        return;
                    }
                };
                if child.send(message).await.is_err() {
                    return http::close(socket, close_code::AWAY, "the account stopped").await;
                }
            }
            message = child.next() => {
                let message = match message {
                    Some(Ok(ChildMessage::Text(text))) => Message::Text(text.as_str().into()),
                    Some(Ok(ChildMessage::Binary(data))) => Message::Binary(data),
                    Some(Ok(ChildMessage::Close(frame))) => Message::Close(frame.map(|f| {
                        CloseFrame { code: f.code.into(), reason: f.reason.as_str().into() }
                    })),
                    Some(Ok(_)) => continue,
                    Some(Err(_)) | None => {
                        return http::close(socket, close_code::AWAY, "the account stopped").await;
                    }
                };
                let close = matches!(message, Message::Close(_));
                let sent = timeout(WS_SEND_TIMEOUT, socket.send(message)).await;
                if close || !matches!(sent, Ok(Ok(()))) {
                    return;
                }
            }
        }
    }
}

#[derive(Deserialize)]
struct NewUser {
    name: String,
    password: String,
}

/// Hashes a new password after checking it. The password alone selects the user, so it must
/// differ from the admin's and from those of all `others`.
async fn new_hash(hub: &Hub, others: Vec<User>, password: String) -> Result<String, ApiError> {
    if password.chars().count() < 8 {
        return Err(bad_request("the password must have at least 8 characters"));
    }
    if bool::from(password.as_bytes().ct_eq(hub.config.token.as_bytes())) {
        return Err(bad_request("choose another password"));
    }
    tokio::task::spawn_blocking(move || {
        let argon2 = Argon2::default();
        let taken = others.iter().any(|user| {
            argon2
                .verify_password(password.as_bytes(), user.hash.as_str())
                .is_ok()
        });
        if taken {
            return Err(bad_request("choose another password"));
        }
        let hash = argon2.hash_password(password.as_bytes()).map_err(storage)?;
        Ok(hash.to_string())
    })
    .await
    .map_err(storage)?
}

async fn users(State(hub): HubState, Extension(session): Extension<Session>) -> ApiResult {
    session.admin()?;
    let inner = hub.lock();
    let list: Vec<_> = inner
        .users
        .iter()
        .map(|user| {
            let count = inner.accounts.iter().filter(|a| a.stored.user == user.name);
            json!({"name": user.name, "accounts": count.count()})
        })
        .collect();
    Ok(Json(json!(list)))
}

async fn add_user(
    State(hub): HubState,
    Extension(session): Extension<Session>,
    body: JsonBody<NewUser>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    session.admin()?;
    let Json(NewUser { name, password }) = body.map_err(|e| bad_request(e.body_text()))?;
    let valid = name
        .chars()
        .all(|c| matches!(c, 'a'..='z' | '0'..='9' | '_' | '-'));
    if !(1..=32).contains(&name.len()) || !valid || name == ADMIN {
        return Err(bad_request(
            "the name must have 1 to 32 characters a-z, 0-9, _ or -, and not be admin",
        ));
    }
    let others = hub.lock().users.clone();
    let hash = new_hash(&hub, others, password).await?;
    let mut inner = hub.lock();
    if inner.users.iter().any(|user| user.name == name) {
        return Err(error(StatusCode::CONFLICT, "exists"));
    }
    inner.users.push(User {
        name: name.clone(),
        hash,
    });
    if let Err(e) = hub.save_users(&inner) {
        inner.users.pop();
        return Err(e);
    }
    info!(user = %name, "user added");
    Ok((StatusCode::CREATED, Json(json!({"name": name}))))
}

async fn set_password(
    State(hub): HubState,
    Extension(session): Extension<Session>,
    Path(name): Path<String>,
    body: JsonBody<Password>,
) -> ApiResult {
    session.admin()?;
    let Json(Password { password }) = body.map_err(|e| bad_request(e.body_text()))?;
    let no_user = || error(StatusCode::NOT_FOUND, "no such user");
    let users = hub.lock().users.clone();
    if !users.iter().any(|user| user.name == name) {
        return Err(no_user());
    }
    let others = users.into_iter().filter(|user| user.name != name).collect();
    let hash = new_hash(&hub, others, password).await?;
    let mut inner = hub.lock();
    let user = inner.users.iter_mut().find(|user| user.name == name);
    user.ok_or_else(no_user)?.hash = hash;
    // Locks out whoever learned the old password.
    inner.sessions.retain(|_, user| *user != name);
    hub.save_users(&inner)?;
    info!(user = %name, "password changed");
    Ok(Json(json!({})))
}

async fn delete_user(
    State(hub): HubState,
    Extension(session): Extension<Session>,
    Path(name): Path<String>,
) -> ApiResult {
    session.admin()?;
    let (ids, done) = {
        let mut inner = hub.lock();
        let index = inner.users.iter().position(|user| user.name == name);
        let index = index.ok_or_else(|| error(StatusCode::NOT_FOUND, "no such user"))?;
        inner.users.remove(index);
        let (mut theirs, rest) = std::mem::take(&mut inner.accounts)
            .into_iter()
            .partition::<Vec<_>, _>(|a| a.stored.user == name);
        inner.accounts = rest;
        inner.sessions.retain(|_, user| *user != name);
        let done = theirs.iter_mut().filter_map(stop).collect();
        let ids: Vec<_> = theirs.into_iter().map(|a| a.stored.id).collect();
        hub.save_users(&inner)?;
        hub.save_accounts(&inner)?;
        (ids, done)
    };
    info!(user = %name, "user deleted");
    wait(done).await;
    remove_dirs(&hub, &ids);
    Ok(Json(json!({})))
}
