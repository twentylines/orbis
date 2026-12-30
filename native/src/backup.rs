//! Backups of everything Orbis keeps: its settings, accounts and history, and the data of every app.
//!
//! Each backup has its own directory with the file and a small record of how it went. The work runs in its own systemd
//! unit. If that unit is gone while the record still says it works, the apps it stopped are started again.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Seek, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::archive::{self, Entry, Packer, Unpacker};
use crate::docker::{Container, Docker, found};
use crate::files::{self, setting};
use crate::guard::{identifier, is_identifier};
use crate::history::browse::{self, Spot};
use crate::history::keeper;
use crate::history::reader::Reader;
use crate::history::schedule::Schedule;
use crate::hold;
use crate::http::refuse;
use crate::json::Json;
use crate::package::{hex, require_space};
use crate::pause::{self, Pause};
use crate::place::Place;
use crate::power::{CORE, DATABASE};
use crate::seal::{self, Key, Lock, Sealer};
use crate::systemd::{Units, run};

pub const SUMMARY: &str = "backup.json";
/// The list inside backups made before 0.9.15 beta 2.
pub const FIRST_LIST: &str = "manifest.json";
pub const DUMP: &str = "database.dump";
pub const FILE: &str = "backup.orbis";
const RECORD: &str = "backup.json";
const PARTIAL: &str = "backup.partial";
/// What belongs to Orbis below its own directory.
pub const PARTS: [&str; 5] = ["state", "apps", "repos", "user-config", "traefik"];
pub const MEDIA: &str = "media";
const MOST: usize = 32;
const HOUR: u64 = 3_600_000;
/// How a note about an app ends as long as it does not run again.
const TRYING: &str = "Orbis keeps trying to start it.";
const RETRY: u64 = if cfg!(test) { 0 } else { 50_000 };
/// The units of all backup work.
pub const UNITS: &str = "orbis-backup-*.service";
/// How often Host looks for apps that still have to run again: right after it started, and from then on.
const LOOKS: [Duration; 2] = if cfg!(test) {
    [Duration::from_millis(20); 2]
} else {
    [Duration::from_secs(5), Duration::from_secs(60)]
};
/// A database of its own, to prove that a backup can be restored.
const TRIAL: &str = "orbis_check";
pub const TRIAL_FILE: &str = ".orbis-check.dump";
/// The work the dashboard still has to do. It belongs to one moment on one server.
const QUEUE_TABLE: &str = "public.orbis_queue_jobs";
const REVIEWED: Duration = Duration::from_secs(3600);

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    /// Room for a file somebody will bring.
    Waiting,
    #[default]
    Working,
    Ready,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Origin {
    #[default]
    Made,
    Brought,
    /// A run that adds to the history. It has no file of its own.
    History,
    /// Something from the history on its way to a browser.
    Taken,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Backup {
    pub id: String,
    pub origin: Origin,
    pub owner: u64,
    pub state: State,
    pub step: String,
    /// The app being saved now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    pub created: u64,
    pub changed: u64,
    #[serde(default)]
    pub expires: Option<u64>,
    #[serde(default)]
    pub done: u64,
    #[serde(default)]
    pub total: Option<u64>,
    /// How far all of it is, where a run knows more than its bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_place: Option<PathBuf>,
    #[serde(default)]
    pub media: bool,
    /// Stays on this server and opens without a password.
    #[serde(default)]
    pub local: bool,
    /// Containers this backup stopped and has to start again.
    #[serde(default)]
    pub resume: Vec<String>,
    /// Copies of app data to delete again.
    #[serde(default)]
    pub copies: Vec<PathBuf>,
    #[serde(default)]
    pub notes: Vec<String>,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub review: Option<Value>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct App {
    pub urn: String,
    pub running: bool,
    #[serde(default)]
    pub images: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Volume {
    pub name: String,
    #[serde(default)]
    pub labels: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
}

/// The first thing in every backup.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Summary {
    pub format: String,
    pub version: u32,
    pub created: u64,
    pub orbis: String,
    pub runtipi: String,
    pub architecture: String,
    pub media: bool,
    #[serde(default)]
    pub apps: Vec<App>,
    #[serde(default)]
    pub volumes: Vec<Volume>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unverified: bool,
}

pub fn now() -> u64 {
    files::clock().as_millis() as u64
}

/// Where app data really is on this server.
pub fn app_data(docker: &Docker, root: &Path) -> io::Result<PathBuf> {
    let core = found(docker.inspect(CORE))?.unwrap_or_default();
    let mounts = core["Mounts"].each();
    let mounted = mounts
        .filter(|mount| mount["Destination"] == "/app-data")
        .find_map(|mount| mount["Source"].as_str().map(PathBuf::from));
    Ok(files::real(&mounted.unwrap_or_else(|| root.join("app-data"))))
}

/// Every container of every app, by the name of the app.
pub fn apps(docker: &Docker) -> io::Result<BTreeMap<String, Vec<Container>>> {
    let mut apps: BTreeMap<String, Vec<Container>> = BTreeMap::new();
    for container in docker.list()? {
        if container.label("runtipi.managed") == Some("true")
            && let Some(urn) = container.label("runtipi.appurn").filter(|urn| urn.contains(':'))
        {
            apps.entry(urn.to_owned()).or_default().push(container);
        }
    }
    Ok(apps)
}

/// `name:store` is kept in `store/name`.
pub fn folder(urn: &str) -> Option<PathBuf> {
    let (name, store) = urn.split_once(':')?;
    let plain = |text: &str| !text.is_empty() && !text.starts_with('.') && !text.contains('/');
    (plain(name) && plain(store)).then(|| Path::new(store).join(name))
}

fn is_directory(path: &Path) -> io::Result<bool> {
    match fs::metadata(path) {
        Ok(info) => Ok(info.is_dir()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(archive::read_error(path, error)),
    }
}

fn directories(path: &Path) -> io::Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    if is_directory(path)? {
        for item in archive::directory(path)? {
            if is_directory(&item.path())? {
                paths.push(item.path());
            }
        }
    }
    Ok(paths)
}

pub fn folders(place: &Path) -> io::Result<BTreeSet<String>> {
    folders_except(place, None)
}

fn folders_except(place: &Path, history: Option<(u64, u64)>) -> io::Result<BTreeSet<String>> {
    let mut found = BTreeSet::new();
    for store in directories(place)? {
        if history.is_some() && files::identity(&store)? == history {
            continue;
        }
        for app in directories(&store)? {
            if history.is_some() && files::identity(&app)? == history {
                continue;
            }
            let (store, app) = (store.file_name().unwrap(), app.file_name().unwrap());
            let urn = format!("{}:{}", app.to_string_lossy(), store.to_string_lossy());
            if folder(&urn) == Some(Path::new(store).join(app)) {
                found.insert(urn);
            }
        }
    }
    Ok(found)
}

/// Where an app's directory is, if its store is a link. The directory itself can still be one.
pub fn place(data: &Path, folder: &Path) -> PathBuf {
    let path = data.join(folder);
    match (path.parent(), path.file_name()) {
        (Some(store), Some(name)) => files::real(store).join(name),
        _ => path,
    }
}

/// Stores and apps in the app data that are links to directories elsewhere. They are part of a backup all the same.
pub fn linked(data: &Path) -> io::Result<Vec<PathBuf>> {
    let mut found = Vec::new();
    for store in directories(data)? {
        found.extend(
            directories(&files::real(&store))?
                .into_iter()
                .filter(|path| path.is_symlink()),
        );
        found.extend(store.is_symlink().then_some(store));
    }
    Ok(found)
}

pub fn populated(path: &Path) -> io::Result<bool> {
    let info = match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        result => result.map_err(|error| archive::read_error(path, error))?,
    };
    if info.is_dir() {
        for item in archive::directory(path)? {
            if populated(&item.path())? {
                return Ok(true);
            }
        }
    }
    Ok(info.is_file())
}

/// Whether an app has any data where it belongs.
pub fn has_data(data: &Path, urn: &str) -> io::Result<bool> {
    folder(urn).map_or(Ok(false), |folder| populated(&files::real(&data.join(folder))))
}

fn require_apps(apps: &[App], data: &Path) -> io::Result<()> {
    let mut gone = Vec::new();
    for app in apps {
        let Some(folder) = folder(&app.urn) else {
            return Err(lost(&[&app.urn], data));
        };
        let home = files::real(&data.join(folder));
        if !is_directory(&home)? || !populated(&home)? {
            gone.push(app.urn.as_str());
        }
    }
    if gone.is_empty() {
        Ok(())
    } else {
        Err(lost(&gone, data))
    }
}

/// What is said when it is not. An empty backup would look like a good one.
pub fn lost(apps: &[&str], data: &Path) -> io::Error {
    let names = Vec::from_iter(apps.iter().take(5).map(|urn| urn.split(':').next().unwrap_or(urn)));
    refuse(format!(
        "The data of {} is not in {}. Connect the disk it is on, or uninstall what you no longer need.",
        names.join(", "),
        data.display()
    ))
}

pub fn stop_all(docker: &Docker, containers: &[String]) -> io::Result<()> {
    std::thread::scope(|scope| {
        let work: Vec<_> = containers
            .iter()
            .map(|id| scope.spawn(move || docker.halt(id, 30)))
            .collect();
        work.into_iter().try_for_each(|one| {
            one.join()
                .unwrap_or_else(|_| Err(refuse("An app could not be stopped.")))
        })
    })
}

/// Returns the ones that did not start, and why. One that was removed does not have to.
pub fn start_all(docker: &Docker, containers: &[String]) -> BTreeMap<String, String> {
    let failed = |id: &String| match docker.start(id) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Some((id.clone(), error.to_string())),
        _ => None,
    };
    containers.iter().filter_map(failed).collect()
}

fn clear_exchange(outside: &Path) -> io::Result<()> {
    for item in archive::directory(outside)? {
        if item.file_name().to_string_lossy().starts_with(".orbis-") {
            let _ = fs::remove_file(item.path());
        }
    }
    Ok(())
}

/// How PostgreSQL inside its container is told about a file in its data directory.
pub struct Database<'a> {
    docker: &'a Docker,
    pub outside: PathBuf,
    inside: String,
    user: String,
    name: String,
    password: String,
}

impl<'a> Database<'a> {
    pub fn of(docker: &'a Docker, root: &Path) -> io::Result<Self> {
        let outside = root.join("data/postgres");
        let container = docker.inspect(DATABASE)?;
        let inside = container["Mounts"]
            .each()
            .filter(|mount| mount["Source"].as_str().map(Path::new) == Some(&outside))
            .find_map(|mount| mount["Destination"].as_str())
            .unwrap_or("/var/lib/postgresql/data")
            .to_owned();
        let value = |key: &str| setting(&root.join(".env"), key);
        Ok(Self {
            docker,
            outside,
            inside,
            user: value("POSTGRES_USERNAME").unwrap_or_else(|| "tipi".to_owned()),
            name: value("POSTGRES_DBNAME").unwrap_or_else(|| "tipi".to_owned()),
            password: value("POSTGRES_PASSWORD").unwrap_or_default(),
        })
    }

