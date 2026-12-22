//! Expert Advisors that run live, each on a chart of its own.
//!
//! The terminal never lets an EA trade that was started over MCP. Only Mt5Bridge can pass
//! its own permission on, and it does that on a demo account only. So `trade: false` goes
//! over MCP and `trade: true` through the bridge.

use std::{
    collections::{BTreeMap, HashSet},
    fs, io,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use axum::{
    Json,
    extract::{Path, State as Extract, rejection::JsonRejection},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::OwnedMutexGuard,
    task::JoinSet,
    time::{Instant, sleep, timeout},
};
use tracing::{info, warn};

use crate::{
    http::{ApiError, ApiResult, TIMEFRAMES, bad_request, error, unavailable},
    lab::{Created, Lab, conflict},
    mcp::{McpError, Tool},
    programs::{MQL5, now_ms, storage, write_atomic},
    state::RequestError,
    tester::{date, input_values, parse_date, same_value},
    xlsx::decode,
};

const MAX_ACTIVE: usize = 5;
const MAX_KEPT: usize = 20;
const MAX_LINES: usize = 200;
/// Lines of one question to the journal. It returns the oldest ones.
const MAX_JOURNAL: usize = 10_000;
/// The time for an EA to appear on its chart.
const ATTACH_TIMEOUT: Duration = Duration::from_secs(15);
/// A request to stop waits this long. The terminal needs 5 seconds for an EA that hangs.
const STOP_WAIT: Duration = Duration::from_secs(8);
/// All EAs are stopped when the account stays unknown for this long.
const MAX_UNKNOWN: Duration = Duration::from_secs(60);
/// A list without logs is better than one that comes late.
const LOG_WAIT: Duration = Duration::from_secs(3);
const BRIDGE: &str = r"Experts\Mt5Bridge.ex5";
/// Read by Mt5Bridge, which knows this name.
const TEMPLATE: &str = "Profiles/Templates/mt5d-expert.tpl";
/// Written by the terminal to show the permission of an EA.
const SAVED: &str = "mt5d-saved.tpl";

const RESTART: &str = "restart";
const ACCOUNT: &str = "account";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewExpert {
    program: String,
    symbol: String,
    tf: String,
    #[serde(default)]
    inputs: BTreeMap<String, Value>,
    #[serde(default)]
    trade: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Starting,
    Running,
    /// Asked to stop, but not confirmed by the terminal.
    Stopping,
    Stopped,
    Failed,
}

#[derive(Clone, Serialize, Deserialize)]
struct Expert {
    id: u64,
    state: State,
    /// Why it stopped or has to: `request`, `restart`, `account` or `ended`.
    reason: Option<String>,
    program: Value,
    symbol: String,
    tf: String,
    /// Every input of the program.
    inputs: BTreeMap<String, String>,
    /// The inputs that were set by the caller.
    changed: Vec<String>,
    trade: bool,
    started_ms: u64,
    ended_ms: Option<u64>,
    error: Option<String>,
    /// The path below `MQL5` as the terminal writes it.
    path: String,
    #[serde(skip)]
    chart: Option<String>,
    /// The log of an EA that has ended, once it is complete.
    #[serde(skip)]
    log: Option<Value>,
}

impl Expert {
    fn active(&self) -> bool {
        !matches!(self.state, State::Stopped | State::Failed)
    }

    fn end(&mut self, state: State, error: Option<String>) {
        self.state = state;
        self.ended_ms = Some(now_ms());
        self.error = error;
        self.chart = None;
    }
}

/// The EAs since the last restart and the latest ones before.
pub struct Experts {
    file: PathBuf,
    /// Oldest first.
    list: Vec<Expert>,
    /// The account they were started on. It stays in memory.
    account: Option<String>,
    closing: bool,
}

impl Experts {
    /// No EA starts again by itself: those that were active have stopped.
    pub fn load(file: PathBuf) -> io::Result<Experts> {
        let list = match fs::read(&file) {
            Ok(text) => serde_json::from_slice(&text)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e),
        };
        let mut experts = Experts {
            file,
            list,
            account: None,
            closing: false,
        };
        for expert in experts.list.iter_mut().filter(|e| e.active()) {
            expert.reason = Some(RESTART.into());
            expert.end(State::Stopped, None);
        }
        experts.save()?;
        Ok(experts)
    }

    fn save(&self) -> io::Result<()> {
        write_atomic(&self.file, &serde_json::to_vec(&self.list)?)
    }

    fn change<T>(&mut self, id: u64, change: impl FnOnce(&mut Expert) -> T) -> Option<T> {
        let result = change(self.list.iter_mut().find(|e| e.id == id)?);
        if let Err(e) = self.save() {
            warn!(id, "cannot store the state of an Expert Advisor: {e}");
        }
        Some(result)
    }

    fn active(&self) -> impl Iterator<Item = &Expert> {
        self.list.iter().filter(|e| e.active())
    }

    pub fn uses(&self, program: &str) -> bool {
        self.active().any(|e| e.program["id"] == program)
    }

    fn create(&mut self, expert: Expert) -> Result<(), ApiError> {
        if self.closing {
            return Err(unavailable("shutting down"));
        }
        if self.active().count() >= MAX_ACTIVE {
            let msg = format!("at most {MAX_ACTIVE} Expert Advisors can run at a time");
            return Err(conflict(&msg));
        }
        // The journal could not tell them apart.
        let same =
            |e: &Expert| e.path == expert.path && e.symbol == expert.symbol && e.tf == expert.tf;
        if self.active().any(same) {
            return Err(conflict("it runs already on this symbol and tf"));
        }
        self.list.push(expert);
        while self.list.len() > MAX_KEPT
            && let Some(old) = self.list.iter().position(|e| !e.active())
        {
            self.list.remove(old);
        }
        self.save().map_err(storage)
    }
}

