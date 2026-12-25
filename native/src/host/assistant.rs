//! Lets the AI programs that people have installed on this server answer questions about it.
//!
//! The program runs as the account it belongs to, in an empty file system with nothing to run but itself. It gets the
//! Orbis tools and nothing else. What it says about its tools is checked again before any answer is passed on.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::packages::refuse;
use crate::config::Config;
use crate::files;
use crate::json::Json;

const UNITS: &str = "orbis-assistant-";
const HOST: &str = "orbis-host.service";
const AT_ONCE: usize = 2;
const LONGEST: Duration = Duration::from_secs(600);
/// A tool of Orbis may wait 45 seconds, and a model may think for a while before it says anything.
const SILENCE: Duration = Duration::from_secs(150);
const LINE: usize = 8 << 20;
const LOCKED: &str = "orbis-assistant-locked";
const KEY: &str = "ORBIS_KEY";
const RULES: &str = "/tmp/orbis-rules.txt";
const TOOLS: &str = "mcp__orbis__";

struct Program {
    id: &'static str,
    folder: &'static str,
    login: &'static str,
    /// Everything else in its folder is about other work of this person and stays out of sight.
    seen: &'static [&'static str],
    check: &'static [&'static str],
}

const CLAUDE: Program = Program {
    id: "claude",
    folder: ".claude",
    login: ".credentials.json",
    seen: &[".credentials.json"],
    check: &["auth", "status"],
};
const CODEX: Program = Program {
    id: "codex",
    folder: ".codex",
    login: "auth.json",
    seen: &[
        "auth.json",
        "auth.json.lock",
        "auth.lock",
        "config.toml",
        "installation_id",
        "models_cache.json",
    ],
    check: &["login", "status"],
};
const PROGRAMS: [&Program; 2] = [&CLAUDE, &CODEX];

impl Program {
    fn arguments(&self, address: &str) -> Vec<String> {
        let server = format!("http://{address}/api/mcp");
        if self.id == CLAUDE.id {
            let servers = json!({ "mcpServers": { "orbis": {
                "type": "http", "url": server, "headers": { "Authorization": format!("Bearer ${{{KEY}}}") },
            } } });
            return [
                "-p --restricted --strict-mcp-config --disable-slash-commands --no-session-persistence --no-chrome",
                "--verbose --include-partial-messages --output-format stream-json --permission-mode dontAsk",
                "--model sonnet --tools= --setting-sources= --allowedTools=mcp__orbis__*",
                &format!("--system-prompt-file {RULES}"),
            ]
            .iter()
            .flat_map(|part| part.split(' '))
            .map(str::to_owned)
            .chain([format!("--mcp-config={servers}")])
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
                "mcp_servers.orbis={{url={},bearer_token_env_var=\"{KEY}\",required=true,\
                 default_tools_approval_mode=\"approve\",tool_timeout_sec=120}}",
                json!(server)
            ),
            "features.code_mode={direct_only_tool_namespaces=[\"mcp__orbis\"]}".to_owned(),
            "web_search=\"disabled\"".to_owned(),
            "approval_policy=\"never\"".to_owned(),
            "model_reasoning_effort=\"low\"".to_owned(),
            "skills.include_instructions=false".to_owned(),
            "project_doc_max_bytes=0".to_owned(),
            "sqlite_home=\"/tmp\"".to_owned(),
            "log_dir=\"/tmp\"".to_owned(),
            format!("model_instructions_file=\"{RULES}\""),
        ]);
        let fixed = "exec --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --json -s read-only";
        fixed
            .split(' ')
            .map(str::to_owned)
            .chain(settings.into_iter().flat_map(|one| ["-c".to_owned(), one]))
            .chain(["-".to_owned()])
            .collect()
    }
}

#[derive(Clone)]
struct Account {
    name: String,
    id: u32,
    home: PathBuf,
}

