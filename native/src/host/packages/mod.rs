//! Updates of the operating system itself. A separate worker does the installing, so nothing that happens to Orbis
//! can interrupt it.

mod apt;
mod packagekit;

use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};

use super::restart::{Restart, now};
use super::sample;
use crate::guard::is_identifier;
use crate::json::Json;
use crate::systemd::Units;
use packagekit::PackageKit;

const CHANGES: usize = 48 << 10;
/// How many packages the page can list or select individually.
const MOST: usize = 1000;
const PLAN_BYTES: u64 = 8 << 20;
const REVIEW: u64 = 15 * 60;
const OUTPUT: u64 = 48 << 10;
const RESTART: &str = "/run/orbis-package-reboot-required";
/// Building a graphics driver for a new kernel takes minutes. Nothing should take this long.
const PATIENCE: Duration = Duration::from_secs(20 * 60);
const INSTALL_IDLE: Duration = Duration::from_secs(6 * 3600);
const SMART: &str = "smartmontools";

const RPM: [&str; 5] = ["fedora", "centos", "rhel", "rocky", "almalinux"];
const ARCH: [&str; 5] = ["arch", "archarm", "manjaro", "endeavouros", "cachyos"];
const ROLLING_SUSE: [&str; 2] = ["opensuse-tumbleweed", "opensuse-slowroll"];

pub struct Checked {
    selected: Vec<Value>,
    operations: Vec<Value>,
}

fn words(command: &str) -> Vec<String> {
    command.split(' ').map(str::to_owned).collect()
}

/// The last words about a job.
pub(super) fn end(job: &mut Value, state: &str, message: impl Into<String>) {
    job["state"] = state.into();
    job["finishedAt"] = now().into();
    job["message"] = message.into().into();
}

pub fn refuse(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

struct System {
    id: String,
    like: String,
    name: String,
}

impl System {
    fn read() -> Self {
        let text = fs::read_to_string("/etc/os-release")
            .or_else(|_| fs::read_to_string("/usr/lib/os-release"))
            .unwrap_or_default();
        Self::parse(&text)
    }

    fn parse(text: &str) -> Self {
        let field = |key: &str| {
            let value = text.lines().find_map(|line| line.strip_prefix(key)?.strip_prefix('='));
            value.unwrap_or_default().trim().trim_matches(['"', '\'']).to_owned()
        };
        let (id, version) = (field("ID"), field("VERSION_ID"));
        let pi = id == "raspbian" || (id == "debian" && Path::new("/etc/rpi-issue").is_file());
        let name = match field("PRETTY_NAME") {
            _ if pi => format!("Raspberry Pi OS {version}").trim().to_owned(),
            name if name.is_empty() => "Linux".to_owned(),
            name => name,
        };
        Self {
            like: format!("{id} {}", field("ID_LIKE")),
            id,
            name,
        }
    }

    fn is(&self, names: &[&str]) -> bool {
        self.like.split_ascii_whitespace().any(|one| names.contains(&one))
    }

    /// Updating only part of these systems breaks them.
    fn whole(&self) -> bool {
        self.is(&ARCH) || self.is(&ROLLING_SUSE)
    }

    /// Why the packages here cannot be updated on a schedule, with nobody looking.
    fn needs_someone(&self, manager: io::Result<Manager>) -> Option<String> {
        match manager {
            Err(error) => Some(super::reason(&error)),
            Ok(Manager::Apt) => None,
            Ok(Manager::PackageKit) if self.whole() => Some(format!(
                "{} is always updated as a whole, which needs you to be there. Install its updates in Updates.",
                self.name
            )),
            Ok(Manager::PackageKit) if self.is(&RPM) || self.is(&["opensuse-leap"]) => None,
            Ok(Manager::PackageKit) => Some(format!(
                "Orbis does not update {} by itself. Install its updates in Updates.",
                self.name
            )),
        }
    }

    fn manager(&self) -> io::Result<Manager> {
        if Path::new("/run/ostree-booted").exists() {
            return Err(refuse("This system updates as one image. Use its own update tool."));
        }
        if self.is(&["debian", "ubuntu", "raspbian"]) && Path::new("/usr/bin/apt-get").is_file() {
            return Ok(Manager::Apt);
        }
        if packagekit::present() {
            return match packagekit::turned_off(Path::new("/")) {
                true => Err(refuse(
                    "PackageKit is turned off on this server. Turn it on with: sudo systemctl unmask packagekit",
                )),
                false => Ok(Manager::PackageKit),
            };
        }
        Err(refuse("Install PackageKit to update this system from Orbis."))
    }

    /// The only package this may install without a review, with a fixed command.
    fn setup_command(&self) -> Option<Vec<String>> {
        let command = if self.is(&RPM) {
            "/usr/bin/dnf -y --setopt=install_weak_deps=False install PackageKit"
        } else if self.is(&ARCH) {
            "/usr/bin/pacman -S --needed --noconfirm -- packagekit"
        } else if self.is(&ROLLING_SUSE) || self.is(&["opensuse-leap"]) {
            "/usr/bin/zypper --non-interactive install --no-recommends -- PackageKit"
        } else {
            return None;
        };
        Some(words(command))
    }

    fn missing_tool(&self) -> Option<Vec<String>> {
        let command = self.setup_command()?;
        (self.manager().is_err()
            && !packagekit::present()
            && Path::new(&command[0]).is_file()
            && !Path::new("/run/ostree-booted").exists())
        .then_some(command)
    }
}

/// Drive health needs only this one package, not the service that updates a system.
fn without_service(mut command: Vec<String>) -> Vec<String> {
    command.pop();
    command.push(SMART.to_owned());
    command
}

/// Which kind of system this is, for the few things that are named differently on each.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Family {
    Debian,
    Fedora,
    Rhel,
    Arch,
    Suse,
    Other,
}

