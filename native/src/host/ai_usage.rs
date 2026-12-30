//! How much Claude Code and Codex were used here, and what is left of their limits.
//!
//! The counting runs as the account the tools belong to, so it can read nothing that this person could not read.
//! It takes numbers and times out of the records the tools write themselves, and asks each tool for its own limits.
//! Sign-in files are never opened, and nothing people wrote is kept or passed on.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::ai_programs::{ACCOUNTS, Account, FOLDERS, accounts, find};
use super::sample::SAFE;
use crate::http::refuse;
use crate::json::Json;

/// Someone who reopens the dashboard does not need the tools asked again.
const FRESH: Duration = Duration::from_secs(60);
const COUNTING: Duration = Duration::from_secs(25);
const ASKING: Duration = Duration::from_secs(20);
/// Longer lines hold files and pictures, never numbers.
const LINE: usize = 2 << 20;
const DAYS: i64 = 7;
const DAY: i64 = 86_400;
const SHORT: u64 = 300;
const WEEK: u64 = 7 * 24 * 60;

struct Tool {
    id: &'static str,
    records: &'static [&'static str],
}

const TOOLS: [Tool; 2] = [
    Tool {
        id: "claude",
        records: &[".claude/projects"],
    },
    Tool {
        id: "codex",
        records: &[".codex/sessions", ".codex/archived_sessions"],
    },
];

pub struct AiUsage {
    program: PathBuf,
    last: Mutex<Option<(Instant, Value)>>,
}

impl AiUsage {
    pub fn new(program: PathBuf) -> Self {
        Self {
            program,
            last: Mutex::default(),
        }
    }

    pub fn read(&self) -> io::Result<Value> {
        let mut last = self.last.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((_, value)) = last.as_ref().filter(|(at, _)| at.elapsed() < FRESH) {
            return Ok(value.clone());
        }
        let people: Vec<Account> = accounts(Path::new(ACCOUNTS))
            .into_iter()
            .filter(|person| used(&person.home))
            .take(8)
            .collect();
        let answers = std::thread::scope(|scope| {
            let running: Vec<_> = people
                .iter()
                .map(|person| scope.spawn(move || self.count(person)))
                .collect();
            running
                .into_iter()
                .map(|one| {
                    one.join()
                        .unwrap_or_else(|_| Err(refuse("Counting the AI usage stopped.")))
                })
                .collect::<Vec<_>>()
        });
        let value = together(&people, answers)?;
        // A count that is not finished goes on with the next question.
        if value["counting"] != true {
            *last = Some((Instant::now(), value.clone()));
        }
        Ok(value)
    }

    fn count(&self, person: &Account) -> io::Result<Value> {
        let id = person.id;
        let program = self.program.to_string_lossy();
        let arguments = [
            &format!("--unit=orbis-ai-usage-{id}"),
            &format!("--uid={id}"),
            &format!("--property=CacheDirectory=orbis-ai-usage/{id}"),
            "--property=CacheDirectoryMode=0700",
            "--property=RuntimeMaxSec=55",
            "--property=MemoryMax=1G",
            "--property=Nice=10",
            "--property=NoNewPrivileges=yes",
            "--property=PrivateTmp=yes",
            "--property=ProtectSystem=full",
            "--property=UMask=0077",
            "--quiet",
            "--collect",
            "--wait",
            "--pipe",
            "--",
            &program,
            "ai-usage",
        ];
        let output = crate::command::output("systemd-run", &arguments, 64 << 10, Duration::from_secs(60))?;
        let text = output.good("Counting the AI usage")?;
        serde_json::from_slice(&text).map_err(|_| refuse("Counting the AI usage gave no usable answer."))
    }
}

/// One account that cannot be counted does not hide the others. One that is still being counted says so.
fn together(people: &[Account], answers: Vec<io::Result<Value>>) -> io::Result<Value> {
    let failed = !answers.is_empty() && answers.iter().all(io::Result::is_err);
    let mut tools = Vec::new();
    let mut counting = false;
    for (person, answer) in people.iter().zip(answers) {
        let answer = match answer {
            Err(error) if failed => return Err(error),
            Err(_) => continue,
            Ok(answer) => answer,
        };
        counting |= answer["counting"] == true;
        for mut tool in answer["tools"].each().cloned().collect::<Vec<_>>() {
            if people.len() > 1 {
                tool["account"] = json!(person.name);
            }
            tools.push(tool);
        }
    }
    let mut value = json!({ "tools": tools });
    if counting {
        value["counting"] = json!(true);
    }
    Ok(value)
}

