//! Lets the AI programs that people have installed on this server answer questions about it.
//!
//! An operator chooses one installation of each program, and only exactly that one is started. It runs as the account it
//! belongs to, in an empty file system with nothing to run but itself, a copy of its sign-in, and no network but the gate.
//! It gets the Orbis tools and provider-side web search. What it says about its tools is checked again before any answer is passed on.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::mem::ManuallyDrop;
use std::net::{TcpListener, TcpStream};
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::ai_programs::{ACCOUNTS, Account, FOLDERS, accounts, children, find};
use super::assistant_gate::{self as gate, Gate, Ways};
use super::assistant_sign_in::{self as sign_in, Kind, SignIn};
use super::packages::refuse;
use crate::config::Config;
use crate::entrance::{hand_over, take_over};
use crate::files;
use crate::json::Json;

pub(super) mod command;
pub use command::work as command_work;
mod control;
mod install;
mod limits;
pub(crate) mod live_files;
mod login;
mod models;
mod standby;
mod steering;

const UNITS: &str = "orbis-assistant-";
const HOST: &str = "orbis-host.service";
const AT_ONCE: usize = 2;
const LONGEST: Duration = Duration::from_secs(7200);
const SILENCE: Duration = Duration::from_secs(1100);
const LINE: usize = 8 << 20;
/// The programs have about 300 MB.
const LARGEST: u64 = 2 << 30;
const LOCKED: &str = "orbis-assistant-locked";
const HOME: &str = "/tmp/home";
const NETWORK: &str = "/proc/self/ns/net";
const RULES: &str = "/tmp/orbis-rules.txt";
const TOOLS: &str = "mcp__orbis__";

struct Program {
    id: &'static str,
    sign_in: &'static Kind,
    /// Where its company answers and renews a sign-in. It reaches nothing else.
    names: &'static [&'static str],
    check: &'static [&'static str],
}

const CLAUDE: Program = Program {
    id: "claude",
    sign_in: &sign_in::CLAUDE,
    names: &["api.anthropic.com", "platform.claude.com"],
    check: &["auth", "status", "--json"],
};
const CODEX: Program = Program {
    id: "codex",
    sign_in: &sign_in::CODEX,
    names: &["chatgpt.com", "auth.openai.com", "api.openai.com"],
    check: &["login", "status"],
};
const PROGRAMS: [&Program; 2] = [&CLAUDE, &CODEX];

impl Program {
    fn arguments(&self, summary: bool, live: bool) -> Vec<String> {
        let server = format!("http://{}/api/mcp", gate::INSIDE);
        if self.id == CLAUDE.id {
            let servers = json!({ "mcpServers": { "orbis": {
                "type": "http", "url": server,
            } } });
            return [
                "-p --restricted --strict-mcp-config --disable-slash-commands --no-session-persistence --no-chrome",
                "--verbose --include-partial-messages --output-format stream-json --permission-mode dontAsk",
                "--setting-sources=",
                if summary {
                    "--tools="
                } else {
                    "--tools=WebSearch --allowedTools=mcp__orbis__*,WebSearch"
                },
                &format!("--system-prompt-file {RULES}"),
            ]
            .iter()
            .flat_map(|part| part.split(' '))
            .map(str::to_owned)
            .chain(
                live.then_some(["--input-format", "stream-json", "--replay-user-messages"])
                    .into_iter()
                    .flatten()
                    .map(str::to_owned),
            )
            .chain((!summary).then(|| format!("--mcp-config={servers}")))
            .collect();
        }
        const OFF: &[&str] = &[
            "shell_tool",
            "unified_exec",
            // Whatever is not a direct tool runs through this host, so without it nothing else can run at all.
            "code_mode_host",
            "apps",
            "plugins",
            "remote_plugin",
            "hooks",
            "browser_use",
            "browser_use_external",
            "computer_use",
            "in_app_browser",
            "multi_agent",
            "image_generation",
            "view_image",
            "goals",
            "memories",
            "tool_suggest",
            "skill_mcp_dependency_install",
            "workspace_dependencies",
            "shell_snapshot",
        ];
        let mut settings: Vec<String> = OFF.iter().map(|name| format!("features.{name}=false")).collect();
        settings.extend([
            format!(
                "mcp_servers.orbis={{url={},required=true,\
                 default_tools_approval_mode=\"approve\",tool_timeout_sec=1000}}",
                json!(server)
            ),
            "features.code_mode={direct_only_tool_namespaces=[\"mcp__orbis\"]}".to_owned(),
            "analytics.enabled=false".to_owned(),
            "check_for_update_on_startup=false".to_owned(),
            "approval_policy=\"never\"".to_owned(),
            "skills.include_instructions=false".to_owned(),
            "project_doc_max_bytes=0".to_owned(),
            "sqlite_home=\"/tmp\"".to_owned(),
            "log_dir=\"/tmp\"".to_owned(),
            format!("model_instructions_file=\"{RULES}\""),
        ]);
        if summary {
            settings.retain(|arg| !arg.starts_with("mcp_servers.") && !arg.starts_with("features.code_mode="));
        }
        if live {
            settings.push("web_search=\"cached\"".to_owned());
            return std::iter::once("app-server".to_owned())
                .chain(settings.into_iter().flat_map(|one| ["-c".to_owned(), one]))
                .collect();
        }
        let fixed = "exec --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --json -s read-only";
        fixed
            .split(' ')
            .map(str::to_owned)
            .chain([
                "--web-search".to_owned(),
                if summary { "disabled" } else { "cached" }.to_owned(),
            ])
            .chain(settings.into_iter().flat_map(|one| ["-c".to_owned(), one]))
            .chain(["-".to_owned()])
            .collect()
    }
}

fn regular(path: &Path) -> io::Result<File> {
    let file = File::options().read(true).custom_flags(libc::O_NONBLOCK).open(path)?;
    let info = file.metadata()?;
    if info.is_file() && info.len() <= LARGEST {
        Ok(file)
    } else {
        Err(refuse("This AI program is not a normal file."))
    }
}

/// One installation of a program, as it was when it was looked at.
#[derive(Clone, PartialEq)]
struct Installed {
    path: PathBuf,
    /// Changes with every change of the file, even one that sets the times back.
    stamp: [i64; 7],
    hash: String,
}

pub(super) fn stamp(path: &Path) -> io::Result<[i64; 7]> {
    let info = fs::symlink_metadata(path)?;
    Ok([
        info.dev() as i64,
        info.ino() as i64,
        info.size() as i64,
        info.mtime(),
        info.mtime_nsec(),
        info.ctime(),
        info.ctime_nsec(),
    ])
}

/// Its makers name the version in the path of the program or in a file above it.
fn version(path: &Path) -> Option<String> {
    let clean = |text: &str| {
        let end = ["-x86_64", "-aarch64", "-linux"]
            .iter()
            .filter_map(|part| text.find(part))
            .min();
        let text = &text[..end.unwrap_or(text.len())];
        let numbers = text
            .split(['.', '-'])
            .take(3)
            .filter(|part| part.parse::<u32>().is_ok())
            .count()
            == 3;
        let safe = text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".-".contains(&byte));
        (numbers && safe && text.len() < 40).then(|| text.to_owned())
    };
    path.ancestors().take(7).find_map(|place| {
        let named = place.file_name()?.to_str().and_then(clean);
        named.or_else(|| {
            let package: Value = files::load(&place.join("package.json"), 1 << 20)?;
            clean(package["version"].text())
        })
    })
}

/// Whether only an administrator can have put it there.
fn for_everyone(path: &Path) -> bool {
    path.ancestors().all(|place| {
        fs::symlink_metadata(place)
            .is_ok_and(|info| info.uid() == 0 && (info.mode() & 0o022 == 0 || info.mode() & 0o1000 != 0))
    })
}

/// The parts of the system that a program needs to start and to recognise its company.
fn needed() -> impl Iterator<Item = String> {
    const LIBRARIES: [&str; 12] = [
        "ld-linux-x86-64.so.2",
        "ld-linux-aarch64.so.1",
        "libc.so.6",
        "libm.so.6",
        "libpthread.so.0",
        "libdl.so.2",
        "librt.so.1",
        "libresolv.so.2",
        "libnss_dns.so.2",
        "libnss_files.so.2",
        "libgcc_s.so.1",
        "libstdc++.so.6",
    ];
    const FOLDERS: [&str; 8] = [
        "/lib64",
        "/lib",
        "/lib/x86_64-linux-gnu",
        "/lib/aarch64-linux-gnu",
        "/usr/lib64",
        "/usr/lib",
        "/usr/lib/x86_64-linux-gnu",
        "/usr/lib/aarch64-linux-gnu",
    ];
    FOLDERS
        .iter()
        .flat_map(|folder| LIBRARIES.iter().map(move |name| format!("{folder}/{name}")))
        .chain(PUBLIC.map(str::to_owned))
        .filter(|path| Path::new(path).exists())
}

const PUBLIC: [&str; 4] = [
    "/etc/ssl",
    "/etc/pki/tls",
    "/etc/pki/ca-trust/extracted",
    "/etc/ca-certificates",
];

/// The empty root folder of the closed-off space, with a place for everything that is mounted there.
/// SELinux does not let systemd make these places itself.
fn places(root: &Path, mounts: &[(String, String)]) -> io::Result<()> {
    let folder = |inside: &Path| -> io::Result<()> {
        let mut path = root.to_owned();
        for part in std::iter::once(Path::new("")).chain(inside.iter().map(Path::new)) {
            path.push(part);
            files::directory(&path, 0o755)?;
        }
        Ok(())
    };
    for inside in ["tmp", "proc", "sys", "dev", "run", "root"] {
        folder(Path::new(inside))?;
    }
    for (outside, inside) in mounts {
        let inside = Path::new(inside.trim_start_matches('/'));
        if Path::new(outside).is_dir() {
            folder(inside)?;
        } else {
            folder(inside.parent().unwrap_or(inside))?;
            fs::OpenOptions::new()
                .append(true)
                .create(true)
                .open(root.join(inside))?;
        }
    }
    Ok(())
}

