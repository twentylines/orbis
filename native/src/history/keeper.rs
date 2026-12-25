//! Adds the present state of this server to its history: one snapshot for Orbis itself and one for every app.
//!
//! Everything is read once while the apps run. Then each app stops for a moment, and only what changed since is read
//! again, so a large app is not away for longer than a small one.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::moment;
use super::repository::{self, DAMAGED, Id, Repository, Snapshot};
use super::schedule::{Age, outdated};
use super::tree::{self, Before, Restorer, Root, Saver};
use crate::auth::random;
use crate::backup::{self, Backup, DUMP, Database, MEDIA, PARTS, Plan, SUMMARY, Store, Summary, Volume, Worker};
use crate::files;
use crate::http::{invalid, refuse};
use crate::json::Json;
use crate::package::hex;
use crate::pause::{self, Pause};

const ORBIS: &str = "orbis";
/// Letters and digits that nobody mixes up.
const LETTERS: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const NEEDS_KEY: &str = "The history of this server needs its recovery key.";
/// The disks the apps had at the last run, so that one that went away is noticed.
const MOUNTS: &str = "backups/history-mounts.json";
const PLACE: &str = "backups/history-place.json";
/// What the history is called in a folder that somebody chose.
const FOLDER: &str = "orbis-history";
const MOST_NOTES: usize = 100;
const PARTS_TO_READ: i64 = 30;
/// Every file of this part could be read, and every other part is there.
const COMPLETE: &str = "complete";
/// This app had no data at that time.
const EMPTY: &str = "empty";

/// The folder on another disk that was chosen for the history, if there is one.
pub fn chosen(root: &Path) -> io::Result<Option<PathBuf>> {
    files::known(&root.join(PLACE), 8192)
}

pub fn place(root: &Path) -> io::Result<PathBuf> {
    Ok(chosen(root)?.map_or_else(|| root.join("backups/history"), |folder| folder.join(FOLDER)))
}

/// The history that is there. One in a chosen folder always exists, so without it the disk is away.
fn find(root: &Path) -> io::Result<Option<PathBuf>> {
    let at = place(root)?;
    if Repository::exists(&at) {
        return Ok(Some(at));
    }
    match chosen(root)? {
        Some(folder) => Err(refuse(format!(
            "The history is not in {}. Connect the disk it is on, or choose another place.",
            folder.display()
        ))),
        None => Ok(None),
    }
}

/// From now on the history is kept in this folder, or next to Orbis again. The one from before stays where it is.
pub fn settle_in(root: &Path, state: &Path, data: &Path, folder: Option<&Path>) -> io::Result<()> {
    let file = root.join(PLACE);
    let Some(folder) = folder else {
        return match fs::remove_file(&file) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => files::sync_name(&file),
        };
    };
    if !folder.is_absolute() || !folder.is_dir() {
        return Err(refuse("Choose a folder that exists on this server."));
    }
    let folder = files::real(folder);
    // It would become a part of itself, or go away together with what it protects.
    if [root, data].iter().any(|own| folder.starts_with(files::real(own))) {
        return Err(refuse("Choose a folder outside of Orbis and its app data."));
    }
    let at = folder.join(FOLDER);
    if Repository::exists(&at) {
        // A server without a history can take one over. It asks for the key then.
        if let Some(secret) = secret(state)? {
            Repository::enter(&at, &secret).map_err(|error| match error.to_string() == repository::WRONG {
                true => refuse("This folder holds the history of another server. Choose another folder."),
                false => error,
            })?;
        }
    } else {
        Repository::create(&at, &secret(state)?.map_or_else(|| new_secret(state), Ok)?)?;
    }
    files::directory(&root.join("backups"), 0o700)?;
    files::save(&file, &folder)
}

fn key_file(state: &Path) -> PathBuf {
    state.join("history.key")
}

/// The recovery key of this server's history, if it has one.
pub fn secret(state: &Path) -> io::Result<Option<String>> {
    match files::read_trusted(&key_file(state), 256) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        text => Ok(String::from_utf8(text?).ok().map(|text| text.trim().to_owned())),
    }
}