/// People have ids from 1000 on. root is never one of them.
fn accounts(list: &Path) -> Vec<Account> {
    let text = fs::read_to_string(list).unwrap_or_default();
    text.lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split(':').collect();
            let [name, _, id, _, _, home, ..] = parts[..] else {
                return None;
            };
            let id = id.parse().ok()?;
            let home = fs::canonicalize(home).ok()?;
            let person = (1000..60_000).contains(&id) && home.is_dir() && home != Path::new("/");
            (person && plain(name) && plain_path(&home)).then(|| Account {
                name: name.to_owned(),
                id,
                home,
            })
        })
        .collect()
}

/// systemd reads some other letters as something else.
fn plain(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-/@+".contains(&byte))
}

fn plain_path(path: &Path) -> bool {
    path.to_str().is_some_and(plain)
}

fn children(path: &Path) -> Vec<PathBuf> {
    files::items(path).map(|entry| entry.path()).collect()
}

/// The program itself, not the script that npm puts in front of it.
fn native(path: &Path, account: &Account) -> Option<PathBuf> {
    let real = fs::canonicalize(path).ok()?;
    let binary = |path: &Path| {
        let Ok(info) = fs::metadata(path) else {
            return false;
        };
        let safe = info.is_file()
            && info.mode() & 0o111 != 0
            && info.mode() & 0o002 == 0
            && (info.uid() == 0 || info.uid() == account.id);
        let mut start = [0; 4];
        safe && File::open(path)
            .and_then(|mut file| file.read_exact(&mut start))
            .is_ok()
            && start == *b"\x7fELF"
    };
    if binary(&real) {
        return Some(real);
    }
    let package = real.parent()?.parent()?;
    let beside = package.parent()?.to_path_buf();
    [package.join("node_modules/@openai"), beside]
        .iter()
        .flat_map(|scope| children(scope))
        .filter(|path| path.to_string_lossy().contains("/@openai/codex-linux-"))
        .flat_map(|path| children(&path.join("vendor")))
        .map(|path| path.join("bin/codex"))
        .find_map(|path| fs::canonicalize(path).ok().filter(|path| binary(path)))
}

fn find(program: &Program, account: &Account, system: &[PathBuf]) -> Option<PathBuf> {
    let home = &account.home;
    let versions = children(&home.join(".nvm/versions/node"))
        .into_iter()
        .map(|path| path.join("bin"));
    [".local/bin", ".npm-global/bin", ".bun/bin", ".volta/bin"]
        .iter()
        .map(|folder| home.join(folder))
        .chain(versions)
        .chain(system.iter().cloned())
        .find_map(|folder| native(&folder.join(program.id), account))
        .filter(|path| plain_path(path))
}

/// The parts of the system that a program needs to start and to find its company on the internet.
fn needed() -> Vec<String> {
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
        .filter(|path| Path::new(path).exists())
        .collect()
}

const PUBLIC: [&str; 7] = [
    "/etc/resolv.conf",
    "/etc/hosts",
    "/etc/nsswitch.conf",
    "/etc/ssl",
    "/etc/pki/tls",
    "/etc/pki/ca-trust/extracted",
    "/etc/ca-certificates",
];

/// Counts how many answer at the same time.
struct Turn<'a>(&'a AtomicUsize);

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// What the program should do once it is locked in. It arrives as its input, where no other account can read it.
struct Job {
    file: PathBuf,
    arguments: Vec<String>,
    key: String,
    rules: String,
    question: String,
}

/// A program at work. Nothing of it is left once this is dropped.
struct Running {
    child: Child,
    unit: String,
    own: bool,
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
    last: Option<(&'static str, String)>,
}

impl Reader {
    fn unlocked(what: &str) -> Step {
        Step::Failed("unlocked", what.to_owned())
    }

