//! Expert Advisors: uploads, stored in slot files, and the ones that come with MT5.

use std::{
    collections::BTreeMap,
    fs, io,
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{process::Command, time::timeout};

use crate::{
    http::{ApiError, bad_request, error, unavailable},
    mcp::{Mcp, McpError, Tool},
    xlsx::decode,
};

/// The folder `MQL5` as the terminal sees it.
pub const MQL5: &str = r"C:\Program Files\MetaTrader 5\MQL5";
pub const MAX_UPLOAD: usize = 5 * 1024 * 1024;
/// The entrypoint creates the slot files before the terminal starts.
const SLOTS: u8 = 20;
const SLOT_FOLDER: &str = "Experts/User";
const BUILTIN_FOLDERS: [&str; 3] = ["Advisors", "Examples", "Free Robots"];
const COMPILE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Mq5,
    Ex5,
}

#[derive(Clone, Serialize, Deserialize)]
struct Upload {
    id: String,
    name: String,
    kind: Kind,
    size: usize,
    uploaded_ms: u64,
    slot: u8,
    /// The comments of the input lines, by input name.
    labels: BTreeMap<String, String>,
}

#[derive(Clone)]
pub struct Program {
    pub id: String,
    pub name: String,
    kind: Kind,
    size: usize,
    /// `None` for a program that comes with MT5.
    pub uploaded_ms: Option<u64>,
    /// The `.ex5` file below `MQL5`, with `/`.
    path: String,
    labels: BTreeMap<String, String>,
}

impl Program {
    pub fn json(&self) -> Value {
        json!({"id": self.id, "name": self.name, "kind": self.kind, "size": self.size,
            "uploaded_ms": self.uploaded_ms, "builtin": self.uploaded_ms.is_none()})
    }

    /// The path below `MQL5` as the terminal writes it.
    pub fn windows_path(&self) -> String {
        self.path.replace('/', "\\")
    }
}

impl From<&Upload> for Program {
    fn from(u: &Upload) -> Program {
        Program {
            id: u.id.clone(),
            name: u.name.clone(),
            kind: u.kind,
            size: u.size,
            uploaded_ms: Some(u.uploaded_ms),
            path: slot_path(u.slot),
            labels: u.labels.clone(),
        }
    }
}

fn slot_path(slot: u8) -> String {
    format!("{SLOT_FOLDER}/slot{slot:02}.ex5")
}

#[derive(Serialize)]
pub struct Input {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub default: String,
    pub label: Option<String>,
    pub group: Option<String>,
    /// The allowed values of an enum.
    pub options: Vec<InputOption>,
}

#[derive(Serialize)]
pub struct InputOption {
    pub value: String,
    pub label: String,
}

/// A line of the compiler, for the uploaded file or for a library of MT5.
#[derive(Debug, PartialEq, Serialize)]
pub struct Message {
    severity: &'static str,
    /// `None` for the uploaded file.
    file: Option<String>,
    line: Option<u32>,
    column: Option<u32>,
    text: String,
}

pub struct Programs {
    mql5: PathBuf,
    index: PathBuf,
    /// The command that starts MetaEditor.
    metaeditor: Vec<String>,
    uploads: Mutex<Vec<Upload>>,
}