/// Seven groups of four, which is more than anybody can guess.
fn new_secret(state: &Path) -> io::Result<String> {
    let letters = random::<28>()?.map(|byte| char::from(LETTERS[usize::from(byte % 32)]));
    let text = letters.chunks(4).map(String::from_iter).collect::<Vec<_>>().join("-");
    files::replace(&key_file(state), text.as_bytes(), 0o600)?;
    Ok(text)
}

/// To add or remove something. Nobody else cleans up here as long as this exists.
fn open(root: &Path, state: &Path) -> io::Result<Repository> {
    match (secret(state)?, find(root)?) {
        (Some(secret), Some(at)) => Repository::work_on(&at, &secret),
        (None, Some(_)) => Err(refuse(NEEDS_KEY)),
        (secret, None) => {
            let at = place(root)?;
            files::directory(&root.join("backups"), 0o700)?;
            files::directory(&at, 0o700)?;
            let mut repository = Repository::create(&at, &secret.map_or_else(|| new_secret(state), Ok)?)?;
            repository.claim()?;
            Ok(repository)
        }
    }
}

fn is_whole(orbis: &Snapshot, all: &BTreeMap<String, Snapshot>) -> bool {
    let mut parts = orbis.tags.iter().filter_map(|tag| tag.strip_prefix("part:"));
    orbis.is(COMPLETE) && parts.all(|part| all.get(part).is_some_and(|part| part.is(COMPLETE)))
}

/// The apps and the moments that can be gone back to, newest first.
pub fn moments(root: &Path, state: &Path) -> io::Result<Value> {
    let Some(at) = find(root)? else { return Ok(json!([])) };
    let secret = secret(state)?.ok_or_else(|| refuse(NEEDS_KEY))?;
    let (snapshots, _) = Repository::enter(&at, &secret)?.snapshots()?;
    let mut runs: BTreeMap<(i64, String), Vec<Value>> = BTreeMap::new();
    let mut starts: HashMap<&str, i64> = HashMap::new();
    for snapshot in snapshots.values() {
        let start = starts
            .entry(snapshot.tag("run:").unwrap_or_default())
            .or_insert(i64::MAX);
        *start = snapshot.seconds().min(*start);
    }
    let mut reasons: HashMap<&str, &str> = HashMap::new();
    // The part about Orbis comes last and names all others, so a run without it was cut short.
    let mut whole: HashMap<&str, bool> = HashMap::new();
    for (name, snapshot) in &snapshots {
        let run = snapshot.tag("run:").unwrap_or_default();
        reasons.insert(run, snapshot.tag("why:").unwrap_or_default());
        if snapshot.tag("app:").is_none() {
            whole.insert(run, is_whole(snapshot, &snapshots));
        }
        runs.entry((starts[run], run.to_owned())).or_default().push(json!({
            "id": name,
            "app": snapshot.tag("app:"),
            "at": snapshot.seconds() * 1000,
            "complete": snapshot.is(COMPLETE),
            "empty": snapshot.is(EMPTY),
        }));
    }
    let moment = |((at, run), parts): ((i64, String), Vec<Value>)| {
        json!({
            "id": run,
            "at": at * 1000,
            "why": reasons.get(run.as_str()),
            "whole": whole.get(run.as_str()).is_some_and(|whole| *whole),
            "parts": parts,
        })
    };
    Ok(runs.into_iter().rev().map(moment).collect())
}

fn remove(repository: &Repository, snapshots: &BTreeMap<String, Snapshot>, run: &str) -> io::Result<()> {
    let own = snapshots.iter().filter(|(_, one)| one.tag("run:") == Some(run));
    // Without its part about Orbis a moment no longer counts as whole, so that goes first.
    let (apps, orbis): (Vec<_>, Vec<_>) = own.partition(|(_, one)| one.tag("app:").is_some());
    repository.forget(orbis.into_iter().chain(apps).map(|(name, _)| name))
}