/// An open chart: its id, and the path of its EA.
type Chart = (String, Option<Value>);

impl Lab {
    async fn open_charts(&self) -> Result<Vec<Chart>, McpError> {
        let open = self.mcp.call(Tool::ListCharts, json!({})).await?;
        let open = open["charts"]
            .as_array()
            .ok_or_else(|| McpError::Down("a list of charts without charts".into()))?;
        let chart = |chart: &Value| {
            let expert = chart.get("expert").filter(|e| !e.is_null()).cloned();
            Some((chart["chart_id"].as_str()?.to_string(), expert))
        };
        Ok(open.iter().filter_map(chart).collect())
    }

    /// The account that the terminal uses, and whether it is a demo account.
    async fn account(&self) -> Result<(String, bool), McpError> {
        let info = self.mcp.call(Tool::AccountInfo, json!({})).await?;
        let account = &info["account"];
        let key = format!("{} {}", account["login"], account["server"]);
        Ok((key, account["type"] == "demo"))
    }

    /// EAs run on a demo account only. Both sides have to say that it is one.
    async fn check_account(&self, trade: bool) -> Result<String, ApiError> {
        let no_demo = || error(StatusCode::FORBIDDEN, "not a demo account");
        if trade {
            self.app.may_trade()?;
        }
        let (_, demo) = self
            .app
            .demo()
            .ok_or_else(|| unavailable("bridge is down"))?;
        let (account, also) = self.account().await?;
        if !demo || !also {
            return Err(no_demo());
        }
        Ok(account)
    }