fn used(home: &Path) -> bool {
    TOOLS
        .iter()
        .any(|tool| tool.records.iter().any(|folder| home.join(folder).is_dir()))
}

/// What is remembered between two counts: places in files, and how many tokens were counted under which mark.
#[derive(Default, Serialize, Deserialize)]
struct Memory {
    version: u32,
    files: HashMap<String, u64>,
    counted: BTreeMap<String, HashMap<String, (i64, u64)>>,
    limits: Option<(i64, Vec<Window>)>,
}

const VERSION: u32 = 1;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct Window {
    minutes: u64,
    used: f64,
    #[serde(rename = "resetsAt")]
    resets: i64,
    /// Only this model counts against it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model: Option<String>,
}

impl Memory {
    fn load(path: &Path) -> Self {
        fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|memory| memory.version == VERSION)
            .unwrap_or(Self {
                version: VERSION,
                ..Self::default()
            })
    }

    fn save(&self, path: &Path) -> io::Result<()> {
        let fresh = path.with_extension("new");
        fs::write(&fresh, serde_json::to_vec(self)?)?;
        fs::rename(fresh, path)
    }

    /// The same answer is written down several times, and again when a session is continued. It counts once, in full.
    fn note(&mut self, tool: &str, mark: &str, day: i64, tokens: u64) {
        let mark = Sha256::digest(mark.as_bytes())[..9]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let counted = self.counted.entry(tool.to_owned()).or_default();
        let entry = counted.entry(mark).or_insert((day, 0));
        entry.1 = entry.1.max(tokens.min(SAFE));
    }

    fn since(&self, tool: &str, first: i64) -> u64 {
        self.sum(tool, |day| day >= first)
    }

    fn sum(&self, tool: &str, wanted: impl Fn(i64) -> bool) -> u64 {
        let counted = self.counted.get(tool).into_iter().flat_map(HashMap::values);
        let tokens = counted.filter(|(day, _)| wanted(*day)).map(|(_, tokens)| *tokens);
        tokens.fold(0, u64::saturating_add).min(SAFE)
    }
}

/// Days since 1970 of a date.
fn day_of(year: i64, month: i64, date: i64) -> i64 {
    let year = year - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let rest = year.rem_euclid(400);
    let day = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + date - 1;
    era * 146_097 + rest * 365 + rest / 4 - rest / 100 + day - 719_468
}

/// Seconds since 1970 of a time such as `2026-01-31T23:59:59.000Z`.
fn seconds(text: &str) -> Option<i64> {
    if !text.is_ascii() || !text.ends_with('Z') || text.len() < 20 || text.as_bytes()[10] != b'T' {
        return None;
    }
    let part = |from: usize, to: usize| text[from..to].parse::<i64>().ok();
    let day = day_of(part(0, 4)?, part(5, 7)?, part(8, 10)?);
    Some(day * DAY + part(11, 13)? * 3600 + part(14, 16)? * 60 + part(17, 19)?)
}

/// The day a moment belongs to where the server stands.
fn local_day(moment: i64) -> i64 {
    let mut parts = unsafe { std::mem::zeroed::<libc::tm>() };
    let moment = moment as libc::time_t;
    unsafe { libc::localtime_r(&raw const moment, &raw mut parts) };
    day_of(
        i64::from(parts.tm_year) + 1900,
        i64::from(parts.tm_mon) + 1,
        i64::from(parts.tm_mday),
    )
}

#[derive(Deserialize)]
struct ClaudeLine<'a> {
    timestamp: Option<&'a str>,
    #[serde(borrow)]
    message: Option<ClaudeMessage<'a>>,
}
#[derive(Deserialize)]
struct ClaudeMessage<'a> {
    id: Option<&'a str>,
    usage: Option<ClaudeUsage>,
}
#[derive(Deserialize)]
struct ClaudeUsage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    cache_creation_input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
}

#[derive(Deserialize)]
struct CodexLine<'a> {
    timestamp: Option<&'a str>,
    payload: CodexCount,
}
#[derive(Deserialize)]
struct CodexCount {
    info: Option<CodexInfo>,
    rate_limits: Option<Value>,
}
#[derive(Deserialize)]
struct CodexInfo {
    total_token_usage: CodexUsage,
    last_token_usage: CodexUsage,
}
#[derive(Deserialize)]
struct CodexUsage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    cached_input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    #[serde(default)]
    total_tokens: u64,
}