impl Programs {
    pub fn load(mql5: PathBuf, data: &Path, metaeditor: Vec<String>) -> io::Result<Programs> {
        let index = data.join("programs.json");
        let uploads = match fs::read(&index) {
            Ok(text) => serde_json::from_slice(&text)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e),
        };
        Ok(Programs {
            mql5,
            index,
            metaeditor,
            uploads: Mutex::new(uploads),
        })
    }

    /// Uploads first, newest on top.
    pub fn list(&self) -> Vec<Program> {
        let uploads = self.uploads.lock().unwrap();
        let mut list: Vec<Program> = uploads.iter().map(Program::from).collect();
        list.sort_by_key(|p| std::cmp::Reverse(p.uploaded_ms));
        for folder in BUILTIN_FOLDERS {
            let mut found = Vec::new();
            find_builtin(&self.mql5, &format!("Experts/{folder}"), &mut found);
            found.sort_by(|a, b| a.path.cmp(&b.path));
            list.extend(found);
        }
        list
    }

    pub fn get(&self, id: &str) -> Result<Program, ApiError> {
        let program = self.list().into_iter().find(|p| p.id == id);
        program.ok_or_else(|| error(StatusCode::NOT_FOUND, "unknown program"))
    }

    /// The upload that a new one with this name would replace.
    pub fn same_name(&self, name: &str) -> Option<String> {
        let uploads = self.uploads.lock().unwrap();
        uploads
            .iter()
            .find(|u| same(&u.name, name))
            .map(|u| u.id.clone())
    }

    /// Compiles if needed, and puts the program into a slot. Returns it with the messages
    /// of the compiler. Must not run twice at a time.
    pub async fn upload(
        &self,
        mcp: &Mcp,
        name: String,
        kind: Kind,
        body: &[u8],
    ) -> Result<(Program, Vec<Message>), ApiError> {
        let (program, messages, labels) = match kind {
            Kind::Ex5 => (body.to_vec(), Vec::new(), BTreeMap::new()),
            Kind::Mq5 => {
                let source = decode(body).unwrap_or_else(|| String::from_utf8_lossy(body).into());
                check_includes(&source)?;
                let (program, messages) = self.compile(body).await?;
                (program, messages, labels(&source))
            }
        };

        let mut uploads = self.uploads.lock().unwrap().clone();
        let old = uploads.iter().position(|u| same(&u.name, &name));
        let slot = match old {
            Some(old) => uploads[old].slot,
            None => self.free_slot(&uploads)?,
        };
        let file = self.mql5.join(slot_path(slot));
        let before = fs::read(&file).map_err(storage)?;
        // Over the old file, as the terminal only knows files from before its start.
        fs::write(&file, &program).map_err(storage)?;
        let now = now_ms();
        let upload = Upload {
            id: old.map_or_else(|| format!("p{now}"), |old| uploads[old].id.clone()),
            name,
            kind,
            size: body.len(),
            uploaded_ms: now,
            slot,
            labels,
        };
        let program = Program::from(&upload);
        let result = match self.inputs(mcp, &program).await {
            Ok(_) => {
                match old {
                    Some(old) => uploads[old] = upload,
                    None => uploads.push(upload),
                }
                self.save(uploads)
            }
            Err(McpError::Tool(_)) => Err(error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "the terminal cannot load this file as an Expert Advisor",
            )),
            Err(e) => Err(e.into()),
        };
        if let Err(e) = result {
            fs::write(&file, before).map_err(storage)?;
            return Err(e);
        }
        Ok((program, messages))
    }

    pub fn delete(&self, id: &str) -> Result<(), ApiError> {
        let mut uploads = self.uploads.lock().unwrap().clone();
        let Some(at) = uploads.iter().position(|u| u.id == id) else {
            // Says "unknown program", unless it is one of MT5.
            self.get(id)?;
            return Err(bad_request("a program of MT5 cannot be deleted"));
        };
        let slot = uploads.remove(at).slot;
        let empty = self.mql5.join(SLOT_FOLDER).join("Mt5Slot.ex5");
        self.save(uploads)?;
        fs::copy(empty, self.mql5.join(slot_path(slot))).map_err(storage)?;
        Ok(())
    }

    fn save(&self, uploads: Vec<Upload>) -> Result<(), ApiError> {
        let text = serde_json::to_vec(&uploads).map_err(storage)?;
        write_atomic(&self.index, &text).map_err(storage)?;
        *self.uploads.lock().unwrap() = uploads;
        Ok(())
    }

    fn free_slot(&self, uploads: &[Upload]) -> Result<u8, ApiError> {
        let mut free = (1..=SLOTS).filter(|slot| uploads.iter().all(|u| u.slot != *slot));
        let full = || {
            let msg = format!("all {SLOTS} places are in use, delete a program first");
            error(StatusCode::CONFLICT, msg)
        };
        let slot = free.next().ok_or_else(full)?;
        if !self.mql5.join(slot_path(slot)).is_file() {
            return Err(unavailable("the places for programs are missing"));
        }
        Ok(slot)
    }

    /// Asks the terminal for the inputs of a program.
    pub async fn inputs(&self, mcp: &Mcp, program: &Program) -> Result<Vec<Input>, McpError> {
        let path = format!("{MQL5}\\{}", program.windows_path());
        let answer = mcp
            .call(Tool::ExpertParameters, json!({"expert_path": path}))
            .await?;
        let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
        let mut group = None;
        let mut inputs = Vec::new();
        for parameter in answer["parameters"].as_array().into_iter().flatten() {
            let (name, kind) = (text(&parameter["name"]), text(&parameter["type"]));
            if kind == "group" {
                group = Some(name).filter(|name| !name.is_empty());
                continue;
            }
            let options = parameter["enum_values"].as_array().into_iter().flatten();
            inputs.push(Input {
                label: program.labels.get(&name).cloned(),
                name,
                kind,
                default: text(&parameter["default_value"]),
                group: group.clone(),
                options: options
                    .map(|o| InputOption {
                        value: text(&o["value"]),
                        label: text(&o["description"]),
                    })
                    .collect(),
            });
        }
        Ok(inputs)
    }

    /// Returns the compiled program and the warnings.
    async fn compile(&self, source: &[u8]) -> Result<(Vec<u8>, Vec<Message>), ApiError> {
        let folder = self.mql5.join(SLOT_FOLDER).join("staging");
        let _ = fs::remove_dir_all(&folder); // left by a crash
        fs::create_dir(&folder).map_err(storage)?;
        let result = self.compile_in(&folder, source).await;
        let _ = fs::remove_dir_all(&folder);
        result
    }

    async fn compile_in(
        &self,
        folder: &Path,
        source: &[u8],
    ) -> Result<(Vec<u8>, Vec<Message>), ApiError> {
        fs::write(folder.join("upload.mq5"), source).map_err(storage)?;
        let mut command = Command::new(&self.metaeditor[0]);
        command
            .args(&self.metaeditor[1..])
            .arg("/portable")
            .arg(r"/compile:MQL5\Experts\User\staging\upload.mq5")
            .arg("/log")
            .current_dir(self.mql5.parent().unwrap_or(&self.mql5))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        // The exit status says nothing: it is 1 on success and 0 on errors.
        match timeout(COMPILE_TIMEOUT, command.status()).await {
            Ok(status) => drop(status.map_err(storage)?),
            Err(_) => {
                let msg = "the compiler did not finish in time";
                return Err(error(StatusCode::GATEWAY_TIMEOUT, msg));
            }
        }
        let log = fs::read(folder.join("upload.log")).ok();
        let Some(log) = log.and_then(|log| decode(&log)) else {
            let msg = "the compiler did not write a log";
            return Err(error(StatusCode::BAD_GATEWAY, msg));
        };
        let messages: Vec<Message> = log.lines().filter_map(message).collect();
        let program = fs::read(folder.join("upload.ex5"));
        match program {
            Ok(program) if log.lines().any(|l| l.starts_with("Result: 0 errors")) => {
                Ok((program, messages))
            }
            _ => Err(ApiError(
                StatusCode::UNPROCESSABLE_ENTITY,
                json!({"error": "the program does not compile", "messages": messages}),
            )),
        }
    }
}