impl Family {
    pub fn read() -> Self {
        let system = System::read();
        if Path::new("/run/ostree-booted").exists() {
            Self::Other
        } else if system.is(&["debian", "ubuntu", "raspbian"]) {
            Self::Debian
        } else if system.id == "fedora" {
            Self::Fedora
        } else if system.is(&RPM) {
            Self::Rhel
        } else if system.is(&ARCH) {
            Self::Arch
        } else if system.is(&ROLLING_SUSE) || system.is(&["opensuse-leap", "suse", "opensuse"]) {
            Self::Suse
        } else {
            Self::Other
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Manager {
    Apt,
    PackageKit,
}

pub fn capabilities() -> Vec<&'static str> {
    let mut all = vec!["restart.v1", "sentinel-cli.v1", "sentinel-console.v1"];
    let Ok(manager) = System::read().manager() else {
        all.push("packages.external.v1");
        return all;
    };
    all.extend(["packages.refresh.v1", "drives.tools-install.v1"]);
    if manager == Manager::PackageKit {
        all.push("packages.packagekit.v1");
    }
    all
}

/// Whether a schedule can update this system, and why not.
pub fn automatic() -> Value {
    let system = System::read();
    let reason = system.needs_someone(system.manager());
    json!({ "available": reason.is_none(), "reason": reason })
}

pub fn restart_needed() -> bool {
    ["/run/reboot-required", RESTART]
        .iter()
        .any(|path| Path::new(path).exists())
}

/// Which other program changes packages now. Starting next to it only leads to an error about a lock.
fn at_work(root: &Path) -> Option<&'static str> {
    let akmods = fs::File::open(root.join("run/akmods/akmods.lock"));
    if akmods.is_ok_and(|file| {
        let taken = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) } != 0;
        taken && io::Error::last_os_error().kind() == io::ErrorKind::WouldBlock
    }) {
        return Some("This server is building drivers for a new kernel.");
    }
    let locks = [
        "var/lib/dpkg/lock-frontend",
        "var/lib/dpkg/lock",
        "var/lib/apt/lists/lock",
        "usr/lib/sysimage/rpm/.rpm.lock",
        "var/lib/rpm/.rpm.lock",
        "var/lib/dnf/system-repo.lock",
    ];
    locks
        .iter()
        .any(|path| crate::power::record_locked(&root.join(path)))
        .then_some("Another program is installing or updating packages.")
}

fn wait_for_others(root: &Path, limit: Duration, pause: Duration, say: &mut dyn FnMut(&str)) -> io::Result<()> {
    let start = std::time::Instant::now();
    let mut said = None;
    while let Some(reason) = at_work(root) {
        if start.elapsed() >= limit {
            return Err(refuse(format!("{reason} It has not finished, so nothing was changed.")));
        }
        if said != Some(reason) {
            say(&format!("{reason} Waiting for it to finish."));
            said = Some(reason);
        }
        std::thread::sleep(pause);
    }
    Ok(())
}

fn list(system: &System, manager: Manager) -> io::Result<Vec<Value>> {
    match manager {
        Manager::Apt => apt::list(),
        Manager::PackageKit => PackageKit::open(None)?.list(system.whole()),
    }
}

fn select(mut rows: Vec<Value>, whole: bool, names: Option<&[&str]>) -> io::Result<Vec<Value>> {
    let count = rows.len();
    if let Some(names) = names {
        let wanted: std::collections::HashSet<_> = names.iter().copied().collect();
        rows.retain(|row| wanted.contains(row["name"].text()));
        if names.len() > MOST || names.len() != rows.len() || wanted.len() != names.len() {
            return Err(refuse("The available updates changed. Try again."));
        }
    } else if !whole {
        return Err(refuse("Choose the packages to update on this server."));
    }
    if whole && rows.len() != count {
        return Err(refuse("This system needs a full upgrade. Check for updates again."));
    }
    if rows.is_empty() || rows.iter().any(|row| row["ready"] != true) {
        return Err(refuse("The available updates changed. Try again."));
    }
    Ok(rows)
}

fn review(system: &System, names: Option<&[&str]>) -> io::Result<Checked> {
    let manager = system.manager()?;
    let whole = manager == Manager::PackageKit && system.whole();
    let selected = select(list(system, manager)?, whole, names)?;
    match manager {
        Manager::Apt => apt::review(selected, false),
        Manager::PackageKit => PackageKit::open(None)?.review("UpdatePackages", selected),
    }
}