fn has(line: &[u8], words: &str) -> bool {
    // A cut in the middle of a letter only happens where nothing is searched for.
    match std::str::from_utf8(line) {
        Ok(text) => text.contains(words),
        Err(error) => std::str::from_utf8(&line[..error.valid_up_to()]).is_ok_and(|text| text.contains(words)),
    }
}

fn read_claude(memory: &mut Memory, line: &[u8]) {
    if !has(line, "\"usage\":{") {
        return;
    }
    let Ok(ClaudeLine {
        timestamp: Some(time),
        message: Some(ClaudeMessage {
            id: Some(id),
            usage: Some(usage),
        }),
    }) = serde_json::from_slice(line)
    else {
        return;
    };
    let tokens = usage
        .input_tokens
        .saturating_add(usage.cache_creation_input_tokens)
        .saturating_add(usage.output_tokens);
    if let Some(at) = seconds(time) {
        memory.note("claude", id, local_day(at), tokens);
    }
}

fn read_codex(memory: &mut Memory, line: &[u8]) {
    if !has(&line[..line.len().min(256)], "\"token_count\"") {
        return;
    }
    let Ok(CodexLine {
        timestamp: Some(time),
        payload,
    }) = serde_json::from_slice(line)
    else {
        return;
    };
    let Some(at) = seconds(time) else { return };
    if let Some(CodexInfo {
        total_token_usage: total,
        last_token_usage: last,
    }) = payload.info
    {
        let tokens = last
            .input_tokens
            .saturating_sub(last.cached_input_tokens)
            .saturating_add(last.output_tokens);
        memory.note(
            "codex",
            &format!("{time} {}", total.total_tokens),
            local_day(at),
            tokens,
        );
    }
    let newer = memory.limits.as_ref().is_none_or(|(known, _)| *known <= at);
    if let Some(limits) = payload.rate_limits.filter(|_| newer) {
        let windows = codex_windows(&limits, ["used_percent", "window_minutes", "resets_at"]);
        if !windows.is_empty() {
            memory.limits = Some((at, windows));
        }
    }
}

/// Other limits belong to single models and say nothing about the rest.
fn codex_windows(limits: &Value, [used, minutes, resets]: [&str; 3]) -> Vec<Window> {
    let id = limits.get("limit_id").or(limits.get("limitId"));
    if id.is_some_and(|id| !id.is_null() && id != "codex") {
        return Vec::new();
    }
    ["primary", "secondary"]
        .iter()
        .filter_map(|name| {
            let window = &limits[name];
            Some(Window {
                minutes: window[minutes].as_u64()?,
                used: window[used].as_f64()?,
                resets: window[resets].as_i64()?,
                model: None,
            })
        })
        .collect()
}

/// Hands over every complete line from `start` on and returns where the last one ended.
fn lines(file: &mut File, start: u64, until: Instant, mut line: impl FnMut(&[u8])) -> io::Result<(u64, bool)> {
    file.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::with_capacity(256 << 10, file);
    let (mut done, mut length, mut buffer) = (start, 0_u64, Vec::new());
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok((done, true));
        }
        let end = chunk.iter().position(|byte| *byte == b'\n');
        let part = &chunk[..end.unwrap_or(chunk.len())];
        if buffer.len() + part.len() <= LINE {
            buffer.extend_from_slice(part);
        }
        length += part.len() as u64;
        let used = part.len() + usize::from(end.is_some());
        reader.consume(used);
        if end.is_some() {
            if length == buffer.len() as u64 {
                line(&buffer);
            }
            done += length + 1;
            length = 0;
            buffer.clear();
            if Instant::now() >= until {
                return Ok((done, false));
            }
        }
    }
}

fn records(folder: &Path, since: SystemTime, depth: usize, found: &mut Vec<PathBuf>) {
    for entry in crate::files::items(folder) {
        let Ok(kind) = entry.file_type() else { continue };
        let path = entry.path();
        if kind.is_dir() && depth > 0 {
            records(&path, since, depth - 1, found);
        } else if kind.is_file()
            && path.extension().is_some_and(|kind| kind == "jsonl")
            && entry
                .metadata()
                .and_then(|info| info.modified())
                .is_ok_and(|time| time >= since)
        {
            found.push(path);
        }
    }
}