    /// Starts the EA of `id` and records how that went.
    async fn run_expert(self: Arc<Lab>, id: u64, changing: OwnedMutexGuard<()>) {
        let result = self.attach(id).await;
        drop(changing);
        let started = result.is_ok();
        let error = result.err();
        let chart = self.experts().change(id, |e| {
            let asked = e.reason.is_some();
            if started && !asked {
                e.state = State::Running;
                return None;
            }
            e.error = error.clone();
            match e.chart.clone() {
                None if asked => e.end(State::Stopped, None),
                None => e.end(State::Failed, error.clone()),
                // Never leave it half started.
                chart => {
                    e.state = State::Stopping;
                    return chart;
                }
            }
            None
        });
        if let Some(chart) = chart.flatten() {
            self.close_expert(id, chart).await;
        }
        match error {
            None => info!(id, "Expert Advisor started"),
            Some(e) => warn!(id, "Expert Advisor not started: {e}"),
        }
    }

    async fn attach(&self, id: u64) -> Result<(), String> {
        let Some(expert) = self.experts().change(id, |e| e.clone()) else {
            return Err("it is gone".into());
        };
        // Selects the symbol in Market Watch, which the chart needs.
        let bars = json!({"t": "bars", "s": expert.symbol, "tf": expert.tf, "count": 1});
        let _ = self.app.request(bars).await;

        let _charts = self.chart_lock.lock().await;
        let text = |e: McpError| e.to_string();
        let before = self.open_charts().await.map_err(text)?;
        let before: HashSet<String> = before.into_iter().map(|(chart, _)| chart).collect();
        let args = json!({"symbol": expert.symbol, "period": expert.tf});
        let chart = match self.mcp.call(Tool::OpenChart, args).await {
            Ok(answer) => answer["chart_id"].as_str().unwrap_or_default().to_string(),
            Err(e) => {
                self.close_new_charts(&before).await;
                return Err(e.to_string());
            }
        };
        // Never a chart that was there before, above all not the one of Mt5Bridge.
        let number: u64 = chart.parse().map_err(|_| "the terminal opened no chart")?;
        if before.contains(&chart) {
            return Err("the terminal opened no new chart".into());
        }
        let asked = self.experts().change(id, |e| {
            e.chart = Some(chart.clone());
            e.reason.is_some()
        });
        if asked != Some(false) {
            return Err("it was stopped while it started".into());
        }
        let charts = self.open_charts().await.map_err(text)?;
        if !charts.iter().any(|(c, e)| *c == chart && e.is_none()) {
            return Err("the new chart is not empty".into());
        }

        if expert.trade {
            self.check_account(true)
                .await
                .map_err(|e| e.1["error"].to_string())?;
            let file = self.mql5.join(TEMPLATE);
            fs::write(&file, template(&expert)).map_err(|e| e.to_string())?;
            let request = json!({"t": "expert", "chart": number});
            let started = Instant::now();
            let result = loop {
                match self.app.request(request.clone()).await {
                    // Not ready: the EA did nothing, so it is safe to ask again.
                    Err(RequestError::Ea { code: 3, .. }) if started.elapsed() < ATTACH_TIMEOUT => {
                        sleep(Duration::from_millis(100)).await;
                    }
                    result => break result,
                }
            };
            let result = match result {
                Ok(_) => self.until_attached(&expert, &chart).await,
                Err(RequestError::Ea { msg, .. }) => Err(format!("Mt5Bridge refused: {msg}")),
                Err(e) => Err(format!("Mt5Bridge did not answer: {e:?}")),
            };
            let _ = fs::remove_file(&file);
            result?;
        } else {
            let inputs: Vec<String> = expert
                .inputs
                .iter()
                .map(|(name, value)| format!("{name}={value}"))
                .collect();
            let args = json!({"chart_id": chart, "expert_path": format!("{MQL5}\\{}", expert.path),
                "expert_parameters": inputs.join(",")});
            match self.mcp.call(Tool::AddExpert, args).await {
                // The answer may be lost although it runs: the chart tells. Never again.
                Ok(_) | Err(McpError::Down(_)) => self.until_attached(&expert, &chart).await?,
                Err(e) => return Err(e.to_string()),
            }
        }
        match self.may_trade(&chart).await? {
            Some(trade) if trade != expert.trade => {
                Err("the terminal set another permission to trade".into())
            }
            _ => Ok(()),
        }
    }