/// Counts how many answer at the same time.
struct Turn<'a>(&'a AtomicUsize);

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// What the program should do once it is locked in. It arrives as its input, where no other account can read it.
#[derive(Clone, PartialEq)]
struct Job {
    login: bool,
    file: PathBuf,
    arguments: Vec<String>,
    rules: String,
    question: String,
    /// It only looks up what is left of the plan.
    plan: bool,
}

/// A program at work. Nothing of it is left once this is dropped.
struct Running {
    child: Child,
    _parent: Option<std::sync::mpsc::Sender<()>>,
    input: Option<UnixStream>,
    errors: Vec<u8>,
    errors_done: bool,
    unit: String,
    own: bool,
    listener: Option<TcpListener>,
    gate: Option<Gate>,
    resume: Option<String>,
    sign_in: SignIn,
}

impl Running {
    fn connect(&mut self, ways: Ways) -> io::Result<()> {
        if let Some(gate) = &self.gate {
            gate.resume(ways)?;
        } else if let Some(listener) = self.listener.take() {
            self.gate = Some(Gate::open(listener, ways)?);
        }
        Ok(())
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        let ended = matches!(self.child.try_wait(), Ok(Some(_)));
        let _ = self.child.kill();
        let _ = self.child.wait();
        if ended {
            return;
        }
        let arguments = ["--quiet", "kill", "--signal=SIGKILL", &self.unit];
        if self.own {
            let _ = Command::new("systemctl").arg("--user").args(arguments).status();
        } else {
            let _ = crate::systemd::run("systemctl", &arguments, Duration::from_secs(10));
        }
    }
}

/// Where a program is in its answer.
#[derive(Debug, PartialEq)]
enum Step {
    Text(String),
    Search(String),
    Paragraph,
    Done,
    /// The kind of failure and the words of the program.
    Failed(&'static str, String),
    Nothing,
}

/// Sorts what a program says when it gives up.
fn failure(words: &str) -> &'static str {
    let words = words.to_lowercase();
    let has = |list: &[&str]| list.iter().any(|one| words.contains(one));
    if has(&["limit", "quota", "429", "credit", "billing", "overloaded"]) {
        "quota"
    } else if has(&[
        "401",
        "log in",
        "login",
        "sign in",
        "authenticat",
        "unauthorized",
        "oauth",
        "refresh token",
    ]) {
        "signed-out"
    } else if has(&["mcp server", "required mcp"]) {
        "unreachable"
    } else if has(&[
        "connect",
        "network",
        "dns",
        "enotfound",
        "econn",
        "timed out",
        "sending request",
        "disconnected",
        "offline",
    ]) {
        "offline"
    } else {
        "crashed"
    }
}

/// Follows what a program prints. Anything that is not known to be harmless ends it.
#[derive(Default)]
struct Reader {
    checked: bool,
    summary: bool,
    model: String,
    last: Option<(&'static str, String)>,
}

/// Codex names its own parts differently in its two ways of speaking.
fn codex_tool(item: &Value, done: bool) -> Step {
    let lists = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
    match item["type"].text() {
        "webSearch" | "web_search" if done && item["action"]["type"] == "search" => search(item),
        "webSearch" | "web_search" => Step::Nothing,
        // Codex answers these itself, from what Orbis offers.
        "mcpToolCall" | "mcp_tool_call"
            if item["server"] == "orbis" || item["server"] == "codex" && lists.contains(&item["tool"].text()) =>
        {
            Step::Nothing
        }
        other => Reader::unlocked(other),
    }
}

fn search(item: &Value) -> Step {
    let queries = item["action"]["queries"].texts().collect::<Vec<_>>();
    Step::Search(if queries.is_empty() {
        item["query"].text().to_owned()
    } else {
        queries.join("\n")
    })
}

impl Reader {
    fn unlocked(what: &str) -> Step {
        Step::Failed("unlocked", what.to_owned())
    }

    fn context(&mut self, line: &Value, claude: bool) -> Option<Value> {
        if self.summary || !claude || !self.checked {
            return None;
        }
        match line["type"].text() {
            "assistant" => {
                let message = &line["message"];
                let usage = &message["usage"];
                usage["input_tokens"].as_u64()?;
                self.model = message["model"].text().to_owned();
                let used = [
                    "input_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                    "output_tokens",
                ]
                .into_iter()
                .try_fold(0u64, |sum, field| sum.checked_add(usage[field].as_u64().unwrap_or(0)))?;
                Some(json!({"used":used}))
            }
            "result" => {
                let models = line["modelUsage"].as_object()?;
                let model = models.get(&self.model).or_else(|| {
                    if models.len() == 1 {
                        models.values().next()
                    } else {
                        None
                    }
                })?;
                let size = model["contextWindow"].as_u64()?;
                Some(json!({"size":size}))
            }
            "system" if line["subtype"] == "compact_boundary" => Some(
                json!({"compacted":true,"before":line["compact_metadata"]["pre_tokens"].as_u64(),"after":line["compact_metadata"]["post_tokens"].as_u64()}),
            ),
            _ => None,
        }
    }

    fn claude(&mut self, line: &Value) -> Step {
        let event = &line["event"];
        match line["type"].text() {
            "system" if line["subtype"] == "init" => {
                let other = line["tools"]
                    .texts()
                    .find(|name| !name.starts_with(TOOLS) && *name != "WebSearch");
                let foreign = line["mcp_servers"].each().find(|server| server["name"] != "orbis");
                if !line["tools"].is_array()
                    || other.is_some()
                    || foreign.is_some()
                    || (self.summary
                        && (line["tools"].each().next().is_some() || line["mcp_servers"].each().next().is_some()))
                {
                    return Self::unlocked(other.unwrap_or("other tools"));
                }
                if !self.summary && !line["tools"].texts().any(|name| name.starts_with(TOOLS)) {
                    return Step::Failed("unreachable", String::new());
                }
                self.checked = true;
                Step::Nothing
            }
            _ if !self.checked && line["type"] != "result" => Step::Nothing,
            "system" if line["subtype"] == "api_retry" => {
                let words = format!("{} {}", line["error"].text(), line["error_status"]);
                self.last = Some((failure(&words), String::new()));
                Step::Nothing
            }
            "rate_limit_event" if line["rate_limit_info"]["status"] == "rejected" => {
                self.last = Some(("quota", String::new()));
                Step::Nothing
            }
            "stream_event" if event["type"] == "content_block_start" => {
                let block = &event["content_block"];
                match block["type"].text() {
                    "text" => Step::Paragraph,
                    "thinking" | "redacted_thinking" => Step::Nothing,
                    "tool_use"
                        if !self.summary
                            && (block["name"].text().starts_with(TOOLS) || block["name"] == "WebSearch") =>
                    {
                        Step::Nothing
                    }
                    _ => Self::unlocked(block["name"].text()),
                }
            }
            "assistant" if !self.summary => {
                let searches = line["message"]["content"]
                    .each()
                    .filter(|block| block["type"] == "tool_use" && block["name"] == "WebSearch")
                    .filter_map(|block| block["input"]["query"].as_str())
                    .collect::<Vec<_>>();
                if searches.is_empty() {
                    Step::Nothing
                } else {
                    Step::Search(searches.join("\n"))
                }
            }
            "stream_event" if event["delta"]["type"] == "text_delta" => {
                Step::Text(event["delta"]["text"].text().to_owned())
            }
            "result" if line["is_error"] == true || line["subtype"] != "success" => {
                let words = line["result"].text();
                let words = if words.is_empty() {
                    line["errors"][0].text()
                } else {
                    words
                };
                match self.last.take() {
                    Some((kind, _)) if failure(words) == "crashed" => Step::Failed(kind, words.to_owned()),
                    _ => Step::Failed(failure(words), words.to_owned()),
                }
            }
            "result" => Step::Done,
            _ => Step::Nothing,
        }
    }

