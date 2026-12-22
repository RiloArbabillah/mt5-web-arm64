//! A client for the MCP server inside the terminal, on loopback.

use std::{path::PathBuf, sync::atomic::AtomicU64, sync::atomic::Ordering, time::Duration};

use axum::{
    body::{Body, to_bytes},
    http::{
        HeaderValue, Request, StatusCode,
        header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HOST},
    },
};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::{net::TcpStream, sync::Mutex, time::timeout};

const SESSION: &str = "mcp-session-id";
const MAX_ANSWER: usize = 32 * 1024 * 1024;

/// The only tools `mt5d` calls. Others can place orders, start programs, change files or
/// send web requests, so a tool name must never come from anywhere else.
#[derive(Clone, Copy, Debug)]
pub enum Tool {
    TerminalInfo,
    ExpertParameters,
    ListCharts,
    CloseChart,
    PrepareInputs,
    PrepareConfig,
    RunBacktest,
    Configuration,
    Status,
    Stop,
    Report,
    Journal,
    AccountInfo,
    OpenChart,
    AddExpert,
    SaveTemplate,
    ExpertJournal,
}

impl Tool {
    fn name(self) -> &'static str {
        match self {
            Tool::TerminalInfo => "get_terminal_info",
            Tool::ExpertParameters => "get_expert_advisor_parameters",
            Tool::ListCharts => "list_open_charts",
            Tool::CloseChart => "chart_close",
            Tool::PrepareInputs => "tester_prepare_inputs",
            Tool::PrepareConfig => "tester_prepare_config",
            Tool::RunBacktest => "tester_run_backtest",
            Tool::Configuration => "tester_get_configuration",
            Tool::Status => "tester_get_status",
            Tool::Stop => "tester_stop",
            Tool::Report => "tester_get_report",
            Tool::Journal => "get_tester_journal",
            Tool::AccountInfo => "get_trading_account_info",
            Tool::OpenChart => "chart_open",
            Tool::AddExpert => "chart_add_expert",
            Tool::SaveTemplate => "chart_save_template",
            Tool::ExpertJournal => "get_expert_journal",
        }
    }

    fn timeout(self) -> Duration {
        Duration::from_secs(match self {
            Tool::Report | Tool::ExpertParameters | Tool::Journal => 30,
            _ => 10,
        })
    }
}

#[derive(Clone, Debug)]
pub enum McpError {
    /// No usable answer; the call may have been carried out.
    Down(String),
    /// The tool refused the call.
    Tool(String),
}

impl std::fmt::Display for McpError {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            McpError::Down(msg) => write!(f, "the MCP server of the terminal failed: {msg}"),
            McpError::Tool(msg) => write!(f, "the terminal refused: {msg}"),
        }
    }
}

fn down(msg: impl ToString) -> McpError {
    McpError::Down(msg.to_string())
}

pub struct Mcp {
    addr: String,
    key_file: PathBuf,
    /// `None` until the first call. The server forgets it when the terminal restarts.
    session: Mutex<Option<String>>,
    next_id: AtomicU64,
}

struct Answer {
    status: StatusCode,
    session: Option<String>,
    body: Vec<u8>,
}

impl Mcp {
    pub fn new(addr: String, key_file: PathBuf) -> Mcp {
        Mcp {
            addr,
            key_file,
            session: Mutex::new(None),
            next_id: AtomicU64::new(1),
        }
    }

    /// Calls a tool and returns its JSON answer.
    pub async fn call(&self, tool: Tool, arguments: Value) -> Result<Value, McpError> {
        timeout(tool.timeout(), self.call_in_session(tool, arguments))
            .await
            .unwrap_or_else(|_| Err(down(format!("{} timed out", tool.name()))))
    }