/// Counts what is new in the records. Says whether it got through all of them in time.
fn count(home: &Path, memory: &mut Memory, now: i64, until: Instant) -> bool {
    let first = local_day(now) - DAYS + 1;
    for counted in memory.counted.values_mut() {
        counted.retain(|_, (day, _)| *day >= first);
    }
    let since = SystemTime::UNIX_EPOCH + Duration::from_secs((now - (DAYS + 1) * DAY).max(0) as u64);
    let (mut known, mut complete) = (HashMap::new(), true);
    for tool in &TOOLS {
        let mut found = Vec::new();
        for folder in tool.records {
            records(&home.join(folder), since, 8, &mut found);
        }
        for path in found {
            let Ok(mut file) = File::open(&path) else { continue };
            let Ok(info) = file.metadata() else { continue };
            let name = format!("{}:{}", info.dev(), info.ino());
            let before = memory.files.get(&name).copied().filter(|place| *place <= info.len());
            let start = before.unwrap_or(0);
            let read = if tool.id == "claude" { read_claude } else { read_codex };
            let (place, whole) = lines(&mut file, start, until, |line| read(memory, line)).unwrap_or((start, true));
            known.insert(name, place);
            complete &= whole;
        }
    }
    memory.files = known;
    for counted in memory.counted.values_mut() {
        counted.retain(|_, (day, _)| *day >= first);
    }
    complete
}

/// Reads "Dec 25, 12:50pm", "Jan 2, 2027, 2pm" and "2pm". The year is not needed: a limit never lies further away than a week.
fn reset(text: &str, now: i64) -> Option<i64> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let (date, clock) = text
        .rsplit_once(", ")
        .map_or((None, text), |(date, clock)| (Some(date), clock));
    let (clock, half) = clock.split_at_checked(clock.len().checked_sub(2)?)?;
    let (hour, minute) = clock.split_once(':').unwrap_or((clock, "0"));
    let (hour, minute): (i64, i64) = (hour.trim().parse().ok()?, minute.parse().ok()?);
    let half = match half {
        "am" => 0,
        "pm" => 12,
        _ => return None,
    };
    if !(1..=12).contains(&hour) || !(0..60).contains(&minute) {
        return None;
    }
    let time = (hour % 12 + half) * 3600 + minute * 60;
    let near = |moment: &i64| (now - 3600..now + (DAYS + 1) * DAY).contains(moment);
    let today = now.div_euclid(DAY);
    let Some(date) = date else {
        return [today, today + 1].map(|day| day * DAY + time).into_iter().find(near);
    };
    let (month, date) = date.split_once(',').map_or(date, |(date, _)| date).split_once(' ')?;
    let month = MONTHS.iter().position(|name| *name == month)? as i64 + 1;
    let date: i64 = date.parse().ok()?;
    let year = 1970 + today * 400 / 146_097;
    [year - 1, year, year + 1]
        .map(|year| day_of(year, month, date) * DAY + time)
        .into_iter()
        .find(near)
}

/// What `/usage` of Claude Code says about the account. A line that reads differently one day is left out.
pub(super) fn claude_windows(text: &str, now: i64) -> Vec<Window> {
    text.lines()
        .filter_map(|line| {
            let (name, rest) = line.trim().split_once(": ")?;
            let (minutes, model) = match name {
                "Current session" => (SHORT, None),
                "Current week" | "Current week (all models)" => (WEEK, None),
                _ => {
                    let model = name.strip_prefix("Current week (")?.strip_suffix(')')?;
                    (WEEK, Some(model.to_owned()).filter(|name| name.len() < 40))
                }
            };
            let used = rest.split_once("% used")?.0.trim().parse().ok()?;
            let resets = rest.split_once("resets ")?.1.strip_suffix(" (UTC)")?;
            Some(Window {
                minutes,
                used,
                resets: reset(resets, now)?,
                model,
            })
        })
        .collect()
}

fn command(program: &Path) -> Command {
    let mut command = Command::new(program);
    let folder = program.parent().map(Path::to_string_lossy).unwrap_or_default();
    command
        .current_dir("/")
        .env("PATH", format!("{folder}:/usr/local/bin:/usr/bin:/bin"))
        .env("TZ", "UTC")
        .env("LC_ALL", "C")
        .env("DISABLE_AUTOUPDATER", "1")
        .env_remove("NODE_OPTIONS")
        .stderr(Stdio::null());
    command
}