    /// `command` is a program and its fixed options.
    fn execute(&self, command: &str, options: &[&str], limit: u64) -> io::Result<()> {
        let environment = [format!("PGPASSWORD={}", self.password)];
        let words: Vec<&str> = command
            .split(' ')
            .chain(["-U", &self.user])
            .chain(options.iter().copied())
            .collect();
        self.docker
            .execute(DATABASE, &words, &environment, Duration::from_secs(limit))
    }

    /// While Orbis is suspended or shut down its database only runs for this.
    fn awake<T>(&self, work: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
        let asleep = self.docker.inspect(DATABASE)?["State"]["Running"] == false;
        let ready = if asleep {
            let started = self.docker.start(DATABASE);
            started.and_then(|()| self.docker.wait_healthy(DATABASE, Duration::from_secs(120)))
        } else {
            Ok(())
        };
        let result = ready.and_then(|()| work());
        if asleep {
            let _ = self.docker.stop(DATABASE, 60);
        }
        result
    }

    /// Room for a file that PostgreSQL can reach, without what an interrupted run left there.
    fn exchange(&self, name: &str) -> io::Result<(String, PathBuf)> {
        clear_exchange(&self.outside)?;
        Ok((format!("{}/{name}", self.inside), self.outside.join(name)))
    }

    pub(crate) fn installed(&self) -> io::Result<BTreeSet<String>> {
        let (inside, outside) = self.exchange(".orbis-apps.json")?;
        let query =
            "SELECT coalesce(json_agg(json_build_array(app_name, app_store_slug, status)), '[]') FROM public.app";
        let read = self.awake(|| {
            self.execute(
                "psql -XAt -v ON_ERROR_STOP=1",
                &["-d", &self.name, "-o", &inside, "-c", query],
                60,
            )?;
            fs::read(&outside)
        });
        let _ = fs::remove_file(outside);
        let rows: Vec<(String, String, String)> = serde_json::from_slice(&read?)?;
        Ok(rows
            .into_iter()
            .filter(|(_, _, status)| !matches!(status.as_str(), "missing" | "installing"))
            .map(|(name, store, _)| format!("{name}:{store}"))
            .collect())
    }

    /// Returns a file that has to be deleted once it was used.
    /// One that is not compressed resembles the last one, so the history only grows by the difference.
    pub fn dump(&self, id: &str, compressed: bool) -> io::Result<PathBuf> {
        let (inside, outside) = self.exchange(&format!(".orbis-{id}.dump"))?;
        let mut command = format!("pg_dump --format=custom --no-owner --no-acl --exclude-table-data={QUEUE_TABLE}");
        if !compressed {
            command.push_str(" --compress=0");
        }
        let saved = self.awake(|| self.execute(&command, &["-d", &self.name, "-f", &inside], 3600));
        saved.map_err(|error| {
            let _ = fs::remove_file(&outside);
            refuse(format!("The database could not be saved: {error}"))
        })?;
        Ok(outside)
    }

    fn load(&self, inside: &str, name: &str) -> io::Result<()> {
        let command = "pg_restore --no-owner --no-acl --exit-on-error --single-transaction";
        self.execute(command, &["-d", name, inside], 3600)
    }

    /// Fills a new, empty database.
    pub fn fill(&self, dump: &Path) -> io::Result<()> {
        // While PostgreSQL sets itself up it only listens inside, and restarts right after.
        let ready = || self.execute("pg_isready -h 127.0.0.1", &["-d", &self.name], 20);
        files::retry(Duration::from_secs(120), 300, ready)
            .map_err(|error| refuse(format!("The database does not answer: {error}")))?;
        let (inside, outside) = self.exchange(".orbis-restore.dump")?;
        fs::copy(dump, &outside)?;
        fs::set_permissions(&outside, fs::Permissions::from_mode(0o644))?;
        // Backups of earlier versions still hold work that was waiting then.
        let forget = format!(
            "DO $$ BEGIN IF to_regclass('{QUEUE_TABLE}') IS NOT NULL THEN TRUNCATE {QUEUE_TABLE}; END IF; END $$"
        );
        let result = self
            .load(&inside, &self.name)
            .and_then(|()| self.execute("psql -v ON_ERROR_STOP=1", &["-d", &self.name, "-c", &forget], 300));
        let _ = fs::remove_file(&outside);
        result.map_err(|error| refuse(format!("The database could not be restored: {error}")))
    }

    pub fn forget_trial(&self) -> io::Result<()> {
        self.execute("dropdb --if-exists --force", &[TRIAL], 120)
    }

    /// Restores a dump next to the real database and throws the result away. `save` writes the dump where it is told.
    pub fn trial(&self, size: u64, save: impl FnOnce(&Path) -> io::Result<()>) -> io::Result<()> {
        // PostgreSQL itself must not run out of space for this.
        require_space(&self.outside, size.saturating_mul(5))?;
        let (inside, outside) = self.exchange(TRIAL_FILE)?;
        let result = save(&outside).and_then(|()| {
            fs::set_permissions(&outside, fs::Permissions::from_mode(0o644))?;
            self.awake(|| {
                self.forget_trial()?;
                self.execute("createdb", &[TRIAL], 120)?;
                let loaded = self.load(&inside, TRIAL);
                loaded.and(self.forget_trial())
            })
        });
        let _ = fs::remove_file(&outside);
        result.map_err(|error| refuse(format!("The database in this backup cannot be restored: {error}")))
    }
}

/// The file of a backup, entry by entry. What it says about itself is read on the way.
pub struct Contents {
    pub unpacker: Unpacker<Box<dyn Read>>,
    pub summary: Option<Summary>,
    /// Identifies this very backup.
    pub seal: String,
    /// The list inside backups made before 0.9.15 beta 2.
    pub first: Option<Value>,
}

impl Contents {
    pub fn open(file: File, key: &Key) -> io::Result<Self> {
        let source = seal::open(BufReader::with_capacity(1 << 20, file), None, Some(key))?;
        Ok(Self {
            unpacker: Unpacker::new(source),
            summary: None,
            seal: String::new(),
            first: None,
        })
    }

    pub fn advance(&mut self) -> io::Result<Option<Entry>> {
        let entry = self.unpacker.advance()?;
        let name = entry.as_ref().and_then(|entry| entry.path.to_str()).unwrap_or_default();
        if name == SUMMARY || name == FIRST_LIST {
            let mut text = Vec::new();
            (&mut self.unpacker).take(64 << 20).read_to_end(&mut text)?;
            self.summary = Some(describe(&text)?);
            self.seal = hex(Sha256::digest(&text));
            if name == FIRST_LIST {
                self.first = serde_json::from_slice(&text).ok();
            }
        }
        Ok(entry)
    }
}

/// Everything one backup consists of.
pub struct Plan {
    pub summary: Summary,
    /// Every app that could write to something, also one without containers. Each is copied on its own.
    pub stages: Vec<String>,
    pub volumes: BTreeMap<String, Vec<(String, PathBuf)>>,
    pub notes: Vec<String>,
    pub problems: BTreeMap<String, String>,
    lookup_error: Option<io::Error>,
}

impl Plan {
    /// The history adds nothing that could lack an app without saying so.
    pub fn verified(self) -> io::Result<Self> {
        if let Some(error) = self.lookup_error {
            return Err(refuse(format!(
                "Orbis could not check which apps are installed. Retry the backup. {error}"
            )));
        }
        Ok(self)
    }

    pub fn is_installed(&self, urn: &str) -> bool {
        !self.summary.unverified && self.summary.apps.iter().any(|app| app.urn == urn)
    }
}

pub fn app_mounts(
    data: &Path,
    base: &Path,
    previous: &BTreeSet<PathBuf>,
    notes: &mut Vec<String>,
) -> io::Result<BTreeSet<PathBuf>> {
    let home = files::real(&data.join(base));
    let mounted: BTreeSet<_> = files::mounts()?
        .iter()
        .filter_map(|path| path.strip_prefix(&home).ok())
        .filter(|rest| !rest.as_os_str().is_empty())
        .map(|rest| base.join(rest))
        .collect();
    for path in previous.difference(&mounted).filter(|path| path.starts_with(base)) {
        let source = data.join(path);
        if !is_directory(&source)? {
            continue;
        }
        if !populated(&source)? {
            return Err(refuse(format!(
                "The disk at {} is not mounted and the folder is empty. Reconnect the disk and try again.",
                source.display()
            )));
        }
        notes.push(format!(
            "The disk at {} is not mounted. Orbis saved the files in the folder instead.",
            source.display()
        ));
    }
    Ok(mounted)
}

fn changed(path: &Path) -> io::Error {
    refuse(format!(
        "App storage changed at {} during the backup. Check the disk and try again.",
        path.display()
    ))
}

pub struct Store {
    root: PathBuf,
}

impl Backup {
    /// Starts what this backup stopped. What does not start stays in the list, and the notes name it until it does.
    pub fn start_apps(&mut self, docker: &Docker) {
        let left = start_all(docker, &self.resume);
        self.notes.retain(|note| !note.ends_with(TRYING));
        for (id, error) in &left {
            let labels = docker.inspect(id).unwrap_or_default()["Config"]["Labels"].take();
            let app = labels["runtipi.appurn"].as_str().and_then(|urn| urn.split(':').next());
            let note = format!("{} did not start again: {error}. {TRYING}", app.unwrap_or("An app"));
            if !self.notes.contains(&note) {
                self.notes.push(note);
            }
        }
        self.resume = left.into_keys().collect();
    }

    fn failed(&self) -> bool {
        matches!(self.state, State::Failed | State::Cancelled)
    }

    fn drop_copies(&mut self) {
        for path in std::mem::take(&mut self.copies) {
            let _ = fs::remove_dir_all(path);
        }
    }
}

impl Store {
    pub fn new(root: &Path) -> Self {
        Self { root: root.to_owned() }
    }

    fn last_mounts(&self) -> io::Result<BTreeSet<PathBuf>> {
        let good = self
            .list()
            .into_iter()
            .find(|item| item.origin == Origin::Made && item.state == State::Ready);
        let Some(last) = good else { return Ok(BTreeSet::new()) };
        Ok(files::known(&self.of(&last.id).join("mounts.json"), 4 << 20)?.unwrap_or_default())
    }