    async fn call_in_session(&self, tool: Tool, arguments: Value) -> Result<Value, McpError> {
        let params = json!({"name": tool.name(), "arguments": arguments});
        let mut session = self.session(None).await?;
        for renewed in [false, true] {
            let answer = self
                .post(Some(&session), self.request("tools/call", params.clone()))
                .await?;
            // The terminal restarted. It did not run the call, so sending it again is safe.
            if answer.status == StatusCode::NOT_FOUND && !renewed {
                session = self.session(Some(&session)).await?;
                continue;
            }
            return tool_result(&rpc_result(&answer)?);
        }
        unreachable!("the second round always returns")
    }

    /// The current session, or a new one when there is none or it is `expired`.
    async fn session(&self, expired: Option<&str>) -> Result<String, McpError> {
        let mut session = self.session.lock().await;
        if let Some(session) = session.as_deref().filter(|s| Some(*s) != expired) {
            return Ok(session.into());
        }
        *session = None;
        let params = json!({"protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "mt5d", "version": env!("CARGO_PKG_VERSION")}});
        let answer = self.post(None, self.request("initialize", params)).await?;
        rpc_result(&answer)?;
        let id = answer.session.ok_or_else(|| down("no session id"))?;
        let initialized = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        let answer = self.post(Some(&id), initialized).await?;
        if !answer.status.is_success() {
            return Err(down(format!("HTTP {}", answer.status)));
        }
        *session = Some(id.clone());
        Ok(id)
    }

    fn request(&self, method: &str, params: Value) -> Value {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
    }

    async fn post(&self, session: Option<&str>, body: Value) -> Result<Answer, McpError> {
        let key = tokio::fs::read_to_string(&self.key_file)
            .await
            .map_err(|_| down("there is no key file"))?;
        let mut key = HeaderValue::try_from(format!("Bearer {}", key.trim()))
            .map_err(|_| down("the key file is malformed"))?;
        key.set_sensitive(true);
        let mut request = Request::post("/mcp")
            .header(HOST, &self.addr)
            .header(AUTHORIZATION, key)
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json, text/event-stream");
        if let Some(session) = session {
            request = request.header(SESSION, session);
        }
        let request = request.body(Body::from(body.to_string())).map_err(down)?;

        let stream = TcpStream::connect(&self.addr).await.map_err(down)?;
        let (mut sender, conn) = http1::handshake(TokioIo::new(stream)).await.map_err(down)?;
        // Ends when `sender` and the response body are dropped.
        tokio::spawn(conn);
        let response = sender.send_request(request).await.map_err(down)?;
        let status = response.status();
        let session = response.headers().get(SESSION);
        let session = session.and_then(|v| v.to_str().ok()).map(String::from);
        let body = to_bytes(Body::new(response.into_body()), MAX_ANSWER)
            .await
            .map_err(down)?;
        Ok(Answer {
            status,
            session,
            body: body.into(),
        })
    }
}

/// The `result` of a JSON-RPC answer. Errors come with HTTP 200 too.
fn rpc_result(answer: &Answer) -> Result<Value, McpError> {
    if answer.status == StatusCode::UNAUTHORIZED {
        return Err(down("it does not accept our key"));
    }
    if !answer.status.is_success() {
        return Err(down(format!("HTTP {}", answer.status)));
    }
    let mut body: Value = serde_json::from_slice(&answer.body).map_err(|_| down("bad JSON"))?;
    if let Some(error) = body.get("error") {
        let msg = error["message"].as_str().unwrap_or("unknown error");
        return Err(McpError::Tool(msg.into()));
    }
    Ok(body["result"].take())
}

/// Tools answer with JSON in a text. A failed tool is an answer with `isError`.
fn tool_result(result: &Value) -> Result<Value, McpError> {
    let text = result["content"][0]["text"]
        .as_str()
        .ok_or_else(|| down("an answer without text"))?;
    if result["isError"] == true {
        // "Tool 'name' reason"
        let reason = text.strip_prefix("Tool '").and_then(|t| t.split_once("' "));
        return Err(McpError::Tool(reason.map_or(text, |(_, r)| r).into()));
    }
    serde_json::from_str(text).map_err(|_| down("an answer that is not JSON"))
}