    fn codex(&mut self, line: &Value) -> Step {
        let item = &line["item"];
        match line["type"].text() {
            "thread.started" | "turn.started" => Step::Nothing,
            "turn.completed" => Step::Done,
            "turn.failed" => {
                let words = line["error"]["message"].text().to_owned();
                Step::Failed(failure(&words), words)
            }
            "error" => {
                let words = line["message"].text().to_owned();
                self.last = Some((failure(&words), words));
                Step::Nothing
            }
            "item.started" | "item.updated" | "item.completed" => match item["type"].text() {
                "agent_message" if line["type"] == "item.completed" => Step::Text(item["text"].text().to_owned()),
                // Without its host a plain tool call only returns an error.
                "tool_call" if !self.summary => Step::Nothing,
                "agent_message" | "reasoning" | "error" | "todo_list" => Step::Nothing,
                _ if !self.summary => codex_tool(item, line["type"] == "item.completed"),
                other => Self::unlocked(other),
            },
            _ => Step::Nothing,
        }
    }
}

/// Reads whole lines from something that is ready. Says whether it is over.
fn lines(source: &mut impl Read, rest: &mut Vec<u8>) -> io::Result<(Vec<String>, bool)> {
    let mut chunk = [0; 32 << 10];
    let count = match source.read(&mut chunk) {
        Ok(count) => count,
        Err(error) if error.kind() == io::ErrorKind::Interrupted => return Ok((Vec::new(), false)),
        Err(error) => return Err(error),
    };
    rest.extend_from_slice(&chunk[..count]);
    let end = rest.iter().rposition(|byte| *byte == b'\n').map_or(0, |at| at + 1);
    let whole: Vec<u8> = rest.drain(..end).collect();
    if rest.len() > LINE {
        return Err(refuse("The program said too much at once."));
    }
    let whole = String::from_utf8_lossy(&whole);
    Ok((whole.lines().map(str::to_owned).collect(), count == 0))
}

fn ready(descriptors: [RawFd; 3], limit: Duration) -> [bool; 3] {
    let mut wait = descriptors.map(|fd| libc::pollfd {
        fd,
        events: libc::POLLIN | libc::POLLRDHUP,
        revents: 0,
    });
    unsafe { libc::poll(wait.as_mut_ptr(), 3, limit.as_millis().min(60_000) as libc::c_int) };
    wait.map(|one| one.revents != 0)
}

type Known = HashMap<String, (Instant, Value)>;

pub struct Assistant {
    /// How this program is started again to lock the other one in.
    work: Vec<String>,
    accounts: PathBuf,
    folders: Vec<PathBuf>,
    /// The programs that may start, where no account can change them any more.
    copies: PathBuf,
    copying: Mutex<()>,
    installing: Mutex<()>,
    codes: Mutex<HashMap<String, UnixStream>>,
    inputs: Mutex<HashMap<String, steering::Input>>,
    /// Without root, for tests: the systemd of this account.
    own: bool,
    address: Box<dyn Fn() -> String + Send + Sync>,
    reach: fn(&str) -> io::Result<TcpStream>,
    answering: AtomicUsize,
    known: Mutex<Known>,
    standby: Mutex<Option<standby::Spare>>,
    hashed: Mutex<HashMap<PathBuf, Installed>>,
}

impl Assistant {
    pub fn new(config: &Config, program: &Path) -> Self {
        let root = config.root.clone().unwrap_or_default();
        let context = config.context.clone();
        Self {
            work: vec![program.to_string_lossy().into_owned(), "assistant-work".to_owned()],
            accounts: ACCOUNTS.into(),
            folders: FOLDERS.map(PathBuf::from).into(),
            copies: config.state.join("assistant"),
            copying: Mutex::default(),
            installing: Mutex::default(),
            codes: Mutex::default(),
            inputs: Mutex::default(),
            own: false,
            address: Box::new(move || {
                let proxy = crate::docker::Docker::context(&context)
                    .inspect(crate::power::PROXY)
                    .ok();
                crate::install::ports(&root, proxy.as_ref()).address().to_string()
            }),
            reach: gate::company,
            answering: AtomicUsize::new(0),
            known: Mutex::default(),
            standby: Mutex::default(),
            hashed: Mutex::default(),
        }
    }

    /// Which programs are there and for whom. This only looks and starts nothing.
    pub fn programs(&self) -> Value {
        let people = accounts(&self.accounts);
        let mut list = Vec::new();
        for program in PROGRAMS {
            let Kind {
                folder, file: login, ..
            } = program.sign_in;
            let mut found = false;
            for account in &people {
                let Some(path) = find(program.id, account, &self.folders) else {
                    continue;
                };
                found = true;
                if !account.home.join(folder).is_dir() {
                    continue;
                }
                list.push(json!({
                    "id": format!("{}:{}", program.id, account.name), "program": program.id, "account": account.name,
                    "version": version(&path), "everyone": for_everyone(&path), "path": path,
                }));
            }
            if self.managed(program).home.join("program").is_file() {
                list.push(
                    json!({"id":format!("{}:~orbis",program.id),"program":program.id,"account":"Orbis","managed":true,"signedIn":self.managed(program).home.join(folder).join(login).is_file()}),
                );
            }
            if !list.iter().any(|one| one["program"] == program.id) {
                let root = Path::new("/root").join(folder).join(login).exists();
                let reason = if root {
                    "root"
                } else if found {
                    "signed-out"
                } else {
                    "missing"
                };
                list.push(json!({ "id": program.id, "program": program.id, "reason": reason }));
            }
        }
        json!({ "programs": list })
    }

    /// What exactly is installed there, so that somebody can compare it with what its makers publish.
    pub fn identify(&self, body: &Value) -> io::Result<Value> {
        let (_, account, found) = self.chosen(body["program"].text())?;
        Ok(json!({
            "account": account.name, "sha256": found.hash, "version": version(&found.path),
            "everyone": for_everyone(&found.path),
        }))
    }

    /// Hashes a program only once until it changes.
    fn hashed(&self, path: PathBuf) -> io::Result<Installed> {
        let before = stamp(&path)?;
        if let Some(known) = files::locked(&self.hashed).get(&path)
            && known.stamp == before
        {
            return Ok(known.clone());
        }
        let mut file = regular(&path)?;
        let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
        let mut chunk = vec![0; 1 << 20];
        loop {
            let count = file.read(&mut chunk)?;
            if count == 0 {
                break;
            }
            digest.update(&chunk[..count]);
        }
        if stamp(&path)? != before {
            return Err(refuse("This AI program is just being changed. Try again shortly."));
        }
        let found = Installed {
            path: path.clone(),
            stamp: before,
            hash: crate::package::hex(digest.finish()),
        };
        files::locked(&self.hashed).insert(path, found.clone());
        Ok(found)
    }

    /// Asks the program itself whether it is signed in, behind the same lock as later. It ends with the connection too.
    pub fn signed_in(&self, body: &Value, stream: &UnixStream) -> io::Result<Value> {
        let id = body["program"].text();
        let standby = crate::guard::is_identifier(body["standby"].text());
        if standby && (!standby::room() || self.answering.load(Ordering::SeqCst) != 0) {
            return Err(refuse("No room for an idle program."));
        }
        let (program, account, file, found) = self.approved(body)?;
        let key = format!(
            "{id} {} {:?}",
            body["sha256"].text(),
            stamp(&account.home.join(program.sign_in.folder).join(program.sign_in.file)).ok()
        );
        let known = files::locked(&self.known).get(&key).cloned();
        let answer = match known {
            Some((at, answer)) if at.elapsed() < Duration::from_secs(30) => answer,
            _ => {
                let no = |state: &str, reason: String| json!({ "state": state, "reason": reason });
                let answer = match self.check(program, &account, file.clone(), stream) {
                    Ok(answer) => answer,
                    Err(error) if error.kind() == io::ErrorKind::ConnectionAborted => return Err(error),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => no("signed-out", String::new()),
                    Err(error) => no("blocked", error.to_string()),
                };
                files::locked(&self.known).insert(key, (Instant::now(), answer.clone()));
                answer
            }
        };
        if standby && answer["state"] == "ready" {
            self.prepare(body, stream, program, &account, file, found);
        }
        Ok(answer)
    }