fn review_new(system: &System, name: &str) -> io::Result<Checked> {
    match system.manager()? {
        Manager::Apt => apt::review(apt::available(name)?, true),
        Manager::PackageKit => {
            let mut kit = PackageKit::open(None)?;
            let selected = kit.available(name)?;
            kit.review("InstallPackages", selected)
        }
    }
}

/// Output of package tools is shown in the dashboard, so passwords in it are not.
fn presentable(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text.chars().peekable();
    while let Some(character) = rest.next() {
        match character {
            '\u{1b}' => match rest.next() {
                Some('[') => while rest.next().is_some_and(|one| !('@'..='~').contains(&one)) {},
                Some(']') => while rest.next().is_some_and(|one| one != '\u{7}' && one != '\\') {},
                _ => {}
            },
            '\r' if rest.peek() == Some(&'\n') => {}
            '\r' => out.push('\n'),
            '\n' | '\t' => out.push(character),
            _ if character.is_control() => {}
            _ => out.push(character),
        }
    }
    let secret = [
        "password",
        "passwd",
        "token",
        "secret",
        "api_key",
        "apikey",
        "api-key",
        "authorization",
        "bearer",
    ];
    let lines = out.split('\n').map(|line| {
        let lower = line.to_ascii_lowercase();
        let hidden = secret
            .iter()
            .filter_map(|word| lower.find(word).map(|at| at + word.len()))
            .min();
        let line = match hidden {
            Some(end) if line[end..].starts_with([':', '=', ' ']) => format!("{} [hidden]", &line[..end]),
            _ => line.to_owned(),
        };
        let words = line.split(' ').map(|word| {
            let Some(at) = word.find("://") else {
                return word.to_owned();
            };
            let (scheme, rest) = word.split_at(at + 3);
            let host = rest.split('/').next().unwrap_or_default();
            let rest = &rest[host.rfind('@').map_or(0, |at| at + 1)..];
            let end = rest.find(['?', '#']);
            format!(
                "{scheme}{}{}",
                &rest[..end.unwrap_or(rest.len())],
                if end.is_some() { "?[hidden]" } else { "" }
            )
        });
        words.collect::<Vec<_>>().join(" ")
    });
    lines.collect::<Vec<_>>().join("\n")
}

pub struct Packages {
    state: PathBuf,
    program: PathBuf,
    units: Box<dyn Units>,
    restart: Arc<Restart>,
    lock: Mutex<()>,
}

fn unit(id: &str) -> String {
    format!("orbis-package-{id}.service")
}

fn unfinished(job: &Value) -> bool {
    matches!(job["state"].as_str(), Some("queued" | "running"))
}

impl Packages {
    pub fn new(state: &Path, program: PathBuf, units: Box<dyn Units>, restart: Arc<Restart>) -> Self {
        Self {
            state: state.to_owned(),
            program,
            units,
            restart,
            lock: Mutex::default(),
        }
    }