    pub fn directory(&self) -> PathBuf {
        self.root.join("backups/orbis")
    }

    pub fn of(&self, id: &str) -> PathBuf {
        self.directory().join(id)
    }

    pub fn read(&self, id: &str) -> io::Result<Backup> {
        is_identifier(id)
            .then(|| files::load(&self.of(id).join(RECORD), 4 << 20))
            .flatten()
            .ok_or_else(|| refuse("This backup is no longer here."))
    }

    pub fn save(&self, backup: &mut Backup) -> io::Result<()> {
        backup.changed = now();
        files::save(&self.of(&backup.id).join(RECORD), backup)
    }

    pub fn list(&self) -> Vec<Backup> {
        let mut all: Vec<Backup> = files::items(self.directory())
            .filter_map(|item| self.read(item.file_name().to_str()?).ok())
            .collect();
        all.sort_by_key(|backup| std::cmp::Reverse(backup.created));
        all
    }

    /// The newest run that adds to the history, going on or finished.
    pub fn last_run(&self) -> Option<Backup> {
        self.list().into_iter().find(|backup| backup.origin == Origin::History)
    }

    /// How long finished backups stay, and how often that was changed.
    pub fn retention(&self) -> (u64, u64) {
        let saved: Value = files::load(&self.directory().join("settings.json"), 4096).unwrap_or_default();
        (
            saved["hours"].as_u64().unwrap_or(24 * 7).clamp(24, 8760),
            saved["revision"].as_u64().unwrap_or(0),
        )
    }

    fn create(&self, origin: Origin, owner: u64) -> io::Result<Backup> {
        for path in [self.root.join("backups"), self.directory()] {
            if fs::create_dir(&path).is_ok() {
                fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
            }
        }
        let known = self.list();
        if known.len() >= MOST {
            let useless = known
                .iter()
                .rev()
                .find(|backup| backup.failed() && backup.resume.is_empty());
            let useless = useless.ok_or_else(|| refuse("Remove an older backup first."))?;
            fs::remove_dir_all(self.of(&useless.id))?;
        }
        let mut backup = Backup {
            id: identifier(),
            origin,
            owner,
            step: "prepare".to_owned(),
            created: now(),
            ..Backup::default()
        };
        files::directory(&self.of(&backup.id), 0o700)?;
        self.save(&mut backup)?;
        Ok(backup)
    }

    fn old(&self) -> PathBuf {
        self.root.join("backups/full")
    }

    /// Takes over what earlier versions saved.
    fn adopt(&self) {
        for item in files::items(self.old()) {
            let from = item.path();
            let record: Value = fs::read(from.join("job.json"))
                .ok()
                .and_then(|text| serde_json::from_slice(&text).ok())
                .unwrap_or_default();
            let (Some(id), true) = (record["id"].as_str(), from.join(FILE).is_file()) else {
                continue;
            };
            if !is_identifier(id) || record["status"] != "succeeded" || self.of(id).exists() {
                continue;
            }
            let Ok(mut backup) = self.create(Origin::Made, record["ownerId"].as_u64().unwrap_or(1)) else {
                return;
            };
            let made = self.of(&backup.id);
            backup.id = id.to_owned();
            backup.created = record["createdAt"].as_u64().unwrap_or(backup.created);
            backup.expires = record["expiresAt"].as_u64();
            backup.state = State::Ready;
            backup.step = "complete".to_owned();
            let moved = fs::rename(from.join(FILE), made.join(FILE)).and_then(|()| fs::rename(&made, self.of(id)));
            if moved.is_ok() {
                backup.size = fs::metadata(self.of(id).join(FILE)).map_or(0, |info| info.len());
                let _ = self.save(&mut backup);
                let _ = fs::remove_dir_all(from);
            }
        }
        for name in ["full", "imports", "restores", "time-machine"] {
            let _ = fs::remove_dir(self.root.join("backups").join(name));
        }
    }
}

pub fn unit(id: &str) -> String {
    format!("orbis-backup-{id}.service")
}

/// Ends all backup work and starts the apps it had stopped. Updates and power actions never wait for a backup. Only with
/// the power lock, like everything that settles a backup or lets go of apps.
pub fn give_way(root: &Path, docker: &Docker, units: &dyn Units) {
    let store = Store::new(root);
    let active = units.active(UNITS).unwrap_or_default();
    let _ = units.end(&active);
    settle(&store, docker, &[]);
}

/// Finishes what no unit works on any more.
fn settle(store: &Store, docker: &Docker, active: &[String]) {
    for mut backup in store.list() {
        if active.contains(&unit(&backup.id)) {
            continue;
        }
        if backup.state == State::Working {
            end(store, docker, backup);
        } else if active.is_empty() && !backup.resume.is_empty() && backup.changed + RETRY <= now() {
            // Whatever works now could be copying their data.
            backup.start_apps(docker);
            let _ = store.save(&mut backup);
        }
    }
}

/// Starts the apps an interrupted backup had stopped and removes what it left.
fn end(store: &Store, docker: &Docker, mut backup: Backup) {
    if !backup.resume.is_empty() && docker.list().is_err() {
        // Docker is still starting. The next look finishes this.
        return;
    }
    backup.start_apps(docker);
    pause::release(&store.root, &backup.id);
    backup.drop_copies();
    let _ = clear_exchange(&store.root.join("data/postgres"));
    backup.state = State::Failed;
    backup.reason = Some(if backup.resume.is_empty() {
        "The backup was interrupted. Apps that were stopped for it run again.".to_owned()
    } else {
        "The backup was interrupted.".to_owned()
    });
    let _ = fs::remove_file(store.of(&backup.id).join(PARTIAL));
    let _ = store.save(&mut backup);
}

pub struct Order<'a> {
    pub owner: u64,
    pub password: Option<&'a str>,
    pub media: bool,
    pub label: Option<String>,
}

struct Review {
    spot: Spot,
    at: Instant,
    without_safety: bool,
    seal: Option<String>,
}

pub struct Backups {
    store: Store,
    state: PathBuf,
    docker: Docker,
    units: Box<dyn Units>,
    program: PathBuf,
    apart: bool,
    /// Keys of checked backups, so nobody has to type a password twice.
    keys: Mutex<HashMap<String, (Key, Instant)>>,
    recovery: Mutex<HashMap<String, crate::history::recovery::Session>>,
    reader: Option<Reader>,
    /// Moments that were checked, and for which app.
    looks: Mutex<HashMap<String, Review>>,
}

impl Backups {
    pub fn new(root: &Path, state: PathBuf, docker: Docker, units: Box<dyn Units>, program: PathBuf) -> Self {
        Self {
            store: Store::new(root),
            state,
            docker,
            units,
            program,
            apart: false,
            keys: Mutex::default(),
            recovery: Mutex::default(),
            reader: None,
            looks: Mutex::default(),
        }
    }