    /// Closes the charts of an `OpenChart` without an answer.
    async fn close_new_charts(&self, before: &HashSet<String>) {
        for (chart, expert) in self.open_charts().await.into_iter().flatten() {
            if expert.is_none() && !before.contains(&chart) {
                let _ = self.close_chart(&chart).await;
            }
        }
    }

    async fn until_attached(&self, expert: &Expert, chart: &str) -> Result<(), String> {
        let started = Instant::now();
        loop {
            let charts = self.open_charts().await;
            let open = charts.iter().flatten().find(|(id, _)| id == chart);
            match open {
                Some((_, Some(found))) if found["path"] != expert.path.as_str() => {
                    return Err("another program is on its chart".into());
                }
                Some((_, Some(found))) => return same_inputs(&found["inputs"], &expert.inputs),
                None if charts.is_ok() => return Err("its chart was closed".into()),
                _ if started.elapsed() > ATTACH_TIMEOUT => {
                    return Err("it did not start, or ended at once".into());
                }
                _ => sleep(Duration::from_millis(100)).await,
            }
        }
    }

    /// The permission that the terminal gave the EA on a chart, `None` when it has ended.
    async fn may_trade(&self, chart: &str) -> Result<Option<bool>, String> {
        let args = json!({"chart_id": chart, "template_filename": SAVED, "overwrite": true});
        let saved = self.mcp.call(Tool::SaveTemplate, args).await;
        saved.map_err(|e| e.to_string())?;
        let file = self.mql5.join("Profiles/Templates").join(SAVED);
        let text = fs::read(&file).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&file);
        let text = decode(&text).ok_or("a damaged template")?;
        let Some((_, expert)) = text.split_once("<expert>") else {
            return Ok(None);
        };
        let mode = expert
            .lines()
            .find_map(|l| l.trim().strip_prefix("expertmode="));
        let mode: u32 = mode.and_then(|m| m.parse().ok()).ok_or("no expertmode")?;
        Ok(Some(mode & 1 == 1))
    }

    async fn close_chart(&self, chart: &str) -> Result<(), McpError> {
        let args = json!({"chart_id": chart});
        self.mcp.call(Tool::CloseChart, args).await.map(drop)
    }

    /// Closes the chart of an EA, which ends the EA, and waits until it is gone. The terminal
    /// answers before that. Otherwise the EA stays `stopping`, and `watch_experts` goes on.
    async fn close_expert(&self, id: u64, chart: String) {
        let started = Instant::now();
        let mut closed = self.close_chart(&chart).await;
        let gone = loop {
            match self.open_charts().await {
                Ok(charts) if !charts.iter().any(|(open, _)| *open == chart) => break true,
                Ok(_) => {}
                Err(e) => closed = Err(e),
            }
            if started.elapsed() > STOP_WAIT {
                break false;
            }
            sleep(Duration::from_millis(100)).await;
        };
        self.experts().change(id, |e| {
            if gone && e.active() {
                let failed = e.reason.is_none();
                let state = if failed {
                    State::Failed
                } else {
                    State::Stopped
                };
                e.end(state, e.error.clone().filter(|_| failed));
                info!(id, reason = e.reason, "Expert Advisor stopped");
            } else if let Err(error) = &closed
                && e.active()
            {
                e.error = Some(format!("not stopped yet: {error}"));
            }
        });
    }

    /// Asks one or all active EAs to stop, all at the same time. Those that are starting
    /// end by themselves, as their chart closes or they see the request.
    async fn stop_experts(self: &Arc<Lab>, only: Option<u64>, reason: &str) {
        let mut stopping = JoinSet::new();
        {
            let mut experts = self.experts();
            let active = experts.active().map(|e| e.id);
            let ids: Vec<u64> = active.filter(|id| only.is_none_or(|o| o == *id)).collect();
            for id in ids {
                let chart = experts.change(id, |e| {
                    e.reason.get_or_insert(reason.into());
                    if e.state == State::Running {
                        e.state = State::Stopping;
                    }
                    e.chart.clone()
                });
                if let Some(chart) = chart.flatten() {
                    let lab = self.clone();
                    stopping.spawn(async move { lab.close_expert(id, chart).await });
                }
            }
        }
        stopping.join_all().await;
    }

    /// Stops all EAs, so that the terminal does not save them with its charts.
    pub async fn close_experts(self: &Arc<Lab>) {
        self.experts().closing = true;
        self.stop_experts(None, RESTART).await;
    }

    /// Looks after the running EAs: ends the ones that `mt5d` does not know, notices the ones
    /// that ended by themselves, and stops all of them when the account changes.
    pub async fn watch_experts(self: Arc<Lab>) {
        let mut checked = None;
        let mut unknown = None;
        let mut cleaned = false;
        loop {
            let _ = timeout(self.watch, self.app.connected.notified()).await;
            if self.experts().active().next().is_some() {
                if let Some(wrong) = self.account_changed(&mut checked, &mut unknown).await {
                    warn!("stopping all Expert Advisors: {wrong}");
                    self.stop_experts(None, ACCOUNT).await;
                }
            } else {
                unknown = None;
                // The terminal goes on when only the daemon was started again.
                if cleaned {
                    continue;
                }
            }
            cleaned = self.look_after_charts().await.is_ok();
        }
    }

    /// Why the EAs must not go on.
    async fn account_changed(
        &self,
        checked: &mut Option<u64>,
        unknown: &mut Option<Instant>,
    ) -> Option<&'static str> {
        let bridge = self.app.demo();
        match bridge {
            Some((_, false)) => return Some("not a demo account"),
            Some((conn, true)) if *checked == Some(conn) => {
                *unknown = None;
                return None;
            }
            _ => {}
        }
        match self.account().await {
            Ok((_, false)) => Some("not a demo account"),
            Ok((account, true)) if self.experts().account.as_ref() != Some(&account) => {
                Some("the account changed")
            }
            Ok(_) => {
                *checked = bridge.map(|(conn, _)| conn);
                *unknown = None;
                None
            }
            Err(_) => {
                let since = unknown.get_or_insert_with(Instant::now);
                (since.elapsed() > MAX_UNKNOWN).then_some("the account is unknown")
            }
        }
    }

    async fn look_after_charts(self: &Arc<Lab>) -> Result<(), McpError> {
        // Before the list, so that it is not older than what it is compared with.
        let experts: Vec<Expert> = self.experts().active().cloned().collect();
        let charts = self.open_charts().await?;
        for expert in experts {
            let (id, Some(chart)) = (expert.id, expert.chart) else {
                continue;
            };
            let open = charts.iter().find(|(open, _)| *open == chart);
            let runs = open.is_some_and(|(_, e)| {
                e.as_ref()
                    .is_some_and(|e| e["path"] == expert.path.as_str())
            });
            match expert.state {
                State::Running if !runs => {
                    self.experts().change(id, |e| {
                        e.reason.get_or_insert("ended".into());
                        e.state = State::Stopping;
                    });
                    self.close_expert(id, chart).await;
                }
                State::Stopping => self.close_expert(id, chart).await,
                _ => {}
            }
        }
        for (chart, expert) in charts {
            let Some(expert) = expert.filter(|e| e["path"] != BRIDGE) else {
                continue;
            };
            let known = self
                .experts()
                .active()
                .any(|e| e.chart.as_ref() == Some(&chart));
            if !known {
                warn!(
                    "closing the chart of {}, which nobody started",
                    expert["path"]
                );
                self.close_chart(&chart).await?;
            }
        }
        Ok(())
    }

    /// The latest lines of an EA in the journal, oldest first.
    async fn log(&self, expert: &Expert) -> Result<Value, McpError> {
        let stem = expert.path.rsplit('\\').next().unwrap_or_default();
        let stem = stem.trim_end_matches(".ex5");
        let source = format!("{stem} ({},{})", expert.symbol, expert.tf);
        let from = expert.started_ms / 1000;
        // The last lines come with a delay.
        let to = expert.ended_ms.map_or(now_ms(), |ms| ms + 2000) / 1000 + 1;
        let mut lines = Vec::new();
        for seconds in [u64::MAX, 3600, 600, 60, 10] {
            let args = json!({"datetime_from": time(from.max(to.saturating_sub(seconds))),
                "datetime_to": time(to), "mql5_program_name": source, "limit": MAX_JOURNAL});
            let answer = self.mcp.call(Tool::ExpertJournal, args).await?;
            let records = answer["records"].as_array().into_iter().flatten();
            lines = records
                .filter(|r| r["source"] == source.as_str())
                .map(|r| json!({"ms": milliseconds(&r["time"]), "text": r["message"]}))
                .filter(|line| line["ms"].as_u64() >= Some(expert.started_ms))
                .collect();
            if answer["truncated"] != true {
                break;
            }
        }
        Ok(lines
            .split_off(lines.len().saturating_sub(MAX_LINES))
            .into())
    }
}