fn ask_claude(program: &Path, now: i64) -> Option<Vec<Window>> {
    let mut command = command(program);
    // A version too old to know --restricted refuses to start, so none can take this for a question that costs something.
    command.args([
        "-p",
        "/usage",
        "--output-format=json",
        "--no-session-persistence",
        "--restricted",
        "--setting-sources=",
        "--strict-mcp-config",
    ]);
    let answer = talk(command, None, |line| serde_json::from_slice::<Value>(line).ok())?;
    let last = answer.as_array().and_then(|list| list.last()).unwrap_or(&answer);
    (last["num_turns"] == 0).then(|| {
        let mut windows = claude_windows(last["result"].text(), now);
        windows.retain(|window| window.model.is_none());
        windows
    })
}

fn ask_codex(program: &Path) -> Option<Vec<Window>> {
    let mut command = command(program);
    command.arg("app-server");
    let hello = json!({ "id": 0, "method": "initialize",
        "params": { "clientInfo": { "name": "orbis", "title": "Orbis", "version": env!("CARGO_PKG_VERSION") } } });
    let questions = [
        hello,
        json!({ "method": "initialized" }),
        json!({ "id": 1, "method": "account/rateLimits/read" }),
    ];
    let words: String = questions.iter().map(|question| format!("{question}\n")).collect();
    let answer = talk(command, Some(words), |line| {
        serde_json::from_slice::<Value>(line)
            .ok()
            .filter(|value| value["id"] == 1)
    })?;
    Some(codex_answer(&answer))
}

pub(super) fn codex_answer(answer: &Value) -> Vec<Window> {
    codex_windows(
        &answer["result"]["rateLimits"],
        ["usedPercent", "windowDurationMins", "resetsAt"],
    )
}

/// Runs a tool until it has said what is wanted. It may take its time, but not forever.
fn talk(
    mut command: Command,
    words: Option<String>,
    wanted: impl Fn(&[u8]) -> Option<Value> + Send + 'static,
) -> Option<Value> {
    let input = if words.is_some() { Stdio::piped() } else { Stdio::null() };
    let mut child = command.stdin(input).stdout(Stdio::piped()).spawn().ok()?;
    let mut keep_open = child.stdin.take();
    if let (Some(input), Some(words)) = (keep_open.as_mut(), words) {
        let _ = input.write_all(words.as_bytes());
    }
    let output = child.stdout.take()?;
    let (tell, told) = mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(output.take(4 << 20));
        let mut line = Vec::new();
        while reader.read_until(b'\n', &mut line).is_ok_and(|length| length > 0) {
            if let Some(answer) = wanted(&line) {
                let _ = tell.send(answer);
                return;
            }
            line.clear();
        }
    });
    let answer = told.recv_timeout(ASKING).ok();
    let _ = child.kill();
    let _ = child.wait();
    answer
}

fn describe(home: &Path, store: &Path, now: i64, ask: impl Fn(&str) -> Option<Vec<Window>> + Sync) -> Value {
    let path = store.join("usage.json");
    let mut memory = Memory::load(&path);
    let there = |tool: &&Tool| tool.records.iter().any(|folder| home.join(folder).is_dir());
    let (complete, limits) = std::thread::scope(|scope| {
        let asked: Vec<_> = TOOLS
            .iter()
            .filter(there)
            .map(|tool| scope.spawn(|| ask(tool.id)))
            .collect();
        let complete = count(home, &mut memory, now, Instant::now() + COUNTING);
        let limits: Vec<_> = asked.into_iter().map(|one| one.join().ok().flatten()).collect();
        (complete, limits)
    });
    let _ = memory.save(&path);
    if !complete {
        return json!({ "tools": [], "counting": true });
    }
    let today = local_day(now);
    let tools: Vec<Value> = TOOLS
        .iter()
        .filter(there)
        .zip(limits)
        .map(|(tool, limits)| {
            let recorded = || {
                memory
                    .limits
                    .clone()
                    .filter(|_| tool.id == "codex")
                    .map(|(_, windows)| windows)
            };
            let limits: Vec<Window> = limits
                .filter(|windows| !windows.is_empty())
                .or_else(recorded)
                .unwrap_or_default()
                .into_iter()
                .filter(|window| window.resets > now)
                .collect();
            let mut answer = json!({
                "tool": tool.id,
                "today": memory.since(tool.id, today),
                "week": memory.since(tool.id, today - DAYS + 1),
                "days": (today - DAYS + 1..=today).map(|one| memory.sum(tool.id, |day| day == one)).collect::<Vec<_>>(),
                "limits": limits,
            });
            if limits.is_empty() {
                answer["note"] = json!("The limit is not known");
            }
            answer
        })
        .collect();
    json!({ "tools": tools })
}