    fn keys(&self) -> std::sync::MutexGuard<'_, HashMap<String, (Key, Instant)>> {
        let mut keys = crate::files::locked(&self.keys);
        keys.retain(|_, (_, at)| at.elapsed() < REVIEWED);
        keys
    }

    /// Starts what a backup or a change had stopped, for as long as anything is left. Never returns.
    pub fn keep(&self) {
        let started = Instant::now();
        loop {
            self.look(true);
            self.on_time();
            let pending = self.state.join(crate::power::WAITING_APPS).exists()
                || self.store.list().iter().any(|backup| !backup.resume.is_empty());
            // After a power cut Docker can need a while.
            let soon = pending && started.elapsed() < Duration::from_secs(600);
            std::thread::sleep(LOOKS[usize::from(!soon)]);
        }
    }

    /// Adds to the history when it is time. If that is impossible now, the next look tries again.
    pub fn on_time(&self) {
        let last = self.store.last_run();
        let (owner, began) = last.map_or((1, None), |last| {
            let wanted = matches!(last.state, State::Ready | State::Cancelled | State::Working);
            (last.owner, Some(((last.created / 1000) as i64, wanted)))
        });
        if Schedule::read(&self.store.root).is_due((now() / 1000) as i64, began) {
            let _ = self.remember(owner, "schedule");
        }
    }

    pub fn tidy(&self) {
        self.look(false);
    }

    fn look(&self, apps: bool) {
        files::locked(&self.recovery).retain(|_, session| session.valid());
        let all = self.store.list();
        fn expired(all: &[Backup]) -> impl Iterator<Item = &Backup> {
            let last = all.iter().find(|one| one.origin == Origin::History);
            let newest = all
                .iter()
                .find(|one| one.origin == Origin::Made && one.state == State::Ready);
            all.iter().filter(move |backup| {
                let old = match backup.origin {
                    Origin::Brought => Some(backup.changed + 24 * HOUR),
                    Origin::Taken => Some(backup.changed + HOUR),
                    Origin::Made if backup.failed() => Some(backup.changed + 24 * 7 * HOUR),
                    Origin::Made => backup.expires,
                    Origin::History => last.is_some_and(|last| last.id != backup.id).then_some(0),
                };
                backup.state != State::Working
                    && old.is_some_and(|old| old < now())
                    && newest.is_none_or(|newest| newest.id != backup.id)
            })
        }
        let active = if all.iter().any(|backup| backup.state == State::Working) {
            let Ok(active) = self.units.active(UNITS) else { return };
            active
        } else {
            Vec::new()
        };
        let open = |backup: &Backup| match backup.state {
            State::Working => !active.contains(&unit(&backup.id)),
            _ => !backup.resume.is_empty(),
        };
        let apps = apps && self.state.join(crate::power::WAITING_APPS).exists();
        if !apps && !self.store.old().exists() && !all.iter().any(open) && expired(&all).next().is_none() {
            return;
        }
        // Whoever has the lock does this, or it is done the next time.
        let Ok(Some(_power)) = hold::attempt(&self.state, Duration::ZERO) else {
            return;
        };
        let Ok(active) = self.units.active(UNITS) else { return };
        self.stop_reading();
        self.store.adopt();
        settle(&self.store, &self.docker, &active);
        for backup in expired(&self.store.list()) {
            let _ = self.discard(backup);
        }
        if apps {
            crate::power::start_waiting_apps(&self.docker, &*self.units, &self.state);
        }
    }

    /// The right to begin, end or remove a backup. Nothing else begins, starts apps or settles a backup until it is gone.
    fn admitted(&self) -> io::Result<(File, File)> {
        self.stop_reading();
        let admission = hold::admit(&self.state, hold::LONGEST)?;
        let power = hold::attempt(&self.state, hold::SOON)?;
        let power = power.ok_or_else(|| refuse("Orbis is just starting or stopping. Try again in a moment."))?;
        Ok((admission, power))
    }

    /// The apps it stopped still have to run again when nobody remembers the backup.
    fn discard(&self, backup: &Backup) -> io::Result<()> {
        if !backup.resume.is_empty() {
            crate::power::add_waiting_apps(&self.state, &backup.resume)?;
        }
        fs::remove_dir_all(self.store.of(&backup.id))
    }

    pub fn list(&self) -> Value {
        self.tidy();
        let (hours, revision) = self.store.retention();
        let keys = self.keys();
        let files = self.store.list().into_iter();
        let shown = |backup: &Backup| matches!(backup.origin, Origin::Made | Origin::Brought);
        let all = files.filter(shown).map(|backup| {
            let ready = keys
                .get(&backup.id)
                .map(|(_, at)| now() + REVIEWED.saturating_sub(at.elapsed()).as_millis() as u64);
            let mut value = json!(backup);
            value["openUntil"] = json!(ready);
            value
        });
        json!({
            "hours": hours,
            "revision": revision,
            "backups": all.collect::<Vec<_>>(),
            "restore": crate::restore::status(&self.state),
        })
    }

    pub fn keep_for(&self, hours: u64, revision: u64) -> io::Result<Value> {
        if !(24..=8760).contains(&hours) {
            return Err(refuse("Keep backups between one day and one year."));
        }
        let (_, known) = self.store.retention();
        if known != revision {
            return Err(refuse("This setting changed. Refresh and try again."));
        }
        fs::create_dir_all(self.store.directory())?;
        let chosen = json!({ "hours": hours, "revision": known + 1 });
        files::save(&self.store.directory().join("settings.json"), &chosen)?;
        for mut backup in self.store.list() {
            if backup.origin == Origin::Made && backup.expires.is_some() {
                backup.expires = backup.expires.max(Some(backup.created + hours * HOUR));
                self.store.save(&mut backup)?;
            }
        }
        Ok(chosen)
    }

    fn free(&self) -> io::Result<()> {
        let active = self.units.active(UNITS)?;
        let works = |backup: &Backup| backup.state == State::Working && active.contains(&unit(&backup.id));
        if self.store.list().iter().any(works) {
            return Err(refuse("Wait for the current backup to finish."));
        }
        if crate::change::read(&self.state)?.is_some() {
            return Err(refuse("Wait for the current update or restore to finish."));
        }
        Ok(())
    }

    /// Gives the work to a unit of its own. The key never appears in a command line.
    fn send(&self, unit: &str, id: &str, action: &str, key: &[u8]) -> io::Result<()> {
        self.stop_reading();
        let keys = self.state.join("keys");
        files::directory(&keys, 0o700)?;
        files::replace(&keys.join(id), key, 0o600)?;
        let words = [
            self.program.to_string_lossy().into_owned(),
            "backup-work".to_owned(),
            action.to_owned(),
            id.to_owned(),
        ];
        let started = if ["restore", "go-back"].contains(&action) {
            // This one has a watcher.
            self.units.detach(unit, &words)
        } else {
            let mut then = words.clone();
            then[2] = "end".to_owned();
            self.units.detach_then(unit, &words, &then)
        };
        started.inspect_err(|_| {
            let _ = fs::remove_file(keys.join(id));
        })
    }

    pub fn make(&self, order: &Order) -> io::Result<Backup> {
        self.tidy();
        self.free()?;
        let lock = Lock::new(order.password.is_some())?;
        let key = lock.key(order.password)?;
        let _admitted = self.admitted()?;
        self.alone()?;
        let mut backup = self.store.create(Origin::Made, order.owner)?;
        backup.media = order.media;
        backup.local = order.password.is_none();
        backup.label = order.label.clone();
        self.store.save(&mut backup)?;
        let both = lock.with(&key);
        self.start(&mut backup, "make", &both)?;
        Ok(backup)
    }

    pub fn before_update(&self) -> io::Result<Backup> {
        keeper::check_update(&self.store.root, &self.state)?;
        self.remember(self.store.last_run().map_or(1, |run| run.owner), "update")
    }

    /// Adds the present state to the history. `why` is `hand`, `schedule` or `update`.
    pub fn remember(&self, owner: u64, why: &str) -> io::Result<Backup> {
        self.tidy();
        self.free()?;
        let _admitted = self.admitted()?;
        self.alone()?;
        let place = keeper::place(&self.store.root)?;
        let usual = self
            .store
            .last_run()
            .filter(|last| last.state == State::Ready && last.history_place.as_ref() == Some(&place));
        let mut backup = self.store.create(Origin::History, owner)?;
        backup.history_place = Some(place);
        backup.media = true;
        backup.label = Some(why.to_owned());
        backup.total = usual.and_then(|last| last.total);
        self.store.save(&mut backup)?;
        self.start(&mut backup, "history", b"-")?;
        Ok(backup)
    }

    /// Only what was done last. The history itself, which may be on a sleeping disk, is left alone.
    pub fn last_run(&self) -> Value {
        self.tidy();
        json!({ "run": self.store.last_run() })
    }

    pub fn history(&self) -> Value {
        self.tidy();
        let schedule = Schedule::read(&self.store.root);
        let clock = (now() / 1000) as i64;
        let read = || match keeper::tidying(&self.state) {
            Some(moments) => {
                self.stop_reading();
                Ok(moments)
            }
            None => self.moments(),
        };
        let moments = read().or_else(|error| {
            if error.to_string() == crate::history::repository::BUSY {
                read()
            } else {
                Err(error)
            }
        });
        let (moments, problem) = match moments {
            Ok(moments) => (moments, None),
            Err(error) => (json!([]), Some(error.to_string())),
        };
        let place = keeper::place(&self.store.root).ok();
        let run = self
            .store
            .last_run()
            .filter(|run| run.state == State::Working || run.history_place == place);
        json!({
            "run": run,
            "schedule": schedule,
            "zone": crate::history::schedule::zone(clock),
            "next": schedule.next(clock).map(|next| next * 1000),
            "moments": moments,
            // Then it takes the recovery key, or a new beginning.
            "locked": problem.is_some() && keeper::is_locked(&self.store.root, &self.state).unwrap_or_default(),
            "problem": problem,
            "place": self.history_place(),
            "keySaved": keeper::is_saved(&self.state).unwrap_or_default(),
            "restore": crate::restore::status(&self.state),
        })
    }

    pub fn with_reader(mut self) -> Self {
        self.reader = Some(Reader::default());
        self
    }

    pub(crate) fn stop_reading(&self) {
        if let Some(reader) = &self.reader {
            reader.stop();
        }
    }

    fn moments(&self) -> io::Result<Value> {
        if let Some(reader) = &self.reader
            && keeper::place(&self.store.root)?.join("config").is_file()
        {
            return reader.ask(&self.program, "moments", &());
        }
        self.stop_reading();
        keeper::moments(&self.store.root, &self.state)
    }

    pub fn schedule(&self, wanted: &Value) -> io::Result<Value> {
        let mut schedule: Schedule =
            serde_json::from_value(wanted.clone()).map_err(|_| refuse("Choose a day and a time that exist."))?;
        schedule.since = (now() / 1000) as i64;
        schedule.save(&self.store.root)?;
        Ok(self.history())
    }

    /// With this key any restic program can read the history of this server.
    pub fn history_key(&self) -> io::Result<Value> {
        let key = keeper::secret(&self.state)?;
        Ok(json!({ "key": key.ok_or_else(|| refuse("There is no history yet."))? }))
    }

    fn change_history(&self, work: impl FnOnce(&Path, &Path) -> io::Result<()>) -> io::Result<Value> {
        self.free()?;
        let admitted = self.admitted()?;
        self.alone()?;
        work(&self.store.root, &self.state)?;
        drop(admitted);
        Ok(self.history())
    }

    pub fn forget(&self, moment: &str) -> io::Result<Value> {
        self.change_history(|root, state| keeper::forget(root, state, moment))
    }

    pub fn unlock_history(&self, key: &str) -> io::Result<Value> {
        self.change_history(|root, state| keeper::unlock(root, state, key))
    }

    /// A copy on the disk that Orbis is on does not survive that disk.
    /// Somebody wrote the recovery key down and shows its end.
    pub fn history_key_saved(&self, end: &str) -> io::Result<Value> {
        keeper::confirm(&self.state, end)?;
        Ok(self.history())
    }

    fn history_place(&self) -> Value {
        let folder = keeper::chosen(&self.store.root).ok().flatten();
        let at = folder.clone().unwrap_or_else(|| self.store.root.clone());
        let disk = |path: &Path| {
            fs::metadata(path)
                .map(|info| std::os::unix::fs::MetadataExt::dev(&info))
                .ok()
        };
        json!({
            "folder": folder,
            "state": keeper::condition(&self.store.root).ok(),
            "sameDisk": disk(&at) == disk(&self.store.root),
            "free": crate::package::free_space(&at).ok(),
        })
    }

    pub fn open_history(&self, owner: u64, folder: &str, key: &str) -> io::Result<Value> {
        let (session, reply) = crate::history::recovery::Session::new(owner, folder, key)?;
        let mut sessions = files::locked(&self.recovery);
        sessions.retain(|_, session| session.valid() && session.owner != owner);
        if sessions.len() >= MOST {
            return Err(refuse("Too many histories are open. Try later."));
        }
        sessions.insert(reply["history"].text().to_owned(), session);
        Ok(reply)
    }

    pub fn recover_history(&self, owner: u64, token: &str, id: &str, restore: bool) -> io::Result<Value> {
        let unknown = || refuse("Open the history again with its recovery key.");
        let selected = {
            let mut sessions = files::locked(&self.recovery);
            let session = sessions
                .get_mut(token)
                .filter(|s| s.owner == owner && s.valid())
                .ok_or_else(unknown)?;
            session.select(id, restore)?
        };
        if !restore {
            let mut found = self.ask("inspect", &json!({"moment": id, "source": selected}))?;
            let mut sessions = files::locked(&self.recovery);
            let session = sessions.get_mut(token).filter(|s| s.valid()).ok_or_else(unknown)?;
            session.checked = Some(id.to_owned());
            found["until"] = json!(session.until);
            return Ok(found);
        }
        self.free()?;
        self.finish_tidying()?;
        let place = Place {
            state: self.state.clone(),
            ..Place::default()
        };
        crate::restore::begin(&place, &self.docker, &*self.units, &self.store.root, id, None, |unit| {
            self.send(unit, id, "go-back", &serde_json::to_vec(&selected)?)
        })
    }

    pub fn move_history(&self, folder: Option<&str>, accept_same_disk: bool) -> io::Result<Value> {
        let mut roots = Vec::new();
        let mut data = None;
        if folder.is_some() {
            let root = files::real(&self.store.root);
            let apps = app_data(&self.docker, &root)?;
            roots.extend(PARTS.into_iter().chain([MEDIA]).map(|part| root.join(part)));
            roots.extend(linked(&apps)?);
            roots.extend([root, apps.clone()]);
            data = Some(apps);
            for volume in self.docker.volumes()?["Volumes"].each() {
                if volume["Driver"] == "local"
                    && volume["Options"]["device"].is_null()
                    && let Some(path) = volume["Mountpoint"].as_str()
                {
                    roots.push(PathBuf::from(path));
                }
            }
        }
        self.change_history(|root, state| {
            keeper::settle_in(
                root,
                state,
                &roots,
                folder.map(Path::new),
                data.as_deref(),
                accept_same_disk,
            )
        })
    }

    pub fn begin_new_history(&self) -> io::Result<Value> {
        self.change_history(keeper::start_over)
    }

    /// What a moment holds. The lists of a large history need a lot of memory, so another program reads them.
    pub fn browse(&self, spot: &Spot) -> io::Result<Value> {
        self.ask("browse", spot)
    }

    pub fn desk(&self, wanted: &browse::Desk) -> io::Result<Value> {
        self.ask("desk", wanted)
    }

    /// What going back to this moment would replace. Only after this it can be done.
    pub fn look_at(&self, spot: Spot) -> io::Result<Value> {
        self.reviewed(self.ask("look", &spot)?, spot)
    }

    pub fn search(&self, request: &Value) -> io::Result<Value> {
        self.ask("search", request)
    }

    pub(crate) fn reviewed(&self, mut found: Value, spot: Spot) -> io::Result<Value> {
        let seal = found
            .as_object_mut()
            .and_then(|fields| fields.remove("snapshotSeal"))
            .and_then(|seal| seal.as_str().map(str::to_owned));
        found["until"] = json!(now() + REVIEWED.as_millis() as u64);
        let mut looks = files::locked(&self.looks);
        looks.retain(|_, review| review.at.elapsed() < REVIEWED);
        let id = crate::guard::identifier();
        if looks.contains_key(&id) {
            return Err(refuse("Check again what would be replaced."));
        }
        found["reviewId"] = json!(id);
        looks.insert(
            id,
            Review {
                spot,
                at: Instant::now(),
                without_safety: found["withoutSafety"] == true,
                seal,
            },
        );
        Ok(found)
    }

    /// For a caller with too little memory for a large history. systemd runs those programs elsewhere.
    pub fn apart(mut self) -> Self {
        self.apart = true;
        self
    }

    /// Reads in the history in a program of its own, which gives its memory back when it is done.
    fn ask(&self, action: &str, question: &impl Serialize) -> io::Result<Value> {
        if let Some(reader) = &self.reader
            && action != "inspect"
            && !self.apart
        {
            return reader.ask(&self.program, action, question);
        }
        let mut command = Command::new(if self.apart {
            "systemd-run".as_ref()
        } else {
            self.program.as_os_str()
        });
        if self.apart {
            command.arg(if action == "search" {
                "--property=RuntimeMaxSec=10"
            } else {
                "--property=RuntimeMaxSec=115"
            });
            command
                .args(["--quiet", "--collect", "--pipe", "--wait", "--"])
                .arg(&self.program);
        }
        command.args(["backup-work", action, "-"]);
        let mut child = if self.apart {
            crate::command::by_systemd(&mut command, true)?
        } else {
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()?
        };
        child
            .stdin
            .take()
            .ok_or(io::ErrorKind::BrokenPipe)?
            .write_all(&serde_json::to_vec(question)?)?;
        let limit = if action == "search" { 12 } else { 118 };
        let answer = crate::command::answer(child, Duration::from_secs(limit))?;
        Ok(serde_json::from_slice(&answer)?)
    }

    /// Gets a file or a folder out of the history, for a download.
    pub fn take_out(&self, owner: u64, spot: &Spot) -> io::Result<Backup> {
        self.tidy();
        self.free()?;
        let _admitted = self.admitted()?;
        self.alone()?;
        let mut backup = self.store.create(Origin::Taken, owner)?;
        self.start(&mut backup, "take", &serde_json::to_vec(spot)?)?;
        Ok(backup)
    }

    pub fn taken(&self, id: &str) -> io::Result<Backup> {
        let backup = self.store.read(id)?;
        (backup.origin == Origin::Taken)
            .then_some(backup)
            .ok_or_else(|| refuse("This file is no longer here."))
    }

    /// Only what is said here once admitted is certain.
    fn alone(&self) -> io::Result<()> {
        self.free()?;
        settle(&self.store, &self.docker, &self.units.active(UNITS)?);
        if self.store.list().iter().any(|backup| backup.state == State::Working) {
            return Err(refuse("Wait for the current backup to finish."));
        }
        self.finish_tidying()?;
        Ok(())
    }

    /// Work that is done keeps its unit for a moment.
    fn finish_tidying(&self) -> io::Result<()> {
        if files::wait_for(Duration::from_secs(2), 100, || !self.units.busy(UNITS)) {
            return Ok(());
        }
        self.units.end(&self.units.active(UNITS)?)?;
        if self.units.busy(UNITS) {
            return Err(refuse("Wait for the current backup to finish."));
        }
        Ok(())
    }

    fn start(&self, backup: &mut Backup, action: &str, key: &[u8]) -> io::Result<()> {
        self.send(&unit(&backup.id), &backup.id, action, key)
            .inspect_err(|error| {
                backup.state = State::Failed;
                backup.reason = Some(format!("systemd could not start the backup: {error}"));
                let _ = self.store.save(backup);
            })
    }

    /// Makes room for a file. With `from`, one that is already on this server.
    pub fn receive(&self, owner: u64, from: Option<&str>) -> io::Result<Backup> {
        self.tidy();
        let source = from.map(|id| self.store.read(id)).transpose()?;
        if source.as_ref().is_some_and(|source| source.state != State::Ready) {
            return Err(refuse("This backup is not complete."));
        }
        let mut backup = self.store.create(Origin::Brought, owner)?;
        backup.state = State::Waiting;
        backup.step = "upload".to_owned();
        if let Some(source) = source {
            let (from, to) = (
                self.store.of(&source.id).join(FILE),
                self.store.of(&backup.id).join(FILE),
            );
            fs::hard_link(from, to)?;
            backup.size = source.size;
            backup.local = source.local;
        }
        self.store.save(&mut backup)?;
        Ok(backup)
    }

    /// Says that the file somebody brought is complete.
    pub fn received(&self, id: &str) -> io::Result<Backup> {
        let mut backup = self.store.read(id)?;
        if backup.state != State::Waiting {
            return Err(refuse("This upload is over. Choose the backup file again."));
        }
        let mut file = File::open(self.store.of(id).join(FILE))?;
        backup.local = !Lock::read(&mut file)?.needs_password();
        file.sync_all()?;
        backup.size = file.metadata()?.len();
        backup.step = "uploaded".to_owned();
        self.store.save(&mut backup)?;
        Ok(backup)
    }

    pub fn check(&self, id: &str, password: Option<&str>) -> io::Result<Backup> {
        self.free()?;
        self.store.read(id)?;
        let path = self.store.of(id).join(FILE);
        let mut file = File::open(&path).map_err(|_| refuse("Choose the backup file again."))?;
        let key = Lock::read(&mut file)?.key(password)?;
        let _admitted = self.admitted()?;
        self.alone()?;
        let mut backup = self.store.read(id)?;
        backup.state = State::Working;
        backup.step = "check".to_owned();
        backup.reason = None;
        backup.review = None;
        backup.size = file.metadata()?.len();
        backup.done = 0;
        backup.total = Some(backup.size);
        self.store.save(&mut backup)?;
        self.keys().insert(id.to_owned(), (key.clone(), Instant::now()));
        self.start(&mut backup, "check", key.bytes())?;
        Ok(backup)
    }

    pub fn inspect_file(&self, id: &str, seen: &str) -> io::Result<Value> {
        let (backup, _) = self.checked_file(id, seen)?;
        if backup.origin != Origin::Brought {
            return Err(refuse("Choose an uploaded backup file."));
        }
        let review = backup.review.ok_or_else(|| refuse("Check the backup file first."))?;
        let data = app_data(&self.docker, &self.store.root)?;
        let bytes = review["bytes"].as_u64().unwrap_or_default();
        let apps = review["appBytes"].as_u64().unwrap_or_default().min(bytes);
        crate::package::require_spaces(&[(&self.store.root, bytes - apps), (&data, apps)])?;
        let worker = Worker {
            root: self.store.root.clone(),
            docker: &self.docker,
            state: self.state.clone(),
        };
        let mut gone = worker.present(&data)?;
        for app in review["summary"]["apps"].each() {
            gone.remove(app["urn"].text());
        }
        Ok(json!({ "gone": gone }))
    }

    fn checked_file(&self, id: &str, seen: &str) -> io::Result<(Backup, Key)> {
        let backup = self.store.read(id)?;
        let review = backup.review.as_ref().filter(|_| backup.state == State::Ready);
        let review = review.ok_or_else(|| refuse("Check this backup again before restoring it."))?;
        if review["seal"] != seen {
            return Err(refuse("This is not the backup you checked."));
        }
        if let Some(reason) = review["refused"].as_str() {
            return Err(refuse(reason));
        }
        let key = self.keys().get(id).map(|(key, _)| key.clone());
        let key = key.ok_or_else(|| refuse("Check this backup again before restoring it."))?;
        Ok((backup, key))
    }

    pub fn restore(&self, id: &str, seen: &str) -> io::Result<Value> {
        self.free()?;
        let (_, key) = self.checked_file(id, seen)?;
        let place = Place {
            state: self.state.clone(),
            ..Place::default()
        };
        crate::restore::begin(&place, &self.docker, &*self.units, &self.store.root, id, None, |unit| {
            self.send(unit, id, "restore", key.bytes())
        })
    }

    /// Puts back the whole server as it was at a moment in the history, or what one stopped app stored.
    pub fn go_back(&self, spot: Spot, review_id: &str, accept_without_safety: bool) -> io::Result<Value> {
        let (moment, app) = (spot.moment.as_str(), spot.app.as_deref());
        if !spot.path.is_empty() {
            spot.item()?;
        }
        self.free()?;
        self.stop_reading();
        let known = keeper::moments(&self.store.root, &self.state)?;
        let found = known.each().find(|one| one["id"] == moment);
        let found = found.ok_or_else(|| refuse("This moment is no longer in the history."))?;
        if !found["parts"].each().any(|part| part["app"].as_str() == app) {
            return Err(refuse("This moment does not hold that. Choose another one."));
        }
        let without_safety = {
            let mut looks = files::locked(&self.looks);
            let review = looks
                .get(review_id)
                .filter(|review| review.spot == spot && review.at.elapsed() < REVIEWED)
                .ok_or_else(|| refuse("Check again what would be replaced."))?;
            if let Some(seal) = &review.seal
                && *seal != crate::history::recovery::seal(found["parts"].each().map(|part| part["id"].text()))
            {
                return Err(refuse("The selected moment changed. Check it again."));
            }
            if review.without_safety && !accept_without_safety {
                return Err(refuse(
                    "Confirm that you want to go back without a safety moment. Unsaved data will be lost.",
                ));
            }
            let without = review.without_safety;
            looks.remove(review_id);
            without
        };
        self.finish_tidying()?;
        let place = Place {
            state: self.state.clone(),
            ..Place::default()
        };
        crate::restore::begin(
            &place,
            &self.docker,
            &*self.units,
            &self.store.root,
            moment,
            Some(&spot),
            |unit| self.send(unit, moment, "go-back", if without_safety { b"no-room" } else { b"-" }),
        )
    }

    pub fn cancel_restore(&self, id: &str) -> io::Result<Value> {
        crate::restore::cancel(&self.state, id)
    }

    pub fn cancel_update(&self, job: &str) -> io::Result<bool> {
        let _admission = hold::admit(&self.state, hold::SOON)?;
        let Some(id) = crate::update::cancel_backup(&self.state, &*self.units, job)? else {
            return Ok(false);
        };
        self.stop_backup(&id)?;
        Ok(true)
    }

    pub fn cancel(&self, id: &str) -> io::Result<Backup> {
        let _admission = hold::admit(&self.state, hold::SOON)?;
        if let Some(job) = crate::update::job(&self.state).filter(|job| job.backup.as_deref() == Some(id)) {
            crate::update::cancel_backup(&self.state, &*self.units, &job.id)?;
        }
        self.stop_backup(id)
    }

    fn stop_backup(&self, id: &str) -> io::Result<Backup> {
        let mut backup = self.store.read(id)?;
        if backup.state == State::Working {
            let own = unit(id);
            let _ = self.units.end(std::slice::from_ref(&own));
            let active = self.units.active(UNITS)?;
            if active.contains(&own) {
                return Err(refuse("The backup could not be stopped. Try again."));
            }
            let _power = hold::attempt(&self.state, hold::SOON)?.ok_or_else(|| {
                refuse("The backup is stopped. Its apps start again as soon as another Orbis command is done.")
            })?;
            settle(&self.store, &self.docker, &active);
            backup = self.store.read(id)?;
            if backup.state == State::Failed {
                backup.state = State::Cancelled;
                backup.reason = Some("The backup was cancelled.".to_owned());
                self.store.save(&mut backup)?;
            }
        } else if backup.state == State::Waiting {
            backup.state = State::Cancelled;
            self.store.save(&mut backup)?;
        }
        Ok(backup)
    }

    pub fn remove(&self, id: &str) -> io::Result<()> {
        let _admitted = self.admitted()?;
        let backup = self.store.read(id)?;
        if backup.state == State::Working {
            return Err(refuse("Cancel this backup before removing it."));
        }
        if crate::change::read(&self.state)?.is_some_and(|change| change.extra.get("backup") == Some(&json!(id))) {
            return Err(refuse("This backup is being restored."));
        }
        self.keys().remove(id);
        self.discard(&backup)
    }
}