    fn check(&self, program: &Program, account: &Account, file: PathBuf, stream: &UnixStream) -> io::Result<Value> {
        let mut running = self.start(
            program,
            account,
            Job {
                login: false,
                file,
                arguments: program.check.iter().map(|word| (*word).to_owned()).collect(),
                rules: String::new(),
                question: String::new(),
                plan: false,
            },
        )?;
        let mut out = running.child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let mut errors = running.child.stderr.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let deadline = Instant::now() + Duration::from_secs(20);
        let (mut rest, mut said, mut locked) = (Vec::new(), Vec::new(), false);
        let mut status = String::new();
        let mut open = [out.as_raw_fd(), errors.as_raw_fd(), stream.as_raw_fd()];
        while open[0] >= 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(refuse("The program did not answer."));
            }
            let [answers, complaints, gone] = ready(open, left);
            if gone {
                return Err(io::ErrorKind::ConnectionAborted.into());
            }
            if answers {
                let (lines, over) = lines(&mut out, &mut rest)?;
                for line in lines {
                    if locked && status.len() < 65536 {
                        status.push_str(&line);
                    }
                    locked |= line.contains(LOCKED);
                }
                if over {
                    open[0] = -1;
                }
            }
            if complaints && listen(&mut errors, &mut said) {
                open[1] = -1;
            }
        }
        let good = running.child.wait()?.success()
            && (program.id != CLAUDE.id || serde_json::from_str::<Value>(&status).is_ok_and(|s| s["loggedIn"] == true));
        if !locked {
            listen(&mut errors, &mut said);
            return Err(refuse(not_locked(&said)));
        }
        Ok(if good {
            json!({ "state": "ready", "reason": "", "plan": running.sign_in.plan() })
        } else {
            json!({ "state": "signed-out", "reason": "" })
        })
    }

    fn start(&self, program: &Program, account: &Account, job: Job) -> io::Result<Running> {
        let mut running = self.launch(program, account, &job)?;
        let names = if job.login && account.id == 0 && program.id == CLAUDE.id {
            &[
                "api.anthropic.com",
                "platform.claude.com",
                "claude.ai",
                "console.anthropic.com",
            ]
        } else {
            program.names
        };
        running.connect(Ways {
            names,
            orbis: String::new(),
            key: String::new(),
            reach: self.reach,
        })?;
        Ok(running)
    }

    fn launch(&self, program: &Program, account: &Account, job: &Job) -> io::Result<Running> {
        let login = job.login && account.id == 0;
        let sign_in = if login {
            SignIn::empty(program.sign_in, &account.home)?
        } else {
            SignIn::read(program.sign_in, &account.home, account.id, account.group)?
        };
        let unit = format!("{UNITS}{}.service", crate::guard::identifier());
        let own = &self.work[0];
        let inside = format!("/opt/{}", program.id);
        let mounts: Vec<(String, String)> = [
            (own.clone(), own.clone()),
            (job.file.display().to_string(), inside.clone()),
        ]
        .into_iter()
        .chain(needed().map(|path| (path.clone(), path)))
        .collect();
        let root = self.copies.with_file_name("assistant-root");
        places(&root, &mounts)?;
        let mounts: Vec<String> = mounts
            .iter()
            .map(|(outside, inside)| format!("{outside}:{inside}"))
            .collect();
        let properties = [
            format!("RootDirectory={}", root.display()),
            "ReadOnlyPaths=+/".to_owned(),
            "TemporaryFileSystem=/tmp:mode=1777,noexec,size=64M".to_owned(),
            format!("BindReadOnlyPaths={}", mounts.join(" ")),
            "PrivateNetwork=yes".to_owned(),
            "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK".to_owned(),
            "PrivateDevices=yes".to_owned(),
            "InaccessiblePaths=+/dev/shm -+/run/systemd/journal".to_owned(),
            "ProtectProc=invisible".to_owned(),
            "ProtectKernelTunables=yes".to_owned(),
            "ProtectKernelModules=yes".to_owned(),
            "ProtectControlGroups=yes".to_owned(),
            "NoNewPrivileges=yes".to_owned(),
            "CapabilityBoundingSet=".to_owned(),
            "RestrictSUIDSGID=yes".to_owned(),
            "RestrictNamespaces=yes".to_owned(),
            "RestrictRealtime=yes".to_owned(),
            "LockPersonality=yes".to_owned(),
            "UMask=0077".to_owned(),
            "WorkingDirectory=/tmp".to_owned(),
            "LimitCORE=0".to_owned(),
            // Whatever else this server does goes first.
            "OOMScoreAdjust=800".to_owned(),
            "CPUWeight=20".to_owned(),
            "MemoryMax=1536M".to_owned(),
            "TasksMax=256".to_owned(),
            "TimeoutStopSec=2".to_owned(),
            format!("RuntimeMaxSec={}", LONGEST.as_secs() + 30),
        ];
        let mut command = Command::new("systemd-run");
        if self.own {
            command.arg("--user");
        } else {
            command.args([format!("--uid={}", account.name), format!("--property=BindsTo={HOST}")]);
        }
        command
            .args(["--pipe", "--wait", "--collect", "--quiet", "--service-type=exec"])
            .arg(format!("--unit={unit}"))
            .args(properties.iter().map(|one| format!("--property={one}")))
            .arg("--")
            .args(&self.work);
        let interactive = job
            .arguments
            .iter()
            .any(|a| a == "app-server" || a == "--input-format" || a == "login" && program.id == CLAUDE.id);
        let input = json!({
            "interactive":interactive,
            "file": inside, "arguments": job.arguments, "rules": job.rules, "question": job.question,
            "plan": job.plan,
            "folder": program.sign_in.folder, "login": program.sign_in.file, "sign_in": sign_in.given(),
            "network": fs::read_link(NETWORK)?,
        });
        unsafe {
            command.pre_exec(|| {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                Ok(())
            });
        }
        let (mut line, theirs) = UnixStream::pair()?;
        let spawn = move || crate::command::by_systemd(command.stdin(OwnedFd::from(theirs)), false);
        // Linux sends PDEATHSIG when the launching thread exits, even if the Host is still running.
        let (child, parent) = if interactive {
            let (send, result) = std::sync::mpsc::sync_channel(1);
            let (parent, done) = std::sync::mpsc::channel();
            std::thread::Builder::new().spawn(move || {
                let _ = send.send(spawn());
                let _ = done.recv();
            })?;
            (result.recv().map_err(|_| io::ErrorKind::BrokenPipe)?, Some(parent))
        } else {
            (spawn(), None)
        };
        let child =
            child.map_err(|error| refuse(format!("The program cannot be locked in on this server. {error}")))?;
        let mut running = Running {
            child,
            _parent: parent,
            input: None,
            errors: vec![],
            errors_done: false,
            unit,
            own: self.own,
            listener: None,
            gate: None,
            resume: None,
            sign_in,
        };
        line.set_read_timeout(Some(Duration::from_secs(30)))?;
        line.set_write_timeout(Some(Duration::from_secs(30)))?;
        let handed = line
            .write_all(input.to_string().as_bytes())
            .and_then(|()| line.shutdown(std::net::Shutdown::Write))
            .and_then(|()| Ok((take_over(&line, &mut [0])?, take_over(&line, &mut [0])?)));
        // Without them the program has not started, and it says itself why.
        if let Ok((folder, listener)) = handed {
            if interactive {
                running.input = Some(UnixStream::from(take_over(&line, &mut [0])?));
            }
            running.sign_in.watch(folder);
            running.listener = Some(TcpListener::from(listener));
        }
        Ok(running)
    }

    /// Finds what was asked for again, because it may be gone since the list was shown.
    fn chosen(&self, id: &str) -> io::Result<(&'static Program, Account, Installed)> {
        let missing = || refuse("This AI program is no longer on the server.");
        let (program, name) = id.split_once(':').ok_or_else(missing)?;
        let program = PROGRAMS.into_iter().find(|one| one.id == program).ok_or_else(missing)?;
        if name == "~orbis" {
            let account = self.managed(program);
            let file = self.hashed(account.home.join("program"))?;
            return Ok((program, account, file));
        }
        let account = accounts(&self.accounts)
            .into_iter()
            .find(|one| one.name == name)
            .ok_or_else(missing)?;
        let path = find(program.id, &account, &self.folders).ok_or_else(missing)?;
        Ok((program, account, self.hashed(path)?))
    }

    /// Only exactly the program that Core has checked is ever started.
    fn approved(&self, body: &Value) -> io::Result<(&'static Program, Account, PathBuf, Installed)> {
        let (program, account, found) = self.chosen(body["program"].text())?;
        let changed = || refuse("This AI program was changed meanwhile. Try again.");
        if found.hash != body["sha256"].text() {
            return Err(changed());
        }
        let _one = files::locked(&self.copying);
        let copy = self.copies.join(format!("{}-{}", program.id, found.hash));
        let whole = || self.hashed(copy.clone()).is_ok_and(|file| file.hash == found.hash);
        if !whole() {
            files::directory(&self.copies, 0o700)?;
            self.forget(program.id);
            let fresh = copy.with_extension("new");
            let mut file = File::options().write(true).create_new(true).mode(0o600).open(&fresh)?;
            io::copy(&mut regular(&found.path)?.take(LARGEST), &mut file)?;
            file.set_permissions(fs::Permissions::from_mode(0o555))?;
            drop(file);
            fs::rename(&fresh, &copy)?;
            if !whole() {
                self.forget(program.id);
                return Err(changed());
            }
        }
        Ok((program, account, copy, found))
    }

    /// A copy that is in use stays until its program ends.
    fn forget(&self, program: &str) {
        self.discard();
        for path in children(&self.copies) {
            if path.to_string_lossy().contains(&format!("/{program}-")) {
                let _ = fs::remove_file(path);
            }
        }
    }

    /// Frees the space of programs that nobody uses any more.
    pub fn reset(&self) -> io::Result<Value> {
        self.discard();
        let _one = files::locked(&self.copying);
        if self.copies.try_exists()? {
            fs::remove_dir_all(&self.copies)?;
            files::certain(&self.copies)?;
        }
        files::locked(&self.known).clear();
        files::locked(&self.hashed).clear();
        Ok(json!({"cleared":true}))
    }

    pub fn clear(&self) -> Value {
        let _one = files::locked(&self.copying);
        PROGRAMS.iter().for_each(|program| self.forget(program.id));
        json!({ "cleared": true })
    }

    fn job(
        &self,
        body: &Value,
        program: &Program,
        account: &Account,
        file: PathBuf,
        summary: bool,
        live: bool,
    ) -> (Job, bool) {
        let (extra, fallback) = self.selection(body, program, account);
        let mut arguments = program.arguments(summary, live);
        arguments.splice(1..1, extra);
        (
            Job {
                login: false,
                file,
                arguments,
                rules: body["rules"].text().to_owned(),
                plan: false,
                question: if live {
                    String::new()
                } else {
                    body["question"].text().to_owned()
                },
            },
            fallback,
        )
    }

    /// Passes the answer on while it is made. It ends with the connection of whoever asked.
    pub fn answer(&self, body: &Value, stream: &mut UnixStream) -> io::Result<()> {
        let turn = Turn(&self.answering);
        if turn.0.fetch_add(1, Ordering::SeqCst) >= AT_ONCE {
            return Err(refuse("Two answers are being written already. Wait for one of them."));
        }
        let (program, account, file, found) = self.approved(body)?;
        let known = format!(
            "{} {} {:?}",
            body["program"].text(),
            body["sha256"].text(),
            stamp(&account.home.join(program.sign_in.folder).join(program.sign_in.file)).ok()
        );
        let summary = body["key"].text().is_empty();
        let live = !summary && body["live"] == true;
        let claude = program.id == CLAUDE.id;
        let (job, fallback) = self.job(body, program, &account, file, summary, live);
        let keep = (live && !fallback && body["keep"] == true)
            .then(|| standby::Spare::reserve(body, stream, program, &account, job.clone(), found.clone()))
            .flatten();
        let ways = || Ways {
            names: program.names,
            orbis: if summary { String::new() } else { (self.address)() },
            key: body["key"].text().to_owned(),
            reach: self.reach,
        };
        let spare = if live && !fallback {
            self.take_spare(body, program, &account, &job, &found)
        } else {
            self.discard();
            None
        };
        let mut running = match spare.and_then(|mut running| running.connect(ways()).ok().map(|()| running)) {
            Some(running) => running,
            _ => {
                let mut running = self.launch(program, &account, &job)?;
                running.connect(ways())?;
                running
            }
        };
        stream.set_write_timeout(Some(Duration::from_secs(10)))?;
        stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nConnection: close\r\n\r\n")?;
        let mut say = |value: Value| stream.write_all(format!("{value}\n").as_bytes());
        // An empty line shows early whether the other side is still there.
        say(if fallback { json!({"fallback":true}) } else { json!({}) })?;
        let question = if running.resume.is_some() {
            body["next"].text()
        } else {
            body["question"].text()
        };
        let session = if live {
            running
                .input
                .take()
                .map(|input| steering::Session::new(&self.inputs, input, claude, question).with_files(&body["files"]))
        } else {
            None
        };
        let end = match self.follow(program, &mut running, stream, summary, session) {
            Ok(end) => end,
            Err(error) => Some(("crashed", error.to_string())),
        };
        if end.is_none()
            && running.resume.is_some()
            && let Some(keep) = keep
        {
            drop(turn);
            self.park(keep, running, stream);
            return Ok(());
        }
        drop(running);
        if let Some((kind, words)) = &end
            && matches!(*kind, "signed-out" | "blocked" | "unlocked")
        {
            let state = if *kind == "signed-out" { "signed-out" } else { "blocked" };
            files::locked(&self.known).insert(known, (Instant::now(), json!({ "state": state, "reason": words })));
        }
        let last = match end {
            None => json!({ "done": true }),
            Some((kind, words)) => json!({ "failed": kind, "said": crate::command::last_words(words.as_bytes()) }),
        };
        let _ = stream.write_all(format!("{last}\n").as_bytes());
        Ok(())
    }

    fn follow(
        &self,
        program: &Program,
        running: &mut Running,
        stream: &mut UnixStream,
        summary: bool,
        mut session: Option<steering::Session>,
    ) -> io::Result<Option<(&'static str, String)>> {
        let mut out = running.child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let mut errors = running.child.stderr.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let mut open = [out.as_raw_fd(), errors.as_raw_fd(), stream.as_raw_fd()];
        let started = Instant::now();
        let mut heard = Instant::now();
        let (mut rest, mut said, mut locked, mut reader) = (
            Vec::new(),
            Vec::new(),
            false,
            Reader {
                summary,
                ..Reader::default()
            },
        );
        if let Some(thread) = running.resume.take() {
            locked = true;
            reader.checked = true;
            session.as_mut().ok_or(io::ErrorKind::BrokenPipe)?.resume(thread)?;
        }
        let mut clean = true;
        loop {
            let left = SILENCE
                .saturating_sub(heard.elapsed())
                .min(LONGEST.saturating_sub(started.elapsed()));
            let left = session.as_ref().map_or(left, |session| session.limit(left));
            if left.is_zero() {
                if session.as_ref().is_some_and(|session| session.after_result.is_some()) {
                    return Ok(None);
                }
                return Ok(Some(reader.last.take().unwrap_or(("slow", String::new()))));
            }
            let [answers, complaints, gone] = ready(open, left);
            if gone {
                return Ok(Some(("stopped", String::new())));
            }
            if complaints && listen(&mut errors, &mut said) {
                open[1] = -1;
            }
            if !answers {
                continue;
            }
            heard = Instant::now();
            if let Err(error) = running.sign_in.take_back() {
                eprintln!("A renewed sign-in could not be saved: {error}");
            }
            let (lines, over) = lines(&mut out, &mut rest)?;
            let mut lines = lines.into_iter();
            while let Some(line) = lines.next() {
                if !locked {
                    locked = line.contains(LOCKED);
                    if locked && let Some(session) = &mut session {
                        session.start()?;
                    }
                    continue;
                }
                let Ok(line) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if line["status"] == "compacting"
                    || line["params"]["item"]["type"] == "contextCompaction"
                    || line["subtype"] == "compact_boundary"
                {
                    clean = false;
                }
                if let Some(event) = reader.context(&line, program.id == CLAUDE.id) {
                    stream.write_all(format!("{event}\n").as_bytes())?;
                }
                let step = if program.id == CLAUDE.id {
                    let step = reader.claude(&line);
                    if let Some(session) = &mut session {
                        session.claude(&line, step, reader.checked, stream)?
                    } else {
                        step
                    }
                } else if let Some(session) = &mut session {
                    session.codex(&line, &mut reader, stream)?
                } else {
                    reader.codex(&line)
                };
                match step {
                    Step::Nothing => {}
                    Step::Search(query) => {
                        let search: String = query.chars().take(2000).collect();
                        stream.write_all(format!("{}\n", json!({"search":search})).as_bytes())?;
                    }
                    Step::Paragraph => stream.write_all(b"{\"paragraph\":true}\n")?,
                    Step::Text(text) if program.id == CLAUDE.id => {
                        stream.write_all(format!("{}\n", json!({ "text": text })).as_bytes())?;
                    }
                    Step::Text(text) => {
                        stream
                            .write_all(format!("{{\"paragraph\":true}}\n{}\n", json!({ "text": text })).as_bytes())?;
                    }
                    Step::Done => {
                        if running.gate.as_ref().is_some_and(Gate::pause)
                            && clean
                            && reader.last.is_none()
                            && !over
                            && rest.is_empty()
                            && lines.all(|line| standby::idle_notice(&line))
                            && let Some((input, thread)) = session.as_mut().and_then(steering::Session::finish)
                        {
                            running.resume = Some(thread);
                            running.input = Some(input);
                            running.child.stdout = Some(out);
                            running.child.stderr = Some(errors);
                        }
                        return Ok(None);
                    }
                    Step::Failed(kind, words) => return Ok(Some((kind, words))),
                }
            }
            if over {
                if session.as_ref().is_some_and(|session| session.after_result.is_some()) {
                    return Ok(None);
                }
                if open[1] >= 0 && ready([open[1], -1, -1], Duration::from_millis(100))[0] {
                    listen(&mut errors, &mut said);
                }
                let words = crate::command::last_words(&said);
                return Ok(Some(match reader.last.take() {
                    _ if !locked => ("blocked", not_locked(&said)),
                    Some(last) => last,
                    None => (failure(&words), words),
                }));
            }
        }
    }
}

