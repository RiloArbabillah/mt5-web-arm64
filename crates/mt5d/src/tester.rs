//! Backtests in the Strategy Tester. The terminal reports success and the numbers of an
//! earlier test when this one could not run, so a result only counts when the
//! configuration, the journal and the report all belong to this test.

use std::{
    collections::{BTreeMap, HashSet},
    fs, io,
    path::PathBuf,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::{
    sync::watch,
    time::{Instant, sleep},
};
use tracing::{info, warn};

use crate::{
    mcp::{McpError, Tool},
    programs::{Input, MQL5, Program, now_ms},
    xlsx,
};

/// A running test is stopped after this time.
const MAX_TEST: Duration = Duration::from_secs(30 * 60);
/// A terminal that does not answer for this long has lost the test.
const MAX_SILENCE: Duration = Duration::from_secs(60);
const MAX_JOURNAL: u32 = 1000;
const MAX_REPORT: u64 = 32 * 1024 * 1024;
const MAX_DEPOSIT: f64 = 1e9;
const MAX_LEVERAGE: u32 = 3000;
/// Made by the entrypoint. Its `OnInit` fails at once.
const EMPTY: &str = r"Experts\User\Mt5Slot.ex5";
/// The names in the API and in the terminal.
const MODELS: [(&str, &str); 4] = [
    ("open_prices", "open prices"),
    ("m1_ohlc", "m1 ohlc"),
    ("every_tick", "every tick"),
    ("real_ticks", "real ticks"),
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewBacktest {
    pub program: String,
    pub symbol: String,
    tf: String,
    model: String,
    from: String,
    to: String,
    deposit: f64,
    leverage: u32,
    #[serde(default)]
    inputs: BTreeMap<String, Value>,
}

/// A checked request. `inputs` holds every input of the program.
#[derive(Clone, Serialize, Deserialize)]
pub struct Request {
    program: Value,
    symbol: String,
    tf: String,
    model: String,
    from: String,
    to: String,
    deposit: f64,
    currency: String,
    leverage: u32,
    inputs: BTreeMap<String, String>,
    /// The inputs that were set by the caller.
    changed: Vec<String>,
}

impl NewBacktest {
    pub fn check(
        self,
        program: &Program,
        inputs: &[Input],
        currency: String,
        timeframes: &[&str],
    ) -> Result<Request, String> {
        if !timeframes.contains(&self.tf.as_str()) {
            return Err("unknown tf".into());
        }
        if !MODELS.iter().any(|(name, _)| *name == self.model) {
            let names: Vec<&str> = MODELS.iter().map(|(name, _)| *name).collect();
            return Err(format!("model must be one of {}", names.join(", ")));
        }
        for (name, date) in [("from", &self.from), ("to", &self.to)] {
            if parse_date(date, '-').is_none_or(|days| days < 0) {
                return Err(format!("{name} must be a date like 2026-11-01"));
            }
        }
        // The order of the texts is the order of the dates.
        if self.from >= self.to {
            return Err("from must be before to".into());
        }
        // The terminal would silently test until today.
        if self.to > date(today()) {
            return Err("to must not be in the future".into());
        }
        let cents = self.deposit * 100.0;
        if !(1.0..=MAX_DEPOSIT).contains(&self.deposit) || (cents - cents.round()).abs() > 1e-3 {
            return Err(format!(
                "deposit must be 1 to {MAX_DEPOSIT} with at most 2 decimals"
            ));
        }
        if !(1..=MAX_LEVERAGE).contains(&self.leverage) {
            return Err(format!("leverage must be 1 to {MAX_LEVERAGE}"));
        }
        let values = input_values(inputs, &self.inputs)?;
        Ok(Request {
            program: program.json(),
            symbol: self.symbol,
            tf: self.tf,
            model: self.model,
            from: self.from,
            to: self.to,
            deposit: self.deposit,
            currency,
            leverage: self.leverage,
            changed: self.inputs.into_keys().collect(),
            inputs: values,
        })
    }
}

/// Every input of a program, with the checked values of the caller.
pub fn input_values(
    inputs: &[Input],
    given: &BTreeMap<String, Value>,
) -> Result<BTreeMap<String, String>, String> {
    let mut values: BTreeMap<String, String> = inputs
        .iter()
        .map(|input| (input.name.clone(), input.default.clone()))
        .collect();
    for (name, value) in given {
        let Some(input) = inputs.iter().find(|input| input.name == *name) else {
            return Err(format!("the program has no input {name}"));
        };
        let value = input_value(input, value).map_err(|e| format!("input {name} {e}"))?;
        values.insert(name.clone(), value);
    }
    Ok(values)
}

/// The value as the terminal writes it. The terminal itself takes bad values silently.
fn input_value(input: &Input, value: &Value) -> Result<String, String> {
    let text = match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        Value::Bool(value) => value.to_string(),
        _ => return Err("must be a text, a number or a bool".into()),
    };
    let integer = |min: i128, max: i128| match text.parse::<i128>() {
        Ok(number) if (min..=max).contains(&number) => Ok(number.to_string()),
        _ => Err(format!("must be a whole number from {min} to {max}")),
    };
    match input.kind.as_str() {
        "bool" => match text.as_str() {
            "true" | "1" => Ok("true".into()),
            "false" | "0" => Ok("false".into()),
            _ => Err("must be true or false".into()),
        },
        "char" => integer(i8::MIN.into(), i8::MAX.into()),
        "uchar" => integer(0, u8::MAX.into()),
        "short" => integer(i16::MIN.into(), i16::MAX.into()),
        "ushort" => integer(0, u16::MAX.into()),
        "int" => integer(i32::MIN.into(), i32::MAX.into()),
        "uint" | "color" => integer(0, u32::MAX.into()),
        "long" => integer(i64::MIN.into(), i64::MAX.into()),
        "ulong" => integer(0, u64::MAX.into()),
        // Seconds since 1970, up to the year 3000.
        "datetime" => integer(0, 32_535_215_999),
        "double" | "float" => match text.parse::<f64>() {
            Ok(number) if number.is_finite() => Ok(number.to_string()),
            _ => Err("must be a number".into()),
        },
        "enum" => {
            if input.options.iter().any(|option| option.value == text) {
                Ok(text)
            } else {
                Err("must be one of its options".into())
            }
        }
        // The file format of the tester uses | and lines.
        "string" if text.contains([',', '|']) || text.contains(char::is_control) => {
            Err("must not contain commas, | or line breaks".into())
        }
        "string" if text.chars().count() > 200 => Err("is longer than 200 characters".into()),
        "string" => Ok(text),
        kind => Err(format!("has the type {kind}, which is not supported")),
    }
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Queued,
    Preparing,
    Running,
    Done,
    Failed,
    Stopped,
    Lost,
}

impl State {
    pub fn ended(self) -> bool {
        !matches!(self, State::Queued | State::Preparing | State::Running)
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Job {
    pub id: u64,
    pub state: State,
    created_ms: u64,
    ended_ms: Option<u64>,
    /// 0 to 1, an estimate of the terminal.
    progress: Option<f64>,
    request: Request,
    /// Why there is no result.
    error: Option<String>,
    notes: Vec<String>,
    /// The numbers of the report.
    totals: Option<Map<String, Value>>,
    /// The test in the terminal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    run_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Deal {
    ms: i64,
    deal: u64,
    s: String,
    /// `buy`, `sell` or `balance`.
    #[serde(rename = "type")]
    kind: String,
    /// `in`, `out`, `in/out` or `out by`; empty for a balance operation.
    direction: String,
    vol: f64,
    price: f64,
    order: u64,
    commission: f64,
    swap: f64,
    profit: f64,
    /// After this deal.
    balance: f64,
    comment: String,
}

/// The file of a job.
#[derive(Serialize, Deserialize)]
struct Stored {
    #[serde(flatten)]
    job: Job,
    deals: Vec<Deal>,
}

/// The stored jobs. The lists of deals stay on disk.
pub struct Store {
    folder: PathBuf,
    /// Oldest first.
    jobs: Vec<Job>,
    max_jobs: usize,
}

impl Store {
    /// Jobs that had not ended become lost. Also returns the test of such a job, which the
    /// terminal may still be running when only the daemon restarted.
    pub fn load(folder: PathBuf, max_jobs: usize) -> io::Result<(Store, Option<String>)> {
        fs::create_dir_all(&folder)?;
        let mut store = Store {
            folder,
            jobs: Vec::new(),
            max_jobs,
        };
        let mut left = None;
        for entry in fs::read_dir(&store.folder)? {
            let path = entry?.path();
            if path.extension().is_none_or(|e| e != "json") {
                continue;
            }
            let stored = fs::read(&path).map(|text| serde_json::from_slice::<Stored>(&text));
            let Ok(Ok(Stored { mut job, .. })) = stored else {
                warn!("skipping the damaged file {}", path.display());
                continue;
            };
            if !job.state.ended() {
                left = job.run_id.take();
                job.state = State::Lost;
                job.error = Some("mt5d restarted during the test".into());
                job.ended_ms = Some(now_ms());
                store.write(&job, Vec::new())?;
            }
            store.jobs.push(job);
        }
        store.jobs.sort_by_key(|job| job.id);
        Ok((store, left))
    }

    pub fn create(&mut self, request: Request) -> io::Result<Job> {
        let now = now_ms();
        let job = Job {
            id: self.jobs.last().map_or(now, |last| now.max(last.id + 1)),
            state: State::Queued,
            created_ms: now,
            ended_ms: None,
            progress: None,
            request,
            error: None,
            notes: Vec::new(),
            totals: None,
            run_id: None,
        };
        self.write(&job, Vec::new())?;
        self.jobs.push(job.clone());
        while self.jobs.len() > self.max_jobs {
            let old = self.jobs.remove(0);
            fs::remove_file(self.file(old.id))?;
        }
        Ok(job)
    }

    /// Changes a job in memory, and on disk when `deals` are given.
    fn update(&mut self, id: u64, deals: Option<Vec<Deal>>, change: impl FnOnce(&mut Job)) {
        let Some(at) = self.jobs.iter().position(|job| job.id == id) else {
            return;
        };
        change(&mut self.jobs[at]);
        if let Some(deals) = deals
            && let Err(e) = self.write(&self.jobs[at], deals)
        {
            warn!(id, "cannot store the backtest: {e}");
            let job = &mut self.jobs[at];
            job.state = State::Failed;
            job.error = Some("the result could not be stored".into());
        }
    }

    pub fn finish(&mut self, id: u64, result: Result<Outcome, End>) {
        let (state, error, outcome) = match result {
            Ok(outcome) => (State::Done, None, Some(outcome)),
            Err(End::Failed(e)) => (State::Failed, Some(e), None),
            Err(End::Stopped(e)) => (State::Stopped, Some(e), None),
            Err(End::Lost(e)) => (State::Lost, Some(e), None),
        };
        info!(id, state = %json!(state), reason = error, "backtest ended");
        let (notes, totals, deals) = outcome.map_or_else(Default::default, |outcome| {
            (outcome.notes, Some(outcome.totals), outcome.deals)
        });
        self.update(id, Some(deals), |job| {
            job.ended_ms = Some(now_ms());
            job.run_id = None;
            job.state = state;
            job.error = error;
            job.progress = totals.is_some().then_some(1.0);
            job.notes = notes;
            job.totals = totals;
        });
    }

    pub fn delete(&mut self, id: u64) -> io::Result<()> {
        fs::remove_file(self.file(id))?;
        self.jobs.retain(|job| job.id != id);
        Ok(())
    }

    pub fn get(&self, id: u64) -> Option<&Job> {
        self.jobs.iter().find(|job| job.id == id)
    }

    /// The summaries, newest first.
    pub fn list(&self) -> Vec<Value> {
        self.jobs.iter().rev().map(Job::json).collect()
    }

    /// The summary, the deals and the balance after each deal.
    pub fn detail(&self, id: u64) -> io::Result<Option<Value>> {
        let Some(job) = self.get(id) else {
            return Ok(None);
        };
        let deals = if job.state == State::Done {
            let stored: Stored = serde_json::from_slice(&fs::read(self.file(id))?)?;
            stored.deals
        } else {
            Vec::new()
        };
        let curve: Vec<(i64, f64)> = deals.iter().map(|deal| (deal.ms, deal.balance)).collect();
        let mut detail = job.json();
        detail["deals"] = json!(deals);
        detail["balance_curve"] = json!(curve);
        Ok(Some(detail))
    }

    fn write(&self, job: &Job, deals: Vec<Deal>) -> io::Result<()> {
        let stored = Stored {
            job: job.clone(),
            deals,
        };
        crate::programs::write_atomic(&self.file(job.id), &serde_json::to_vec(&stored)?)
    }

    fn file(&self, id: u64) -> PathBuf {
        self.folder.join(format!("{id}.json"))
    }
}

impl Job {
    fn json(&self) -> Value {
        let mut job = json!(self);
        if let Some(job) = job.as_object_mut() {
            job.remove("run_id");
        }
        job["elapsed_ms"] = json!(
            self.ended_ms
                .unwrap_or_else(now_ms)
                .saturating_sub(self.created_ms)
        );
        job
    }
}

/// How a test ends without a result, and why.
pub enum End {
    Failed(String),
    Stopped(String),
    Lost(String),
}

impl From<McpError> for End {
    fn from(e: McpError) -> End {
        End::Failed(e.to_string())
    }
}

fn failed(msg: impl Into<String>) -> End {
    End::Failed(msg.into())
}

pub struct Outcome {
    notes: Vec<String>,
    totals: Map<String, Value>,
    deals: Vec<Deal>,
}

/// What a running test needs from the daemon.
pub struct Runner {
    pub lab: std::sync::Arc<crate::lab::Lab>,
    pub program: Program,
    pub job: Job,
    /// A test that an earlier daemon left in the terminal.
    pub left: Option<String>,
    /// Holds the reason once the test must stop.
    pub stop: watch::Receiver<Option<&'static str>>,
}

impl Runner {
    pub async fn run(mut self) -> Result<Outcome, End> {
        let charts = self.charts().await?;
        let result = self.test().await;
        self.remove_files();
        // After a restart the terminal may still be opening the chart of Mt5Bridge.
        if !matches!(result, Err(End::Lost(_))) {
            self.close_charts(&charts).await;
        }
        result
    }

    async fn call(&self, tool: Tool, arguments: Value) -> Result<Value, McpError> {
        self.lab.mcp.call(tool, arguments).await
    }

    fn asked_to_stop(&self) -> Result<(), End> {
        match *self.stop.borrow() {
            Some(reason) => Err(End::Stopped(reason.into())),
            None => Ok(()),
        }
    }

    async fn test(&mut self) -> Result<Outcome, End> {
        let id = self.job.id;
        self.lab
            .jobs()
            .update(id, Some(Vec::new()), |job| job.state = State::Preparing);
        if let Some(run) = self.left.take() {
            // An error only means that the terminal does not run it any more.
            let _ = self.call(Tool::Stop, json!({"run_id": run})).await;
        }
        let run = self.start().await?;
        self.lab.jobs().update(id, Some(Vec::new()), |job| {
            job.state = State::Running;
            job.run_id = Some(run.clone());
        });

        let configuration = self
            .call(Tool::Configuration, json!({"run_id": run}))
            .await
            .map_err(End::from)
            .and_then(|found| self.check_configuration(&found).map_err(End::Failed));
        let end = self.wait_for_end(&run, configuration.is_err()).await;
        configuration?;
        end?;
        self.result(&run).await
    }

    /// The path of a file of this job below `MQL5`, with `/`.
    fn file(&self, folder: &str, extension: &str) -> String {
        format!("{folder}/mt5d-{}.{extension}", self.job.id)
    }

    /// The same for the terminal.
    fn windows_file(&self, folder: &str, extension: &str) -> String {
        format!(
            "{MQL5}\\{}",
            self.file(folder, extension).replace('/', "\\")
        )
    }

    /// Starts the test and returns its `run_id`.
    async fn start(&mut self) -> Result<String, End> {
        let request = self.job.request.clone();
        let program = format!("{MQL5}\\{}", self.program.windows_path());
        let set = self.windows_file("Profiles/Tester", "set");
        let ini = self.windows_file("Profiles/Tester", "ini");
        let changed: Vec<String> = request
            .changed
            .iter()
            .map(|name| format!("{name}={}", request.inputs[name]))
            .collect();
        let arguments = json!({"mql5_program_path": program, "parameters": changed,
            "output_path": set});
        if !changed.is_empty() {
            self.call(Tool::PrepareInputs, arguments).await?;
        }
        // All of them: a missing value would come from the previous test.
        let config = json!({
            "mql5_program_path": program,
            "symbol": request.symbol,
            "model": request.model_name(),
            "timeframe": request.tf,
            "optimization": false,
            "from_date": format!("{}T00:00:00", request.from),
            "to_date": format!("{}T00:00:00", request.to),
            "forward_mode": 0,
            "leverage": request.leverage,
            "deposit": request.deposit,
            "deposit_currency": request.currency,
            "execution_delay": 0,
            "profit_in_pips": false,
            "output_path": ini,
        });
        if self.program.uploaded_ms.is_some() {
            self.forget_inputs(config.clone()).await?;
        }
        self.call(Tool::PrepareConfig, config).await?;
        self.asked_to_stop()?;
        let mut arguments = json!({"config_path": ini, "wait": false});
        if !changed.is_empty() {
            arguments["inputs_path"] = set.into();
        }
        let answer = self.call(Tool::RunBacktest, arguments).await?;
        match answer["run_id"].as_str() {
            Some(run) if answer["ok"] == true && run != "0" => Ok(run.into()),
            _ => Err(failed("the terminal did not start the test")),
        }
    }

    /// Runs an empty program. The tester reads the inputs of a program only when it was not
    /// the last one, so a new version in the same slot would get the names of the old one.
    async fn forget_inputs(&mut self, mut config: Value) -> Result<(), End> {
        let ini = self.windows_file("Profiles/Tester", "empty.ini");
        config["mql5_program_path"] = format!("{MQL5}\\{EMPTY}").into();
        config["model"] = "math calculations".into(); // needs no prices
        config["output_path"] = ini.clone().into();
        self.call(Tool::PrepareConfig, config).await?;
        let arguments = json!({"config_path": ini, "wait": true, "timeout_sec": 5});
        let answer = self.call(Tool::RunBacktest, arguments).await?;
        let run = answer["run_id"].as_str().filter(|_| answer["ok"] == true);
        let run = run.ok_or_else(|| failed("the terminal did not start the empty program"))?;
        if answer["status"] != "stopped" {
            self.wait_for_end(run, false).await?;
        }
        Ok(())
    }

    /// The first difference between the request and what the terminal tests.
    fn check_configuration(&self, found: &Value) -> Result<(), String> {
        let request = &self.job.request;
        let expected = [
            ("mql5_program_path", json!(self.program.windows_path())),
            ("symbol", json!(request.symbol)),
            ("period", json!(request.tf)),
            ("tester_mode", json!("backtest")),
            ("visual_mode", json!(false)),
            ("model", json!(request.model_name())),
            ("deposit_currency", json!(request.currency)),
            ("leverage", json!(format!("1:{}", request.leverage))),
            ("profit_in_pips", json!(false)),
            ("execution_delay", json!(0)),
            ("date_from", json!(request.from)),
            ("date_to", json!(request.to)),
        ];
        for (name, expected) in expected {
            let found = &found[name];
            if *found != expected {
                return Err(format!(
                    "the terminal tested something else: {name} is {found} instead of {expected}"
                ));
            }
        }
        if !number_is(&found["deposit"], request.deposit) {
            return Err("the terminal tested something else: the deposit differs".into());
        }
        Ok(())
    }

    /// Waits until the terminal has finished the test, and stops it when asked to, after
    /// too long, or at once when it is `unwanted`.
    async fn wait_for_end(&mut self, run: &str, unwanted: bool) -> Result<(), End> {
        let poll = self.lab.poll;
        let mut deadline = Instant::now() + if unwanted { MAX_SILENCE } else { MAX_TEST };
        let mut answered = Instant::now();
        let mut end = unwanted.then(|| failed("the test was stopped"));
        loop {
            if end.is_none() {
                tokio::select! {
                    _ = sleep(poll) => {}
                    reason = self.stop.wait_for(Option::is_some) => {
                        let reason = reason.ok().and_then(|reason| *reason);
                        end = Some(End::Stopped(reason.unwrap_or_default().into()));
                    }
                }
                if Instant::now() >= deadline {
                    end = Some(failed("the test took longer than 30 minutes"));
                }
                if end.is_some() {
                    deadline = Instant::now() + MAX_SILENCE;
                }
            } else if Instant::now() < deadline {
                sleep(poll / 4).await;
            } else {
                return Err(failed("the terminal does not stop the test"));
            }
            if end.is_some() {
                // Again in each round: an early stop can miss the test. An error only
                // means that it has ended.
                let _ = self.call(Tool::Stop, json!({"run_id": run})).await;
            }
            match self.call(Tool::Status, json!({"run_id": run})).await {
                Ok(status) if status["run_id"] != run => {
                    return Err(End::Lost("the terminal restarted during the test".into()));
                }
                // `progress_description` also says "stopped" while data is downloaded.
                Ok(status) if status["tester_status"] == "stopped" => break,
                Ok(status) => {
                    answered = Instant::now();
                    let text = status["progress_description"].as_str().unwrap_or_default();
                    let progress = progress(text);
                    self.lab
                        .jobs()
                        .update(self.job.id, None, |job| job.progress = progress);
                }
                Err(McpError::Tool(e)) => {
                    return Err(End::Lost(format!("the terminal lost the test: {e}")));
                }
                Err(McpError::Down(e)) if answered.elapsed() > MAX_SILENCE => {
                    return Err(End::Lost(format!("the terminal does not answer: {e}")));
                }
                Err(McpError::Down(_)) => {}
            }
        }
        end.map_or(Ok(()), Err)
    }

    async fn result(&self, run: &str) -> Result<Outcome, End> {
        let request = &self.job.request;
        let journal = self.journal().await?;
        let report = match self.call(Tool::Report, json!({"run_id": run})).await {
            Ok(report) => report,
            Err(McpError::Tool(e)) => return Err(failed(format!("there is no report: {e}"))),
            Err(e) => return Err(e.into()),
        };
        let counts = (
            report["generated_ticks"].as_u64(),
            report["generated_bars"].as_u64(),
        );
        if report["run_id"] != run
            || report["symbol"] != request.symbol.as_str()
            || counts != (Some(journal.ticks), Some(journal.bars))
            || !number_is(&report["initial_deposit"], request.deposit)
        {
            return Err(failed("the report belongs to another test"));
        }
        if journal.bars == 0 {
            return Err(failed("there are no prices in this period"));
        }

        let path = self.windows_file("Files", "xlsx");
        let arguments = json!({"run_id": run, "file_format": "xml", "path": path});
        self.call(Tool::Report, arguments).await?;
        let file = self.lab.mql5.join(self.file("Files", "xlsx"));
        let sheet = tokio::task::spawn_blocking(move || {
            let size = fs::metadata(&file)
                .map_err(|_| "the report file is missing")?
                .len();
            if size > MAX_REPORT {
                return Err("the report file is too large".to_string());
            }
            Sheet::read(&fs::read(&file).map_err(|e| e.to_string())?)
        });
        let sheet = sheet.await.unwrap_or_else(|e| Err(e.to_string()));
        let sheet = sheet.map_err(End::Failed)?;
        sheet.check(request, &report).map_err(End::Failed)?;

        let mut totals: Map<String, Value> = report
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(_, value)| value.is_number())
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect();
        totals.insert("history_quality".into(), sheet.quality.into());
        Ok(Outcome {
            notes: journal.notes,
            totals,
            deals: sheet.deals,
        })
    }

    /// Reads what the tester wrote about this test.
    async fn journal(&self) -> Result<Journal, End> {
        // The name of the settings file is unique, so its line marks the start. The range
        // is wide because the terminal has its own time zone.
        let mut from = format!("{}T00:00:00", date(today() - 1));
        let to = format!("{}T00:00:00", date(today() + 2));
        let settings = format!("mt5d-{}.ini'", self.job.id);
        let start = self.lines(&from, &to, &settings).await?.pop();
        let start = start
            .ok_or_else(|| failed("the journal does not mention this test"))?
            .0;
        // "2026.12.17 08:04:53.395" to "2026-12-17T08:04:53"
        if let (Some(date), Some(time)) = (start.get(..10), start.get(11..19)) {
            from = format!("{}T{time}", date.replace('.', "-"));
        }

        // Lines that an EA prints start with the simulated time, so they never match the
        // start of a message below.
        let find = async |part: &str, start_with: &str| -> Result<Vec<String>, End> {
            let lines = self.lines(&from, &to, part).await?.into_iter();
            Ok(lines
                .filter(|(time, text)| *time >= start && text.starts_with(start_with))
                .map(|(_, text)| text)
                .collect())
        };
        // Each search reads the whole log of the day, so only the needed ones run.
        let request = &self.job.request;
        let prefix = format!("{},{}: ", request.symbol, request.period_name());
        let line = find(" bars generated", &prefix).await?.pop();
        let mut refusals = vec!["tester stopped because"];
        if line.is_none() {
            refusals.push("no history data, stop testing");
        }
        for refusal in refusals {
            if let Some(line) = find(refusal, refusal).await?.pop() {
                return Err(failed(line));
            }
        }
        let counts = line.as_deref().and_then(|line| {
            let (ticks, rest) = line[prefix.len()..].split_once(" ticks, ")?;
            let (bars, _) = rest.split_once(" bars generated")?;
            Some((ticks.parse().ok()?, bars.parse().ok()?))
        });
        let (ticks, bars) = counts.ok_or_else(|| {
            failed("the tester did not finish this test, its journal has no final line; try again")
        })?;
        let mut notes = Vec::new();
        if request.model == "real_ticks" {
            // The tester makes up the ticks before this date.
            notes = find("real ticks begin from", &request.symbol).await?;
        }
        // "TesterStop() called on 3% of testing interval", and the same for a stop out.
        let early = find("of testing interval", "").await?.into_iter();
        notes.extend(early.filter(|line| !line.starts_with(|c: char| c.is_ascii_digit())));
        Ok(Journal { ticks, bars, notes })
    }

    /// The time and text of the journal lines with `part`, oldest first.
    async fn lines(&self, from: &str, to: &str, part: &str) -> Result<Vec<(String, String)>, End> {
        let arguments = json!({"datetime_from": from, "datetime_to": to, "filter": part,
            "limit": MAX_JOURNAL});
        let answer = self.call(Tool::Journal, arguments).await?;
        let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
        let records = answer["records"].as_array().into_iter().flatten();
        Ok(records
            .map(|record| (text(&record["time"]), text(&record["message"])))
            .collect())
    }

    /// The ids of the open charts.
    async fn charts(&self) -> Result<HashSet<String>, McpError> {
        let open = self.call(Tool::ListCharts, json!({})).await?;
        let charts = open["charts"].as_array().into_iter().flatten();
        Ok(charts
            .filter_map(|chart| chart["chart_id"].as_str().map(String::from))
            .collect())
    }

    /// Closes the chart that the terminal opened for the result.
    async fn close_charts(&self, before: &HashSet<String>) {
        // An Expert Advisor that is starting has a chart of its own, at first without it.
        let _charts = self.lab.chart_lock.lock().await;
        let Ok(open) = self.call(Tool::ListCharts, json!({})).await else {
            return;
        };
        for chart in open["charts"].as_array().into_iter().flatten() {
            let ours = chart["symbol"] == self.job.request.symbol.as_str()
                && chart.get("expert").is_none_or(Value::is_null);
            if let Some(id) = chart["chart_id"].as_str()
                && ours
                && !before.contains(id)
                && let Err(e) = self.call(Tool::CloseChart, json!({"chart_id": id})).await
            {
                warn!("a chart of a backtest stays open: {e}");
            }
        }
    }

    /// Removes the files of this job and the ones that the tester made for its program.
    fn remove_files(&self) {
        let own = format!("mt5d-{}.", self.job.id);
        let path = self.program.windows_path();
        let stem = path.rsplit('\\').next().unwrap_or_default();
        let made = format!("{}.", stem.trim_end_matches(".ex5"));
        for folder in ["Files", "Profiles/Tester", "../Tester/cache"] {
            let entries = fs::read_dir(self.lab.mql5.join(folder));
            for entry in entries.into_iter().flatten().flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.starts_with(&own) || (folder != "Files" && name.starts_with(&made)) {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        // The tester writes several lines per deal and never removes a log. The newest
        // one of each folder is in use.
        let tester = self.lab.mql5.join("../Tester");
        let agents = fs::read_dir(&tester).into_iter().flatten().flatten();
        for folder in agents
            .map(|agent| agent.path().join("logs"))
            .chain([tester.join("logs")])
        {
            let logs = fs::read_dir(folder).into_iter().flatten().flatten();
            let mut logs: Vec<PathBuf> = logs.map(|log| log.path()).collect();
            logs.sort();
            logs.pop();
            for log in logs {
                let _ = fs::remove_file(log);
            }
        }
    }
}

struct Journal {
    ticks: u64,
    bars: u64,
    notes: Vec<String>,
}

impl Request {
    fn model_name(&self) -> &'static str {
        let model = MODELS.iter().find(|(name, _)| *name == self.model);
        model.map_or("", |(_, name)| name)
    }

    /// The timeframe as the journal and the report write it.
    fn period_name(&self) -> &str {
        match self.tf.as_str() {
            "D1" => "Daily",
            "W1" => "Weekly",
            "MN1" => "Monthly",
            tf => tf,
        }
    }
}

/// What is used of the report file. It also names the company and the server.
#[derive(Default)]
struct Sheet {
    symbol: String,
    period: String,
    inputs: BTreeMap<String, String>,
    quality: String,
    deals: Vec<Deal>,
}

impl Sheet {
    fn read(file: &[u8]) -> Result<Sheet, String> {
        const DEALS: [&str; 13] = [
            "Time",
            "Deal",
            "Symbol",
            "Type",
            "Direction",
            "Volume",
            "Price",
            "Order",
            "Commission",
            "Swap",
            "Profit",
            "Balance",
            "Comment",
        ];
        let mut sheet = Sheet::default();
        let mut section = String::new();
        let mut label = String::new();
        let mut in_deals = false;
        xlsx::rows(file, |row| {
            let cell = |column: usize| row.get(column).map_or("", String::as_str);
            if row.iter().skip(1).all(String::is_empty) {
                if !cell(0).is_empty() {
                    section = cell(0).into();
                }
                return Ok(());
            }
            match section.as_str() {
                "Settings" | "Results" => {
                    if !cell(0).is_empty() {
                        label = cell(0).into();
                    }
                    match label.as_str() {
                        "Symbol:" => sheet.symbol = cell(3).into(),
                        "Period:" => sheet.period = cell(3).into(),
                        "History Quality:" => sheet.quality = cell(3).into(),
                        "Inputs:" => {
                            if let Some((name, value)) = cell(3).split_once('=') {
                                sheet.inputs.insert(name.into(), value.into());
                            }
                        }
                        _ => {}
                    }
                }
                "Deals" if !in_deals => {
                    if !DEALS.iter().enumerate().all(|(at, name)| cell(at) == *name) {
                        return Err("the report has an unknown list of deals".into());
                    }
                    in_deals = true;
                }
                // The last row has only sums.
                "Deals" if !cell(0).is_empty() => {
                    sheet
                        .deals
                        .push(deal(&row).ok_or("the report has a bad deal")?);
                }
                _ => {}
            }
            Ok(())
        })?;
        if !in_deals {
            return Err("the report has no list of deals".into());
        }
        Ok(sheet)
    }

    fn check(&self, request: &Request, report: &Value) -> Result<(), String> {
        let period = format!(
            "{} ({} - {})",
            request.period_name(),
            request.from.replace('-', "."),
            request.to.replace('-', ".")
        );
        if self.symbol != request.symbol || self.period != period {
            return Err("the report file belongs to another test".into());
        }
        for (name, value) in &request.inputs {
            // The report cuts these.
            if value.contains('|') || value.contains(char::is_control) {
                continue;
            }
            let found = self.inputs.get(name).map_or("", String::as_str);
            if !same_value(found, value) {
                return Err(format!(
                    "the terminal tested {name}={found} instead of {value}"
                ));
            }
        }
        let trades = self.deals.iter().filter(|deal| !deal.direction.is_empty());
        if report["deals"] != trades.count() {
            return Err("the report and its list of deals differ".into());
        }
        Ok(())
    }
}

fn deal(row: &[String]) -> Option<Deal> {
    let text = |column: usize| row.get(column).map_or("", String::as_str);
    let number = |column: usize| match text(column) {
        "" => Some(0.0),
        text => text.parse::<f64>().ok().filter(|n| n.is_finite()),
    };
    let id = |column: usize| match text(column) {
        "" => Some(0),
        text => text.parse().ok(),
    };
    let (date, time) = text(0).split_once(' ')?;
    let mut clock = time.split(':').map(|part| part.parse::<i64>().ok());
    let (hour, minute, second) = (clock.next()??, clock.next()??, clock.next()??);
    let seconds = parse_date(date, '.')? * 86_400 + hour * 3600 + minute * 60 + second;
    Some(Deal {
        ms: seconds * 1000,
        deal: id(1)?,
        s: text(2).into(),
        kind: text(3).into(),
        direction: text(4).into(),
        vol: number(5)?,
        price: number(6)?,
        order: id(7)?,
        commission: number(8)?,
        swap: number(9)?,
        profit: number(10)?,
        balance: number(11)?,
        comment: text(12).into(),
    })
}

fn number_is(found: &Value, expected: f64) -> bool {
    found.as_f64().is_some_and(|n| (n - expected).abs() < 0.005)
}

/// Equal texts, or numbers that differ only in how they are written.
pub fn same_value(a: &str, b: &str) -> bool {
    let close = |a: f64, b: f64| (a - b).abs() <= 1e-9 * a.abs().max(b.abs());
    a.trim() == b.trim() || matches!((a.parse(), b.parse()), (Ok(a), Ok(b)) if close(a, b))
}

/// "…, progress 00:00:09 / 00:03:45": the elapsed and the estimated time.
fn progress(text: &str) -> Option<f64> {
    let (_, times) = text.split_once("progress ")?;
    let (elapsed, total) = times.split_once(" / ")?;
    let seconds = |time: &str| {
        time.trim().split(':').try_fold(0.0, |sum, part| {
            Some(sum * 60.0 + part.parse::<f64>().ok()?)
        })
    };
    let (elapsed, total) = (seconds(elapsed)?, seconds(total)?);
    (total > 0.0).then(|| (elapsed / total).clamp(0.0, 1.0))
}

/// The current day since 1970.
fn today() -> i64 {
    (now_ms() / 86_400_000) as i64
}

/// Days since 1970 of a date like 2026-11-01.
pub fn parse_date(text: &str, separator: char) -> Option<i64> {
    let parts: Vec<&str> = text.split(separator).collect();
    let [year, month, day] = parts[..] else {
        return None;
    };
    if (year.len(), month.len(), day.len()) != (4, 2, 2) {
        return None;
    }
    let number = |text: &str| {
        let digits = text.bytes().all(|b| b.is_ascii_digit());
        digits.then(|| text.parse::<i64>().ok())?
    };
    let (y, m, d) = (number(year)?, number(month)?, number(day)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // The year starts in March, so that the leap day is its last.
    let y = if m > 2 { y } else { y - 1 };
    let day_of_year = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let days =
        y * 365 + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) + day_of_year - 719_468;
    // February 30 does not come back the same.
    (date(days) == format!("{year}-{month}-{day}")).then_some(days)
}

/// The date of a day since 1970, like 2026-11-01.
pub fn date(days: i64) -> String {
    let days = days + 719_468;
    let era = days.div_euclid(146_097);
    let day = days.rem_euclid(146_097);
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let day = day - (365 * year + year / 4 - year / 100);
    let month = (5 * day + 2) / 153;
    let day = day - (153 * month + 2) / 5 + 1;
    let month = if month < 10 { month + 3 } else { month - 9 };
    let year = year + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_dates() {
        for (text, days) in [
            ("1970-01-01", 0),
            ("2000-02-29", 11_016),
            ("2026-11-01", 20_758),
            ("2100-03-01", 47_541),
        ] {
            assert_eq!(parse_date(text, '-'), Some(days));
            assert_eq!(date(days), text);
        }
        for bad in [
            "2026-02-29",
            "2026-13-01",
            "2026-1-01",
            "2026-11-00",
            "x",
            "+026-11-01",
        ] {
            assert_eq!(parse_date(bad, '-'), None, "{bad}");
        }
    }

    #[test]
    fn reads_progress() {
        let text = "tester started on agent 'Core 1', progress 00:00:09 / 00:01:30";
        assert_eq!(progress(text), Some(0.1));
        assert_eq!(progress("tester stopped"), None);
    }

    #[test]
    fn checks_inputs_by_type() {
        let check = |kind: &str, value: Value| {
            let input = Input {
                name: "X".into(),
                kind: kind.into(),
                default: String::new(),
                label: None,
                group: None,
                options: vec![crate::programs::InputOption {
                    value: "5".into(),
                    label: "Five".into(),
                }],
            };
            input_value(&input, &value).ok()
        };
        for (kind, value, expected) in [
            ("int", json!(-3), "-3"),
            ("int", json!("7"), "7"),
            ("ulong", json!(u64::MAX), "18446744073709551615"),
            ("double", json!(0.5), "0.5"),
            ("double", json!("1e-3"), "0.001"),
            ("bool", json!(true), "true"),
            ("bool", json!("0"), "false"),
            ("enum", json!(5), "5"),
            ("string", json!("a = b;"), "a = b;"),
            ("color", json!(255), "255"),
        ] {
            assert_eq!(
                check(kind, value.clone()).unwrap(),
                expected,
                "{kind} {value}"
            );
        }
        for (kind, value) in [
            ("int", json!(1.5)),
            ("int", json!(3_000_000_000_u64)),
            ("uint", json!(-1)),
            ("double", json!("NaN")),
            ("double", json!("1,5")),
            ("bool", json!("yes")),
            ("enum", json!(6)),
            ("string", json!("a,b")),
            ("string", json!("a|b")),
            ("string", json!("a\nb")),
            ("string", json!(null)),
            ("datetime", json!("2026.01.01")),
            ("matrix", json!(1)),
        ] {
            assert!(check(kind, value.clone()).is_none(), "{kind} {value}");
        }
    }
}