/// The part that runs in its own unit.
pub struct Worker<'a> {
    pub root: PathBuf,
    pub state: PathBuf,
    pub docker: &'a Docker,
}

impl Worker<'_> {
    /// The key can be read once.
    pub fn key(&self, id: &str) -> io::Result<Vec<u8>> {
        if !is_identifier(id) {
            return Err(refuse("Unknown backup."));
        }
        let path = self.state.join("keys").join(id);
        let key = files::read_trusted(&path, 16 << 10);
        let _ = fs::remove_file(path);
        key
    }

    pub fn run(&self, action: &str, id: &str) -> io::Result<()> {
        if action == "end" {
            let _ = self.key(id);
            let store = Store::new(&self.root);
            if !store.of(id).exists() {
                // Used and deleted in the meantime.
                return Ok(());
            }
            let backup = store.read(id)?;
            if backup.state != State::Working {
                return Ok(());
            }
            if backup.step == "check" {
                // Only where the database still runs. Otherwise the next check does it.
                let _ = Database::of(self.docker, &self.root).and_then(|database| database.forget_trial());
            }
            // Whoever ended this has the lock and does the rest. Otherwise Host does it.
            if let Some(_power) = hold::attempt(&self.state, Duration::from_secs(1))? {
                end(&store, self.docker, store.read(id)?);
            }
            return Ok(());
        }
        let key = self.key(id)?;
        let store = Store::new(&self.root);
        let mut backup = store.read(id)?;
        if backup.state != State::Working {
            return Err(refuse("This backup is no longer wanted."));
        }
        let result = match action {
            "make" => Pause::everything(self.docker, &self.root, id).and_then(|pause| {
                let made = self.make(&store, &mut backup, &key, &pause);
                // Before the dashboard may touch them again.
                backup.start_apps(self.docker);
                made
            }),
            "history" => {
                let kept = keeper::run(self, &store, &mut backup);
                backup.start_apps(self.docker);
                kept
            }
            "take" => self.take(&store, &mut backup, &key),
            _ => self.check(&store, &mut backup, &key),
        };
        backup.drop_copies();
        backup.app = None;
        match &result {
            Ok(()) => {
                backup.state = State::Ready;
                backup.step = "complete".to_owned();
                backup.done = backup.total.unwrap_or(backup.done);
                backup.total = Some(backup.done);
            }
            Err(error) => {
                backup.state = State::Failed;
                backup.reason = Some(error.to_string());
                let _ = fs::remove_file(store.of(id).join(PARTIAL));
            }
        }
        if action == "history" && (result.is_ok() || backup.size > 0) {
            // The moment is safe, so whatever goes wrong from here on is only worth a note.
            match keeper::tidy(&self.root, &self.state) {
                Ok(damaged) if damaged.is_empty() => (),
                Ok(damaged) => backup.notes.push(format!(
                    "{} parts of the history are damaged. The disk may be failing. Older moments may not be complete.",
                    damaged.len()
                )),
                Err(error) => backup
                    .notes
                    .push(format!("Old moments could not be cleaned up: {error}")),
            }
        }
        store.save(&mut backup)?;
        result
    }

    fn take(&self, store: &Store, backup: &mut Backup, spot: &[u8]) -> io::Result<()> {
        backup.step = "copy".to_owned();
        let (partial, mut shown) = (store.of(&backup.id).join(PARTIAL), Instant::now());
        let name = browse::take(
            &self.root,
            &self.state,
            &serde_json::from_slice(spot)?,
            &partial,
            &mut |done, total| {
                (backup.done, backup.total) = (done, Some(total));
                if shown.elapsed() > Duration::from_millis(500) {
                    shown = Instant::now();
                    store.save(backup)?;
                }
                Ok(())
            },
        )?;
        backup.label = Some(name);
        backup.size = fs::metadata(&partial)?.len();
        files::rename(&partial, &store.of(&backup.id).join(FILE))
    }

    /// Without the database every app that left something counts as installed. That is enough to look at a single one.
    /// Every app that is here now, or has left something.
    pub fn present(&self, data: &Path) -> io::Result<BTreeSet<String>> {
        let mut present = BTreeSet::from_iter(apps(self.docker)?.into_keys());
        for place in [&self.root.join("apps"), data] {
            present.extend(folders(place)?);
        }
        present.retain(|urn| !urn.starts_with("metadata:"));
        Ok(present)
    }

    pub fn plan(&self, backup: &Backup, data: &Path, database: Option<&Database>) -> io::Result<Plan> {
        let text = |key: &str| setting(&self.root.join(".env"), key);
        let mut plan = Plan {
            summary: Summary {
                format: "orbis-backup".to_owned(),
                version: 1,
                created: backup.created,
                orbis: crate::cli::installed(&self.root),
                runtipi: text("TIPI_VERSION").unwrap_or_default(),
                architecture: if cfg!(target_arch = "aarch64") {
                    "arm64"
                } else {
                    "amd64"
                }
                .to_owned(),
                media: backup.media,
                ..Summary::default()
            },
            stages: Vec::new(),
            volumes: BTreeMap::new(),
            notes: Vec::new(),
            problems: BTreeMap::new(),
            lookup_error: None,
        };
        let mut known = apps(self.docker)?;
        let history = files::identity(&keeper::place(&self.root)?)?;
        for urn in folders_except(&self.root.join("apps"), history)? {
            known.entry(urn).or_default();
        }
        let installed = match database {
            Some(database) => database.installed().unwrap_or_else(|error| {
                plan.lookup_error = Some(error);
                plan.summary.unverified = true;
                BTreeSet::new()
            }),
            None => known.keys().cloned().collect(),
        };
        if !plan.summary.unverified {
            for urn in known.keys().filter(|urn| !installed.contains(*urn)) {
                if let Some(name) = urn.strip_prefix("metadata:") {
                    plan.notes
                        .push(format!("Orbis found old app metadata in apps/{name}/metadata."));
                } else {
                    plan.notes
                        .push(format!("{urn} is not installed. Orbis saved what it found."));
                }
            }
        }
        for urn in installed.iter().cloned().chain(folders_except(data, history)?) {
            known.entry(urn).or_default();
        }
        let mut storage: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for volume in self.docker.volumes()?["Volumes"].each() {
            if let Some(project) = volume["Labels"]["com.docker.compose.project"].as_str() {
                storage
                    .entry(project.to_owned())
                    .or_default()
                    .push(volume["Name"].text().to_owned());
            }
        }
        let mut seen = BTreeSet::new();
        let root = files::real(&self.root);
        for (urn, containers) in known {
            let mut app = App {
                urn: urn.clone(),
                ..App::default()
            };
            let storage_result = (|| -> io::Result<()> {
                // An app that is stopped has no containers, but its storage is still there.
                let mut volumes = storage.remove(&urn.replacen(':', "_", 1)).unwrap_or_default();
                let home = folder(&urn).map(|folder| files::real(&data.join(folder)));
                for container in &containers {
                    let details = self.docker.inspect(&container.id)?;
                    app.running |= crate::install::running(&details);
                    app.images
                        .extend(details["Config"]["Image"].as_str().map(str::to_owned));
                    for mount in details["Mounts"].each() {
                        let source = files::real(Path::new(mount["Source"].text()));
                        match mount["Type"].as_str() {
                            Some("volume") => volumes.push(mount["Name"].text().to_owned()),
                            Some("bind") if mount["RW"] == true && source.is_absolute() => {
                                let own = [Some(data), Some(&root), home.as_deref()];
                                let own = own.into_iter().flatten().any(|place| source.starts_with(place));
                                let system = ["/run", "/var/run", "/dev", "/sys", "/proc", "/tmp"];
                                let system = system.iter().any(|place| source.starts_with(place));
                                let name = source.to_string_lossy().into_owned();
                                if !own && !system && seen.insert(name.clone()) {
                                    plan.notes.push(format!("Not included: {name}, used by {urn}."));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                for name in volumes {
                    if name.is_empty() || crate::power::is_container(&name) || !seen.insert(name.clone()) {
                        continue;
                    }
                    let details = self.docker.volume(&name)?;
                    let path = details["Mountpoint"].as_str().map(PathBuf::from);
                    // Docker only mounts these while the app runs, so there is nothing to see in their directory.
                    let elsewhere = details["Options"]["device"]
                        .as_str()
                        .is_some_and(|device| !device.is_empty());
                    let local = details["Driver"] == "local" && !elsewhere;
                    let present = path.as_deref().map(is_directory).transpose()?.unwrap_or(false);
                    if local && !present && installed.contains(&urn) {
                        return Err(lost(&[&urn], path.as_deref().unwrap_or(Path::new(&name))));
                    }
                    match path.filter(|_| local && present) {
                        Some(path) => {
                            let volumes = plan.volumes.entry(urn.clone()).or_default();
                            volumes.push((name.clone(), path));
                            plan.summary.volumes.push(Volume {
                                name,
                                labels: details["Labels"].clone(),
                                created: details["CreatedAt"].as_str().map(str::to_owned),
                            });
                        }
                        None => plan.notes.push(format!("Not included: the storage {name} of {urn}.")),
                    }
                }
                Ok(())
            })();
            if let Err(error) = storage_result {
                if backup.origin != Origin::History {
                    return Err(error);
                }
                plan.problems.insert(urn.clone(), error.to_string());
            }
            if installed.contains(&urn) || (plan.summary.unverified && app.running) {
                plan.summary.apps.push(app);
            }
            plan.stages.push(urn);
        }
        Ok(plan)
    }

    fn make(&self, store: &Store, backup: &mut Backup, key: &[u8], pause: &Pause) -> io::Result<()> {
        let (lock, key) = Lock::split(key).ok_or_else(|| refuse("The backup key is missing."))?;
        let data = app_data(self.docker, &self.root)?;
        let database = Database::of(self.docker, &self.root)?;
        let plan = self.plan(backup, &data, Some(&database))?;
        backup.notes.clone_from(&plan.notes);
        if !plan.summary.unverified {
            require_apps(&plan.summary.apps, &data)?;
        }
        let previous = store.last_mounts()?;
        let mut mounted = BTreeSet::new();
        let links = linked(&data)?;
        let parts: Vec<&str> = PARTS.iter().chain(backup.media.then_some(&MEDIA)).copied().collect();
        let volumes = plan.volumes.values().flatten().map(|(_, path)| path);
        let history = files::real(&keeper::place(&self.root)?);
        let exclude = files::identity(&history)?;
        let size = |path: &Path| crate::install::size_except(path, exclude);
        let total = parts
            .iter()
            .map(|part| size(&files::real(&self.root.join(part))))
            .sum::<u64>()
            + size(&data)
            + links.iter().map(|path| size(&files::real(path))).sum::<u64>()
            + volumes.map(|path| size(path)).sum::<u64>();
        backup.total = Some(total);
        backup.step = "database".to_owned();
        store.save(backup)?;
        require_space(&store.directory(), total)?;

        let directory = store.of(&backup.id);
        let partial = directory.join(PARTIAL);
        let file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&partial)?;
        let mut packer = Packer::new(Sealer::new(BufWriter::new(file), lock, &key)?);
        packer.exclude = exclude;
        let summary = serde_json::to_vec(&plan.summary)?;
        packer.add(&Entry::file(SUMMARY, summary.len() as u64), &summary[..])?;

        let dump = database.dump(&backup.id, true)?;
        let packed = File::open(&dump).and_then(|file| {
            let size = file.metadata()?.len();
            packer.add(&Entry::file(DUMP, size), file)
        });
        let _ = fs::remove_file(dump);
        packed?;

        backup.step = "copy".to_owned();
        let mut shown = Instant::now();
        let mut progress = |backup: &mut Backup, bytes: u64| {
            if shown.elapsed() > Duration::from_secs(1) {
                shown = Instant::now();
                backup.done = bytes.min(total);
                let _ = store.save(backup);
            }
        };
        let moment = [pause::HOLD, pause::CHANGES].map(|name| files::real(&self.root.join(name)));
        let own = |path: &Path| {
            moment.iter().any(|one| one == path)
                || path
                    .file_name()
                    .is_some_and(|name| name.to_string_lossy().starts_with(".orbis-"))
        };
        packer.tree(&self.root.join(".env"), Path::new("data/.env"), &own, &mut |_| {})?;
        // Stores that are links are followed on their own.
        let stores: Vec<PathBuf> = links.into_iter().filter(|path| path.parent() == Some(&data)).collect();
        let known: Vec<PathBuf> = plan
            .stages
            .iter()
            .filter_map(|urn| folder(urn).map(|folder| place(&data, &folder)))
            .chain(stores.iter().cloned())
            .collect();
        let rest = |path: &Path| own(path) || known.iter().any(|one| one == path);
        for from in [&data].into_iter().chain(&stores) {
            let to = Path::new("app-data").join(from.strip_prefix(&data).unwrap_or(Path::new("")));
            packer.tree(from, &to, &rest, &mut |bytes| progress(backup, bytes))?;
        }
        let mut copy = |backup: &mut Backup, part: &str| {
            let to = Path::new("data").join(part);
            packer.tree(&self.root.join(part), &to, &own, &mut |bytes| progress(backup, bytes))
        };
        PARTS.iter().try_for_each(|part| copy(backup, part))?;
        // What describes the apps is saved. From here on only their own data has to stand still.
        let mut waiting: Vec<&str> = plan.stages.iter().map(String::as_str).collect();
        pause.only(None, &waiting)?;
        if backup.media {
            copy(backup, MEDIA)?;
        }

        let mounts = files::mounts()?;
        for urn in &plan.stages {
            pause.only(Some(urn), &waiting)?;
            let mut sources = Vec::new();
            if let Some(folder) = folder(urn) {
                let from = files::real(&data.join(&folder));
                if is_directory(&from)? {
                    sources.push((from, Path::new("app-data").join(&folder)));
                }
            }
            for (name, path) in plan.volumes.get(urn).into_iter().flatten() {
                sources.push((path.clone(), Path::new("volumes").join(name)));
            }
            // It may have been started, stopped or recreated since the backup began.
            let containers = apps(self.docker)?.remove(urn).unwrap_or_default();
            let running = containers.into_iter().filter(|container| !container.stopped());
            backup.resume.extend(running.map(|container| container.id));
            let includes_history = exclude.is_some()
                && sources.iter().any(|(from, _)| {
                    files::within(&history, from).unwrap_or(true)
                        || mounts.iter().any(|path| {
                            path != from && path.starts_with(from) && files::within(&history, path).unwrap_or(true)
                        })
                });
            let copied: Vec<_> = sources
                .iter()
                .map(|(from, to)| (from.with_file_name(format!(".orbis-copy-{}", backup.id)), to.clone()))
                .collect();
            backup.copies = copied.iter().map(|(path, _)| path.clone()).collect();
            store.save(backup)?;
            stop_all(self.docker, &backup.resume)?;
            if plan.is_installed(urn) {
                let base = folder(urn).unwrap();
                packer.uncovered.insert(Path::new("app-data").join(&base));
                for path in app_mounts(&data, &base, &previous, &mut backup.notes)? {
                    if populated(&data.join(&path))? {
                        packer.uncovered.insert(Path::new("app-data").join(&path));
                    }
                    mounted.insert(path);
                }
            }
            // Where the disk can copy in an instant, the app is back before its data is packed.
            let instant = !includes_history
                && sources
                    .iter()
                    .zip(&copied)
                    .all(|((from, _), (to, _))| copy_now(from, to));
            if instant {
                self.resume(store, backup, pause, &mut waiting)?;
                sources = copied;
            }
            for (from, to) in &sources {
                packer.tree(from, to, &own, &mut |bytes| progress(backup, bytes))?;
            }
            if !instant {
                self.resume(store, backup, pause, &mut waiting)?;
            }
            backup.drop_copies();
        }
        pause.check()?;
        // A disk that went away in the meantime looks as if the apps had deleted everything.
        if !plan.summary.unverified {
            require_apps(&plan.summary.apps, &data)?;
        }
        if let Some(path) = packer.uncovered.first() {
            return Err(changed(path));
        }
        files::save(&directory.join("mounts.json"), &mounted)?;

        let inside = [&data, &files::real(&self.root)];
        for path in &packer.linked {
            let note = format!("Not included: {}", path.display());
            let known = backup.notes.iter().any(|one| one.starts_with(&format!("{note},")));
            if !known && !inside.iter().any(|place| path.starts_with(place)) && backup.notes.len() < 100 {
                backup.notes.push(format!("{note}, which a link leads to."));
            }
        }
        backup.step = "seal".to_owned();
        store.save(backup)?;
        let output = packer.finish()?.finish()?;
        let file = output.into_inner().map_err(io::IntoInnerError::into_error)?;
        file.sync_all()?;
        backup.size = file.metadata()?.len();
        fs::rename(&partial, directory.join(FILE))?;
        files::sync_name(&partial)?;
        if let Some(error) = plan.lookup_error {
            return Err(refuse(format!(
                "Orbis could not check which apps are installed. The recovery file may be incomplete. Copy {} elsewhere before cleanup and retry the backup. {error}",
                directory.join(FILE).display()
            )));
        }
        backup.expires = Some(backup.created + store.retention().0 * HOUR);
        Ok(())
    }

    /// The first app that waits is copied.
    fn resume(&self, store: &Store, backup: &mut Backup, pause: &Pause, waiting: &mut Vec<&str>) -> io::Result<()> {
        backup.start_apps(self.docker);
        store.save(backup)?;
        waiting.remove(0);
        pause.only(None, waiting)
    }

    /// Reads the whole file and tries its database, so a restore cannot fail halfway because of it.
    fn check(&self, store: &Store, backup: &mut Backup, key: &[u8]) -> io::Result<()> {
        let key = Key::from(key).ok_or_else(|| refuse("The backup key is missing."))?;
        let path = store.of(&backup.id).join(FILE);
        let file = File::open(&path)?;
        let mut shown = Instant::now();
        // Both share one position in the file.
        let mut position = file.try_clone()?;
        let mut contents = Contents::open(file, &key)?;
        let (mut count, mut bytes, mut app_bytes) = (0u64, 0u64, 0u64);
        let mut dump = None;
        while let Some(entry) = contents.advance()? {
            count += u64::from(entry.kind != crate::archive::Kind::Directory);
            bytes += entry.size;
            app_bytes += if entry.path.starts_with("app-data") {
                entry.size
            } else {
                0
            };
            if entry.path == Path::new(DUMP) {
                dump = Some(entry.size);
            }
            if shown.elapsed() > Duration::from_secs(1) {
                shown = Instant::now();
                backup.done = position.stream_position()?;
                store.save(backup)?;
            }
        }
        let (Some(summary), Some(dump)) = (contents.summary, dump) else {
            return Err(refuse("This file is not a complete Orbis backup."));
        };
        if summary.unverified {
            let warning =
                "This recovery file may lack app data because Orbis could not check which apps were installed.";
            if backup.origin == Origin::Made {
                return Err(refuse(warning));
            }
            if !backup.notes.iter().any(|note| note == warning) {
                backup.notes.push(warning.to_owned());
            }
        }
        let newer = crate::releases::compare(&summary.orbis, &crate::cli::installed(&self.root))
            == Some(std::cmp::Ordering::Greater);
        let refused = newer.then(|| format!("This backup was made with Orbis {}. Update Orbis first.", summary.orbis));
        if !newer {
            Database::of(self.docker, &self.root)?.trial(dump, |to| {
                let mut contents = Contents::open(File::open(&path)?, &key)?;
                while let Some(entry) = contents.advance()? {
                    if entry.path == Path::new(DUMP) {
                        return io::copy(&mut contents.unpacker, &mut File::create(to)?).map(drop);
                    }
                }
                Err(refuse("This file is not a complete Orbis backup."))
            })?;
        }
        backup.media = summary.media;
        let mut review = json!({
            "summary": summary,
            "files": count,
            "bytes": bytes,
            "appBytes": app_bytes,
            "seal": contents.seal,
            "newer": newer,
            "refused": refused,
        });
        if !newer {
            review["database"] = json!("restored");
        }
        backup.review = Some(review);
        Ok(())
    }
}

/// The summary of a backup of any version.
pub fn describe(text: &[u8]) -> io::Result<Summary> {
    let value: Value = serde_json::from_slice(text)?;
    if value["format"] == "orbis-backup" && value["version"] == 1 {
        return Ok(serde_json::from_value(value)?);
    }
    if value["format"] != "orbis-full-backup" {
        return Err(refuse("This backup needs a newer version of Orbis."));
    }
    let word = |key: &str| value[key].text().to_owned();
    let mut apps: BTreeMap<String, bool> = BTreeMap::new();
    for file in value["files"].each() {
        let name = file["name"].text();
        let app = name
            .strip_prefix("data/apps/")
            .and_then(|name| name.strip_suffix("/config.json"));
        if let Some((store, name)) = app
            .and_then(|app| app.split_once('/'))
            .filter(|(_, name)| !name.contains('/'))
        {
            apps.insert(format!("{name}:{store}"), false);
        }
    }
    for container in value["containers"].each() {
        let project = container["project"].text();
        let running = container["running"] == true;
        if let Some((_, known)) = apps.iter_mut().find(|(urn, _)| urn.replacen(':', "_", 1) == project) {
            *known |= running;
        }
    }
    Ok(Summary {
        format: "orbis-backup".to_owned(),
        version: 0,
        created: value["createdAt"].as_u64().unwrap_or_default(),
        orbis: word("orbisVersion"),
        runtipi: word("runtipiVersion"),
        architecture: word("architecture"),
        media: value["version"] == 1 || value["mediaPolicy"] == "included",
        apps: apps
            .into_iter()
            .map(|(urn, running)| App {
                urn,
                running,
                images: Vec::new(),
            })
            .collect(),
        volumes: Vec::new(),
        unverified: false,
    })
}

/// A copy that shares its storage with the original. Not every disk can do that.
fn copy_now(from: &Path, to: &Path) -> bool {
    let words = [from, to].map(|path| path.to_string_lossy().into_owned());
    let arguments = ["-a", "--reflink=always", "--", &words[0], &words[1]];
    run("cp", &arguments, Duration::from_secs(600)).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::{Fake, FakeUnits, Folder};
    use crate::power::{WAITING_APPS, start_waiting_apps};

    #[test]
    fn what_failed_goes_away_and_the_newest_good_one_stays() {
        let folder = Folder::new("expiry");
        let fake = Fake::new(&folder, &[]);
        let units = Box::new(FakeUnits::default());
        let backups = Backups::new(&folder, folder.join("host"), fake.docker(), units, "/x".into());
        let store = &backups.store;
        let day = 24 * HOUR;
        let add = |state: State, age: u64| {
            let mut backup = store.create(Origin::Made, 1).unwrap();
            backup.state = state;
            backup.created = now() - age * day;
            backup.changed = backup.created;
            backup.expires = (state == State::Ready).then_some(backup.created + 7 * day);
            // Saving would say that it changed just now.
            files::save(&store.of(&backup.id).join(RECORD), &backup).unwrap();
            backup.id
        };
        let old = [add(State::Ready, 30), add(State::Failed, 8), add(State::Cancelled, 9)];
        let kept = [add(State::Ready, 20), add(State::Failed, 1)];
        backups.tidy();
        assert!(old.iter().all(|id| !store.of(id).exists()));
        assert!(
            kept.iter().all(|id| store.of(id).exists()),
            "the only good one is late but stays"
        );

        let newer = add(State::Ready, 0);
        backups.tidy();
        assert!(!store.of(&kept[0]).exists() && store.of(&newer).exists());

        while store.list().len() < MOST {
            add(State::Ready, 1);
        }
        store.create(Origin::Made, 1).unwrap();
        assert!(!store.of(&kept[1]).exists(), "it makes room for a new one");
        assert!(store.create(Origin::Made, 1).is_err());
    }

    #[test]
    fn a_backup_that_was_deleted_in_the_meantime_ends_quietly() {
        let root = std::env::temp_dir().join(format!("orbis-gone-{}", std::process::id()));
        let worker = Worker {
            root: root.clone(),
            state: root.join("state"),
            docker: &Docker::context("default"),
        };
        let id = "0b1d4a4e-6a6c-4c0a-8a3e-0c5f0a7b9d11";
        worker.run("end", id).unwrap();
        fs::create_dir_all(Store::new(&root).of(id)).unwrap();
        assert!(worker.run("end", id).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_app_that_does_not_start_is_not_forgotten() {
        let root = Folder::new("resume");
        let fake = Fake::new(&root, &[]);
        let docker = fake.docker();
        let (one, two) = ("1".repeat(64), "2".repeat(64));
        let labels = json!({ "Config": { "Labels": { "runtipi.appurn": "photos:store" } } });
        fake.details.lock().unwrap().insert(two.clone(), labels);
        fake.refuse(&two, "port is taken");
        let store = Store::new(&root);
        let mut backup = store.create(Origin::Made, 1).unwrap();
        backup.resume = vec![one.clone(), two.clone()];
        store.save(&mut backup).unwrap();
        give_way(&root, &docker, &FakeUnits::default());
        let mut backup = store.read(&backup.id).unwrap();
        assert_eq!((backup.state, &backup.resume), (State::Failed, &vec![two.clone()]));
        assert!(!backup.reason.as_deref().unwrap().contains("run again"));
        assert_eq!(
            backup.notes,
            [format!("photos did not start again: port is taken. {TRYING}")]
        );
        assert_eq!(*fake.running.lock().unwrap(), [one]);

        // Removing the backup leaves the app to somebody else.
        let backups = Backups::new(
            &root,
            root.to_path_buf(),
            fake.docker(),
            Box::new(FakeUnits::default()),
            "/x".into(),
        );
        let copy = store.create(Origin::Made, 1).unwrap();
        fs::remove_dir_all(store.of(&copy.id)).unwrap();
        backups.remove(&backup.id).unwrap();
        assert!(!start_waiting_apps(&docker, &FakeUnits::default(), &root) && root.join(WAITING_APPS).exists());

        fake.refused.lock().unwrap().clear();
        backup.changed = 0;
        fs::create_dir_all(store.of(&backup.id)).unwrap();
        fs::write(store.of(&backup.id).join(RECORD), json!(backup).to_string()).unwrap();
        backups.tidy();
        let backup = store.read(&backup.id).unwrap();
        assert!(
            backup.resume.is_empty() && backup.notes.is_empty(),
            "{:?}",
            backup.notes
        );
        assert!(start_waiting_apps(&docker, &FakeUnits::default(), &root) && !root.join(WAITING_APPS).exists());
    }

    #[test]
    fn a_backup_is_tried_in_a_database_of_its_own() {
        let root = Folder::new("trial");
        let folder = root.join("data/postgres");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join(".orbis-old.dump"), "left by a killed run").unwrap();
        let fake = Fake::new(&root, &[]);
        let docker = fake.docker();
        let database = Database::of(&docker, &root).unwrap();
        let inside = "/var/lib/postgresql/data/.orbis-check.dump";
        let load =
            format!("pg_restore --no-owner --no-acl --exit-on-error --single-transaction -U tipi -d {TRIAL} {inside}");
        let drop = format!("dropdb --if-exists --force -U tipi {TRIAL}");
        let whole = [
            "start runtipi-db".to_owned(),
            drop.clone(),
            format!("createdb -U tipi {TRIAL}"),
            load.clone(),
            drop,
            "stop runtipi-db".to_owned(),
        ];
        let save = |to: &Path| fs::write(to, "dump");
        database.trial(4, save).unwrap();
        assert_eq!(fake.took(), whole, "a database that sleeps only runs for this");
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
        fake.refuse("pg_restore", "unexpected end of file");
        let error = database.trial(4, save).unwrap_err().to_string();
        assert!(
            error.contains("cannot be restored: ") && error.contains("unexpected end of file"),
            "{error}"
        );
        assert_eq!(fake.took(), whole, "and nothing of it stays");
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);

        fake.refused.lock().unwrap().clear();
        fake.running.lock().unwrap().push(DATABASE.to_owned());
        fs::write(root.join("from"), "dump").unwrap();
        database.fill(&root.join("from")).unwrap();
        let calls = fake.took();
        assert!(
            calls.last().unwrap().contains(&format!("TRUNCATE {QUEUE_TABLE}")),
            "{calls:?}"
        );
        fs::write(folder.join(".orbis-x.dump"), "").unwrap();
        database.dump("x", true).unwrap();
        assert!(fake.took()[0].contains(&format!("--exclude-table-data={QUEUE_TABLE}")));
    }
}