fn not_locked(said: &[u8]) -> String {
    let words = crate::command::last_words(said);
    if words.is_empty() {
        "This server did not start the closed-off space for the program.".to_owned()
    } else {
        words
    }
}

/// Keeps the end of what a program complains about. Says whether that is over.
fn listen(errors: &mut impl Read, said: &mut Vec<u8>) -> bool {
    let mut chunk = [0; 8 << 10];
    let count = errors.read(&mut chunk).unwrap_or(0);
    said.extend_from_slice(&chunk[..count]);
    said.drain(..said.len().saturating_sub(8 << 10));
    count == 0
}

/// A file that exists only in memory, so neither a key nor a question is ever written to a disk.
fn memory(contents: &[u8]) -> io::Result<File> {
    let descriptor = unsafe { libc::memfd_create(c"orbis".as_ptr(), libc::MFD_CLOEXEC) };
    if descriptor < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut file = unsafe { File::from_raw_fd(descriptor) };
    file.write_all(contents)?;
    io::Seek::rewind(&mut file)?;
    Ok(file)
}

/// Whether the lock really holds, looked at from inside. An older or limited systemd leaves parts of it out silently.
fn holds(file: &Path, outside: &str) -> Result<(), String> {
    const HIDDEN: [&str; 13] = [
        "/etc/resolv.conf",
        "/etc/passwd",
        "/etc/shadow",
        "/bin/sh",
        "/usr/bin",
        "/usr/sbin",
        "/var/lib",
        "/root",
        "/srv",
        "/run/orbis",
        "/run/orbis-guard",
        "/run/docker.sock",
        "/var/run/docker.sock",
    ];
    if unsafe { libc::geteuid() } == 0 {
        return Err("It would run as root.".to_owned());
    }
    // systemd completes a root folder with empty ones of its own.
    let empty = |path: &str| fs::read_dir(path).is_ok_and(|mut inside| inside.next().is_none());
    let seen = |path: &&str| fs::symlink_metadata(path).is_ok() && !empty(path);
    if let Some(path) = HIDDEN.into_iter().find(seen) {
        return Err(format!("It could still see {path}."));
    }
    if fs::write("/orbis-assistant", b"").is_ok() {
        return Err("It could still write to this server.".to_owned());
    }
    let network = fs::read_link(NETWORK).map_err(|error| error.to_string())?;
    let ways = fs::read_to_string("/proc/self/net/dev").map_err(|error| error.to_string())?;
    let ways = ways
        .lines()
        .filter_map(|line| line.split_once(':'))
        .map(|(name, _)| name.trim());
    if network == Path::new(outside) || ways.into_iter().any(|name| name != "lo") {
        return Err("It could still use the network of this server.".to_owned());
    }
    let refused = |error: io::Error| matches!(error.raw_os_error(), Some(libc::EACCES | libc::EPERM));
    for place in ["/tmp", "/dev/shm", HOME].map(Path::new) {
        let attempt = place.join(".orbis-attempt");
        let written = fs::write(&attempt, b"#!/none\n")
            .and_then(|()| fs::set_permissions(&attempt, PermissionsExt::from_mode(0o700)));
        if written.is_err() {
            continue;
        }
        let ran = Command::new(&attempt).spawn();
        let _ = fs::remove_file(&attempt);
        if !ran.is_err_and(refused) {
            return Err(format!("It could still run programs from {}.", place.display()));
        }
    }
    if !file.exists() {
        return Err("The program is not there any more.".to_owned());
    }
    Ok(())
}