/// A chart template with the EA of `expert`, allowed to trade.
fn template(expert: &Expert) -> Vec<u8> {
    let name = expert.path.rsplit('\\').next().unwrap_or_default();
    let mut lines = vec![
        "<chart>".to_string(),
        "<expert>".into(),
        format!("name={}", name.trim_end_matches(".ex5")),
        format!("path={}", expert.path),
        "expertmode=1".into(),
        "<inputs>".into(),
    ];
    lines.extend(expert.inputs.iter().map(|(n, v)| format!("{n}={v}")));
    lines.extend(["</inputs>", "</expert>", "</chart>", ""].map(String::from));
    let text = format!("\u{feff}{}", lines.join("\r\n"));
    text.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

/// The terminal ignores names and values that it does not understand.
fn same_inputs(found: &Value, expected: &BTreeMap<String, String>) -> Result<(), String> {
    for (name, value) in expected {
        let mut inputs = found.as_array().into_iter().flatten();
        let input = inputs.find_map(|input| input[name].as_str());
        if !input.is_some_and(|found| same_value(found, value)) {
            return Err(format!(
                "the input {name} has another value in the terminal"
            ));
        }
    }
    Ok(())
}

/// Seconds since 1970 as the terminal wants them.
fn time(seconds: u64) -> String {
    let (day, second) = (seconds / 86_400, seconds % 86_400);
    let (hour, minute) = (second / 3600, second / 60 % 60);
    let date = date(day as i64);
    format!("{date}T{hour:02}:{minute:02}:{:02}", second % 60)
}

/// "2026.12.17 14:29:49.141" in milliseconds since 1970.
fn milliseconds(text: &Value) -> Option<i64> {
    let (date, time) = text.as_str()?.split_once(' ')?;
    let mut parts = time.split([':', '.']).map(|part| part.parse::<i64>().ok());
    let mut next = || parts.next().flatten();
    let seconds = next()? * 3600 + next()? * 60 + next()?;
    Some((parse_date(date, '.')? * 86_400 + seconds) * 1000 + next()?)
}

type LabState = Extract<Arc<Lab>>;

pub async fn start(
    Extract(lab): LabState,
    body: Result<Json<NewExpert>, JsonRejection>,
) -> Created {
    let Json(new) = body.map_err(|e| bad_request(e.body_text()))?;
    if !TIMEFRAMES.contains(&new.tf.as_str()) {
        return Err(bad_request("unknown tf"));
    }
    let changing = lab.try_change()?;
    let program = lab.programs.get(&new.program)?;
    lab.ready().await?;
    lab.check_symbol(&new.symbol).await?;
    let inputs = lab.programs.inputs(&lab.mcp, &program).await?;
    let inputs = input_values(&inputs, &new.inputs).map_err(bad_request)?;
    let account = lab.check_account(new.trade).await?;

    let id = now_ms();
    let expert = Expert {
        id,
        state: State::Starting,
        reason: None,
        program: program.json(),
        symbol: new.symbol,
        tf: new.tf,
        inputs,
        changed: new.inputs.into_keys().collect(),
        trade: new.trade,
        started_ms: id,
        ended_ms: None,
        error: None,
        path: program.windows_path(),
        chart: None,
        log: None,
    };
    {
        let mut experts = lab.experts();
        if experts.active().next().is_none() {
            experts.account = Some(account);
        } else if experts.account != Some(account) {
            return Err(conflict("the account changed"));
        }
        experts.create(expert)?;
    }
    // A task of its own, so that nothing is left half done when the client leaves.
    tokio::spawn(lab.run_expert(id, changing));
    Ok((StatusCode::CREATED, Json(json!({"id": id}))))
}

pub async fn list(Extract(lab): LabState) -> Json<Value> {
    let experts = lab.experts().list.clone();
    let mut logs = JoinSet::new();
    for expert in experts.iter().filter(|e| e.log.is_none()).cloned() {
        let lab = lab.clone();
        logs.spawn(async move {
            let log = timeout(LOG_WAIT, lab.log(&expert)).await;
            let Ok(Ok(log)) = log else {
                return (expert.id, Value::Null);
            };
            // Complete some time after the end, and then it is not asked for again.
            if expert.ended_ms.is_some_and(|ms| ms + 15_000 < now_ms()) {
                let mut experts = lab.experts();
                let expert = experts.list.iter_mut().find(|e| e.id == expert.id);
                if let Some(expert) = expert {
                    expert.log = Some(log.clone());
                }
            }
            (expert.id, log)
        });
    }
    let logs: BTreeMap<u64, Value> = logs.join_all().await.into_iter().collect();
    let json = |expert: &Expert| {
        let mut answer = json!(expert);
        answer.as_object_mut().unwrap().remove("path");
        let log = expert.log.as_ref().or(logs.get(&expert.id));
        answer["log"] = log.cloned().unwrap_or_default();
        answer
    };
    Json(experts.iter().rev().map(json).collect())
}

/// Goes on when the client leaves or the time is over.
async fn request_stop(lab: &Arc<Lab>, only: Option<u64>) {
    let lab = lab.clone();
    let stopping = tokio::spawn(async move { lab.stop_experts(only, "request").await });
    let _ = timeout(STOP_WAIT, stopping).await;
}

/// The states after a request to stop.
fn states(lab: &Lab, ids: &[u64]) -> Value {
    let experts = lab.experts();
    let list = experts.list.iter().filter(|e| ids.contains(&e.id));
    list.map(|e| json!({"id": e.id, "state": e.state, "error": e.error}))
        .collect()
}

pub async fn stop(Extract(lab): LabState, Path(id): Path<String>) -> ApiResult {
    let found = {
        let experts = lab.experts();
        let expert = experts.list.iter().find(|e| id == e.id.to_string());
        expert.map(|e| (e.id, e.active()))
    };
    let (id, active) =
        found.ok_or_else(|| error(StatusCode::NOT_FOUND, "unknown Expert Advisor"))?;
    if !active {
        return Err(conflict("this Expert Advisor is not running"));
    }
    request_stop(&lab, Some(id)).await;
    Ok(Json(states(&lab, &[id])[0].clone()))
}

pub async fn stop_all(Extract(lab): LabState) -> Json<Value> {
    let ids: Vec<u64> = lab.experts().active().map(|e| e.id).collect();
    request_stop(&lab, None).await;
    Json(states(&lab, &ids))
}