fn same(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

pub fn storage(e: impl ToString) -> ApiError {
    let msg = format!("a file operation failed: {}", e.to_string());
    error(StatusCode::INTERNAL_SERVER_ERROR, msg)
}

pub fn now_ms() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.unwrap_or_default().as_millis() as u64
}

/// Readers see the old or the new content, also after a crash.
pub fn write_atomic(path: &Path, content: &[u8]) -> io::Result<()> {
    let new = path.with_extension("tmp");
    let mut file = fs::File::create(&new)?;
    file.write_all(content)?;
    file.sync_all()?;
    fs::rename(new, path)
}

fn find_builtin(mql5: &Path, folder: &str, found: &mut Vec<Program>) {
    // The folders are missing until MT5 is installed.
    for entry in fs::read_dir(mql5.join(folder))
        .into_iter()
        .flatten()
        .flatten()
    {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let path = format!("{folder}/{name}");
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            find_builtin(mql5, &path, found);
        } else if let Some(stem) = path.strip_suffix(".ex5") {
            let id = stem.strip_prefix("Experts/").unwrap_or(stem).to_lowercase();
            found.push(Program {
                id: id.replace(|c: char| !c.is_ascii_alphanumeric(), "-"),
                name: name.trim_end_matches(".ex5").into(),
                kind: Kind::Ex5,
                size: meta.len() as usize,
                uploaded_ms: None,
                path,
                labels: BTreeMap::new(),
            });
        }
    }
}

