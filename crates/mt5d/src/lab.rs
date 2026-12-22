//! The routes for programs, backtests and live Expert Advisors, on top of the MCP server of the terminal.

use std::{
    env, io,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        DefaultBodyLimit, Path, Query, State,
        rejection::{BytesRejection, JsonRejection, QueryRejection},
    },
    http::StatusCode,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::{
    sync::{Mutex as AsyncMutex, watch},
    time::timeout,
};

use crate::{
    experts::{self, Experts},
    http::{ApiError, ApiResult, TIMEFRAMES, bad_request, error, unavailable},
    mcp::{Mcp, McpError, Tool},
    programs::{MAX_UPLOAD, Programs, clean_name, storage},
    state::App,
    tester::{End, NewBacktest, Runner, Store},
};

const MAX_JOBS: usize = 100;
/// The time to stop a test and the Expert Advisors before the daemon exits.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);

pub struct Config {
    pub data: PathBuf,
    pub mql5: PathBuf,
    pub mcp_addr: String,
    pub mcp_key_file: PathBuf,
    pub metaeditor: Vec<String>,
    /// The pause between two questions for the progress of a test.
    pub poll: Duration,
    /// The pause between two looks at the live Expert Advisors.
    pub watch: Duration,
}

impl Config {
    pub fn from_env() -> Config {
        let path = |name, default: &str| PathBuf::from(env::var(name).unwrap_or(default.into()));
        let data = path("MT5D_DATA_DIR", "/data");
        let wine = path("WINEPREFIX", "/data/wine");
        Config {
            mql5: wine.join("drive_c/Program Files/MetaTrader 5/MQL5"),
            mcp_addr: env::var("MT5D_MCP_ADDR").unwrap_or("127.0.0.1:22346".into()),
            mcp_key_file: data.join("mcp-api-key"),
            metaeditor: vec!["wine".into(), "MetaEditor64.exe".into()],
            poll: Duration::from_secs(2),
            watch: Duration::from_secs(5),
            data,
        }
    }
}

/// The only running test.
struct Running {
    program: String,
    job: u64,
    stop: watch::Sender<Option<&'static str>>,
    /// Closes when the test has ended and is stored.
    ended: watch::Receiver<()>,
}

struct Tests {
    running: Option<Running>,
    left: Option<String>,
    closing: bool,
}

pub struct Lab {
    pub app: Arc<App>,
    pub mcp: Mcp,
    pub mql5: PathBuf,
    pub poll: Duration,
    pub watch: Duration,
    pub programs: Programs,
    jobs: Mutex<Store>,
    tests: Mutex<Tests>,
    /// Held while a program or the running test changes.
    changing: Arc<AsyncMutex<()>>,
    experts: Mutex<Experts>,
    /// Held while the charts of one task are not told apart from those of another.
    pub chart_lock: AsyncMutex<()>,
}

impl Lab {
    pub fn new(app: Arc<App>, config: Config) -> io::Result<Lab> {
        let (jobs, left) = Store::load(config.data.join("backtests"), MAX_JOBS)?;
        Ok(Lab {
            app,
            mcp: Mcp::new(config.mcp_addr, config.mcp_key_file),
            programs: Programs::load(config.mql5.clone(), &config.data, config.metaeditor)?,
            mql5: config.mql5,
            poll: config.poll,
            watch: config.watch,
            jobs: Mutex::new(jobs),
            tests: Mutex::new(Tests {
                running: None,
                left,
                closing: false,
            }),
            changing: Arc::default(),
            experts: Mutex::new(Experts::load(config.data.join("experts.json"))?),
            chart_lock: AsyncMutex::default(),
        })
    }