/// The key of this history was lost here, and somebody still has it.
pub fn unlock(root: &Path, state: &Path, key: &str) -> io::Result<()> {
    let key = key.split_whitespace().collect::<String>().to_uppercase();
    Repository::enter(&place(root)?, &key)?;
    files::replace(&key_file(state), key.as_bytes(), 0o600)
}

/// Whether there is a history that the key of this server does not open.
pub fn is_locked(root: &Path, state: &Path) -> io::Result<bool> {
    let Some(at) = find(root)? else { return Ok(false) };
    let Some(secret) = secret(state)? else { return Ok(true) };
    match Repository::enter(&at, &secret) {
        Err(error) if error.to_string() == repository::WRONG => Ok(true),
        entered => entered.map(|_| false),
    }
}

/// Puts a history that nobody can open aside and begins a new one with the next run. Nothing is deleted.
pub fn start_over(root: &Path, state: &Path) -> io::Result<()> {
    if !is_locked(root, state)? {
        return Err(refuse(
            "This history can be opened. Remove what you no longer need instead.",
        ));
    }
    let at = place(root)?;
    let name = at.file_name().unwrap_or_default().to_string_lossy();
    let aside = format!("{name}-locked-{}", files::clock().as_secs());
    files::rename(&at, &at.with_file_name(aside))?;
    match fs::remove_file(key_file(state)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    if chosen(root)?.is_some() {
        Repository::create(&at, &new_secret(state)?)?;
    }
    Ok(())
}

/// Removes one moment for good. The next run frees its space.
pub fn forget(root: &Path, state: &Path, run: &str) -> io::Result<()> {
    let secret = secret(state)?.ok_or_else(|| refuse(NEEDS_KEY))?;
    let mut repository = Repository::enter(&place(root)?, &secret)?;
    repository.claim()?;
    let (snapshots, _) = repository.snapshots()?;
    remove(&repository, &snapshots, run)
}

/// Lets go of what became too old and frees its space. Then it reads a part of the history, so that everything was read
/// once after a month of daily runs. Returns the damaged parts.
pub fn tidy(root: &Path, state: &Path) -> io::Result<Vec<String>> {
    let mut repository = open(root, state)?;
    let known = moments(root, state)?;
    let ages = known.each().map(|moment| Age {
        id: moment["id"].text(),
        at: moment["at"].as_i64().unwrap_or_default() / 1000,
        why: moment["why"].text(),
        whole: moment["whole"] == true,
        apps: moment["parts"]
            .each()
            .filter(|part| part["complete"] == true && part["empty"] == false)
            .filter_map(|part| part["app"].as_str())
            .collect(),
    });
    let now = files::clock().as_secs() as i64;
    let (ages, (snapshots, _)) = (Vec::from_iter(ages), repository.snapshots()?);
    for run in outdated(&ages, now) {
        remove(&repository, &snapshots, run)?;
    }
    // First, because cleaning up trusts the packs it keeps.
    let damaged = repository.check(
        now.div_euclid(86_400).rem_euclid(PARTS_TO_READ) as usize,
        PARTS_TO_READ as usize,
    )?;
    if damaged.is_empty() {
        repository.clean()?;
    } else {
        repository.set_aside(&damaged)?;
    }
    Ok(damaged)
}

/// One moment, opened to take something out of it.
pub struct Moment {
    pub repository: Repository,
    whole: bool,
    orbis: Option<Id>,
    apps: BTreeMap<String, Id>,
}

impl Moment {
    pub fn open(root: &Path, state: &Path, run: &str) -> io::Result<Self> {
        let gone = || refuse("This moment is no longer in the history.");
        let at = find(root)?.ok_or_else(gone)?;
        let secret = secret(state)?.ok_or_else(|| refuse(NEEDS_KEY))?;
        let mut moment = Self {
            repository: Repository::open(&at, &secret)?,
            whole: false,
            orbis: None,
            apps: BTreeMap::new(),
        };
        let all = moment.repository.snapshots()?.0;
        for snapshot in all.values() {
            if snapshot.tag("run:") == Some(run) {
                let tree = repository::id(&snapshot.tree)?;
                match snapshot.tag("app:") {
                    Some(app) => drop(moment.apps.insert(app.to_owned(), tree)),
                    None => {
                        moment.orbis = Some(tree);
                        moment.whole = is_whole(snapshot, &all);
                    }
                }
            }
        }
        (moment.orbis.is_some() || !moment.apps.is_empty())
            .then_some(moment)
            .ok_or_else(gone)
    }

    fn app(&self, urn: &str) -> io::Result<&Id> {
        let missing = || refuse(format!("This moment has nothing of {urn}. Choose another one."));
        self.apps.get(urn).ok_or_else(missing)
    }

    pub fn tree(&self, app: Option<&str>) -> io::Result<&Id> {
        let missing = || refuse("This moment does not hold Orbis itself. Choose another one.");
        app.map_or_else(|| self.orbis.as_ref().ok_or_else(missing), |urn| self.app(urn))
    }

    /// Whether it has data of this app.
    pub fn holds(&self, urn: &str) -> io::Result<bool> {
        let Some(node) = tree::find(&self.repository, self.app(urn)?, Path::new("data"))? else {
            return Ok(false);
        };
        tree::holds(&self.repository, &node.subtree()?)
    }

    fn text(&self, tree: &Id, name: &str) -> io::Result<Vec<u8>> {
        let node = tree::find(&self.repository, tree, Path::new(name))?;
        let mut text = Vec::new();
        tree::read(&self.repository, &node.ok_or_else(|| invalid(DAMAGED))?, &mut text)?;
        Ok(text)
    }

    /// What the whole server consisted of.
    pub fn summary(&self) -> io::Result<Summary> {
        let orbis = self.orbis.filter(|_| self.whole).ok_or_else(|| {
            refuse("This moment does not hold the whole server. Put back single apps from it, or choose another one.")
        })?;
        let summary: Summary = serde_json::from_slice(&self.text(&orbis, SUMMARY)?)?;
        // An app without its data must not come back empty.
        summary.apps.iter().try_for_each(|app| self.app(&app.urn).map(drop))?;
        Ok(summary)
    }

    /// How much Orbis and the apps need, or only this app.
    pub fn sizes(&self, app: Option<&str>) -> io::Result<(u64, u64)> {
        let size = |tree: &Id| tree::size(&self.repository, tree);
        match app {
            Some(urn) => Ok((0, size(self.app(urn)?)?)),
            None => {
                let orbis = self.orbis.iter().map(size).sum::<io::Result<_>>()?;
                Ok((orbis, self.apps.values().map(size).sum::<io::Result<_>>()?))
            }
        }
    }

    /// Unpacks the whole server like a backup file: `near` gets what belongs to Orbis, `apps` the app data.
    pub fn unpack(&self, near: &Path, apps: &Path, progress: &mut dyn FnMut(u64) -> io::Result<()>) -> io::Result<()> {
        let mut done = 0;
        let data = near.join("data");
        for path in [&data, &near.join("volumes")] {
            files::directory(path, 0o700)?;
        }
        for (urn, tree) in self
            .orbis
            .iter()
            .map(|tree| (None, tree))
            .chain(self.apps.iter().map(|(urn, tree)| (Some(urn.as_str()), tree)))
        {
            let mut shown = |bytes: u64| progress(done + bytes);
            let mut restorer = Restorer::new(&self.repository, &mut shown);
            for node in tree::list(&self.repository, tree)? {
                let name = node.name()?.to_string_lossy().into_owned();
                let to = match (urn, name.as_str(), name.split_once('.')) {
                    (_, SUMMARY, _) | (Some(_), "app" | "config", _) => continue,
                    (None, "app-data", _) => {
                        // It was only made to be there.
                        fs::remove_dir(apps)?;
                        apps.to_owned()
                    }
                    (None, "env", _) => data.join(".env"),
                    (None, DUMP, _) => near.join(DUMP),
                    (None, _, Some(("app-data", store))) => apps.join(store),
                    (None, part, None) => data.join(part),
                    (Some(urn), "data", _) => apps.join(backup::folder(urn).ok_or_else(|| invalid(DAMAGED))?),
                    (Some(_), _, Some(("volume", volume))) => near.join("volumes").join(volume),
                    _ => return Err(invalid(DAMAGED)),
                };
                if let Some(parent) = to.parent() {
                    fs::create_dir_all(parent)?;
                }
                restorer.place(&node, &to)?;
            }
            done += restorer.bytes;
        }
        Ok(())
    }

    /// Unpacks what one app stored. Returns its storage in Docker.
    pub fn unpack_app(
        &self,
        urn: &str,
        to: &Path,
        progress: &mut dyn FnMut(u64) -> io::Result<()>,
    ) -> io::Result<Vec<Volume>> {
        let tree = self.app(urn)?;
        let mut restorer = Restorer::new(&self.repository, progress);
        for node in tree::list(&self.repository, tree)? {
            let name = node.name()?;
            if name == "data" || name.to_string_lossy().starts_with("volume.") {
                restorer.place(&node, &to.join(name))?;
            }
        }
        self.volumes(urn)
    }

    /// The storage of this app in Docker.
    pub fn volumes(&self, urn: &str) -> io::Result<Vec<Volume>> {
        let about: Value = serde_json::from_slice(&self.text(self.app(urn)?, SUMMARY)?)?;
        Ok(serde_json::from_value(about["volumes"].clone())?)
    }
}

/// Reads one app. `known` is what was read while it still ran. Only with that a new moment is added.
fn one_app(worker: &Worker, urn: &str, id: &str, known: Option<Before>) -> io::Result<Before> {
    let repository = open(&worker.root, &worker.state)?;
    let latest = latest(&repository)?.remove(&Some(urn.to_owned()));
    let mut backup = Backup {
        id: id.to_owned(),
        label: Some("before".to_owned()),
        ..Backup::default()
    };
    let data = backup::app_data(worker.docker, &worker.root)?;
    let plan = worker.plan(&backup, &data, None)?;
    let mut run = Run {
        worker,
        store: &Store::new(&worker.root),
        backup: &mut backup,
        repository,
        data,
        done: 0,
        // There is no record of this to show progress in.
        shown: None,
    };
    let (roots, about) = (run.of_app(&plan, urn), describe(&plan, urn)?);
    let texts: &[(&str, &[u8])] = &[(SUMMARY, &about)];
    let running = known.is_none();
    let read = run.read(&roots, texts, &|_| false, known.or(latest), running)?;
    let before = read.before;
    if running {
        run.repository.flush()?;
    } else {
        if read.unread > 0 {
            return Err(refuse(format!(
                "Not everything {urn} has now could be kept, so nothing was replaced. {}",
                read.notes.first().map_or("", String::as_str)
            )));
        }
        run.keep(Some(urn), None, read, &roots)?;
    }
    Ok(before)
}

/// The long part of `keep_app`, while the app still runs.
pub fn read_app(worker: &Worker, urn: &str, id: &str) -> io::Result<Before> {
    one_app(worker, urn, id, None)
}

/// Adds the present state of one stopped app, so that putting back something older can be taken back as well.
pub fn keep_app(worker: &Worker, urn: &str, id: &str, known: Before) -> io::Result<()> {
    one_app(worker, urn, id, Some(known)).map(drop)
}

/// The last reading of Orbis and of every app.
fn latest(repository: &Repository) -> io::Result<HashMap<Option<String>, Before>> {
    let mut known: HashMap<Option<String>, Before> = HashMap::new();
    for snapshot in repository.snapshots()?.0.values() {
        let before = Before {
            tree: repository::id(&snapshot.tree)?,
            since: snapshot.seconds(),
        };
        let latest = known.entry(snapshot.tag("app:").map(str::to_owned)).or_insert(before);
        if latest.since < before.since {
            *latest = before;
        }
    }
    Ok(known)
}

struct Read {
    before: Before,
    unread: usize,
    notes: Vec<String>,
}

struct Run<'a> {
    worker: &'a Worker<'a>,
    store: &'a Store,
    backup: &'a mut Backup,
    repository: Repository,
    data: PathBuf,
    /// What was done before the present part.
    done: u64,
    shown: Option<Instant>,
}