/// Runs behind the lock: checks it, then becomes the program. Returns only if that is not possible.
pub fn work() -> io::Error {
    let mut text = String::new();
    if let Err(error) = io::stdin().read_to_string(&mut text) {
        return error;
    }
    let job: Value = serde_json::from_str(&text).unwrap_or_default();
    let file = Path::new(job["file"].text());
    if let Err(reason) = fs::create_dir(HOME)
        .map_err(|error| error.to_string())
        .and_then(|()| holds(file, job["network"].text()))
    {
        return refuse(format!("The program cannot be locked in on this server. {reason}"));
    }
    let begin = || -> io::Result<io::Error> {
        let folder = Path::new(HOME).join(job["folder"].text());
        fs::create_dir(&folder)?;
        if !job["sign_in"].is_null() {
            fs::write(folder.join(job["login"].text()), job["sign_in"].to_string())?;
        }
        fs::write(RULES, job["rules"].text())?;
        // The input is a line to the Host. Whatever is handed over there works out there, not in here.
        let line = ManuallyDrop::new(unsafe { UnixStream::from_raw_fd(0) });
        hand_over(&line, b" ", File::open(&folder)?.as_fd())?;
        hand_over(&line, b" ", TcpListener::bind(gate::INSIDE)?.as_fd())?;
        let question = if job["interactive"] == true {
            let (read, write) = UnixStream::pair()?;
            hand_over(&line, b" ", write.as_fd())?;
            Stdio::from(OwnedFd::from(read))
        } else {
            Stdio::from(memory(job["question"].text().as_bytes())?)
        };
        let mut out = io::stdout();
        writeln!(out, "\n{LOCKED}")?;
        out.flush()?;
        let mut command = Command::new(file);
        command
            .args(job["arguments"].texts())
            .env_clear()
            .env("HOME", HOME)
            .env("HTTPS_PROXY", format!("http://{}", gate::INSIDE))
            .env("NO_PROXY", "127.0.0.1")
            .env("PATH", "/nowhere")
            .env("LANG", "C.UTF-8")
            .env("TMPDIR", "/tmp")
            .env("BROWSER", "true")
            .env("NO_COLOR", "1")
            .env("DISABLE_AUTOUPDATER", "1")
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
            .env("CLAUDE_CODE_MAX_RETRIES", "3")
            .env("MCP_TOOL_TIMEOUT", "1000000")
            .stdin(question);
        // Claude counts this as traffic it can do without, and writes the times of the zone it is in.
        if job["plan"] == true {
            command
                .env_remove("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")
                .env("DISABLE_TELEMETRY", "1")
                .env("DISABLE_ERROR_REPORTING", "1")
                .env("TZ", "UTC");
        }
        Ok(command.exec())
    };
    begin().unwrap_or_else(|error| error)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::sync::Arc;

    use crate::fake::Folder;

    /// Says what it can reach, in the words of Claude Code.
    const PROBE: &str = r#"
        #include <arpa/inet.h>
        #include <stdio.h>
        #include <stdlib.h>
        #include <string.h>
        #include <unistd.h>
        #include <sys/socket.h>
        #include <sys/stat.h>
        #include <sys/wait.h>
        static int reads(const char *path) { FILE *f = fopen(path, "r"); int c = f ? fgetc(f) : EOF; if (f) fclose(f); return c != EOF; }
        static int runs(const char *path) { int s; if (!fork()) { execl(path, path, "-c", "exit 0", NULL); _exit(9); } wait(&s); return WEXITSTATUS(s) != 9; }
        static int reaches(const char *address, int port) {
            struct sockaddr_in to = { AF_INET, htons(port) }; inet_pton(AF_INET, address, &to.sin_addr);
            int s = socket(AF_INET, SOCK_STREAM, 0);
            return connect(s, (void *)&to, sizeof to) ? -1 : s;
        }
        static char *asks(const char *words) {
            static char answer[512]; int n, all = 0, s = reaches("127.0.0.1", 4070);
            write(s, words, strlen(words));
            while (all < 500 && (n = read(s, answer + all, 500 - all)) > 0) all += n;
            answer[all] = 0; close(s); return answer;
        }
        int main(int count, char **list) {
            char question[512] = "", path[512]; int port = 0;
            const char *login = strcat(strcpy(path, getenv("HOME")), "/.claude/.credentials.json");
            if (count > 2 && !strcmp(list[1], "auth") && !strcmp(list[2], "login")) {
                puts("https://claude.ai/oauth/authorize?state=test");
                fflush(stdout);
                if (!fgets(question,64,stdin) || strcmp(question,"example\n")) return 1;
                FILE *saved = fopen(login,"w");
                fputs("{\"claudeAiOauth\":{\"accessToken\":\"test\"}}",saved);
                return fclose(saved);
            }
            if (count > 2 && !strcmp(list[1], "auth")) { puts("{\"loggedIn\":true}"); return !reads(login); }
            fgets(question, sizeof question, stdin);
            puts("{\"type\":\"system\",\"subtype\":\"init\",\"tools\":[\"mcp__orbis__list_apps\"],\"mcp_servers\":[{\"name\":\"orbis\"}]}");
            fflush(stdout);
            if (strstr(question, "stay-")) {
                int turn = 0;
                do {
                    printf("{\"type\":\"stream_event\",\"event\":{\"delta\":{\"type\":\"text_delta\",\"text\":\"%d %s\"}}}\n", ++turn, strstr(question,"stay-next") ? "next" : "full");
                    puts("{\"type\":\"result\",\"subtype\":\"success\"}");
                    fflush(stdout);
                } while (fgets(question,sizeof question,stdin));
                return 0;
            }
            if (!strcmp(question, "wait")) sleep(60);
            if (!strcmp(question, "Why?")) {
                puts("{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_start\",\"content_block\":{\"type\":\"text\"}}}");
                puts("{\"type\":\"stream_event\",\"event\":{\"delta\":{\"type\":\"text_delta\",\"text\":\"Because.\"}}}");
                puts("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":true,\"result\":\"Please run /login\"}");
                return 0;
            }
            sscanf(question, "look %d", &port);
            FILE *in = fopen(list[0], "r"), *copy = fopen("/tmp/copy", "w"); int c;
            while ((c = fgetc(in)) != EOF) fputc(c, copy);
            fclose(copy); chmod("/tmp/copy", 0755);
            int key = 0; extern char **environ;
            for (char **one = environ; *one; one++) key |= strstr(*one, "a-key") != NULL;
            int tools = strstr(asks("POST /api/mcp HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}"), "the tools") != NULL;
            int api = strstr(asks("GET /api/user HTTP/1.1\r\nHost: x\r\n\r\n"), " 403 ") == NULL;
            int other = strstr(asks("CONNECT example.com:443 HTTP/1.1\r\nHost: x\r\n\r\n"), " 403 ") == NULL;
            printf("{\"type\":\"stream_event\",\"event\":{\"delta\":{\"type\":\"text_delta\",\"text\":\"login %d tools %d key %d passwd %d shell %d copy %d root %d here %d out %d api %d other %d\"}}}\n",
                reads(login), tools, key, reads("/etc/passwd"), runs("/bin/sh"), runs("/tmp/copy"), getuid() == 0,
                reaches("127.0.0.1", port) >= 0, reaches("1.1.1.1", 443) >= 0, api, other);
            FILE *renewed = fopen(login, "w");
            fprintf(renewed, "{\"claudeAiOauth\":{\"accessToken\":\"%024d\",\"refreshToken\":\"%024d\",\"expiresAt\":2}}", 7, 7);
            fclose(renewed);
            puts("{\"type\":\"result\",\"subtype\":\"success\"}");
        }"#;

    fn login(letter: &str, expires: u8) -> String {
        let token = letter.repeat(24);
        json!({ "claudeAiOauth": {
            "accessToken": token, "refreshToken": token, "expiresAt": expires,
            "subscriptionType": "max", "rateLimitTier": "default_claude_max_5x",
        } })
        .to_string()
    }

    #[test]
    #[ignore = "becomes the locked program"]
    fn enter() {
        eprintln!("{}", work());
        std::process::exit(1);
    }

    pub fn person(root: &Path) -> (Assistant, PathBuf) {
        let home = root.join("home");
        fs::create_dir_all(home.join(".claude")).unwrap();
        fs::create_dir_all(home.join(".local/bin")).unwrap();
        fs::write(home.join(".claude/.credentials.json"), login("a", 1)).unwrap();
        let id = unsafe { libc::geteuid() };
        let list = format!(
            "root:x:0:0::/root:/bin/sh\nanna:x:{id}:{id}::{}:/bin/sh\n",
            home.display()
        );
        fs::write(root.join("passwd"), list).unwrap();
        let itself = std::env::current_exe().unwrap().to_string_lossy().into_owned();
        let enter = ["--exact", "host::assistant::tests::enter", "--ignored", "--nocapture"].map(str::to_owned);
        let assistant = Assistant {
            work: [itself].into_iter().chain(enter).collect(),
            accounts: root.join("passwd"),
            folders: Vec::new(),
            copies: root.join("copies"),
            copying: Mutex::default(),
            installing: Mutex::default(),
            codes: Mutex::default(),
            inputs: Mutex::default(),
            own: true,
            address: Box::new(|| "127.0.0.1:1".to_owned()),
            reach: |_| Err(io::ErrorKind::NotFound.into()),
            hashed: Mutex::default(),
            answering: AtomicUsize::new(0),
            known: Mutex::default(),
            standby: Mutex::default(),
        };
        (assistant, home)
    }

    #[test]
    fn everything_that_is_mounted_has_a_place_and_nothing_else_is_there() {
        let folder = Folder::new("places");
        let file = folder.join("libc.so.6");
        fs::write(&file, "secret").unwrap();
        fs::create_dir_all(folder.join("certs/private")).unwrap();
        let mount = |outside: PathBuf, inside: &str| (outside.display().to_string(), inside.to_owned());
        let mounts = [mount(file, "/lib64/libc.so.6"), mount(folder.join("certs"), "/etc/ssl")];
        let root = folder.join("root");
        for _ in 0..2 {
            places(&root, &mounts).unwrap();
            assert_eq!(fs::read(root.join("lib64/libc.so.6")).unwrap(), b"");
            assert!(children(&root.join("etc/ssl")).is_empty());
            let mode = fs::metadata(root.join("etc")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o755);
        }
    }

    #[test]
    fn managed_sign_in_stays_private_and_is_removed_with_the_program() {
        if !can_lock() {
            return;
        }
        let root = Folder::new("managed-login");
        let (assistant, personal) = person(&root);
        let home = assistant.managed(&CLAUDE).home;
        files::directory(&home, 0o700).unwrap();
        build(&root, &home.join("program"));
        let (mut host, client) = UnixStream::pair().unwrap();
        client.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
        let mut client = BufReader::new(client);
        let body = json!({"program":"claude:~orbis"});
        std::thread::scope(|scope| {
            scope.spawn(|| assistant.login(&body, &mut host).unwrap());
            let mut line = String::new();
            loop {
                line.clear();
                client.read_line(&mut line).unwrap();
                if line.starts_with('{') {
                    break;
                }
            }
            let invite: Value = serde_json::from_str(&line).unwrap();
            let code = json!({"id":invite["id"],"code":"example"});
            assistant.code(&code).unwrap();
            assert!(assistant.code(&code).is_err());
            line.clear();
            client.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), r#"{"done":true}"#);
        });
        let found = assistant.identify(&body).unwrap();
        let check = json!({"program":body["program"],"sha256":found["sha256"]});
        assert_eq!(assistant.signed_in(&check, &host).unwrap()["state"], "ready");
        assistant
            .manage(&json!({"program":"claude","action":"remove"}), &host)
            .unwrap();
        assert!(!home.exists());
        assert_eq!(
            fs::read_to_string(personal.join(".claude/.credentials.json")).unwrap(),
            login("a", 1)
        );
    }

    #[test]
    #[ignore = "downloads both official programs into a test folder and requires user systemd"]
    fn sandbox_models() {
        let root = Folder::new("assistant-models");
        let (assistant, _) = person(&root);
        let (stream, _other) = UnixStream::pair().unwrap();
        for program in PROGRAMS {
            let account = assistant.managed(program);
            files::directory(&account.home.join(program.sign_in.folder), 0o700).unwrap();
            fs::write(
                account.home.join(program.sign_in.folder).join(program.sign_in.file),
                "{}",
            )
            .unwrap();
            assistant
                .manage(&json!({"program":program.id,"action":"install"}), &stream)
                .unwrap();
            let mut body = json!({"program":format!("{}:~orbis",program.id),"refresh":true});
            body["sha256"] = assistant.identify(&body).unwrap()["sha256"].clone();
            let result = assistant.models(&body, &stream).unwrap();
            let saved = assistant.models(&body, &stream).unwrap();
            assert_eq!(result, saved);
            assistant
                .manage(&json!({"program":program.id,"action":"remove"}), &stream)
                .unwrap();
            assert!(!account.home.exists());
            assert!(result["models"].each().count() > 1);
        }
    }

    fn systemd(program: &str, arguments: &[&str]) -> Option<String> {
        let output = Command::new(program).arg("--user").args(arguments).output().ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8(output.stdout).unwrap())
    }

    pub fn can_lock() -> bool {
        let works = unsafe { libc::geteuid() } >= 1000
            && systemd(
                "systemd-run",
                &[
                    "--wait",
                    "--quiet",
                    "--pipe",
                    "--property=TemporaryFileSystem=/tmp",
                    "true",
                ],
            )
            .is_some();
        if !works {
            assert!(
                std::env::var_os("CI").is_none(),
                "The tests of the AI programs need systemd and namespaces."
            );
            eprintln!("Not checked: this account cannot close off a program.");
        }
        works
    }

    fn ask(assistant: &Arc<Assistant>, question: &str) -> BufReader<UnixStream> {
        let (ours, mut theirs) = UnixStream::pair().unwrap();
        let own = Arc::clone(assistant);
        let hash = assistant.identify(&json!({ "program": "claude:anna" })).unwrap()["sha256"].clone();
        let body = json!({
            "program": "claude:anna", "sha256": hash, "key": "a-key", "rules": "Be kind.", "question": question,
        });
        std::thread::spawn(move || own.answer(&body, &mut theirs));
        BufReader::new(ours)
    }

    pub fn build(root: &Path, program: &Path) {
        let source = root.join("probe.c");
        fs::write(&source, PROBE).unwrap();
        let built = Command::new("cc").args(["-w", "-o"]).arg(program).arg(&source).status();
        assert!(built.unwrap().success());
    }

    #[test]
    fn a_program_is_alone_and_ends_with_the_connection() {
        let root = Folder::new("assistant");
        if !can_lock() {
            return;
        }
        let (mut assistant, home) = person(&root);
        build(&root, &home.join(".local/bin/claude"));

        let list = assistant.programs();
        assert_eq!(list["programs"][0]["id"], "claude:anna", "{list}");
        assert_eq!(
            list["programs"][1],
            json!({ "id": "codex", "program": "codex", "reason": "missing" })
        );
        let tools = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = tools.local_addr().unwrap().port();
        assistant.address = Box::new(move || format!("127.0.0.1:{port}"));
        let heard = std::thread::spawn(move || {
            let (mut stream, _) = tools.accept().unwrap();
            let mut heard = [0; 1024];
            let count = stream.read(&mut heard).unwrap();
            stream.write_all(b"HTTP/1.1 200 OK\r\n\r\nthe tools").unwrap();
            (String::from_utf8_lossy(&heard[..count]).into_owned(), tools)
        });
        let found = assistant.identify(&json!({ "program": "claude:anna" })).unwrap();
        let whole = json!({ "program": "claude:anna", "sha256": found["sha256"] });
        let (ours, theirs) = UnixStream::pair().unwrap();
        assert_eq!(
            assistant.signed_in(&whole, &theirs).unwrap(),
            json!({ "state": "ready", "reason": "", "plan": "max_5x" })
        );
        files::locked(&assistant.known).clear();
        drop(ours);
        assert!(assistant.signed_in(&whole, &theirs).is_err());
        assert!(files::locked(&assistant.known).is_empty());

        let assistant = Arc::new(assistant);
        let text: String = ask(&assistant, &format!("look {port}"))
            .lines()
            .map_while(Result::ok)
            .collect();
        let locked = "login 1 tools 1 key 0 passwd 0 shell 0 copy 0 root 0 here 0 out 0 api 0 other 0";
        assert!(text.contains(locked), "{text}");
        assert!(text.ends_with("{\"done\":true}"), "{text}");
        assert!(heard.join().unwrap().0.contains("Authorization: Bearer a-key\r\n"));
        let saved = || fs::read_to_string(home.join(".claude/.credentials.json")).unwrap();
        let renewed: Value =
            serde_json::from_str(&login("0", 2).replace(&"0".repeat(24), &format!("{:024}", 7))).unwrap();
        assert!(files::wait_for(Duration::from_secs(5), 50, || {
            serde_json::from_str::<Value>(&saved()).unwrap() == renewed
        }));

        let units = || {
            systemd(
                "systemctl",
                &["list-units", "--plain", "--no-legend", "orbis-assistant-*"],
            )
            .unwrap()
        };
        let mut both = [ask(&assistant, "wait"), ask(&assistant, "wait")];
        for one in &mut both {
            let mut line = String::new();
            while line != "{}\n" {
                line.clear();
                assert!(one.read_line(&mut line).unwrap() > 0);
            }
        }
        let (_ours, mut third) = UnixStream::pair().unwrap();
        assert!(
            assistant
                .answer(
                    &json!({ "program": "claude:anna", "sha256": found["sha256"] }),
                    &mut third
                )
                .is_err()
        );
        assert!(files::wait_for(Duration::from_secs(5), 50, || units().lines().count() >= 2));
        drop(both);
        assert!(files::wait_for(Duration::from_secs(5), 50, || assistant
            .answering
            .load(Ordering::SeqCst)
            == 0));
        assert!(
            files::wait_for(Duration::from_secs(5), 50, || units().is_empty()),
            "{}",
            units()
        );

        let mut other = fs::OpenOptions::new()
            .append(true)
            .open(home.join(".local/bin/claude"))
            .unwrap();
        other.write_all(b"x").unwrap();
        let (_ours, mut fourth) = UnixStream::pair().unwrap();
        let body = json!({ "program": "claude:anna", "sha256": found["sha256"] });
        let refused = assistant.answer(&body, &mut fourth).unwrap_err().to_string();
        assert!(refused.contains("was changed"), "{refused}");
    }

    #[test]
    fn starts_only_a_copy_that_no_account_can_change() {
        let root = Folder::new("assistant-copy");
        let (assistant, home) = person(&root);
        if unsafe { libc::geteuid() } < 1000 {
            return;
        }
        let file = home.join(".local/bin/claude");
        let install = |text: &[u8]| {
            let fresh = home.join("fresh");
            fs::write(&fresh, text).unwrap();
            fs::set_permissions(&fresh, fs::Permissions::from_mode(0o755)).unwrap();
            fs::rename(&fresh, &file).unwrap();
            let found = assistant.identify(&json!({ "program": "claude:anna" })).unwrap();
            json!({ "program": "claude:anna", "sha256": found["sha256"] })
        };
        let first = install(b"\x7fELF one");
        let (_, _, copy, _) = assistant.approved(&first).unwrap();
        assert_eq!(fs::read(&copy).unwrap(), b"\x7fELF one");
        std::thread::sleep(Duration::from_millis(20));
        fs::write(&file, b"\x7fELF bad").unwrap();
        assert!(assistant.approved(&first).is_err());
        assert_eq!(fs::read(&copy).unwrap(), b"\x7fELF one");

        let second = install(b"\x7fELF two");
        // Changed after it was looked at, so the copy is not what was approved.
        let known = files::locked(&assistant.hashed).get(&file).cloned().unwrap();
        fs::write(&file, b"\x7fELF bad").unwrap();
        let stamp = stamp(&file).unwrap();
        files::locked(&assistant.hashed).insert(file.clone(), Installed { stamp, ..known });
        let refused = assistant.approved(&second).err().unwrap().to_string();
        assert!(refused.contains("was changed"), "{refused}");
        assert!(children(&assistant.copies).is_empty());

        let third = install(b"\x7fELF three");
        let (_, _, copy, _) = assistant.approved(&third).unwrap();
        fs::remove_file(&copy).unwrap();
        fs::write(&copy, b"\x7fELF cut").unwrap();
        assert_eq!(
            fs::read(assistant.approved(&third).unwrap().2).unwrap(),
            b"\x7fELF three"
        );
        assert_eq!(children(&assistant.copies).len(), 1);
        assistant.clear();
        assert!(children(&assistant.copies).is_empty());
    }

    /// Asks a program that is really installed: `ASK=claude ADDRESS=127.0.0.1:3000 QUESTION=…`, with `--ignored`.
    #[test]
    #[ignore = "uses the AI account of this person"]
    fn asks_a_real_program() {
        let value = |name: &str| std::env::var(name).unwrap_or_default();
        let root = Folder::new("assistant-real");
        let (mut assistant, _) = person(&root);
        assistant.accounts = ACCOUNTS.into();
        assistant.address = Box::new(|| std::env::var("ADDRESS").unwrap_or_default());
        assistant.reach = |name| {
            println!("reaches {name}");
            gate::company(name)
        };
        let list = assistant.programs();
        println!("{list}");
        let chosen = list["programs"]
            .each()
            .find(|one| one["program"] == value("ASK").as_str())
            .unwrap()["id"]
            .clone();
        let (ours, mut theirs) = UnixStream::pair().unwrap();
        let found = assistant.identify(&json!({ "program": chosen })).unwrap();
        println!("{found}");
        let body = json!({
            "program": chosen, "sha256": found["sha256"], "key": value("KEY"), "rules": value("RULES"),
            "question": value("QUESTION"),
        });
        println!("{}", assistant.signed_in(&body, &theirs).unwrap());
        println!("{}", assistant.limits(&body, &theirs).unwrap());
        std::thread::spawn(move || assistant.answer(&body, &mut theirs).unwrap());
        for line in BufReader::new(ours).lines() {
            println!("{}", line.unwrap());
        }
    }

    #[test]
    fn knows_the_version_from_the_way_a_program_was_installed() {
        let root = Folder::new("assistant-version");
        let package = root.join("node_modules/@openai/codex-linux-x64");
        fs::create_dir_all(&package).unwrap();
        fs::write(package.join("package.json"), r#"{ "version": "0.180.0-linux-x64" }"#).unwrap();
        for (path, wanted) in [
            (
                PathBuf::from("/home/anna/.local/share/claude/versions/2.1.358"),
                Some("2.1.358"),
            ),
            (
                "/x/releases/0.181.0-alpha.3-x86_64-unknown-linux-musl/bin/codex".into(),
                Some("0.181.0-alpha.3"),
            ),
            (
                package.join("vendor/x86_64-unknown-linux-musl/bin/codex"),
                Some("0.180.0"),
            ),
            ("/home/anna/.local/bin/claude".into(), None),
            ("/home/1.2.3 $(x)/claude".into(), None),
        ] {
            assert_eq!(version(&path).as_deref(), wanted, "{}", path.display());
        }
        assert!(for_everyone(Path::new("/usr/bin")) && !for_everyone(&root));
    }

    #[test]
    fn a_program_with_unapproved_tools_is_stopped() {
        let init = |tools: Value, servers: Value| json!({ "type": "system", "subtype": "init", "tools": tools, "mcp_servers": servers });
        let orbis = json!([{ "name": "orbis" }]);
        let unlocked = |step: Step| matches!(step, Step::Failed("unlocked", _));
        let mut reader = Reader::default();
        assert!(unlocked(
            reader.claude(&init(json!(["mcp__orbis__list_apps", "Bash"]), orbis.clone()))
        ));
        assert!(unlocked(reader.claude(&init(
            json!(["mcp__orbis__list_apps"]),
            json!([{ "name": "gmail" }])
        ))));
        assert!(unlocked(reader.claude(&json!({ "type": "system", "subtype": "init" }))));
        let text = json!({ "type": "stream_event", "event": { "delta": { "type": "text_delta", "text": "hi" } } });
        assert_eq!(reader.claude(&text), Step::Nothing);
        assert_eq!(
            reader.claude(&init(json!(["mcp__orbis__list_apps"]), orbis)),
            Step::Nothing
        );
        assert_eq!(reader.claude(&text), Step::Text("hi".into()));
        let begin = |kind: &str, name: &str| {
            json!({ "type": "stream_event", "event": {
                "type": "content_block_start", "content_block": { "type": kind, "name": name },
            } })
        };
        assert_eq!(reader.claude(&begin("tool_use", "mcp__orbis__get_app")), Step::Nothing);
        assert!(unlocked(reader.claude(&begin("tool_use", "Read"))));
        assert!(unlocked(reader.claude(&begin("tool_use", "WebFetch"))));
        assert!(unlocked(reader.claude(&begin("server_tool_use", "web_search"))));

        let item = |item: Value| json!({ "type": "item.started", "item": item });
        for kind in ["command_execution", "file_change", "web_fetch", "something_new"] {
            assert!(
                unlocked(Reader::default().codex(&item(json!({ "type": kind })))),
                "{kind}"
            );
        }
        assert!(unlocked(
            Reader::default().codex(&item(json!({ "type": "mcp_tool_call", "server": "node_repl" })))
        ));
        let own = item(json!({ "type": "mcp_tool_call", "server": "orbis" }));
        assert_eq!(Reader::default().codex(&own), Step::Nothing);
        let built_in = |tool| item(json!({ "type": "mcp_tool_call", "server": "codex", "tool": tool }));
        assert_eq!(Reader::default().codex(&built_in("list_mcp_resources")), Step::Nothing);
        assert!(unlocked(Reader::default().codex(&built_in("shell"))));
    }

    #[test]
    fn provider_search_reports_only_the_words_and_is_off_for_summaries() {
        let tools = CLAUDE.arguments(false, false).join(" ");
        assert!(tools.contains("--tools=WebSearch ") && !tools.contains("WebFetch"));
        assert!(!CLAUDE.arguments(true, false).join(" ").contains("WebSearch"));
        assert!(CODEX.arguments(false, false).join(" ").contains("--web-search cached"));
        assert!(CODEX.arguments(true, false).join(" ").contains("--web-search disabled"));
        let mut reader = Reader::default();
        let init = json!({"type":"system","subtype":"init","tools":["WebSearch","mcp__orbis__current_work"]});
        assert_eq!(reader.claude(&init), Step::Nothing);
        let begin = json!({"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"WebSearch"}}});
        assert_eq!(reader.claude(&begin), Step::Nothing);
        let search = json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"WebSearch","input":{"query":"orbis test query"}}]}});
        assert_eq!(reader.claude(&search), Step::Search("orbis test query".into()));
        assert_eq!(
            reader.codex(
                &json!({"type":"item.started","item":{"type":"web_search","query":"","action":{"type":"other"}}})
            ),
            Step::Nothing
        );
        let event = json!({"type":"item.completed","item":{"type":"web_search","query":"orbis test query","action":{"type":"search","queries":["orbis test query"]}}});
        assert_eq!(reader.codex(&event), Step::Search("orbis test query".into()));
        for action in ["open_page", "find_in_page", "other"] {
            let looks = json!({"type":"item.completed","item":{"type":"web_search","action":{"type":action}}});
            assert_eq!(reader.codex(&looks), Step::Nothing);
        }
        reader.summary = true;
        assert!(matches!(reader.codex(&event), Step::Failed("unlocked", _)));
        assert!(matches!(reader.claude(&init), Step::Failed("unlocked", _)));
    }

    #[test]
    fn context_uses_one_message_and_summaries_have_no_tools() {
        let mut reader = Reader {
            checked: true,
            ..Reader::default()
        };
        let usage = json!({"type":"assistant","message":{"model":"opus","usage":{"input_tokens":100,"cache_read_input_tokens":10,"cache_creation_input_tokens":20,"output_tokens":4}}});
        for _ in 0..2 {
            assert_eq!(reader.context(&usage, true), Some(json!({"used":134})));
        }
        assert_eq!(
            reader.context(
                &json!({"type":"result","modelUsage":{"other":{"contextWindow":1},"opus":{"contextWindow":200000}}}),
                true
            ),
            Some(json!({"size":200000}))
        );
        assert_eq!(
            reader.context(
                &json!({"type":"system","subtype":"compact_boundary","compact_metadata":{"pre_tokens":500,"post_tokens":70}}),
                true
            ),
            Some(json!({"compacted":true,"before":500,"after":70}))
        );
        assert_eq!(
            reader.context(&json!({"type":"turn.completed","usage":{"input_tokens":90000}}), false),
            None
        );
        for program in PROGRAMS {
            let args = program.arguments(true, false).join(" ");
            assert!(!args.contains("mcp_servers.") && !args.contains("--mcp-config="));
            assert!(!args.contains(TOOLS));
        }
        reader.summary = true;
        assert_eq!(
            reader.claude(&json!({"type":"system","subtype":"init","tools":[],"mcp_servers":[]})),
            Step::Nothing
        );
        assert!(matches!(
            reader.claude(&json!({"type":"system","subtype":"init","tools":["mcp__orbis__list_apps"]})),
            Step::Failed("unlocked", _)
        ));
        assert!(matches!(
            reader.codex(&json!({"type":"item.started","item":{"type":"mcp_tool_call","server":"orbis"}})),
            Step::Failed("unlocked", _)
        ));
    }

    #[test]
    fn says_why_a_program_gave_up() {
        for (words, kind) in [
            ("You've hit your usage limit. Try again at 5pm.", "quota"),
            ("Failed to authenticate. API Error: 401", "signed-out"),
            ("Your refresh token was already used", "signed-out"),
            ("required MCP servers failed to initialize: orbis", "unreachable"),
            ("Unable to connect to API (ENOTFOUND)", "offline"),
            ("Segmentation fault", "crashed"),
        ] {
            assert_eq!(failure(words), kind, "{words}");
        }
        let mut reader = Reader::default();
        let failed = json!({ "type": "result", "subtype": "success", "is_error": true, "result": "Not logged in. Please run /login" });
        assert!(matches!(reader.claude(&failed), Step::Failed("signed-out", _)));
        let failed = json!({ "type": "turn.failed", "error": { "message": "You've hit your usage limit." } });
        assert!(matches!(reader.codex(&failed), Step::Failed("quota", _)));
    }
}
