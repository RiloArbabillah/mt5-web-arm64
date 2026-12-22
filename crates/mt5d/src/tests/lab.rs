//! Programs, backtests and live Expert Advisors against a fake MCP server, with a shell script as MetaEditor.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicU32, Ordering},
    },
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use miniz_oxide::deflate::compress_to_vec;

mod experts;

use super::*;
use crate::{
    lab::{Config, Lab},
    xlsx,
};

const MACD: &str = "examples-macd-macd-sample";
const MATH: &str = "math calculations";
const COMPILER: &str = r#"
cd MQL5/Experts/User/staging || exit 1
if grep -q BROKEN upload.mq5; then
  printf 'MQL5\\Experts\\User\\staging\\upload.mq5(2,31) : error 256: undeclared\n' > upload.log
  echo 'Result: 1 errors, 0 warnings' >> upload.log
  exit 0
fi
cp upload.mq5 upload.ex5
printf 'MQL5\\Experts\\User\\staging\\upload.mq5(1,2) : warning 93: conversion\n' > upload.log
echo 'Result: 0 errors, 1 warnings' >> upload.log
exit 1
"#;

/// How the fake terminal treats the next tests.
#[derive(Clone, Copy, PartialEq)]
enum Test {
    Good,
    /// Runs until it is stopped.
    Endless,
    /// Silently uses another symbol.
    OtherSymbol,
    /// Reports the numbers of the test before, as if it had succeeded.
    OnInitFails,
    /// The same without a hint in the journal.
    Stale,
    /// The journal is right, the report is the one of the test before.
    OldReport,
    NoHistory,
}

/// What goes wrong with the calls of one tool.
#[derive(Clone, Copy, PartialEq)]
enum Fault {
    /// It does nothing and says so.
    Refused,
    /// It does its work, but the answer is lost.
    Lost,
    /// It does nothing, and there is no answer.
    Dropped,
    /// It does nothing, and the connection stays open.
    Hangs,
}

struct Chart {
    symbol: String,
    period: String,
    /// The EA on it, and whether it may trade.
    expert: Option<(Value, bool)>,
}

impl Chart {
    fn new(symbol: &str, period: &str) -> Chart {
        Chart {
            symbol: symbol.into(),
            period: period.into(),
            expert: None,
        }
    }
}

struct Terminal {
    root: PathBuf,
    session: u32,
    may_trade: bool,
    test: Test,
    runs: u64,
    running: Option<String>,
    /// The last test since the start of the terminal.
    last: String,
    configuration: Value,
    report: Value,
    inputs: String,
    /// The program of the last test, with the inputs it had when it was selected.
    tested: (PathBuf, Vec<(String, String)>),
    /// The empty program does not end while a call waits for it.
    slow: bool,
    journal: Vec<String>,
    charts: HashMap<String, Chart>,
    calls: Vec<String>,
    faults: HashMap<&'static str, Fault>,
    login: u32,
    demo: bool,
    /// The terminal lets every EA trade.
    all_trade: bool,
    /// The EA on this chart hangs: its chart stays open.
    hangs: Option<String>,
    logged: Vec<(String, String)>,
}

#[derive(Clone)]
pub struct Fake {
    addr: SocketAddr,
    terminal: Arc<Mutex<Terminal>>,
}