type Roots = Vec<(String, PathBuf)>;

#[derive(Default)]
struct Parts {
    kept: Vec<String>,
    missing: usize,
}

impl Run<'_> {
    /// `running` is for places where programs still write.
    fn read(
        &mut self,
        roots: &Roots,
        texts: &[(&str, &[u8])],
        skip: &dyn Fn(&Path) -> bool,
        before: Option<Before>,
        running: bool,
    ) -> io::Result<Read> {
        let (store, backup, shown, done) = (self.store, &mut *self.backup, &mut self.shown, self.done);
        let mut progress = |bytes: u64| {
            if running && shown.is_some_and(|shown| shown.elapsed() > Duration::from_secs(1)) {
                *shown = Some(Instant::now());
                backup.done = done + bytes;
                backup.total = backup.total.map(|total| total.max(backup.done));
                let _ = store.save(backup);
            }
            Ok(())
        };
        let mut saver = Saver::new(&mut self.repository, skip, &mut progress);
        let paths = roots.iter().map(|(name, path)| (name.as_str(), Root::Path(path)));
        let texts = texts.iter().map(|(name, text)| (*name, Root::Text(text)));
        let before = saver.save(&Vec::from_iter(paths.chain(texts)), before, running)?;
        let inside = [&self.data, &files::real(&self.worker.root)];
        let linked = saver.linked.iter();
        let linked = linked.filter(|path| !inside.iter().any(|place| path.starts_with(place)));
        let notes = saver
            .problems
            .iter()
            .map(|problem| format!("Could not be read: {problem}"))
            .chain(linked.map(|path| format!("Not included: {}, which a link leads to.", path.display())));
        let read = Read {
            before,
            unread: saver.unread,
            notes: notes.collect(),
        };
        if running {
            self.done += saver.bytes;
        }
        Ok(read)
    }

    /// The part of one app, or with `parts` that of Orbis, which names all others.
    fn keep(&mut self, app: Option<&str>, parts: Option<Parts>, read: Read, paths: &Roots) -> io::Result<String> {
        for note in read.notes {
            if self.backup.notes.len() < MOST_NOTES && !self.backup.notes.contains(&note) {
                self.backup.notes.push(note);
            }
        }
        let mut tags = vec![
            app.map_or(ORBIS.to_owned(), |app| format!("app:{app}")),
            format!("run:{}", self.backup.id),
            format!("why:{}", self.backup.label.as_deref().unwrap_or("hand")),
        ];
        if read.unread == 0 && parts.as_ref().is_none_or(|parts| parts.missing == 0) {
            tags.push(COMPLETE.to_owned());
        }
        if app.map(|app| backup::has_data(&self.data, app)).transpose()? == Some(false) {
            tags.push(EMPTY.to_owned());
        }
        for part in parts.into_iter().flat_map(|parts| parts.kept) {
            tags.push(format!("part:{part}"));
        }
        self.repository.keep(&Snapshot {
            time: moment::write(read.before.since, 0),
            tree: hex(read.before.tree),
            paths: paths.iter().map(|(name, _)| format!("/{name}")).collect(),
            hostname: ORBIS.to_owned(),
            username: ORBIS.to_owned(),
            tags,
            parent: None,
            program_version: format!("Orbis {}", env!("CARGO_PKG_VERSION")),
        })
    }

    /// What belongs to one app: its data, what describes it, and its storage in Docker.
    fn of_app(&self, plan: &Plan, urn: &str) -> Roots {
        let mut roots = Vec::new();
        if let Some(folder) = backup::folder(urn) {
            roots.push(("data".to_owned(), self.data.join(&folder)));
            roots.push(("app".to_owned(), self.worker.root.join("apps").join(&folder)));
            roots.push(("config".to_owned(), self.worker.root.join("user-config").join(&folder)));
        }
        for (name, path) in plan.volumes.get(urn).into_iter().flatten() {
            roots.push((format!("volume.{name}"), path.clone()));
        }
        roots.retain(|(_, path)| files::real(path).is_dir());
        roots
    }

    fn of_orbis(&self) -> io::Result<Roots> {
        let root = &self.worker.root;
        let parts = PARTS.iter().chain(self.backup.media.then_some(&MEDIA));
        let mut roots: Roots = parts.map(|part| ((*part).to_owned(), root.join(part))).collect();
        roots.push(("env".to_owned(), root.join(".env")));
        roots.push(("app-data".to_owned(), self.data.clone()));
        for store in backup::linked(&self.data)? {
            if let (true, Some(name)) = (store.parent() == Some(&self.data), store.file_name()) {
                roots.push((format!("app-data.{}", name.to_string_lossy()), store.clone()));
            }
        }
        Ok(roots)
    }
}