/// Runs as the person whose tools are counted.
pub fn work() -> io::Result<()> {
    let folder = |name: &str| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    let home = folder("HOME").ok_or_else(|| refuse("This account has no home folder."))?;
    let store = folder("CACHE_DIRECTORY").ok_or_else(|| refuse("There is no place to remember the count."))?;
    let now = crate::change::now() as i64;
    let user = unsafe { libc::getuid() };
    let account = accounts(Path::new(ACCOUNTS)).into_iter().find(|one| one.id == user);
    let folders = FOLDERS.map(PathBuf::from);
    let answer = describe(&home, &store, now, |tool| {
        let program = find(tool, account.as_ref()?, &folders)?;
        if tool == "claude" {
            ask_claude(&program, now)
        } else {
            ask_codex(&program)
        }
    });
    println!("{answer}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Folder;

    /// 2026-12-25 12:00 UTC
    const NOW: i64 = 1_798_200_000;

    fn window(minutes: u64, used: f64, resets: i64) -> Window {
        Window {
            minutes,
            used,
            resets,
            model: None,
        }
    }

    fn home(name: &str) -> (Folder, PathBuf, PathBuf) {
        let root = Folder::new(name);
        let (claude, codex) = (
            root.join(".claude/projects/secret-project"),
            root.join(".codex/sessions/2026/12/25"),
        );
        fs::create_dir_all(&claude).unwrap();
        fs::create_dir_all(&codex).unwrap();
        let (claude, codex) = (claude.join("a.jsonl"), codex.join("rollout.jsonl"));
        fs::write(&claude, include_str!("../../tests/ai-usage/claude.jsonl")).unwrap();
        fs::write(&codex, include_str!("../../tests/ai-usage/codex.jsonl")).unwrap();
        (root, claude, codex)
    }

    #[test]
    fn counts_each_answer_once_and_keeps_words_out() {
        let (root, claude, codex) = home("ai-usage");
        let ask = |_: &str| Some(vec![window(SHORT, 36.0, NOW + 600), window(WEEK, 5.0, NOW - 1)]);
        let answer = describe(&root, &root, NOW, ask);
        // Three answers in the records, one of them written down three times while it grew, and one ten days old.
        let [first, second] = [&answer["tools"][0], &answer["tools"][1]];
        assert_eq!(
            (&first["tool"], &first["today"], &first["week"]),
            (&json!("claude"), &json!(720), &json!(1720))
        );
        let days = first["days"].as_array().unwrap();
        assert_eq!((days.len(), &days[6]), (7, &json!(720)));
        assert_eq!(days.iter().filter_map(Value::as_u64).sum::<u64>(), 1720);
        assert_eq!(
            (&second["tool"], &second["today"], &second["week"]),
            (&json!("codex"), &json!(1500), &json!(1500))
        );
        // The weekly limit has started again since, so its old number means nothing.
        assert_eq!(
            first["limits"],
            json!([{ "minutes": 300, "used": 36.0, "resetsAt": NOW + 600 }])
        );

        // A continued session copies earlier answers, and only what is new is read.
        let copy = claude.with_file_name("b.jsonl");
        fs::copy(&claude, &copy).unwrap();
        let more = r#"{"timestamp":"2026-12-25T11:00:00.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":9000},"last_token_usage":{"input_tokens":50,"output_tokens":50,"total_tokens":100}}}}"#;
        let old = fs::read_to_string(&codex).unwrap();
        fs::write(&codex, format!("{old}{more}\n{{\"timest")).unwrap();
        let answer = describe(&root, &root, NOW, |_| None);
        assert_eq!(
            (&answer["tools"][0]["today"], &answer["tools"][1]["today"]),
            (&json!(720), &json!(1600))
        );
        // Without an answer from the tool itself, its own records say the most. Nothing is guessed for the other one.
        assert_eq!(
            answer["tools"][1]["limits"],
            json!([{ "minutes": 10080, "used": 21.0, "resetsAt": 1_798_290_000 }])
        );
        assert_eq!(answer["tools"][0]["note"], "The limit is not known");

        let kept = fs::read_to_string(root.join("usage.json")).unwrap() + &answer.to_string();
        for word in ["secret", "private words", "msg_", "/home/"] {
            assert!(!kept.contains(word), "{word}");
        }
    }

    #[test]
    fn starts_over_from_a_damaged_memory_and_a_shorter_file() {
        let (root, claude, _) = home("ai-usage-damaged");
        fs::write(root.join("usage.json"), "{").unwrap();
        assert_eq!(describe(&root, &root, NOW, |_| None)["tools"][0]["today"], 720);
        let text = fs::read_to_string(&claude).unwrap();
        fs::write(&claude, text.lines().next().unwrap().to_owned() + "\n").unwrap();
        assert_eq!(describe(&root, &root, NOW, |_| None)["tools"][0]["today"], 720);
        assert_eq!(describe(&root, &root, NOW + 20 * DAY, |_| None)["tools"][0]["week"], 0);
    }

    #[test]
    fn an_unfinished_count_is_not_shown() {
        let (root, ..) = home("ai-usage-slow");
        let mut memory = Memory::default();
        assert!(!count(&root, &mut memory, NOW, Instant::now()));
        while !count(&root, &mut memory, NOW, Instant::now()) {}
        assert_eq!(memory.since("claude", local_day(NOW)), 720);
    }

    #[test]
    fn an_account_that_is_still_counted_is_not_reported_as_unused() {
        let person = |name: &str| Account {
            name: name.to_owned(),
            id: 1000,
            group: 1000,
            home: "/home/x".into(),
        };
        let counting = || Ok(json!({ "tools": [], "counting": true }));
        let done = || Ok(json!({ "tools": [{ "tool": "codex", "today": 1 }] }));
        let broken = || Err(refuse("broken"));
        assert_eq!(
            together(&[person("anna")], vec![counting()]).unwrap(),
            counting().unwrap()
        );
        let both = together(&[person("anna"), person("ben")], vec![counting(), done()]).unwrap();
        assert_eq!(
            both,
            json!({ "tools": [{ "tool": "codex", "today": 1, "account": "ben" }], "counting": true })
        );
        assert_eq!(
            together(&[person("anna"), person("ben")], vec![broken(), done()]).unwrap()["counting"],
            Value::Null
        );
        assert!(together(&[person("anna")], vec![broken()]).is_err());
        assert_eq!(together(&[], vec![]).unwrap(), json!({ "tools": [] }));
    }

    #[test]
    fn reads_what_claude_says_about_limits() {
        let said = include_str!("../../tests/ai-usage/claude-usage.txt");
        let mut fable = window(WEEK, 0.0, day_of(2026, 12, 26) * DAY + 14 * 3600);
        fable.model = Some("Fable".to_owned());
        assert_eq!(
            claude_windows(said, NOW),
            [
                window(SHORT, 36.0, NOW + 50 * 60),
                window(WEEK, 5.0, day_of(2026, 12, 26) * DAY + 14 * 3600),
                fable
            ]
        );
        assert_eq!(
            claude_windows("Current session: soon\nCurrent week: 5% used · resets later", NOW),
            []
        );
        for text in ["Jan 1, 2am", "Jan 1, 2027, 2am"] {
            assert_eq!(
                reset(text, day_of(2026, 12, 30) * DAY),
                Some(day_of(2027, 1, 1) * DAY + 7200)
            );
        }
        assert_eq!(reset("12:30am", NOW), Some(day_of(2026, 12, 26) * DAY + 1800));
        assert_eq!(reset("Mar 3, 2am", NOW), None);
        assert_eq!(reset("€", NOW), None);
    }

    #[test]
    fn a_tool_that_hangs_or_breaks_is_left_out() {
        let shell = |script: &str| {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", script]);
            command
        };
        let any = |line: &[u8]| serde_json::from_slice::<Value>(line).ok();
        assert_eq!(
            talk(shell("echo no; echo '{\"a\":1}'; sleep 60"), None, any),
            Some(json!({ "a": 1 }))
        );
        assert_eq!(talk(shell("exit 1"), Some("x\n".to_owned()), any), None);
    }
}