impl Fake {
    pub async fn start() -> Fake {
        static COUNT: AtomicU32 = AtomicU32::new(0);
        let count = COUNT.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!("mt5d-test-{}-{count}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for folder in [
            "MQL5/Experts/User",
            "MQL5/Experts/Examples/MACD",
            "MQL5/Files",
            "MQL5/Profiles/Tester",
            "MQL5/Profiles/Templates",
            "Tester/cache",
            "Tester/logs",
        ] {
            fs::create_dir_all(root.join(folder)).unwrap();
        }
        let experts = root.join("MQL5/Experts");
        fs::write(experts.join("Mt5Bridge.ex5"), "bridge").unwrap();
        fs::write(experts.join("Examples/MACD/MACD Sample.ex5"), "macd").unwrap();
        fs::write(experts.join("User/Mt5Slot.ex5"), "empty").unwrap();
        for slot in 1..=20 {
            fs::write(experts.join(format!("User/slot{slot:02}.ex5")), "empty").unwrap();
        }
        fs::write(root.join("compiler.sh"), COMPILER).unwrap();
        fs::write(root.join("mcp-api-key"), "test-key").unwrap();

        let mut bridge = Chart::new("EURUSD", "M1");
        bridge.expert = Some((
            json!({"name": "Mt5Bridge", "path": r"Experts\Mt5Bridge.ex5"}),
            true,
        ));
        let charts = [("1", bridge), ("2", Chart::new("EURUSD", "H1"))];
        let terminal = Arc::new(Mutex::new(Terminal {
            root,
            session: 1,
            may_trade: false,
            test: Test::Good,
            runs: 0,
            running: None,
            last: "0".into(),
            configuration: Value::Null,
            report: Value::Null,
            inputs: String::new(),
            tested: Default::default(),
            slow: false,
            journal: Vec::new(),
            charts: charts.map(|(id, chart)| (id.into(), chart)).into(),
            calls: Vec::new(),
            faults: HashMap::new(),
            login: 1,
            demo: true,
            all_trade: false,
            hangs: None,
            logged: Vec::new(),
        }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = Router::new()
            .route("/mcp", post(answer))
            .with_state(terminal.clone());
        tokio::spawn(async move { axum::serve(listener, router).await });
        Fake { addr, terminal }
    }

    pub fn lab(&self, app: Arc<App>) -> Arc<Lab> {
        let root = self.root();
        let config = Config {
            data: root.clone(),
            mql5: root.join("MQL5"),
            mcp_addr: self.addr.to_string(),
            mcp_key_file: root.join("mcp-api-key"),
            metaeditor: vec!["sh".into(), root.join("compiler.sh").display().to_string()],
            poll: Duration::from_millis(20),
            watch: Duration::from_millis(20),
        };
        Arc::new(Lab::new(app, config).unwrap())
    }

    fn root(&self) -> PathBuf {
        self.terminal.lock().unwrap().root.clone()
    }

    fn set(&self, change: impl FnOnce(&mut Terminal)) {
        change(&mut self.terminal.lock().unwrap());
    }

    fn calls(&self, tool: &str) -> usize {
        let terminal = self.terminal.lock().unwrap();
        terminal.calls.iter().filter(|call| *call == tool).count()
    }

    /// Mt5Bridge starts an EA that may trade.
    fn apply_template(&self, chart: u64) -> Result<(), (i64, String)> {
        let file = self.root().join("MQL5/Profiles/Templates/mt5d-expert.tpl");
        let text = xlsx::decode(&fs::read(file).unwrap()).unwrap();
        let mut terminal = self.terminal.lock().unwrap();
        terminal.calls.push("apply_template".into());
        match terminal.faults.get("apply_template") {
            Some(Fault::Refused) => return Err((10, "no".into())),
            Some(_) => return Ok(()), // the terminal does not do it
            None => {}
        }
        assert!(text.contains("\r\nexpertmode=1\r\n"), "{text}");
        // The first answer for a new chart.
        if terminal
            .calls
            .iter()
            .filter(|c| *c == "apply_template")
            .count()
            == 1
        {
            return Err((3, "the chart is not ready".into()));
        }
        let path = text.lines().find_map(|line| line.strip_prefix("path="));
        let inputs = text.split_once("<inputs>").unwrap().1.lines();
        terminal
            .attach(&chart.to_string(), path.unwrap(), inputs, true)
            .map_err(|e| (11, e))
    }

    fn charts(&self) -> usize {
        self.terminal.lock().unwrap().charts.len()
    }

    fn files(&self, folder: &str) -> Vec<String> {
        let entries = fs::read_dir(self.root().join(folder)).unwrap();
        entries
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect()
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

impl Terminal {
    fn restart(&mut self) {
        self.session += 1;
        self.running = None;
        self.last = "0".into();
    }

    /// A path in the form of the terminal, as a path of this computer.
    fn local(&self, path: &Value) -> PathBuf {
        let path = path.as_str().unwrap();
        let path = path
            .strip_prefix(r"C:\Program Files\MetaTrader 5\")
            .unwrap();
        self.root.join(path.replace('\\', "/"))
    }

    fn log(&mut self, line: String) {
        self.journal.push(line);
    }

    fn end(&mut self) {
        self.running = None;
        let symbol = self.configuration["symbol"].as_str().unwrap().to_string();
        let id = format!("{}", 100 + self.runs);
        self.charts.insert(id, Chart::new(&symbol, "H1"));
    }

    fn call(&mut self, tool: &str, args: &Value) -> Result<Value, String> {
        self.calls.push(tool.into());
        let known = |running: &Option<String>| {
            if running.is_some() && args["run_id"] != json!(running) {
                return Err("requested run_id does not match the active tester job".to_string());
            }
            Ok(())
        };
        match tool {
            "get_terminal_info" => Ok(json!({"ok": true, "terminal": {
                "mcp_trade_allowed": self.may_trade, "company": "Private Broker"}})),
            "get_expert_advisor_parameters" => {
                let path = self.local(&args["expert_path"]);
                let file = fs::read_to_string(&path).unwrap();
                if file.contains("input int") {
                    let inputs = inputs_of(&path).into_iter().map(
                        |(name, value)| json!({"name": name, "type": "int", "default_value": value}),
                    );
                    return Ok(json!({"parameters": inputs.collect::<Vec<_>>()}));
                }
                if file.starts_with("garbage") {
                    return Err("failed to load Expert Advisor".into());
                }
                Ok(json!({"parameters": [
                    {"name": "Trading", "type": "group", "default_value": ""},
                    {"name": "InpLots", "type": "double", "default_value": "0.1"},
                    {"name": "InpMode", "type": "enum", "default_value": "5", "enum_values": [
                        {"value": "0", "description": "First"},
                        {"value": "5", "description": "Second"}]},
                ]}))
            }
            "list_open_charts" => {
                let charts = self.charts.iter().map(|(id, c)| {
                    let mut chart = json!({"chart_id": id, "symbol": c.symbol, "period": c.period});
                    if let Some((expert, _)) = &c.expert {
                        chart["expert"] = expert.clone();
                    }
                    chart
                });
                Ok(json!({"charts": charts.collect::<Vec<_>>()}))
            }
            "chart_close" => {
                let id = args["chart_id"].as_str().unwrap();
                assert_ne!(id, "1", "the bridge chart was closed");
                if self.hangs.as_deref() != Some(id) {
                    self.charts.remove(id).ok_or("invalid chart id specified")?;
                }
                Ok(json!({"ok": true}))
            }
            "get_trading_account_info" => Ok(json!({"account": {"login": self.login,
                "server": "Private-Server", "type": if self.demo { "demo" } else { "real" }}})),
            "chart_open" => {
                let id = format!("{}", 1000 + self.calls.len());
                let text = |name: &str| args[name].as_str().unwrap();
                let chart = Chart::new(text("symbol"), text("period"));
                self.charts.insert(id.clone(), chart);
                Ok(json!({"chart_id": id}))
            }
            "chart_add_expert" => {
                let path = args["expert_path"].as_str().unwrap();
                let inputs = args["expert_parameters"].as_str().unwrap().split(',');
                let path = path.split_once(r"\MQL5\").unwrap().1;
                self.attach(args["chart_id"].as_str().unwrap(), path, inputs, false)?;
                Ok(json!({"ok": true}))
            }
            "chart_save_template" => {
                let chart = &self.charts[args["chart_id"].as_str().unwrap()];
                let mut text = "<chart>\r\nexpertmode=7\r\n".to_string();
                if let Some((_, trade)) = &chart.expert {
                    text += &format!("<expert>\r\nexpertmode={}\r\n</expert>\r\n", *trade as u8);
                }
                let file = args["template_filename"].as_str().unwrap();
                fs::write(self.root.join("MQL5/Profiles/Templates").join(file), text).unwrap();
                Ok(json!({"ok": true}))
            }
            "get_expert_journal" => {
                let name = args["mql5_program_name"].as_str().unwrap();
                let lines = self
                    .logged
                    .iter()
                    .filter(|(source, _)| source.contains(name));
                let lines = lines.map(|(source, text)| {
                    json!({"time": "2999.12.17 08:00:00.123", "source": source, "message": text})
                });
                let lines: Vec<Value> = lines.collect();
                Ok(json!({"records": lines, "truncated": false}))
            }
            "tester_prepare_inputs" => {
                let inputs = args["parameters"].as_array().unwrap();
                let inputs: Vec<&str> = inputs.iter().map(|i| i.as_str().unwrap()).collect();
                fs::write(self.local(&args["output_path"]), inputs.join("\n")).unwrap();
                Ok(json!({"ok": true}))
            }
            "tester_prepare_config" => {
                fs::write(self.local(&args["output_path"]), args.to_string()).unwrap();
                Ok(json!({"ok": true}))
            }
            "tester_run_backtest" => self.run(args),
            "tester_get_configuration" => Ok(self.configuration.clone()),
            "tester_get_status" => {
                known(&self.running)?;
                let Some(run) = self.running.clone() else {
                    return Ok(json!({"run_id": self.last, "tester_status": "stopped"}));
                };
                if self.test != Test::Endless || self.configuration["model"] == MATH {
                    self.end();
                }
                Ok(
                    json!({"run_id": run, "tester_status": "started", "progress_description":
                    "tester started on agent 'Core 1', progress 00:00:01 / 00:00:04"}),
                )
            }
            "tester_stop" => {
                known(&self.running)?;
                self.running.as_ref().ok_or("tester is not started")?;
                self.end();
                Ok(json!({"ok": true}))
            }
            "tester_get_report" if args["file_format"] == "xml" => {
                let file = report_file(&self.configuration, &self.inputs);
                fs::write(self.local(&args["path"]), file).unwrap();
                Ok(json!({"ok": true}))
            }
            "tester_get_report" => {
                let mut report = self.report.clone();
                report["run_id"] = self.last.clone().into();
                Ok(report)
            }
            "get_tester_journal" => {
                let part = args["filter"].as_str().unwrap();
                let lines = self.journal.iter().enumerate();
                let lines = lines.filter(|(_, line)| line.contains(part)).map(|(at, line)| {
                    json!({"time": format!("2026.12.17 08:00:{at:02}.000"), "message": line})
                });
                Ok(json!({"records": lines.collect::<Vec<_>>()}))
            }
            _ => panic!("{tool} must not be called"),
        }
    }

    fn attach<'a>(
        &mut self,
        chart: &str,
        path: &str,
        inputs: impl Iterator<Item = &'a str>,
        trade: bool,
    ) -> Result<(), String> {
        let inputs = inputs.filter_map(|input| input.split_once('='));
        let inputs: Vec<Value> = inputs.map(|(name, value)| json!({name: value})).collect();
        let name = path.rsplit('\\').next().unwrap().trim_end_matches(".ex5");
        let chart = self.charts.get_mut(chart).ok_or("invalid chart id")?;
        assert!(chart.expert.is_none(), "an EA was replaced");
        let source = format!("{name} ({},{})", chart.symbol, chart.period);
        self.logged.push((source, "init".into()));
        let expert = json!({"name": name, "path": path, "inputs": inputs});
        chart.expert = Some((expert, trade || self.all_trade));
        Ok(())
    }

    fn run(&mut self, args: &Value) -> Result<Value, String> {
        if self.running.is_some() {
            return Err("tester still started".into());
        }
        self.runs += 1;
        self.last = self.runs.to_string();
        self.running = Some(self.last.clone());
        let config = self.local(&args["config_path"]);
        let name = config.file_name().unwrap().to_str().unwrap().to_string();
        let config: Value = serde_json::from_slice(&fs::read(config).unwrap()).unwrap();
        // As the real one does: only another program makes it read the inputs again.
        let path = self.local(&config["mql5_program_path"]);
        if self.tested.0 != path {
            self.tested = (path.clone(), inputs_of(&path));
        }
        let mut inputs = self.tested.1.clone();
        if args["inputs_path"].is_string() {
            let set = fs::read_to_string(self.local(&args["inputs_path"])).unwrap();
            for line in set.lines() {
                let (name, value) = line.split_once('=').unwrap();
                if let Some(input) = inputs.iter_mut().find(|input| input.0 == name) {
                    input.1 = value.into();
                }
            }
        }
        let inputs = inputs.iter().map(|(name, value)| format!("{name}={value}"));
        self.inputs = inputs.collect::<Vec<_>>().join("\n");
        let mut symbol = config["symbol"].as_str().unwrap().to_string();
        if self.test == Test::OtherSymbol {
            symbol = "GBPUSD".into();
        }
        let program = config["mql5_program_path"].as_str().unwrap();
        self.configuration = json!({
            "mql5_program_path": program.split_once(r"\MQL5\").unwrap().1,
            "symbol": symbol, "period": config["timeframe"], "tester_mode": "backtest",
            "visual_mode": false, "model": config["model"], "deposit": config["deposit"],
            "deposit_currency": config["deposit_currency"],
            "leverage": format!("1:{}", config["leverage"]), "profit_in_pips": false,
            "execution_delay": 0,
            "date_from": config["from_date"].as_str().unwrap()[..10],
            "date_to": config["to_date"].as_str().unwrap()[..10],
        });
        self.log(format!(
            r"loaded file 'M:\Profiles\Tester\{name}' with tester settings"
        ));
        if config["model"] == MATH {
            assert!(path.ends_with("MQL5/Experts/User/Mt5Slot.ex5") && args["wait"] == true);
            self.log("tester stopped because OnInit returns non-zero code 1".into());
            let status = if self.slow { "started" } else { "stopped" };
            if !self.slow {
                self.running = None;
            }
            return Ok(json!({"ok": true, "run_id": self.last, "status": status}));
        }
        match self.test {
            Test::OnInitFails => {
                self.log("tester stopped because OnInit reports incorrect input parameters".into())
            }
            Test::NoHistory => self.log("no history data, stop testing".into()),
            Test::Stale => {}
            _ => {
                let ticks = 1000 + self.runs;
                self.log("2026.11.02 00:00:00   EURUSD,H1: 9 ticks, 9 bars generated".into());
                self.log("EURUSD : real ticks begin from 2026.11.05 00:00:00".into());
                self.log(format!(
                    "{symbol},H1: {ticks} ticks, 504 bars generated. Passed"
                ));
                if self.test != Test::OldReport {
                    self.report = json!({"symbol": symbol, "generated_bars": 504,
                        "generated_ticks": ticks, "initial_deposit": config["deposit"],
                        "profit": 9.8, "deals": 2, "trades": 1, "profit_factor": 2.5});
                }
            }
        }
        Ok(json!({"ok": true, "run_id": self.runs.to_string(), "status": "started"}))
    }
}

/// The inputs of a program: its lines like `input int X = 1;`, or the usual ones.
fn inputs_of(program: &Path) -> Vec<(String, String)> {
    let text = fs::read_to_string(program).unwrap();
    let own = text.lines().filter_map(|line| {
        let (name, value) = line.strip_prefix("input int ")?.split_once(" = ")?;
        Some((name.into(), value.trim_end_matches(';').into()))
    });
    let own: Vec<_> = own.collect();
    if own.is_empty() {
        return vec![
            ("InpLots".into(), "0.1".into()),
            ("InpMode".into(), "5".into()),
        ];
    }
    own
}

async fn answer(
    State(terminal): State<Arc<Mutex<Terminal>>>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    let header = |name: &str| headers.get(name).map_or("", |v| v.to_str().unwrap());
    if header("authorization") != "Bearer test-key" {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let hangs = {
        let terminal = terminal.lock().unwrap();
        let tool = request["params"]["name"].as_str().unwrap_or_default();
        terminal.faults.get(tool) == Some(&Fault::Hangs)
    };
    if hangs {
        std::future::pending::<()>().await;
    }
    let mut terminal = terminal.lock().unwrap();
    let session = format!("session-{}", terminal.session);
    if request["method"] == "initialize" {
        let result = json!({"jsonrpc": "2.0", "id": request["id"], "result": {}});
        return ([("Mcp-Session-Id", session)], Json(result)).into_response();
    }
    if header("mcp-session-id") != session {
        return StatusCode::NOT_FOUND.into_response();
    }
    if request["method"] == "notifications/initialized" {
        return StatusCode::ACCEPTED.into_response();
    }
    let (tool, args) = (&request["params"]["name"], &request["params"]["arguments"]);
    let tool = tool.as_str().unwrap();
    let fault = terminal.faults.get(tool).copied();
    let lost = StatusCode::INTERNAL_SERVER_ERROR.into_response();
    let result = match fault {
        Some(Fault::Dropped) => return lost,
        Some(Fault::Refused) => Err("no".into()),
        _ => terminal.call(tool, args),
    };
    if fault == Some(Fault::Lost) {
        return lost;
    }
    let (text, is_error) = match result {
        Ok(answer) => (answer.to_string(), false),
        Err(e) => (format!("Tool '{tool}' {e}"), true),
    };
    Json(json!({"jsonrpc": "2.0", "id": request["id"], "result": {
        "isError": is_error, "content": [{"type": "text", "text": text}]}}))
    .into_response()
}

/// A report in the form of the terminal: shared texts, plain numbers, parts in UTF-16.
fn report_file(configuration: &Value, inputs: &str) -> Vec<u8> {
    let text = |name: &str| configuration[name].as_str().unwrap().to_string();
    let dates = [text("date_from"), text("date_to")].map(|date| date.replace('-', "."));
    let period = format!("{} ({} - {})", text("period"), dates[0], dates[1]);
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row = |cells: &[&str]| rows.push(cells.iter().map(|c| c.to_string()).collect());
    row(&["Strategy Tester Report"]);
    row(&["Private-Server (Build 6411)"]);
    row(&["Settings"]);
    row(&["Symbol:", "", "", &text("symbol")]);
    row(&["Period:", "", "", &period]);
    for (at, input) in inputs.lines().enumerate() {
        row(&[if at == 0 { "Inputs:" } else { "" }, "", "", input]);
    }
    row(&["Company:", "", "", "Private Broker"]);
    row(&["Results"]);
    row(&["History Quality:", "", "", "100%"]);
    row(&["Orders"]);
    row(&["Open Time", "Order"]);
    row(&["2026.11.05 10:00:40", "2"]);
    row(&["Deals"]);
    let deals = "Time|Deal|Symbol|Type|Direction|Volume|Price|Order|Commission|Swap|Profit|\
        Balance|Comment\n2026.11.01 00:00:00|1||balance||||||0|0|10000.00|10000.00|\n\
        2026.11.05 10:00:40|2|EURUSD|sell|in|0.1|1.12386|2|0.00|0.00|0.00|10000.00|\n\
        2026.11.05 17:50:40|3|EURUSD|buy|out|0.1|1.12337|3|0.00|0.00|9.80|10009.80|sl <1>\n\
        ||||||||0.00|0.00|9.80|10009.80|";
    for deal in deals.replace("balance||||||", "balance|||||").lines() {
        row(&deal.split('|').collect::<Vec<_>>());
    }
    workbook(&rows)
}

fn workbook(rows: &[Vec<String>]) -> Vec<u8> {
    let mut strings = String::from("<?xml version=\"1.0\"?><sst>");
    let mut sheet = String::from("<worksheet><sheetData>");
    let mut count = 0;
    for (at, row) in rows.iter().enumerate() {
        sheet.push_str(&format!("<row r=\"{}\" spans=\"1:13\">", at + 1));
        for (column, cell) in row.iter().enumerate() {
            let position = format!("{}{}", char::from(b'A' + column as u8), at + 1);
            if cell.is_empty() {
                sheet.push_str(&format!("<c r=\"{position}\" s=\"1\"/>"));
            } else if cell.parse::<f64>().is_ok() {
                sheet.push_str(&format!("<c r=\"{position}\"><v>{cell}</v></c>"));
            } else {
                sheet.push_str(&format!("<c r=\"{position}\" t=\"s\"><v>{count}</v></c>"));
                let cell = cell.replace('&', "&amp;").replace('<', "&lt;");
                strings.push_str(&format!("<si><t xml:space=\"preserve\">{cell}</t></si>"));
                count += 1;
            }
        }
        sheet.push_str("</row>");
    }
    strings.push_str("</sst>");
    sheet.push_str("</sheetData></worksheet>");
    zip(&[
        ("[Content_Types].xml", "<Types/>"),
        ("xl/sharedStrings.xml", &strings),
        ("xl/worksheets/sheet1.xml", &sheet),
    ])
}

fn zip(parts: &[(&str, &str)]) -> Vec<u8> {
    let (mut file, mut directory) = (Vec::new(), Vec::new());
    for (name, text) in parts {
        let wide = std::iter::once(0xFEFF).chain(text.encode_utf16());
        let data: Vec<u8> = wide.flat_map(u16::to_le_bytes).collect();
        let packed = compress_to_vec(&data, 6);
        let offset = file.len() as u32;
        // Version, flags, method 8, time, date, checksum (not read), sizes, name length.
        let mut header = vec![20, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        header.extend((packed.len() as u32).to_le_bytes());
        header.extend((data.len() as u32).to_le_bytes());
        header.extend((name.len() as u32).to_le_bytes()); // and no extra field
        file.extend(b"PK\x03\x04");
        file.extend(&header);
        file.extend(name.as_bytes());
        file.extend(packed);
        directory.extend(b"PK\x01\x02\x14\x00");
        directory.extend(header);
        directory.extend([0; 10]);
        directory.extend(offset.to_le_bytes());
        directory.extend(name.as_bytes());
    }
    let start = file.len() as u32;
    file.extend(&directory);
    file.extend(b"PK\x05\x06\0\0\0\0\0\0");
    file.extend((parts.len() as u16).to_le_bytes());
    file.extend((directory.len() as u32).to_le_bytes());
    file.extend(start.to_le_bytes());
    file.extend([0, 0]);
    file
}

#[test]
fn reads_a_small_workbook() {
    let cells = |row: &[&str]| row.iter().map(|c| c.to_string()).collect::<Vec<_>>();
    let rows = [cells(&["A & <b>", "", "1.50"]), cells(&["", "é"])];
    let mut read = Vec::new();
    let file = workbook(&rows);
    let file = |change: fn(&mut Vec<u8>)| {
        let mut file = file.clone();
        change(&mut file);
        file
    };
    xlsx::rows(&file(|_| {}), |row| {
        read.push(row);
        Ok(())
    })
    .unwrap();
    assert_eq!(read, rows);
    // Damaged files are errors, never panics.
    for damaged in [
        Vec::new(),
        b"PK\x05\x06".to_vec(),
        file(|f| f.truncate(f.len() / 2)),
        file(|f| f[60..].iter_mut().take(200).for_each(|b| *b = 0xFF)),
        file(|f| f.iter_mut().for_each(|b| *b = b.wrapping_add(1))),
    ] {
        assert!(xlsx::rows(&damaged, |_| Ok(())).is_err());
    }
}

/// A daemon with a fake terminal and an EA that knows EURUSD and GBPUSD.
async fn start_lab() -> (Daemon, Fake, Arc<Lab>) {
    let fake = Fake::start().await;
    let (daemon, lab) = join(&fake).await;
    (daemon, fake, lab)
}

async fn join(fake: &Fake) -> (Daemon, Arc<Lab>) {
    join_with(fake, false).await
}

async fn join_with(fake: &Fake, trading: bool) -> (Daemon, Arc<Lab>) {
    let app = Arc::new(App::new(TOKEN.into(), Vec::new(), trading, WAIT));
    let bridge = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let daemon = Daemon {
        app: app.clone(),
        bridge: bridge.local_addr().unwrap(),
        http: http.local_addr().unwrap(),
    };
    let lab = fake.lab(app.clone());
    tokio::spawn(bridge::serve(bridge, app.clone()));
    let router = http::router(app, lab.clone());
    tokio::spawn(async move { axum::serve(http, router).await });
    tokio::spawn(lab.clone().watch_experts());
    daemon.bridge_ea(fake, true, trading).await;
    (daemon, lab)
}

impl Daemon {
    /// Connects a fake Mt5Bridge to this daemon and to the terminal.
    async fn bridge_ea(&self, fake: &Fake, demo: bool, trading: bool) {
        let mut hello = hello(1);
        hello["demo"] = demo.into();
        hello["trade_allowed"] = trading.into();
        let (mut ea, _) = Ea::join_as(self, hello).await;
        let fake = fake.clone();
        tokio::spawn(async move {
            loop {
                let mut line = String::new();
                ea.0.read_line(&mut line).await.unwrap();
                let Ok(request) = serde_json::from_str::<Value>(&line) else {
                    return; // The test is over, or another EA took over.
                };
                if request["t"] == "expert" {
                    let result = fake.apply_template(request["chart"].as_u64().unwrap());
                    let (code, msg) = result.err().unwrap_or_default();
                    ea.reply(&request, code == 0, code, &msg, Value::Null).await;
                    continue;
                }
                let symbols = json!([{"s": "EURUSD"}, {"s": "GBPUSD"}]);
                ea.reply(&request, true, 0, "", symbols).await;
            }
        });
    }
}

fn request() -> Value {
    json!({"program": MACD, "symbol": "EURUSD", "tf": "H1", "model": "real_ticks",
        "from": "2026-11-01", "to": "2026-12-01", "deposit": 10000, "leverage": 100,
        "inputs": {"InpLots": 0.2}})
}

impl Daemon {
    async fn start_test(&self) -> String {
        let (status, body) = self.send("POST", "/api/backtests", &request()).await;
        assert_eq!(status, 201, "{body}");
        format!("/api/backtests/{}", body["id"])
    }

    async fn until_state(&self, path: &str, states: &[&str]) -> Value {
        timeout(WAIT, async {
            loop {
                let (_, body) = self.get(path).await;
                if states.contains(&body["state"].as_str().unwrap()) {
                    return body;
                }
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("never {states:?}"))
    }

    async fn result(&self, path: &str) -> Value {
        self.until_state(path, &["done", "failed", "stopped", "lost"])
            .await
    }

    async fn upload(&self, name: &str, content: &str) -> (u16, Value) {
        let path = format!("/api/programs?name={name}");
        self.call("POST", &path, TOKEN, content).await
    }
}

fn slot(root: &Path, slot: u8) -> String {
    fs::read_to_string(root.join(format!("MQL5/Experts/User/slot{slot:02}.ex5"))).unwrap()
}

#[tokio::test]
async fn manages_programs() {
    let (daemon, fake, _) = start_lab().await;
    let root = fake.root();
    let (status, body) = daemon.get("/api/programs").await;
    assert_eq!((status, body.as_array().unwrap().len()), (200, 1), "{body}");
    assert_eq!(body[0]["id"], MACD);
    assert_eq!(body[0]["builtin"], true);
    assert_eq!(
        daemon.call("GET", "/api/programs", "wrong", "").await.0,
        401
    );

    let source = "input double InpLots = 0.1; // Lot size";
    let (status, first) = daemon.upload("..%2F..%2FMy%20EA.mq5", source).await;
    assert_eq!((status, &first["name"]), (201, &json!("My EA")), "{first}");
    assert_eq!(first["messages"][0]["severity"], "warning");
    assert_eq!(slot(&root, 1), source);
    assert!(!root.join("MQL5/Experts/User/staging").exists());
    let id = first["id"].as_str().unwrap();
    let (_, inputs) = daemon.get(&format!("/api/programs/{id}/inputs")).await;
    assert_eq!(
        inputs[0],
        json!({"name": "InpLots", "type": "double", "default": "0.1", "label": "Lot size",
            "group": "Trading", "options": []})
    );
    assert_eq!(
        inputs[1]["options"][1],
        json!({"value": "5", "label": "Second"})
    );

    let (status, body) = daemon.upload("x.mq5", "BROKEN").await;
    assert_eq!(status, 422);
    let message = &body["messages"][0];
    assert_eq!(
        (&message["line"], &message["column"]),
        (&json!(2), &json!(31))
    );

    // The same name keeps its slot and id; a bad file leaves the old one in place.
    let (status, body) = daemon.upload("my%20ea.ex5", "garbage").await;
    assert_eq!(status, 422, "{body}");
    assert_eq!(slot(&root, 1), source);
    let (status, body) = daemon.upload("my%20ea.ex5", "second").await;
    assert_eq!((status, &body["id"]), (201, &first["id"]));
    assert_eq!(slot(&root, 1), "second");
    assert_eq!(daemon.upload("other.ex5", "third").await.0, 201);
    assert_eq!(slot(&root, 2), "third");
    assert_eq!(
        daemon
            .get("/api/programs")
            .await
            .1
            .as_array()
            .unwrap()
            .len(),
        3
    );

    for (name, content) in [("a.exe", "x"), ("", "x"), (".mq5", "x"), ("a.mq5", "")] {
        assert_eq!(daemon.upload(name, content).await.0, 400, "{name}");
    }
    let secret = "#include \"Z:\\run\\secrets\\mt5_password\"";
    assert_eq!(daemon.upload("a.mq5", secret).await.0, 400);

    for slot in 3..=20 {
        assert_eq!(daemon.upload(&format!("{slot}.ex5"), "x").await.0, 201);
    }
    assert_eq!(daemon.upload("full.ex5", "x").await.0, 409);
    let path = format!("/api/programs/{id}");
    assert_eq!(daemon.call("DELETE", &path, TOKEN, "").await.0, 200);
    assert_eq!(slot(&root, 1), "empty");
    assert_eq!(daemon.call("DELETE", &path, TOKEN, "").await.0, 404);
    let builtin = format!("/api/programs/{MACD}");
    assert_eq!(daemon.call("DELETE", &builtin, TOKEN, "").await.0, 400);
    assert_eq!(daemon.upload("full.ex5", "x").await.0, 201);
}

#[tokio::test]
async fn refuses_a_large_upload() {
    let (daemon, _, _) = start_lab().await;
    let large = "x".repeat(5 * 1024 * 1024 + 1);
    assert_eq!(daemon.upload("a.ex5", &large).await.0, 413);
}

#[tokio::test]
async fn runs_a_backtest() {
    let (daemon, fake, _) = start_lab().await;
    for log in ["Tester/logs/20261216.log", "Tester/logs/20261217.log"] {
        fs::write(fake.root().join(log), "x").unwrap();
    }
    let path = daemon.start_test().await;
    let result = daemon.result(&path).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["progress"], 1.0);
    assert_eq!(
        result["request"]["inputs"],
        json!({"InpLots": "0.2", "InpMode": "5"})
    );
    assert_eq!(result["request"]["program"]["name"], "MACD Sample");
    assert_eq!(result["totals"]["profit"], 9.8);
    assert_eq!(result["totals"]["history_quality"], "100%");
    assert_eq!(
        result["notes"],
        json!(["EURUSD : real ticks begin from 2026.11.05 00:00:00"])
    );
    assert_eq!(
        result["deals"][2],
        json!({"ms": 1793901040000_i64, "deal": 3, "s": "EURUSD", "type": "buy",
            "direction": "out", "vol": 0.1, "price": 1.12337, "order": 3, "commission": 0.0,
            "swap": 0.0, "profit": 9.8, "balance": 10009.8, "comment": "sl <1>"})
    );
    assert_eq!(
        result["balance_curve"][2],
        json!([1793901040000_i64, 10009.8])
    );

    // Nothing is left behind, and nothing private is stored.
    assert_eq!(fake.charts(), 2);
    assert!(fake.files("MQL5/Files").is_empty());
    assert!(fake.files("MQL5/Profiles/Tester").is_empty());
    assert_eq!(fake.files("Tester/logs"), ["20261217.log"]);
    for file in fake.files("backtests") {
        let text = fs::read_to_string(fake.root().join("backtests").join(file)).unwrap();
        assert!(!text.contains("Private"));
    }

    let second = daemon.start_test().await;
    daemon.result(&second).await;
    let (_, list) = daemon.get("/api/backtests").await;
    assert_eq!(list.as_array().unwrap().len(), 2);
    assert_eq!(
        format!("/api/backtests/{}", list[0]["id"]),
        second,
        "newest first"
    );
    assert!(list[0].get("deals").is_none());
    assert_eq!(daemon.call("DELETE", &path, TOKEN, "").await.0, 200);
    assert_eq!(daemon.get(&path).await.0, 404);
}

#[tokio::test]
async fn never_shows_the_numbers_of_another_test() {
    let (daemon, fake, _) = start_lab().await;
    let path = daemon.start_test().await;
    assert_eq!(daemon.result(&path).await["state"], "done");
    for (test, reason) in [
        (
            Test::OtherSymbol,
            "symbol is \"GBPUSD\" instead of \"EURUSD\"",
        ),
        (
            Test::OnInitFails,
            "OnInit reports incorrect input parameters",
        ),
        (Test::Stale, "no final line"),
        (Test::OldReport, "the report belongs to another test"),
        (Test::NoHistory, "no history data"),
    ] {
        fake.set(|t| t.test = test);
        let path = daemon.start_test().await;
        let result = daemon.result(&path).await;
        assert_eq!(result["state"], "failed", "{reason}");
        assert!(
            result["error"].as_str().unwrap().contains(reason),
            "{result}"
        );
        assert_eq!(
            (&result["totals"], &result["deals"]),
            (&Value::Null, &json!([]))
        );
        assert!(fake.terminal.lock().unwrap().running.is_none());
    }
}

/// The terminal keeps the inputs of the program that it tested last, also over a restart.
#[tokio::test]
async fn tests_a_new_version_with_its_own_inputs() {
    let (daemon, fake, _) = start_lab().await;
    for (round, names) in [["A", "B"], ["B", "C"], ["D", "E"], ["E", "A"]]
        .iter()
        .enumerate()
    {
        fake.set(|t| t.slow = round == 1);
        let source = format!("input int {} = 1;\ninput int {} = 2;", names[0], names[1]);
        let (status, program) = daemon.upload("mine.mq5", &source).await;
        assert_eq!(status, 201, "{program}");
        assert_eq!(slot(&fake.root(), 1), source);
        if round == 2 {
            fake.set(Terminal::restart);
        }
        // Once with inputs of the caller, and once with the defaults of this version.
        for inputs in [json!({names[0]: 7}), json!({})] {
            let mut body = request();
            body["program"] = program["id"].clone();
            body["inputs"] = inputs.clone();
            let (_, started) = daemon.send("POST", "/api/backtests", &body).await;
            let path = format!("/api/backtests/{}", started["id"]);
            let result = daemon.result(&path).await;
            assert_eq!(result["state"], "done", "{result}");
            let first = if inputs == json!({}) { "1" } else { "7" };
            assert_eq!(
                result["request"]["inputs"],
                json!({names[0]: first, names[1]: "2"})
            );
            assert!(fake.files("MQL5/Profiles/Tester").is_empty());
        }
        if round == 3 {
            // Another program with other inputs in the place of a deleted one.
            let own = format!("/api/programs/{}", program["id"].as_str().unwrap());
            assert_eq!(daemon.call("DELETE", &own, TOKEN, "").await.0, 200);
        }
    }
    let (_, program) = daemon.upload("other.mq5", "input int F = 3;").await;
    assert_eq!(slot(&fake.root(), 1), "input int F = 3;");
    let mut body = request();
    body["program"] = program["id"].clone();
    body["inputs"] = json!({"F": 4});
    let (_, started) = daemon.send("POST", "/api/backtests", &body).await;
    let path = format!("/api/backtests/{}", started["id"]);
    let result = daemon.result(&path).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(fake.charts(), 2);
}

#[tokio::test]
async fn loses_the_test_when_the_terminal_restarts() {
    let (daemon, fake, _) = start_lab().await;
    fake.set(|t| t.test = Test::Endless);
    let path = daemon.start_test().await;
    let running = daemon.until_state(&path, &["running"]).await;
    assert!(running["elapsed_ms"].is_u64());
    fake.set(Terminal::restart);
    let result = daemon.result(&path).await;
    assert_eq!(result["state"], "lost", "{result}");
    // A new session works, and so does the next test.
    fake.set(|t| t.test = Test::Good);
    let path = daemon.start_test().await;
    assert_eq!(daemon.result(&path).await["state"], "done");
}

#[tokio::test]
async fn runs_one_test_at_a_time_and_stops_it() {
    let (daemon, fake, _) = start_lab().await;
    let (_, program) = daemon.upload("mine.ex5", "x").await;
    fake.set(|t| t.test = Test::Endless);
    let mut body = request();
    body["program"] = program["id"].clone();
    let (_, started) = daemon.send("POST", "/api/backtests", &body).await;
    let path = format!("/api/backtests/{}", started["id"]);
    let running = daemon.until_state(&path, &["running"]).await;
    assert!(running["error"].is_null());

    let (status, _) = daemon.send("POST", "/api/backtests", &request()).await;
    assert_eq!(status, 409);
    let own = format!("/api/programs/{}", program["id"].as_str().unwrap());
    for used in [path.as_str(), own.as_str()] {
        assert_eq!(
            daemon.call("DELETE", used, TOKEN, "").await.0,
            409,
            "{used}"
        );
    }
    assert_eq!(daemon.upload("mine.ex5", "y").await.0, 409);
    assert_eq!(daemon.upload("other.ex5", "y").await.0, 201);

    let stop = format!("{path}/stop");
    assert_eq!(daemon.call("POST", &stop, TOKEN, "").await.0, 200);
    let result = daemon.result(&path).await;
    assert_eq!(result["state"], "stopped");
    assert_eq!(fake.charts(), 2);
    assert_eq!(daemon.call("POST", &stop, TOKEN, "").await.0, 409);
    assert_eq!(daemon.get("/api/backtests/1").await.0, 404);
    assert_eq!(daemon.get("/api/backtests/..%2Fprograms").await.0, 404);
}

#[tokio::test]
async fn stops_the_test_before_it_exits() {
    let (daemon, fake, lab) = start_lab().await;
    fake.set(|t| t.test = Test::Endless);
    let path = daemon.start_test().await;
    daemon.until_state(&path, &["running"]).await;
    timeout(WAIT, lab.shutdown()).await.unwrap();
    assert!(fake.terminal.lock().unwrap().running.is_none());
    assert_eq!(daemon.get(&path).await.1["state"], "stopped");
    let (status, _) = daemon.send("POST", "/api/backtests", &request()).await;
    assert_eq!(status, 503);
}

#[tokio::test]
async fn a_test_of_a_killed_daemon_is_lost() {
    let (daemon, fake, _) = start_lab().await;
    fake.set(|t| t.test = Test::Endless);
    let path = daemon.start_test().await;
    daemon.until_state(&path, &["running"]).await;
    // The files as a kill would leave them, read by a new daemon.
    let (again, _) = join(&fake).await;
    let (_, result) = again.get(&path).await;
    assert_eq!(result["state"], "lost");
    // The terminal still runs the old test; the next one ends it first.
    fake.set(|t| t.test = Test::Good);
    let stops = fake.calls("tester_stop");
    let path = again.start_test().await;
    assert_eq!(again.result(&path).await["state"], "done");
    assert!(fake.calls("tester_stop") > stops);
}

#[tokio::test]
async fn does_nothing_while_the_server_may_trade() {
    let (daemon, fake, _) = start_lab().await;
    fake.set(|t| t.may_trade = true);
    let (status, body) = daemon.send("POST", "/api/backtests", &request()).await;
    assert_eq!(status, 503);
    assert!(body["error"].as_str().unwrap().contains("may trade"));
    assert_eq!(daemon.upload("a.ex5", "x").await.0, 503);
    assert_eq!(daemon.get("/api/programs").await.0, 503);
    assert_eq!(
        daemon.get(&format!("/api/programs/{MACD}/inputs")).await.0,
        503
    );
    assert_eq!(fake.calls("tester_run_backtest"), 0);

    // A wrong key and a missing key file are unavailable too.
    fake.set(|t| t.may_trade = false);
    for key in [Some("wrong"), None] {
        let file = fake.root().join("mcp-api-key");
        match key {
            Some(key) => fs::write(&file, key).unwrap(),
            None => fs::remove_file(&file).unwrap(),
        }
        assert_eq!(daemon.get("/api/programs").await.0, 503);
    }
}

#[tokio::test]
async fn checks_a_backtest_before_it_starts() {
    let (daemon, fake, _) = start_lab().await;
    for (field, value) in [
        ("symbol", json!("NOPE")),
        ("tf", json!("H7")),
        ("model", json!("math_calculations")),
        ("from", json!("2026-12-01")),
        ("from", json!("2026-11-31")),
        ("from", json!("2026-11-01T00:00:00")),
        ("to", json!("2999-01-01")),
        ("deposit", json!(0)),
        ("deposit", json!(1.001)),
        ("leverage", json!(0)),
        ("inputs", json!({"Nope": 1})),
        ("inputs", json!({"InpLots": "0.1||1"})),
        ("inputs", json!({"InpMode": 1})),
        ("extra", json!(1)),
    ] {
        let mut body = request();
        body[field] = value;
        let (status, answer) = daemon.send("POST", "/api/backtests", &body).await;
        assert_eq!(status, 400, "{field}: {answer}");
    }
    let mut body = request();
    body["program"] = "nope".into();
    assert_eq!(daemon.send("POST", "/api/backtests", &body).await.0, 404);
    assert_eq!(fake.calls("tester_run_backtest"), 0);
    assert_eq!(daemon.get("/api/backtests").await.1, json!([]));
}