fn describe(plan: &Plan, urn: &str) -> io::Result<Vec<u8>> {
    let app = plan.summary.apps.iter().find(|app| app.urn == urn);
    let own = |name: &str| {
        plan.volumes
            .get(urn)
            .is_some_and(|all| all.iter().any(|(one, _)| one == name))
    };
    let volumes = plan.summary.volumes.iter().filter(|volume| own(&volume.name));
    let text = json!({
        "app": app,
        "volumes": Vec::from_iter(volumes),
        "orbis": plan.summary.orbis,
        "runtipi": plan.summary.runtipi,
        "architecture": plan.summary.architecture,
    });
    Ok(serde_json::to_vec(&text)?)
}

pub fn run(worker: &Worker, store: &Store, backup: &mut Backup) -> io::Result<()> {
    let repository = open(&worker.root, &worker.state)?;
    let data = backup::app_data(worker.docker, &worker.root)?;
    let mut known = latest(&repository)?;
    backup.step = "copy".to_owned();
    store.save(backup)?;
    let mut run = Run {
        worker,
        store,
        backup,
        repository,
        data,
        done: 0,
        shown: Some(Instant::now()),
    };
    let moment = [pause::HOLD, pause::CHANGES].map(|name| files::real(&worker.root.join(name)));
    let own = |path: &Path| {
        let temporary = |name: &std::ffi::OsStr| name.to_string_lossy().starts_with(".orbis-");
        moment.iter().any(|one| one == path) || path.file_name().is_some_and(temporary)
    };
    let places = |plan: &Plan, data: &Path| -> io::Result<BTreeSet<PathBuf>> {
        let apps = plan.stages.iter().filter_map(|urn| backup::folder(urn));
        let stores = backup::linked(data)?.into_iter();
        Ok(apps
            .map(|folder| backup::place(data, &folder))
            .chain(stores.filter(|path| path.parent() == Some(data)))
            .collect())
    };

    // The long part. Nothing is stopped, and nobody is kept from changing an app.
    let database = Database::of(worker.docker, &worker.root)?;
    let plan = worker
        .plan(run.backup, &run.data, Some(&database))?
        .all_there(&run.data)?;
    let place = run.data.clone();
    let there_now = |plan: &Plan| -> io::Result<BTreeSet<String>> {
        let mut there = BTreeSet::new();
        for urn in &plan.stages {
            if backup::has_data(&place, urn)? {
                there.insert(urn.clone());
            }
        }
        Ok(there)
    };
    let mounts = worker.root.join(MOUNTS);
    let mut mounted: BTreeSet<PathBuf> = files::known(&mounts, 4 << 20)?.unwrap_or_default();
    let mut there = there_now(&plan)?;
    for urn in plan.stages.iter().filter(|urn| plan.is_installed(urn)) {
        let folder = backup::folder(urn).unwrap_or_default();
        mounted.extend(backup::app_mounts(&run.data, &folder, &mounted, &mut Vec::new())?);
    }
    if run.backup.total.is_none() {
        let apps = plan.stages.iter().flat_map(|urn| run.of_app(&plan, urn));
        let all = apps.chain(run.of_orbis()?).map(|(_, path)| files::real(&path));
        run.backup.total = Some(all.map(|path| crate::install::size(&path)).sum());
    }
    let inner = places(&plan, &run.data)?;
    let skip = |path: &Path| own(path) || inner.contains(path);
    let read = run.read(&run.of_orbis()?, &[], &skip, known.get(&None).copied(), true)?;
    known.insert(None, read.before);
    for urn in &plan.stages {
        let key = Some(urn.clone());
        let read = run.read(&run.of_app(&plan, urn), &[], &own, known.get(&key).copied(), true)?;
        known.insert(key, read.before);
    }

    let pause = Pause::everything(worker.docker, &worker.root, &run.backup.id)?;
    run.backup.step = "database".to_owned();
    run.backup.done = run.done;
    run.backup.total = Some(run.done);
    let plan = worker
        .plan(run.backup, &run.data, Some(&database))?
        .all_there(&run.data)?;
    there.extend(there_now(&plan)?);
    run.backup.notes.clone_from(&plan.notes);
    store.save(run.backup)?;
    let dump = database.dump(&run.backup.id, false)?;
    let inner = places(&plan, &run.data)?;
    let skip = |path: &Path| path != dump && (own(path) || inner.contains(path));
    let mut roots = run.of_orbis()?;
    roots.push((DUMP.to_owned(), dump.clone()));
    let summary = serde_json::to_vec(&plan.summary)?;
    let orbis = run.read(&roots, &[(SUMMARY, &summary)], &skip, known.get(&None).copied(), false);
    let _ = fs::remove_file(&dump);
    // What describes the apps is read. From here on only their own data has to stand still.
    let mut waiting: Vec<&str> = plan.stages.iter().map(String::as_str).collect();
    pause.only(None, &waiting)?;
    let (orbis, orbis_roots) = (orbis?, roots);

    run.backup.step = "apps".to_owned();
    let (mut gone, mut parts) = (Vec::new(), Parts::default());
    let (mut now, mut away) = (BTreeSet::new(), None);
    for urn in &plan.stages {
        pause.only(Some(urn), &waiting)?;
        // It may have been started, stopped or recreated since this began.
        let containers = backup::apps(worker.docker)?.remove(urn).unwrap_or_default();
        let running = containers.into_iter().filter(|container| !container.stopped());
        run.backup.resume.extend(running.map(|container| container.id));
        store.save(run.backup)?;
        let roots = run.of_app(&plan, urn);
        let about = describe(&plan, urn)?;
        let stopped = backup::stop_all(worker.docker, &run.backup.resume);
        let read = match stopped {
            Ok(()) => {
                let before = known.get(&Some(urn.clone())).copied();
                run.read(&roots, &[(SUMMARY, &about)], &own, before, false).map(Ok)
            }
            // The others still get theirs.
            Err(error) => Ok(Err(format!("Not included: {urn}, because it did not stop: {error}"))),
        };
        run.backup.start_apps(worker.docker);
        store.save(run.backup)?;
        waiting.remove(0);
        pause.only(None, &waiting)?;
        if plan.is_installed(urn) {
            let folder = backup::folder(urn).unwrap_or_default();
            match backup::app_mounts(&run.data, &folder, &mounted, &mut run.backup.notes) {
                Ok(mounts) => now.extend(mounts),
                Err(error) => {
                    away.get_or_insert(error);
                    continue;
                }
            }
        }
        match read? {
            // A disk that went away in the meantime looks as if the app had deleted everything.
            Ok(_) if there.contains(urn) && !backup::has_data(&run.data, urn)? => gone.push(urn.as_str()),
            Ok(read) => {
                let part = run.keep(Some(urn), None, read, &roots)?;
                parts.kept.push(part);
            }
            Err(note) => run.backup.notes.push(note),
        }
    }
    pause.check()?;
    if let Some(error) = away {
        return Err(error);
    }
    if !gone.is_empty() {
        return Err(backup::lost(&gone, &run.data));
    }
    parts.missing = plan.stages.len() - parts.kept.len();
    run.keep(None, Some(parts), orbis, &orbis_roots)?;
    files::save(&mounts, &now)?;
    run.backup.size = run.repository.stored;
    Ok(())
}