    pub fn jobs(&self) -> MutexGuard<'_, Store> {
        self.jobs.lock().unwrap()
    }

    fn tests(&self) -> MutexGuard<'_, Tests> {
        self.tests.lock().unwrap()
    }

    pub fn experts(&self) -> MutexGuard<'_, Experts> {
        self.experts.lock().unwrap()
    }

    /// Nothing here works while the MCP server is allowed to trade.
    pub async fn ready(&self) -> Result<(), ApiError> {
        let info = self.mcp.call(Tool::TerminalInfo, json!({})).await;
        let info = info.map_err(|e| unavailable(&e.to_string()))?;
        if info["terminal"]["mcp_trade_allowed"] != false {
            return Err(unavailable(
                "programs are off: the MCP server of the terminal may trade",
            ));
        }
        Ok(())
    }

    /// The terminal takes another symbol, or none, when it does not know this one.
    pub async fn check_symbol(&self, symbol: &str) -> Result<(), ApiError> {
        let symbols = self.app.request(json!({"t": "symbols"})).await?;
        let mut symbols = symbols.as_array().into_iter().flatten();
        if !symbols.any(|known| known["s"] == symbol) {
            return Err(bad_request("unknown symbol"));
        }
        Ok(())
    }

    fn uses(&self, program: &str) -> bool {
        let tests = self.tests();
        tests.running.as_ref().is_some_and(|r| r.program == program) || self.experts().uses(program)
    }

    pub fn try_change(&self) -> Result<tokio::sync::OwnedMutexGuard<()>, ApiError> {
        let busy = |_| conflict("another program or test is being prepared, try again");
        self.changing.clone().try_lock_owned().map_err(busy)
    }

    /// Stops the live Expert Advisors and a running test, so that the terminal can close.
    pub async fn shutdown(self: &Arc<Lab>) {
        let experts = timeout(SHUTDOWN_TIMEOUT, self.close_experts());
        let _ = tokio::join!(experts, self.stop_test());
    }

    async fn stop_test(&self) {
        let ended = {
            let mut tests = self.tests();
            tests.closing = true;
            tests.running.as_ref().map(|running| {
                running
                    .stop
                    .send_replace(Some("mt5d was shut down during the test"));
                running.ended.clone()
            })
        };
        if let Some(mut ended) = ended {
            // An error means that the sender is gone: the test has ended.
            let _ = timeout(SHUTDOWN_TIMEOUT, ended.changed()).await;
        }
    }
}

impl From<McpError> for ApiError {
    fn from(e: McpError) -> ApiError {
        let status = match e {
            McpError::Down(_) => StatusCode::SERVICE_UNAVAILABLE,
            McpError::Tool(_) => StatusCode::BAD_GATEWAY,
        };
        error(status, e)
    }
}

pub fn conflict(msg: &str) -> ApiError {
    error(StatusCode::CONFLICT, msg)
}

fn no_backtest() -> ApiError {
    error(StatusCode::NOT_FOUND, "unknown backtest")
}

type LabState = State<Arc<Lab>>;
pub type Created = Result<(StatusCode, Json<Value>), ApiError>;

pub fn routes<S>(lab: Arc<Lab>) -> Router<S> {
    Router::new()
        .route("/api/programs", get(programs).post(upload))
        .route_layer(DefaultBodyLimit::max(MAX_UPLOAD))
        .route("/api/programs/{id}", axum::routing::delete(delete_program))
        .route("/api/programs/{id}/inputs", get(inputs))
        .route("/api/backtests", get(backtests).post(start))
        .route("/api/backtests/{id}", get(backtest).delete(delete_backtest))
        .route("/api/backtests/{id}/stop", post(stop))
        .route("/api/experts", get(experts::list).post(experts::start))
        .route("/api/experts/stop-all", post(experts::stop_all))
        .route("/api/experts/{id}/stop", post(experts::stop))
        .with_state(lab)
}

async fn programs(State(lab): LabState) -> ApiResult {
    lab.ready().await?;
    let programs = lab.programs.list();
    Ok(Json(programs.iter().map(|p| p.json()).collect()))
}

#[derive(Deserialize)]
struct UploadQuery {
    name: String,
}

async fn upload(
    State(lab): LabState,
    query: Result<Query<UploadQuery>, QueryRejection>,
    body: Result<Bytes, BytesRejection>,
) -> Created {
    let Query(query) = query.map_err(|e| bad_request(e.body_text()))?;
    let (name, kind) = clean_name(&query.name).map_err(bad_request)?;
    let body = body.map_err(|e| match e.status() {
        StatusCode::PAYLOAD_TOO_LARGE => error(e.status(), "the file is larger than 5 MB"),
        status => error(status, e.body_text()),
    })?;
    if body.is_empty() {
        return Err(bad_request("the file is empty"));
    }
    lab.ready().await?;
    let changing = lab.try_change()?;
    if lab
        .programs
        .same_name(&name)
        .is_some_and(|id| lab.uses(&id))
    {
        return Err(conflict(
            "a running test or Expert Advisor uses the program with this name",
        ));
    }
    // A task of its own, so that a slot is never left half done when the client leaves.
    let upload = tokio::spawn(async move {
        let _changing = changing;
        lab.programs.upload(&lab.mcp, name, kind, &body).await
    });
    let (program, messages) = upload.await.map_err(storage)??;
    let mut answer = program.json();
    answer["messages"] = json!(messages);
    Ok((StatusCode::CREATED, Json(answer)))
}