/// The display name and the kind of an uploaded file. The name never becomes a path.
pub fn clean_name(file: &str) -> Result<(String, Kind), String> {
    let file = file.rsplit(['/', '\\']).next().unwrap_or_default();
    let (stem, extension) = file.rsplit_once('.').unwrap_or((file, ""));
    let kind = match extension.to_ascii_lowercase().as_str() {
        "mq5" => Kind::Mq5,
        "ex5" => Kind::Ex5,
        _ => return Err("the file name must end with .mq5 or .ex5".into()),
    };
    let allowed = |c: char| c.is_alphanumeric() || " -_.()+".contains(c);
    let name = stem.replace(|c| !allowed(c), "_");
    let name = name.trim().trim_start_matches('.');
    if name.is_empty() || name.chars().count() > 64 {
        return Err("the file name must have 1 to 64 characters before the dot".into());
    }
    Ok((name.into(), kind))
}

/// Refuses files outside `MQL5`: the messages of the compiler would show their content.
fn check_includes(source: &str) -> Result<(), ApiError> {
    for line in source.lines() {
        let Some(line) = line.trim_start().strip_prefix('#') else {
            continue;
        };
        let line = line.trim_start();
        if !["include", "resource", "import"]
            .iter()
            .any(|d| line.starts_with(d))
        {
            continue;
        }
        let path = line
            .split_once(['"', '<'])
            .and_then(|(_, path)| path.split(['"', '>']).next())
            .unwrap_or_default();
        if path.contains([':', '?']) || path.contains("..") {
            return Err(bad_request(format!("this path is not allowed: {path}")));
        }
    }
    Ok(())
}

/// Reads `path(line,column) : error 256: text`. Other lines give `None`.
fn message(line: &str) -> Option<Message> {
    let ((place, text), severity) = [(" : error ", "error"), (" : warning ", "warning")]
        .into_iter()
        .find_map(|(mark, severity)| Some((line.split_once(mark)?, severity)))?;
    let position = || {
        let (path, position) = place.strip_suffix(')')?.rsplit_once('(')?;
        let (line, column) = position.split_once(',')?;
        Some((path, Some(line.parse().ok()?), Some(column.parse().ok()?)))
    };
    let (path, line, column) = position().unwrap_or((place, None, None));
    let path = path.trim();
    let mut message = Message {
        severity,
        file: None,
        line,
        column,
        text: text.trim().into(),
    };
    if !path.is_empty() && !path.ends_with(r"\staging\upload.mq5") {
        match path.split_once(r"MQL5\Include\") {
            Some((_, file)) => message.file = Some(format!(r"Include\{file}")),
            // Not a library, so its text stays private.
            None => {
                message.file = Some("another file".into());
                message.text = "not shown".into();
            }
        }
    }
    Some(message)
}