    fn claude(&mut self, line: &Value) -> Step {
        let event = &line["event"];
        match line["type"].text() {
            "system" if line["subtype"] == "init" => {
                let other = line["tools"].texts().find(|name| !name.starts_with(TOOLS));
                let foreign = line["mcp_servers"].each().find(|server| server["name"] != "orbis");
                if !line["tools"].is_array() || other.is_some() || foreign.is_some() {
                    return Self::unlocked(other.unwrap_or("other tools"));
                }
                if line["tools"].each().next().is_none() {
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
                    "tool_use" if block["name"].text().starts_with(TOOLS) => Step::Nothing,
                    _ => Self::unlocked(block["name"].text()),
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
                "agent_message" | "reasoning" | "error" | "todo_list" | "tool_call" => Step::Nothing,
                "mcp_tool_call" if item["server"] == "orbis" => Step::Nothing,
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

type Known = HashMap<String, (Instant, &'static str, String)>;

pub struct Assistant {
    /// How this program is started again to lock the other one in.
    work: Vec<String>,
    accounts: PathBuf,
    folders: Vec<PathBuf>,
    /// Without root, for tests: the systemd of this account.
    own: bool,
    address: Box<dyn Fn() -> String + Send + Sync>,
    answering: AtomicUsize,
    known: Mutex<Known>,
}

impl Assistant {
    pub fn new(config: &Config, program: &Path) -> Self {
        let root = config.root.clone().unwrap_or_default();
        let context = config.context.clone();
        Self {
            work: vec![program.to_string_lossy().into_owned(), "assistant-work".to_owned()],
            accounts: "/etc/passwd".into(),
            folders: ["/usr/local/bin", "/usr/bin", "/home/linuxbrew/.linuxbrew/bin"]
                .map(PathBuf::from)
                .into(),
            own: false,
            address: Box::new(move || {
                let proxy = crate::docker::Docker::context(&context)
                    .inspect(crate::power::PROXY)
                    .ok();
                crate::install::ports(&root, proxy.as_ref()).address().to_string()
            }),
            answering: AtomicUsize::new(0),
            known: Mutex::default(),
        }
    }

    /// Which programs are there and for whom. An account that cannot be used comes with the reason.
    pub fn programs(&self) -> Value {
        let people = accounts(&self.accounts);
        let mut list = Vec::new();
        for program in PROGRAMS {
            let mut found = false;
            for account in &people {
                let Some(file) = find(program, account, &self.folders) else {
                    continue;
                };
                found = true;
                let folder = account.home.join(program.folder);
                if !folder.is_dir() {
                    continue;
                }
                let (state, reason) = if folder.join(program.login).exists() {
                    self.signed_in(program, account, &file)
                } else {
                    ("signed-out", String::new())
                };
                list.push(json!({
                    "id": format!("{}:{}", program.id, account.name), "program": program.id,
                    "account": account.name, "state": state, "reason": reason,
                }));
            }
            if !list.iter().any(|one| one["program"] == program.id) {
                let root = Path::new("/root").join(program.folder).join(program.login).exists();
                let state = if found || root { "signed-out" } else { "missing" };
                let reason = if root { "root" } else { "" };
                list.push(json!({ "id": program.id, "program": program.id, "state": state, "reason": reason }));
            }
        }
        json!({ "programs": list })
    }

    /// Asks the program itself, behind the same lock as later.
    fn signed_in(&self, program: &Program, account: &Account, file: &Path) -> (&'static str, String) {
        let id = format!("{}:{}", program.id, account.name);
        if let Some((at, state, reason)) = files::locked(&self.known).get(&id)
            && at.elapsed() < Duration::from_secs(30)
        {
            return (state, reason.clone());
        }
        let job = Job {
            file: file.to_owned(),
            arguments: program.check.iter().map(|word| (*word).to_owned()).collect(),
            key: String::new(),
            rules: String::new(),
            question: String::new(),
        };
        let answer = self
            .check(program, account, &job)
            .unwrap_or_else(|error| ("blocked", error.to_string()));
        files::locked(&self.known).insert(id, (Instant::now(), answer.0, answer.1.clone()));
        answer
    }

    fn check(&self, program: &Program, account: &Account, job: &Job) -> io::Result<(&'static str, String)> {
        let mut running = self.start(program, account, job)?;
        let mut out = running.child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let mut errors = running.child.stderr.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let deadline = Instant::now() + Duration::from_secs(20);
        let (mut rest, mut said, mut locked) = (Vec::new(), Vec::new(), false);
        let mut open = [out.as_raw_fd(), errors.as_raw_fd(), -1];
        while open[0] >= 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(refuse("The program did not answer."));
            }
            let [answers, complaints, _] = ready(open, left);
            if answers {
                let (lines, over) = lines(&mut out, &mut rest)?;
                locked |= lines.iter().any(|line| line.contains(LOCKED));
                if over {
                    open[0] = -1;
                }
            }
            if complaints && listen(&mut errors, &mut said) {
                open[1] = -1;
            }
        }
        let good = running.child.wait()?.success();
        if !locked {
            listen(&mut errors, &mut said);
            return Err(refuse(crate::command::last_words(&said)));
        }
        Ok((if good { "ready" } else { "signed-out" }, String::new()))
    }

    fn start(&self, program: &Program, account: &Account, job: &Job) -> io::Result<Running> {
        let unit = format!("{UNITS}{}.service", crate::guard::identifier());
        let home = account.home.display();
        let folder = account.home.join(program.folder);
        let own = &self.work[0];
        let file = job.file.display();
        let libraries = needed();
        let hidden: Vec<PathBuf> = children(&folder)
            .into_iter()
            .filter(|path| {
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                !program.seen.contains(&&*name) && !path.is_symlink() && plain_path(path)
            })
            .collect();
        const OPEN: &str = "mode=1777,noexec,size=64M";
        let empty: String = hidden
            .iter()
            .filter(|path| path.is_dir())
            .map(|path| format!(" {}:{OPEN}", path.display()))
            .collect();
        let blank: String = hidden
            .iter()
            .filter(|path| path.is_file())
            .map(|path| format!(" /dev/null:{}", path.display()))
            .collect();
        let properties = [
            format!("TemporaryFileSystem=/:ro,noexec /tmp:{OPEN} {home}:{OPEN}{empty}"),
            format!(
                "BindReadOnlyPaths={own} {file} {} -{}{blank}",
                libraries.join(" "),
                PUBLIC.join(" -")
            ),
            format!("BindPaths={}", folder.display()),
            "PrivateDevices=yes".to_owned(),
            "InaccessiblePaths=/dev/shm".to_owned(),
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
        let input = json!({
            "file": job.file, "arguments": job.arguments, "home": account.home, "key": job.key,
            "rules": job.rules, "question": job.question,
        });
        unsafe {
            command.pre_exec(|| {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                Ok(())
            });
        }
        let child = command
            .stdin(memory(input.to_string().as_bytes())?)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        Ok(Running {
            child,
            unit,
            own: self.own,
        })
    }

    /// Finds what was asked for again, because it may be gone since the list was shown.
    fn chosen(&self, id: &str) -> io::Result<(&'static Program, Account, PathBuf)> {
        let missing = || refuse("This AI program is no longer on the server.");
        let (program, name) = id.split_once(':').ok_or_else(missing)?;
        let program = PROGRAMS.into_iter().find(|one| one.id == program).ok_or_else(missing)?;
        let account = accounts(&self.accounts)
            .into_iter()
            .find(|one| one.name == name)
            .ok_or_else(missing)?;
        let file = find(program, &account, &self.folders).ok_or_else(missing)?;
        Ok((program, account, file))
    }

    /// Passes the answer on while it is made. It ends with the connection of whoever asked.
    pub fn answer(&self, body: &Value, stream: &mut UnixStream) -> io::Result<()> {
        let turn = Turn(&self.answering);
        if turn.0.fetch_add(1, Ordering::SeqCst) >= AT_ONCE {
            return Err(refuse("Two answers are being written already. Wait for one of them."));
        }
        let (program, account, file) = self.chosen(body["program"].text())?;
        let job = Job {
            file,
            arguments: program.arguments(&(self.address)()),
            key: body["key"].text().to_owned(),
            rules: body["rules"].text().to_owned(),
            question: body["question"].text().to_owned(),
        };
        let mut running = self.start(program, &account, &job)?;
        stream.set_write_timeout(Some(Duration::from_secs(10)))?;
        stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nConnection: close\r\n\r\n")?;
        let mut say = |value: Value| stream.write_all(format!("{value}\n").as_bytes());
        // An empty line shows early whether the other side is still there.
        say(json!({}))?;
        let end = match self.follow(program, &mut running, stream) {
            Ok(end) => end,
            Err(error) => Some(("crashed", error.to_string())),
        };
        drop(running);
        if let Some((kind, words)) = &end
            && matches!(*kind, "signed-out" | "blocked" | "unlocked")
        {
            let id = format!("{}:{}", program.id, account.name);
            let state = if *kind == "signed-out" { "signed-out" } else { "blocked" };
            files::locked(&self.known).insert(id, (Instant::now(), state, words.clone()));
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
    ) -> io::Result<Option<(&'static str, String)>> {
        let mut out = running.child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let mut errors = running.child.stderr.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let mut open = [out.as_raw_fd(), errors.as_raw_fd(), stream.as_raw_fd()];
        let started = Instant::now();
        let mut heard = Instant::now();
        let (mut rest, mut said, mut locked, mut reader) = (Vec::new(), Vec::new(), false, Reader::default());
        loop {
            let left = SILENCE
                .saturating_sub(heard.elapsed())
                .min(LONGEST.saturating_sub(started.elapsed()));
            if left.is_zero() {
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
            let (lines, over) = lines(&mut out, &mut rest)?;
            for line in lines {
                if !locked {
                    locked = line.contains(LOCKED);
                    continue;
                }
                let Ok(line) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let step = if program.id == CLAUDE.id {
                    reader.claude(&line)
                } else {
                    reader.codex(&line)
                };
                match step {
                    Step::Nothing => {}
                    Step::Paragraph => stream.write_all(b"{\"paragraph\":true}\n")?,
                    Step::Text(text) if program.id == CLAUDE.id => {
                        stream.write_all(format!("{}\n", json!({ "text": text })).as_bytes())?;
                    }
                    Step::Text(text) => {
                        stream
                            .write_all(format!("{{\"paragraph\":true}}\n{}\n", json!({ "text": text })).as_bytes())?;
                    }
                    Step::Done => return Ok(None),
                    Step::Failed(kind, words) => return Ok(Some((kind, words))),
                }
            }
            if over {
                let _ = running.child.wait();
                if open[1] >= 0 {
                    listen(&mut errors, &mut said);
                }
                let words = crate::command::last_words(&said);
                return Ok(Some(match reader.last.take() {
                    _ if !locked => ("blocked", words),
                    Some(last) => last,
                    None => (failure(&words), words),
                }));
            }
        }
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
fn holds(file: &Path, home: &Path) -> Result<(), String> {
    const HIDDEN: [&str; 12] = [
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
    if let Some(path) = HIDDEN.into_iter().find(|path| fs::symlink_metadata(path).is_ok()) {
        return Err(format!("It could still see {path}."));
    }
    if fs::write("/orbis-assistant", b"").is_ok() {
        return Err("It could still write to this server.".to_owned());
    }
    let refused = |error: io::Error| matches!(error.raw_os_error(), Some(libc::EACCES | libc::EPERM));
    for place in [Path::new("/tmp"), Path::new("/dev/shm"), home] {
        let attempt = place.join(".orbis-attempt");
        let written = fs::write(&attempt, b"#!/none\n")
            .and_then(|()| fs::set_permissions(&attempt, std::os::unix::fs::PermissionsExt::from_mode(0o700)));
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
    let home = Path::new(job["home"].text());
    if let Err(reason) = holds(file, home) {
        return refuse(format!("The program cannot be locked in on this server. {reason}"));
    }
    let begin = || -> io::Result<io::Error> {
        fs::write(RULES, job["rules"].text())?;
        let question = memory(job["question"].text().as_bytes())?;
        let mut out = io::stdout();
        writeln!(out, "\n{LOCKED}")?;
        out.flush()?;
        let mut command = Command::new(file);
        command
            .args(job["arguments"].texts())
            .env_clear()
            .env("HOME", home)
            .env("PATH", "/nowhere")
            .env("LANG", "C.UTF-8")
            .env("TMPDIR", "/tmp")
            .env("DISABLE_AUTOUPDATER", "1")
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
            .env("CLAUDE_CODE_MAX_RETRIES", "3")
            .env(KEY, job["key"].text())
            .stdin(question);
        Ok(command.exec())
    };
    begin().unwrap_or_else(|error| error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::sync::Arc;

    use crate::fake::Folder;

    /// Says what it can reach, in the words of Claude Code.
    const PROBE: &str = r#"
        #include <stdio.h>
        #include <stdlib.h>
        #include <string.h>
        #include <unistd.h>
        #include <sys/stat.h>
        #include <sys/wait.h>
        static int reads(const char *path) { FILE *f = fopen(path, "r"); int c = f ? fgetc(f) : EOF; if (f) fclose(f); return c != EOF; }
        static int runs(const char *path) { int s; if (!fork()) { execl(path, path, "-c", "exit 0", NULL); _exit(9); } wait(&s); return WEXITSTATUS(s) != 9; }
        int main(int count, char **list) {
            char own[512], kept[512], question[64] = "";
            if (count > 2 && !strcmp(list[1], "auth")) return !reads(strcat(strcpy(own, getenv("HOME")), "/.claude/.credentials.json"));
            fgets(question, 64, stdin);
            puts("{\"type\":\"system\",\"subtype\":\"init\",\"tools\":[\"mcp__orbis__list_apps\"],\"mcp_servers\":[{\"name\":\"orbis\"}]}");
            fflush(stdout);
            if (!strcmp(question, "wait")) sleep(60);
            FILE *in = fopen(list[0], "r"), *copy = fopen("/tmp/copy", "w"); int c;
            while ((c = fgetc(in)) != EOF) fputc(c, copy);
            fclose(copy); chmod("/tmp/copy", 0755);
            strcat(strcpy(own, getenv("HOME")), "/private.txt");
            strcat(strcpy(kept, getenv("HOME")), "/.claude/CLAUDE.md");
            printf("{\"type\":\"stream_event\",\"event\":{\"delta\":{\"type\":\"text_delta\",\"text\":\"%s passwd %d home %d memory %d shell %d copy %d root %d\"}}}\n",
                getenv("ORBIS_KEY"), reads("/etc/passwd"), reads(own), reads(kept), runs("/bin/sh"), runs("/tmp/copy"), getuid() == 0);
            puts("{\"type\":\"result\",\"subtype\":\"success\"}");
        }"#;

    #[test]
    #[ignore = "becomes the locked program"]
    fn enter() {
        eprintln!("{}", work());
        std::process::exit(1);
    }

    fn person(root: &Path) -> (Assistant, PathBuf) {
        let home = root.join("home");
        fs::create_dir_all(home.join(".claude")).unwrap();
        fs::create_dir_all(home.join(".local/bin")).unwrap();
        for name in [".claude/.credentials.json", ".claude/CLAUDE.md", "private.txt"] {
            fs::write(home.join(name), "secret").unwrap();
        }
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
            own: true,
            address: Box::new(|| "127.0.0.1:1".to_owned()),
            answering: AtomicUsize::new(0),
            known: Mutex::default(),
        };
        (assistant, home)
    }

    fn systemd(program: &str, arguments: &[&str]) -> Option<String> {
        let output = Command::new(program).arg("--user").args(arguments).output().ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8(output.stdout).unwrap())
    }

    fn can_lock() -> bool {
        let works = unsafe { libc::geteuid() } >= 1000
            && systemd("systemd-run", &["--wait", "--quiet", "--pipe", "true"]).is_some();
        if !works {
            eprintln!("Not checked: this account has no systemd of its own.");
        }
        works
    }

    fn ask(assistant: &Arc<Assistant>, question: &str) -> BufReader<UnixStream> {
        let (ours, mut theirs) = UnixStream::pair().unwrap();
        let own = Arc::clone(assistant);
        let body = json!({ "program": "claude:anna", "key": "a-key", "rules": "Be kind.", "question": question });
        std::thread::spawn(move || own.answer(&body, &mut theirs));
        BufReader::new(ours)
    }

    #[test]
    fn a_program_is_alone_and_ends_with_the_connection() {
        let root = Folder::new("assistant");
        if !can_lock() {
            return;
        }
        let (assistant, home) = person(&root);
        let source = root.join("probe.c");
        fs::write(&source, PROBE).unwrap();
        let built = Command::new("cc")
            .args(["-w", "-o"])
            .arg(home.join(".local/bin/claude"))
            .arg(&source)
            .status();
        assert!(built.unwrap().success());

        let list = assistant.programs();
        assert_eq!(list["programs"][0]["state"], "ready", "{list}");
        assert_eq!(
            list["programs"][1],
            json!({ "id": "codex", "program": "codex", "state": "missing", "reason": "" })
        );

        let assistant = Arc::new(assistant);
        let text: String = ask(&assistant, "look").lines().map_while(Result::ok).collect();
        assert!(
            text.contains("a-key passwd 0 home 0 memory 0 shell 0 copy 0 root 0"),
            "{text}"
        );
        assert!(text.ends_with("{\"done\":true}"), "{text}");
        assert_eq!(fs::read(home.join(".claude/CLAUDE.md")).unwrap(), b"secret");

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
                .answer(&json!({ "program": "claude:anna" }), &mut third)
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
    }

    /// Asks a program that is really installed: `ASK=claude ADDRESS=127.0.0.1:3000 QUESTION=…`, with `--ignored`.
    #[test]
    #[ignore = "uses the AI account of this person"]
    fn asks_a_real_program() {
        let value = |name: &str| std::env::var(name).unwrap_or_default();
        let root = Folder::new("assistant-real");
        let (mut assistant, _) = person(&root);
        assistant.accounts = "/etc/passwd".into();
        assistant.address = Box::new(|| std::env::var("ADDRESS").unwrap_or_default());
        let list = assistant.programs();
        println!("{list}");
        let chosen = list["programs"]
            .each()
            .find(|one| one["program"] == value("ASK").as_str())
            .unwrap()["id"]
            .clone();
        let (ours, mut theirs) = UnixStream::pair().unwrap();
        let body =
            json!({ "program": chosen, "key": value("KEY"), "rules": value("RULES"), "question": value("QUESTION") });
        std::thread::spawn(move || assistant.answer(&body, &mut theirs).unwrap());
        for line in BufReader::new(ours).lines() {
            println!("{}", line.unwrap());
        }
    }

    #[test]
    fn finds_only_programs_that_are_safe_to_run() {
        use std::os::unix::fs::PermissionsExt;
        let root = Folder::new("assistant-find");
        let (assistant, home) = person(&root);
        let people = accounts(&assistant.accounts);
        if unsafe { libc::geteuid() } < 1000 {
            return;
        }
        assert_eq!(people.len(), 1);
        let place = |path: &str, mode: u32, text: &[u8]| {
            let path = home.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, text).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
            path
        };
        let elf = b"\x7fELF and more";
        assert_eq!(find(&CLAUDE, &people[0], &[]), None);
        place(".local/bin/claude", 0o755, b"#!/bin/sh");
        assert_eq!(find(&CLAUDE, &people[0], &[]), None);
        place(".local/bin/claude", 0o757, elf);
        assert_eq!(find(&CLAUDE, &people[0], &[]), None);
        let good = place(".local/bin/claude", 0o755, elf);
        assert_eq!(find(&CLAUDE, &people[0], &[]), Some(good));
        place(
            ".npm-global/lib/node_modules/@openai/codex/bin/codex.js",
            0o755,
            b"#!/usr/bin/env node",
        );
        fs::create_dir_all(home.join(".npm-global/bin")).unwrap();
        std::os::unix::fs::symlink(
            "../lib/node_modules/@openai/codex/bin/codex.js",
            home.join(".npm-global/bin/codex"),
        )
        .unwrap();
        assert_eq!(find(&CODEX, &people[0], &[]), None);
        let inside = "node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex";
        let codex = place(
            &format!(".npm-global/lib/node_modules/@openai/codex/{inside}"),
            0o755,
            elf,
        );
        assert_eq!(find(&CODEX, &people[0], &[]), Some(codex));
    }

    #[test]
    fn a_program_with_more_than_the_orbis_tools_is_stopped() {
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
        assert!(unlocked(reader.claude(&begin("server_tool_use", "web_search"))));

        let item = |item: Value| json!({ "type": "item.started", "item": item });
        for kind in ["command_execution", "file_change", "web_search", "something_new"] {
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