async fn delete_program(State(lab): LabState, Path(id): Path<String>) -> ApiResult {
    let _changing = lab.try_change()?;
    if lab.uses(&id) {
        return Err(conflict(
            "a running test or Expert Advisor uses this program",
        ));
    }
    lab.programs.delete(&id)?;
    Ok(Json(json!({})))
}

async fn inputs(State(lab): LabState, Path(id): Path<String>) -> ApiResult {
    let program = lab.programs.get(&id)?;
    lab.ready().await?;
    Ok(Json(json!(lab.programs.inputs(&lab.mcp, &program).await?)))
}

async fn backtests(State(lab): LabState) -> Json<Value> {
    Json(lab.jobs().list().into())
}

async fn start(State(lab): LabState, body: Result<Json<NewBacktest>, JsonRejection>) -> Created {
    let Json(new) = body.map_err(|e| bad_request(e.body_text()))?;
    let busy = || conflict("a test is running, only one can run at a time");
    if lab.tests().running.is_some() {
        return Err(busy());
    }
    let _changing = lab.try_change()?;
    let program = lab.programs.get(&new.program)?;
    lab.ready().await?;
    lab.check_symbol(&new.symbol).await?;
    let currency = lab.app.status()["hello"]["currency"]
        .as_str()
        .map(String::from);
    let currency = currency.ok_or_else(|| unavailable("bridge is down"))?;
    let inputs = lab.programs.inputs(&lab.mcp, &program).await?;
    let request = new
        .check(&program, &inputs, currency, &TIMEFRAMES)
        .map_err(bad_request)?;

    // Checked again: a test can start or the daemon can close in the meantime.
    let mut tests = lab.tests();
    if tests.closing {
        return Err(unavailable("shutting down"));
    }
    if tests.running.is_some() {
        return Err(busy());
    }
    let job = lab.jobs().create(request).map_err(storage)?;
    let id = job.id;
    let (stop, stopped) = watch::channel(None);
    let (ending, ended) = watch::channel(());
    let runner = Runner {
        lab: lab.clone(),
        program: program.clone(),
        job,
        left: tests.left.take(),
        stop: stopped,
    };
    tests.running = Some(Running {
        program: program.id,
        job: id,
        stop,
        ended,
    });
    drop(tests);
    let lab = lab.clone();
    tokio::spawn(async move {
        // A task of its own, so that a panic does not block all later tests.
        let result = tokio::spawn(runner.run()).await;
        let result = result.unwrap_or_else(|_| Err(End::Failed("mt5d has a bug".into())));
        lab.jobs().finish(id, result);
        lab.tests().running = None;
        drop(ending);
    });
    Ok((StatusCode::CREATED, Json(json!({"id": id}))))
}

async fn backtest(State(lab): LabState, Path(id): Path<String>) -> ApiResult {
    let id = id.parse().map_err(|_| no_backtest())?;
    let detail = lab.jobs().detail(id).map_err(storage)?;
    detail.map(Json).ok_or_else(no_backtest)
}

/// Asks the running test to stop. It has ended once its state says so.
async fn stop(State(lab): LabState, Path(id): Path<String>) -> ApiResult {
    let id = id.parse().map_err(|_| no_backtest())?;
    lab.jobs().get(id).ok_or_else(no_backtest)?;
    let tests = lab.tests();
    let Some(running) = tests.running.as_ref().filter(|r| r.job == id) else {
        return Err(conflict("this test is not running"));
    };
    running.stop.send_replace(Some("stopped by request"));
    Ok(Json(json!({})))
}

async fn delete_backtest(State(lab): LabState, Path(id): Path<String>) -> ApiResult {
    let id = id.parse().map_err(|_| no_backtest())?;
    if lab.tests().running.as_ref().is_some_and(|r| r.job == id) {
        return Err(conflict("this test is running, stop it first"));
    }
    let mut jobs = lab.jobs();
    jobs.get(id).ok_or_else(no_backtest)?;
    jobs.delete(id).map_err(storage)?;
    Ok(Json(json!({})))
}