/// The `// comment` behind each `input` line.
fn labels(source: &str) -> BTreeMap<String, String> {
    let mut labels = BTreeMap::new();
    for line in source.lines() {
        let Some((kind, rest)) = line.trim().split_once(char::is_whitespace) else {
            continue;
        };
        if !matches!(kind, "input" | "sinput") {
            continue;
        }
        let mut quoted = false;
        let mut comment = None;
        for (at, c) in rest.char_indices() {
            match c {
                '"' => quoted = !quoted,
                '/' if !quoted && rest[at..].starts_with("//") => {
                    comment = Some((at, rest[at + 2..].trim()));
                    break;
                }
                _ => {}
            }
        }
        let Some((at, comment)) = comment.filter(|(_, comment)| !comment.is_empty()) else {
            continue;
        };
        let declaration = rest[..at].split(['=', ';']).next().unwrap_or_default();
        if let Some(name) = declaration.split_whitespace().last() {
            labels.insert(name.into(), comment.chars().take(200).collect());
        }
    }
    labels
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_names() {
        let name = |file: &str| clean_name(file).map(|(name, _)| name);
        assert_eq!(name("My EA v1.2.mq5").unwrap(), "My EA v1.2");
        assert_eq!(name("../../etc/pa$$wd.ex5").unwrap(), "pa__wd");
        assert_eq!(name(r"C:\x\y.MQ5").unwrap(), "y");
        assert_eq!(name("a\r\nb\0.mq5").unwrap(), "a__b_");
        assert!(clean_name("a.EX5").unwrap().1 == Kind::Ex5);
        for bad in [
            "",
            "x",
            "x.mqh",
            "x.mq5.exe",
            ".mq5",
            "..mq5",
            "a/",
            "a/.ex5",
        ] {
            assert!(name(bad).is_err(), "{bad}");
        }
        assert!(name(&format!("{}.mq5", "x".repeat(65))).is_err());
    }

    #[test]
    fn refuses_includes_outside_mql5() {
        let ok = "#include <Trade\\Trade.mqh> // for: trades\n#property link \"https://x\"\n\
                  #include \"My.mqh\"\n#resource \"\\\\Images\\\\x.bmp\"";
        assert!(check_includes(ok).is_ok());
        for bad in [
            "#include \"Z:\\run\\secrets\\x\"",
            "  # include <..\\x.mqh>",
            "#resource \"\\\\\\\\?\\\\unix\\\\x\"",
        ] {
            assert!(check_includes(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn reads_compiler_messages() {
        let own = r"MQL5\Experts\User\staging\upload.mq5";
        let read = message(&format!("{own}(2,31) : error 256: undeclared 'x : y'")).unwrap();
        assert_eq!((read.line, read.column), (Some(2), Some(31)));
        assert_eq!((read.severity, read.file), ("error", None));
        assert_eq!(read.text, "256: undeclared 'x : y'");
        let path = r"C:\Program Files\MetaTrader 5\MQL5\Include\Trade\Trade.mqh";
        let read = message(&format!("{path}(1,2) : warning 93: x")).unwrap();
        assert_eq!(read.file.unwrap(), r"Include\Trade\Trade.mqh");
        let read = message(r"Z:\run\secrets\x(1,1) : error 1: 'secret'").unwrap();
        assert_eq!(read.text, "not shown");
        assert_eq!(message(&format!("{own} : information: compiling")), None);
    }

    #[test]
    fn finds_labels() {
        let source = "input group \"One\" // no\ninput int InpA = 7; // Period label\n\
            sinput  string  InpUrl=\"http://x\";   //  The URL \n  input double InpC=1.5;\n\
            int x = 1; // not an input\ninput ENUM_T InpD; // D";
        let labels = labels(source);
        assert_eq!(labels["InpA"], "Period label");
        assert_eq!(labels["InpUrl"], "The URL");
        assert_eq!(labels["InpD"], "D");
        assert!(!labels.contains_key("InpC") && !labels.contains_key("x"));
    }
}