    fn guard(&self) -> MutexGuard<'_, ()> {
        crate::files::locked(&self.lock)
    }

    fn read(&self, name: &str) -> Value {
        crate::files::load(
            &self.state.join(name),
            if name.starts_with("package-plan-") {
                PLAN_BYTES
            } else {
                1 << 20
            },
        )
        .filter(Value::is_object)
        .unwrap_or_default()
    }

    fn write(&self, name: &str, value: &Value) -> io::Result<()> {
        crate::files::save(&self.state.join(name), value)
    }

    fn job(&self) -> Value {
        self.read("package-job.json")
    }

    fn alive(&self, id: &str) -> bool {
        self.units.busy(&unit(id))
    }

    /// The job as it is now. A worker that vanished counts as interrupted and blocks nothing.
    fn settled(&self) -> io::Result<Value> {
        let mut job = self.job();
        let recent = job["createdAt"]
            .as_f64()
            .is_some_and(|at| (0.0..10.0).contains(&(now() - at)));
        let id = job["id"].text().to_owned();
        if unfinished(&job) && !recent && !(is_identifier(&id) && self.alive(&id)) {
            // It may have finished between the two looks.
            job = self.job();
            if unfinished(&job) {
                let message = "Installing stopped before it finished. The next update repairs what is left.";
                end(&mut job, "interrupted", message);
                self.write("package-job.json", &job)?;
            }
        }
        Ok(job)
    }

    /// Only work in progress makes anyone wait. A failed attempt never does.
    fn require_free(&self) -> io::Result<Value> {
        let job = self.settled()?;
        if unfinished(&job) {
            return Err(refuse("System packages are being updated. Wait for that to finish."));
        }
        Ok(job)
    }

    pub fn busy(&self) -> bool {
        self.settled().is_ok_and(|job| unfinished(&job))
    }

    fn log(&self, id: &str) -> PathBuf {
        self.state.join(format!("package-job-{id}.log"))
    }

    fn output(&self, id: &str) -> io::Result<Value> {
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.log(id));
        let mut file = match file {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(json!({ "text": "", "bytes": 0, "truncated": false, "updatedAt": null }));
            }
            file => file?,
        };
        let info = file.metadata()?;
        let start = info.len().saturating_sub(OUTPUT);
        file.seek(SeekFrom::Start(start))?;
        let mut bytes = Vec::new();
        file.take(OUTPUT).read_to_end(&mut bytes)?;
        if start > 0 {
            let line = bytes.iter().position(|byte| *byte == b'\n').map_or(0, |at| at + 1);
            bytes.drain(..line);
        }
        Ok(json!({
            "text": presentable(&String::from_utf8_lossy(&bytes)), "bytes": info.len(), "truncated": start > 0,
            "updatedAt": info.mtime(),
        }))
    }

    fn about(&self, job: &Value) -> Value {
        json!({
            "id": job["id"], "state": job["state"], "createdAt": job["createdAt"], "startedAt": job["startedAt"],
            "finishedAt": job["finishedAt"], "message": job["message"], "exitCode": job["exitCode"],
            "operationCount": job["operationCount"], "untouched": job["untouched"] == true,
            "output": self.output(job["id"].text()).unwrap_or_default(),
        })
    }

    pub fn status(&self) -> io::Result<Value> {
        let job = self.settled()?;
        if !is_identifier(job["id"].text()) {
            return Ok(json!({ "available": true, "job": null }));
        }
        let mut out = self.about(&job);
        let kind = job["kind"].as_str();
        if let Some(kind) = kind {
            out["kind"] = kind.into();
        }
        if kind == Some("refresh") && !unfinished(&job) && job["lastUpdate"]["state"] == "complete" {
            out["lastUpdate"] = self.about(&job["lastUpdate"]);
        }
        if matches!(job["state"].as_str(), Some("failed" | "interrupted")) {
            out["retryable"] = true.into();
        }
        out["rebootRequired"] = (job["rebootRequired"] == true && restart_needed()).into();
        Ok(json!({ "available": true, "job": out }))
    }

    pub fn inventory(&self) -> Value {
        let system = System::read();
        let result = system
            .manager()
            .and_then(|manager| Ok((manager, list(&system, manager)?)));
        let (manager, rows) = match result {
            Ok(found) => found,
            Err(error) => {
                let mut out = json!({
                    "available": false, "operatingSystem": system.name, "reason": super::reason(&error),
                });
                if let Some(command) = system.missing_tool() {
                    out["setupPackages"] = json!([command.last()]);
                }
                return out;
            }
        };
        Self::inventory_for(&system, manager, rows)
    }

    fn inventory_for(system: &System, manager: Manager, mut rows: Vec<Value>) -> Value {
        let native = manager == Manager::Apt;
        let whole = !native && system.whole();
        if whole && rows.iter().any(|row| row["ready"] != true) {
            for row in &mut rows {
                row["ready"] = false.into();
            }
        }
        rows.sort_by_cached_key(|row| {
            let name = row["name"].text().to_owned();
            (row["ready"] != true, row["security"] != true, name)
        });
        let (count, ready) = (rows.len(), rows.iter().filter(|row| row["ready"] == true).count());
        rows.truncate(MOST);
        json!({
            "available": true, "manager": if native { "apt" } else { "packagekit" }, "readiness": "available",
            "fullUpgradeOnly": whole, "operatingSystem": system.name,
            "checkedAt": sample::iso(SystemTime::now()), "indexesUpdatedAt": if native { apt::refreshed() } else { None },
            "rebootRequired": restart_needed(), "readyPackageCount": ready, "deferredPackageCount": count - ready,
            "packageCount": count, "truncated": count > MOST, "packages": rows,
        })
    }

    pub fn changelog(&self, name: &str) -> io::Result<Value> {
        let system = System::read();
        let manager = system.manager()?;
        let row = list(&system, manager)?.into_iter().find(|row| row["name"] == name);
        let row = row.ok_or_else(|| refuse("This package has no update now."))?;
        let field = |key: &str| row[key].text();
        let (source, text) = match manager {
            Manager::Apt => (
                "APT distribution changelog",
                apt::changes(name, field("candidateVersion")),
            ),
            Manager::PackageKit => ("PackageKit", PackageKit::open(None)?.changes(field("packageId"))),
        };
        let mut text = text.unwrap_or_default();
        let truncated = text.len() > CHANGES;
        text.truncate(text.floor_char_boundary(CHANGES));
        let mut out = json!({
            "name": name, "candidateVersion": field("candidateVersion"), "source": source,
            "available": !text.trim().is_empty(),
        });
        if text.trim().is_empty() {
            out["reason"] = "This package has no notes for its new version, or they cannot be reached.".into();
        } else {
            out["body"] = text.into();
            out["truncated"] = truncated.into();
        }
        Ok(out)
    }

    fn plan(&self, kind: Option<&str>, checked: Checked) -> io::Result<Value> {
        for entry in fs::read_dir(&self.state)?.flatten() {
            let name = entry.file_name();
            let old = entry
                .metadata()
                .and_then(|info| info.modified())
                .ok()
                .and_then(|at| at.elapsed().ok());
            let plan = name.to_str().is_some_and(|name| name.starts_with("package-plan-"));
            if plan && old.is_some_and(|age| age.as_secs() > REVIEW) {
                let _ = fs::remove_file(entry.path());
            }
        }
        let (id, at) = (crate::guard::identifier(), now());
        let plan = json!({
            "id": id, "createdAt": at, "kind": kind, "selected": checked.selected, "operations": checked.operations,
        });
        let bytes = serde_json::to_vec(&plan)?;
        if bytes.len() as u64 > PLAN_BYTES {
            return Err(refuse(
                "This update is too large to review in Orbis. Use the server’s package manager.",
            ));
        }
        crate::files::replace(&self.state.join(format!("package-plan-{id}.json")), &bytes, 0o600)?;
        Ok(json!({
            "planId": id, "createdAt": at, "expiresAt": at + REVIEW as f64, "selected": plan["selected"],
            "operations": plan["operations"],
        }))
    }

    pub fn review(&self, body: &Value) -> io::Result<Value> {
        let _guard = self.guard();
        self.require_free()?;
        if body.as_object().is_none_or(|fields| fields.len() != 1) {
            return Err(refuse("Choose one package review."));
        }
        let names = if body["fullUpgrade"] == true {
            None
        } else {
            let names: Vec<&str> = body["names"].texts().collect();
            if names.is_empty() || names.len() != body["names"].each().count() {
                return Err(refuse("Choose the packages to update."));
            }
            Some(names)
        };
        self.plan(None, review(&System::read(), names.as_deref())?)
    }

    pub fn review_smart(&self) -> io::Result<Value> {
        let _guard = self.guard();
        self.require_free()?;
        self.plan(Some("smart-tools"), review_new(&System::read(), SMART)?)
    }

    /// Drive health needs one small tool. It is installed when somebody looks at the drives, and tried once a day.
    pub fn fetch_drive_tools(self: &std::sync::Arc<Self>) {
        let tried = self.state.join("drive-tools-tried");
        let recent = fs::metadata(&tried).and_then(|info| info.modified()).ok();
        let recent = recent.and_then(|at| at.elapsed().ok());
        if recent.is_some_and(|age| age.as_secs() < 86_400) || self.busy() || fs::write(&tried, "").is_err() {
            return;
        }
        let own = std::sync::Arc::clone(self);
        std::thread::spawn(move || {
            let begun = own.install_drive_tools();
            if let Err(error) = begun {
                eprintln!("The drive tools could not be installed: {error}");
            }
        });
    }

    fn install_drive_tools(&self) -> io::Result<Value> {
        if System::read().missing_tool().is_none() {
            let plan = self.review_smart()?;
            return self.apply(plan["planId"].text(), Some("smart-tools"));
        }
        let _guard = self.guard();
        self.require_free()?;
        self.start(json!({
            "id": crate::guard::identifier(), "kind": "smart-tools", "message": "Installing smartmontools.",
        }))
    }

    fn start(&self, mut job: Value) -> io::Result<Value> {
        let id = job["id"].text().to_owned();
        self.restart.before(|| {
            job["state"] = "queued".into();
            job["createdAt"] = now().into();
            self.write("package-job.json", &job)?;
            let program = [
                self.program.display().to_string(),
                "system-packages".to_owned(),
                id.clone(),
            ];
            if let Err(error) = self.units.detach(&unit(&id), &program)
                && !self.alive(&id)
            {
                end(&mut job, "failed", format!("Installing could not start: {error}"));
                self.write("package-job.json", &job)?;
            }
            Ok(json!({ "jobId": id, "state": job["state"] }))
        })
    }

    pub fn apply(&self, id: &str, kind: Option<&str>) -> io::Result<Value> {
        let _guard = self.guard();
        self.require_free()?;
        let plan = if is_identifier(id) {
            self.read(&format!("package-plan-{id}.json"))
        } else {
            Value::Null
        };
        let recent = plan["createdAt"]
            .as_f64()
            .is_some_and(|at| (-5.0..REVIEW as f64).contains(&(now() - at)));
        if plan["id"] != id || !recent || plan["kind"].as_str() != kind {
            return Err(refuse("This review is no longer valid. Review the packages again."));
        }
        let message = if kind.is_some() {
            "Installing smartmontools."
        } else {
            "Installing system updates."
        };
        let count = plan["operations"].as_array().map_or(0, Vec::len);
        let mut job = json!({ "id": id, "message": message, "operationCount": count });
        if let Some(kind) = kind {
            job["kind"] = kind.into();
        }
        self.start(job)
    }

    pub fn refresh(&self) -> io::Result<Value> {
        let _guard = self.guard();
        let mut before = self.require_free()?;
        System::read().manager()?;
        let id = crate::guard::identifier();
        let mut job = json!({ "id": id, "kind": "refresh", "message": "Refreshing package lists." });
        if before["kind"] == "refresh" {
            before = before["lastUpdate"].take();
        }
        if before["kind"].is_null() && before["state"] == "complete" {
            job["lastUpdate"] = before;
        }
        self.start(job)
    }

    pub fn set_up(&self) -> io::Result<Value> {
        let _guard = self.guard();
        self.require_free()?;
        System::read()
            .missing_tool()
            .ok_or_else(|| refuse("This system needs no other update tools."))?;
        self.start(json!({
            "id": crate::guard::identifier(), "kind": "setup", "message": "Installing system update tools.",
        }))
    }

    fn run(&self, commands: &[Vec<String>], log: &File, job: &mut Value) -> io::Result<()> {
        for command in commands {
            let mut child = Command::new(&command[0])
                .args(&command[1..])
                .env_clear()
                .envs([
                    ("PATH", "/usr/sbin:/usr/bin:/sbin:/bin"),
                    ("LC_ALL", "C.UTF-8"),
                    ("HOME", "/root"),
                    ("DEBIAN_FRONTEND", "noninteractive"),
                    ("NEEDRESTART_MODE", "l"),
                ])
                .stdin(Stdio::null())
                .stdout(log.try_clone()?)
                .stderr(log.try_clone()?)
                .spawn()?;
            let refresh = job["kind"] == "refresh";
            let limit = if refresh {
                Duration::from_secs(300)
            } else {
                INSTALL_IDLE
            };
            let mut progress = std::time::Instant::now();
            let mut bytes = 0;
            let status = loop {
                if let Some(status) = child.try_wait()? {
                    break status;
                }
                if !refresh
                    && let Ok(info) = log.metadata()
                    && info.len() != bytes
                {
                    bytes = info.len();
                    progress = std::time::Instant::now();
                }
                if progress.elapsed() > limit {
                    let _ = child.kill();
                    child.wait()?;
                    return Err(refuse(if refresh {
                        "Refreshing the package lists took too long. Check the server’s network and try again."
                    } else {
                        "The package manager made no progress for six hours. Check the packages on the server before trying again."
                    }));
                }
                std::thread::sleep(Duration::from_millis(200));
            };
            if !status.success() {
                let code = status.code().unwrap_or(-1);
                job["exitCode"] = code.into();
                let output = self.output(job["id"].text()).unwrap_or_default();
                let detail = crate::command::last_words(output["text"].text().as_bytes());
                return Err(refuse(
                    format!("The package manager stopped with an error (code {code}). {detail}").trim(),
                ));
            }
        }
        Ok(())
    }

    fn carry_out(&self, job: &mut Value, log: &File) -> io::Result<&'static str> {
        let id = job["id"].text().to_owned();
        let system = System::read();
        let mut say = |line: &str| {
            let _ = writeln!(&*log, "{line}");
        };
        job["untouched"] = true.into();
        wait_for_others(Path::new("/"), PATIENCE, Duration::from_secs(5), &mut say)?;
        match job["kind"].as_str() {
            Some("setup") => {
                let Some(command) = system.missing_tool() else {
                    return Ok("System update tools installed.");
                };
                self.run(&[command], log, job)?;
                System::read().manager()?;
                Ok("System update tools installed.")
            }
            Some("refresh") => match system.manager()? {
                Manager::Apt => {
                    self.run(&[apt::refresh()], log, job)?;
                    Ok("Package lists refreshed.")
                }
                Manager::PackageKit => {
                    PackageKit::open(Some(&mut say))?.refresh()?;
                    Ok("Package lists refreshed.")
                }
            },
            Some("smart-tools") if let Some(command) = system.missing_tool() => {
                self.run(&[without_service(command)], log, job)?;
                Ok("System packages installed.")
            }
            kind => {
                let smart = kind == Some("smart-tools");
                let plan = self.read(&format!("package-plan-{id}.json"));
                let checked = if smart {
                    review_new(&system, SMART)
                } else if system.whole() {
                    review(&system, None)
                } else {
                    let names: Vec<&str> = plan["selected"].each().filter_map(|row| row["name"].as_str()).collect();
                    review(&system, Some(&names))
                }?;
                // Never installs anything the owner did not see.
                if plan["operations"].as_array() != Some(&checked.operations)
                    || (system.whole() && plan["selected"].as_array() != Some(&checked.selected))
                {
                    return Err(refuse(
                        "The available packages changed since the review. Review them again.",
                    ));
                }
                let manager = system.manager()?;
                job["untouched"] = false.into();
                self.write("package-job.json", job)?;
                match manager {
                    Manager::Apt => self.run(&apt::commands(&checked), log, job)?,
                    Manager::PackageKit => {
                        let method = if smart { "InstallPackages" } else { "UpdatePackages" };
                        if PackageKit::open(Some(&mut say))?.apply(&system, method, &checked)? {
                            fs::write(RESTART, "")?;
                        }
                    }
                }
                Ok("System packages installed.")
            }
        }
    }

    /// Runs in its own unit.
    pub fn work(&self, id: &str) -> io::Result<()> {
        let mut job = self.job();
        if job["id"] != id || job["state"] != "queued" {
            return Err(refuse("There is nothing to install."));
        }
        job["state"] = "running".into();
        job["startedAt"] = now().into();
        self.write("package-job.json", &job)?;
        let log = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(self.log(id))?;
        let result = self.carry_out(&mut job, &log);
        let _ = log.sync_all();
        self.finish(job, result)
    }

    fn finish(&self, mut job: Value, result: io::Result<&str>) -> io::Result<()> {
        job["rebootRequired"] = restart_needed().into();
        if job["exitCode"].is_null() {
            job["exitCode"] = i32::from(result.is_err()).into();
        }
        match &result {
            Ok(message) => end(&mut job, "complete", *message),
            Err(error) => end(&mut job, "failed", super::reason(error)),
        }
        self.write("package-job.json", &job)?;
        result.map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::FakeUnits;

    fn packages(root: &Path, units: &FakeUnits) -> Packages {
        let restart = Restart::new(root, Box::new(units.clone()));
        Packages::new(root, "/bin/true".into(), Box::new(units.clone()), restart)
    }

    /// `cargo test --lib updates_of_this_machine -- --ignored --nocapture`. Only asks what is available.
    #[test]
    #[ignore = "asks the package manager of this machine"]
    fn updates_of_this_machine() {
        let system = System::read();
        let start = std::time::Instant::now();
        let rows = list(&system, system.manager().unwrap()).unwrap();
        println!("{} {} updates in {:?}", automatic(), rows.len(), start.elapsed());
    }

    #[test]
    fn rolling_systems_are_identified_by_id_and_ancestry() {
        for id in [
            "arch",
            "archarm",
            "endeavouros",
            "cachyos",
            "manjaro",
            "opensuse-tumbleweed",
            "opensuse-slowroll",
        ] {
            assert!(System::parse(&format!("ID=\"{id}\"")).whole(), "{id}");
            assert!(
                System::parse(&format!("ID=other\nID_LIKE='linux\t{id} other'")).whole(),
                "{id}"
            );
        }
        for text in [
            "ID=opensuse-leap\nID_LIKE=\"suse opensuse\"",
            "ID=other\nID_LIKE=archived",
            "ID=fedora",
        ] {
            assert!(!System::parse(text).whole(), "{text}");
        }
    }

    #[test]
    fn the_page_limit_does_not_split_a_whole_update_or_lose_the_saved_review() {
        let system = System::parse("ID=opensuse-slowroll\nID_LIKE=\"opensuse suse opensuse-tumbleweed\"");
        let count = MOST + 73;
        let mut rows: Vec<_> = (0..count)
            .map(|index| {
                json!({
                    "name": format!("package-{index}"), "ready": true, "candidateVersion": "2",
                    "sources": [{ "origin": "repository".repeat(100) }],
                })
            })
            .collect();
        let shown = Packages::inventory_for(&system, Manager::PackageKit, rows.clone());
        assert_eq!(shown["readyPackageCount"], count);
        assert_eq!(shown["packages"].each().count(), MOST);
        assert_eq!(shown["fullUpgradeOnly"], true);
        assert_eq!(shown["truncated"], true);
        let names: Vec<_> = shown["packages"].each().map(|row| row["name"].text()).collect();
        assert!(select(rows.clone(), true, Some(&names)).is_err());
        assert!(select(rows.clone(), false, None).is_err());
        assert_eq!(select(rows.clone(), false, Some(&names[..2])).unwrap().len(), 2);
        rows[count - 1]["ready"] = false.into();
        let held = Packages::inventory_for(&system, Manager::PackageKit, rows.clone());
        assert_eq!(held["readyPackageCount"], 0);
        assert_eq!(held["deferredPackageCount"], count);
        assert!(select(rows.clone(), true, None).is_err());
        rows[count - 1]["ready"] = true.into();
        let selected = select(rows, true, None).unwrap();
        let operations = selected
            .iter()
            .map(|row| json!({ "name": row["name"], "action": "upgrade" }))
            .collect();
        let root = crate::fake::Folder::new("large-update");
        fs::create_dir_all(&*root).unwrap();
        let packages = packages(&root, &FakeUnits::default());
        let plan = packages.plan(None, Checked { selected, operations }).unwrap();
        let id = plan["planId"].text();
        assert!(root.join(format!("package-plan-{id}.json")).metadata().unwrap().len() > 1 << 20);
        assert_eq!(packages.apply(id, None).unwrap()["state"], "queued");
        assert_eq!(packages.job()["operationCount"], count);
    }

    #[test]
    fn a_long_log_preserves_the_result_and_the_first_failed_command() {
        let root = crate::fake::Folder::new("package-log");
        fs::create_dir_all(&*root).unwrap();
        let packages = packages(&root, &FakeUnits::default());
        for (code, state) in [(0, "complete"), (42, "failed")] {
            let id = crate::guard::identifier();
            let log = File::create(packages.log(&id)).unwrap();
            let mut job = json!({ "id": id, "state": "running", "operationCount": 650 });
            let script = format!(
                "i=0; while [ $i -lt 650 ]; do printf '%02048d\\n' $i; i=$((i+1)); done; \
                 echo 'Password: secret'; echo 'Repository unavailable' >&2; exit {code}"
            );
            let commands = [vec!["/bin/sh".into(), "-c".into(), script], words("/bin/true")];
            let result = packages
                .run(&commands, &log, &mut job)
                .map(|()| "System packages installed.");
            assert_eq!(packages.finish(job, result).is_ok(), code == 0);
            let status = packages.status().unwrap();
            let job = &status["job"];
            assert_eq!(job["state"], state);
            assert_eq!(job["exitCode"], code);
            assert_eq!(job["operationCount"], 650);
            assert_eq!(job["output"]["truncated"], true);
            assert!(job["output"]["bytes"].as_u64().unwrap() > 1 << 20);
            assert!(!job.to_string().contains("secret"));
            if code != 0 {
                assert!(job["message"].text().contains("Repository unavailable"));
            }
        }
    }

    #[test]
    fn waits_for_other_package_managers_but_not_forever() {
        let root = crate::fake::Folder::new("others");
        let lock = root.join("run/akmods/akmods.lock");
        fs::create_dir_all(lock.parent().unwrap()).unwrap();
        let mut lines = Vec::new();
        let short = Duration::from_millis(5);
        let mut wait = |limit| wait_for_others(&root, limit, short, &mut |line: &str| lines.push(line.to_owned()));
        wait(Duration::ZERO).unwrap();
        let held = File::create(&lock).unwrap();
        wait(Duration::ZERO).unwrap();
        assert_eq!(unsafe { libc::flock(held.as_raw_fd(), libc::LOCK_EX) }, 0);
        let error = wait(Duration::from_millis(20)).unwrap_err().to_string();
        assert!(
            error.contains("building drivers") && error.contains("nothing was changed"),
            "{error}"
        );
        let builder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            drop(held);
        });
        wait(Duration::from_secs(10)).unwrap();
        builder.join().unwrap();
        assert_eq!(lines.len(), 2);
    }

    #[test]
    fn packages_and_a_restart_never_start_together() {
        for turn in 0..40 {
            let root = crate::fake::Folder::new("entrance");
            fs::create_dir_all(&*root).unwrap();
            let units = FakeUnits::default();
            let packages = packages(&root, &units);
            let id = crate::guard::identifier();
            let plan = json!({ "id": id, "kind": "smart-tools", "createdAt": now(), "operations": [{}] });
            packages.write(&format!("package-plan-{id}.json"), &plan).unwrap();
            let review = packages.restart.review().unwrap();
            let together = std::sync::Barrier::new(2);
            let (install, restart) = std::thread::scope(|scope| {
                let install = scope.spawn(|| {
                    together.wait();
                    std::thread::sleep(Duration::from_micros(turn % 4 * 50));
                    packages.apply(&id, Some("smart-tools"))
                });
                together.wait();
                let restart = packages.restart.apply(review["planId"].text());
                (install.join().unwrap(), restart)
            });
            assert!(install.is_ok() != restart.is_ok(), "{install:?} {restart:?}");
            assert_eq!(units.runs(&unit(&id)), install.is_ok());
            if let Err(error) = install {
                assert!(error.to_string().contains("restarting"), "{error}");
                assert!(packages.job().is_null());
            }
        }
    }

    #[test]
    fn a_failure_on_record_stops_nothing() {
        let root = crate::fake::Folder::new("record");
        fs::create_dir_all(&*root).unwrap();
        let packages = packages(&root, &FakeUnits::default());
        let job =
            json!({ "id": crate::guard::identifier(), "state": "failed", "createdAt": 1.0, "message": "Locked." });
        packages.write("package-job.json", &job).unwrap();
        assert!(!packages.busy());
        packages.require_free().unwrap();
        assert_eq!(packages.status().unwrap()["job"]["untouched"], false);
    }

    #[test]
    fn only_systems_that_take_single_updates_are_updated_by_themselves() {
        let ask = |id: &str, like: &str, manager| {
            let like = format!("{id} {like}");
            let (id, name) = (id.to_owned(), "This system".to_owned());
            System { id, like, name }.needs_someone(manager)
        };
        let kit = || Ok(Manager::PackageKit);
        for (id, like) in [
            ("fedora", ""),
            ("rhel", "fedora"),
            ("almalinux", "rhel centos fedora"),
            ("opensuse-leap", "suse opensuse"),
        ] {
            assert_eq!(ask(id, like, kit()), None, "{id}");
        }
        assert_eq!(ask("ubuntu", "debian", Ok(Manager::Apt)), None);
        for (id, like) in [
            ("arch", ""),
            ("manjaro", "arch"),
            ("opensuse-tumbleweed", "opensuse suse"),
            ("opensuse-slowroll", "opensuse suse opensuse-tumbleweed"),
        ] {
            assert!(ask(id, like, kit()).unwrap().contains("as a whole"), "{id}");
        }
        assert!(ask("mageia", "", kit()).unwrap().contains("by itself"));
        let missing = "Install PackageKit to update this system from Orbis.";
        assert_eq!(ask("fedora", "", Err(refuse(missing))).as_deref(), Some(missing));
    }

    #[test]
    fn the_drive_tool_needs_no_update_service() {
        for (system, last) in [("ID=fedora", "install"), ("ID=arch", "--"), ("ID=opensuse-leap", "--")] {
            let command = without_service(System::parse(system).setup_command().unwrap());
            assert_eq!(command[command.len() - 2..], [last, SMART]);
        }
    }

    #[test]
    fn packagekit_install_works_with_dnf4_and_dnf5() {
        for system in ["ID=fedora", "ID=rocky\nID_LIKE=rhel"] {
            assert_eq!(
                System::parse(system).setup_command().unwrap(),
                [
                    "/usr/bin/dnf",
                    "-y",
                    "--setopt=install_weak_deps=False",
                    "install",
                    "PackageKit"
                ]
            );
        }
    }

    #[test]
    fn hides_secrets_and_control_characters() {
        let text = "\u{1b}[32mGet:1\u{1b}[0m https://user:pa55@repo.example/x?key=1 ok\r\nPassword: hunter2\rtokens are fine\u{7}\n";
        let shown = presentable(text);
        assert_eq!(
            shown,
            "Get:1 https://repo.example/x?[hidden] ok\nPassword [hidden]\ntokens are fine\n"
        );
    }
}
