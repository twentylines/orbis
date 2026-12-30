//! Adds the present state of this server to its history: one snapshot for Orbis itself and one for every app.
//!
//! Everything is read once while the apps run. Then each app stops for a moment, and only what changed since is read
//! again, so a large app is not away for longer than a small one.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::moment;
use super::repository::{self, DAMAGED, Id, Repository, Snapshot};
use super::schedule::{Age, outdated};
use super::tree::{self, Before, Restorer, Root, Saver};
use crate::auth::random;
use crate::backup::{self, Backup, DUMP, Database, MEDIA, PARTS, Plan, SUMMARY, Store, Summary, Volume, Worker};
use crate::http::{invalid, refuse};
use crate::json::Json;
use crate::package::{hex, require_spaces};
use crate::pause::{self, Pause};
use crate::{disk, files};

const ORBIS: &str = "orbis";
/// Letters and digits that nobody mixes up.
const LETTERS: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
pub(super) const NEEDS_KEY: &str = "The history of this server needs its recovery key.";
/// The disks the apps had at the last run, so that one that went away is noticed.
pub(crate) const MOUNTS: &str = "backups/history-mounts.json";
const PLACE: &str = "backups/history-place.json";
/// What the history is called in a folder that somebody chose.
const FOLDER: &str = "orbis-history";
/// How long the stages of the last run took.
const PACE: &str = "backups/history-pace.json";
const MOST_NOTES: usize = 100;
/// Every list of moments carries these along.
const MOST_KEPT_NOTES: usize = 30;
/// Which key somebody said they had written down.
const SAVED: &str = "history-key-saved";
const PARTS_TO_READ: i64 = 30;
/// Every file of this part could be read, and every other part is there.
const COMPLETE: &str = "complete";
/// This app had no data at that time.
const EMPTY: &str = "empty";

#[derive(Deserialize, Serialize)]
struct Chosen {
    folder: PathBuf,
    /// Another disk can turn up in the same folder.
    history: String,
}

impl Chosen {
    fn save(root: &Path, folder: PathBuf) -> io::Result<()> {
        let history = name_of(&folder.join(FOLDER))?;
        files::directory(&root.join("backups"), 0o700)?;
        files::save(&root.join(PLACE), &Self { folder, history })
    }
}

/// The settings of a history are written once and sealed with its own key, so no two are alike.
fn name_of(at: &Path) -> io::Result<String> {
    Ok(hex(Sha256::digest(repository::read_small(&at.join("config"))?)))
}

fn choice(root: &Path) -> io::Result<Option<Chosen>> {
    files::known(&root.join(PLACE), 8192)
}

/// The folder on another disk that was chosen for the history, if there is one.
pub fn chosen(root: &Path) -> io::Result<Option<PathBuf>> {
    Ok(choice(root)?.map(|chosen| chosen.folder))
}

pub fn place(root: &Path) -> io::Result<PathBuf> {
    Ok(chosen(root)?.map_or_else(|| root.join("backups/history"), |folder| folder.join(FOLDER)))
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Condition {
    Ready,
    /// The disk is not connected.
    Away,
    /// Another history is there now.
    Wrong,
    /// The next run would stop before it adds anything.
    Full,
}

pub fn condition(root: &Path) -> io::Result<Condition> {
    let at = place(root)?;
    if let Some(chosen) = choice(root)? {
        if !Repository::exists(&at) {
            return Ok(Condition::Away);
        }
        if name_of(&at)? != chosen.history {
            return Ok(Condition::Wrong);
        }
    }
    Ok(match require_spaces(&[(&at, repository::ROOM)]) {
        Err(error) if error.kind() == io::ErrorKind::StorageFull => Condition::Full,
        room => room.map(|()| Condition::Ready)?,
    })
}

/// The history that is there. One in a chosen folder always exists, so without it the disk is away.
pub(super) fn find(root: &Path) -> io::Result<Option<PathBuf>> {
    let at = place(root)?;
    let there = Repository::exists(&at);
    let Some(Chosen { folder, history }) = choice(root)? else {
        return Ok(there.then_some(at));
    };
    let folder = folder.display();
    if !there {
        return Err(refuse(format!(
            "The history is not in {folder}. Connect the disk it is on, or choose another place."
        )));
    }
    if name_of(&at)? != history {
        return Err(refuse(format!(
            "The disk in {folder} holds another history. Connect the right disk, or choose this place again to use this one."
        )));
    }
    Ok(Some(at))
}

pub fn hold_place(state: &Path) -> io::Result<fs::File> {
    let lock = files::lock_file(&state.join("history-place.lock"))?;
    if !files::wait_lock(&lock, Duration::from_secs(2))? {
        return Err(refuse("The backup location is in use. Try again in a moment."));
    }
    Ok(lock)
}

/// From now on the history is kept in this folder, or next to Orbis again. The one from before stays where it is.
pub fn settle_in(
    root: &Path,
    state: &Path,
    roots: &[PathBuf],
    folder: Option<&Path>,
    data: Option<&Path>,
    accept_same_disk: bool,
) -> io::Result<()> {
    let _held = hold_place(state)?;
    let file = root.join(PLACE);
    let Some(folder) = folder else {
        return match fs::remove_file(&file) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => files::sync_name(&file),
        };
    };
    if !folder.is_absolute() || folder.components().any(|part| part == std::path::Component::ParentDir) {
        return Err(refuse("Choose an absolute folder path without '..'."));
    }
    let mut parent = folder;
    while !parent.try_exists()? {
        parent = parent.parent().ok_or_else(|| refuse("The disk is missing."))?;
    }
    let rest = folder.strip_prefix(parent).unwrap();
    let parent = parent.canonicalize()?;
    let open = |path: &Path| {
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(path)
    };
    let mut held = open(&parent)?;
    let mounts = disk::mounts()?;
    let folder = if rest.as_os_str().is_empty() {
        parent.clone()
    } else {
        parent.join(rest)
    };
    let at = folder.join(FOLDER);
    disk::require_mounts(&mounts, &at)?;
    let same_disk = [Path::new("/"), root]
        .into_iter()
        .chain(data)
        .any(|own| disk::same_disk(&mounts, &at, own));
    if same_disk && !accept_same_disk && !Repository::exists(&at) {
        return Err(refuse(
            "This folder is on the same disk as the system or app data. If that disk fails, the history will be lost too. Confirm that you want to use this disk.",
        ));
    }
    if (!same_disk && !rest.as_os_str().is_empty() && !disk::on_disk(&mounts, &parent))
        || (choice(root)?.is_some_and(|old| old.folder == folder) && !Repository::exists(&folder.join(FOLDER)))
    {
        return Err(refuse("Connect the backup disk before creating this folder."));
    }
    // It would become a part of itself, or go away together with what it protects.
    let actual = files::real(&at);
    for own in roots {
        if files::within(&at, own)?
            || (actual != at && files::within(&actual, own)?)
            || disk::same_tree(&mounts, &actual, &files::real(own))
        {
            return Err(refuse("Choose a folder outside of Orbis and the data it backs up."));
        }
    }
    let pinned = |file: &fs::File| PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()));
    for part in rest {
        let next = pinned(&held).join(part);
        fs::DirBuilder::new().mode(0o700).create(&next)?;
        held = open(&next)?;
    }
    let at = pinned(&held).join(FOLDER);
    if at.is_symlink() {
        return Err(refuse("Choose a folder where orbis-history is not a link."));
    }
    if Repository::exists(&at) {
        // A server without a history can take one over. It asks for the key then.
        if let Some(secret) = secret(state)? {
            Repository::enter(&at, &secret).map_err(|error| match error.to_string() == repository::WRONG {
                true => refuse("This folder holds the history of another server. Choose another folder."),
                false => error,
            })?;
        }
    } else {
        if !at.try_exists()? {
            fs::DirBuilder::new().mode(0o700).create(&at)?;
        }
        Repository::initialize(&at, || secret_or_new(state))?;
    }
    if files::identity(&folder)? != files::identity(&pinned(&held))? {
        return Err(refuse("The backup disk changed during setup."));
    }
    Chosen::save(root, folder)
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

fn mark_saved(state: &Path, key: &str) -> io::Result<()> {
    files::replace(&state.join(SAVED), hex(Sha256::digest(key)).as_bytes(), 0o600)
}

/// Whether somebody wrote the present key down. There is nothing to write down before the first run.
pub fn is_saved(state: &Path) -> io::Result<Option<bool>> {
    let Some(key) = secret(state)? else { return Ok(None) };
    match files::read_trusted(&state.join(SAVED), 256) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Some(false)),
        saved => Ok(Some(saved? == hex(Sha256::digest(key)).as_bytes())),
    }
}

/// The last group shows that the key is really there to be read.
pub fn confirm(state: &Path, end: &str) -> io::Result<()> {
    let key = secret(state)?.ok_or_else(|| refuse("There is no history yet."))?;
    if key.rsplit('-').next() != Some(end.trim().to_uppercase().as_str()) {
        return Err(refuse(
            "This is not the end of the recovery key. Look at the last four characters again.",
        ));
    }
    mark_saved(state, &key)
}

/// Seven groups of four, which is more than anybody can guess.
fn secret_or_new(state: &Path) -> io::Result<String> {
    if let Some(key) = secret(state)? {
        return Ok(key);
    }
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
        (_, None) => {
            let at = place(root)?;
            files::directory(&root.join("backups"), 0o700)?;
            files::directory(&at, 0o700)?;
            let mut repository = Repository::initialize(&at, || secret_or_new(state))?;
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
    list(&Repository::enter(&at, &secret)?)
}

pub fn list(repository: &Repository) -> io::Result<Value> {
    Ok(describe_moments(&repository.snapshots()?.0))
}

pub(super) fn describe_moments(snapshots: &BTreeMap<String, Snapshot>) -> Value {
    let mut runs: BTreeMap<(i64, String), Vec<Value>> = BTreeMap::new();
    let mut starts: HashMap<&str, i64> = HashMap::new();
    for snapshot in snapshots.values() {
        let start = starts
            .entry(snapshot.tag("run:").unwrap_or_default())
            .or_insert(i64::MAX);
        *start = snapshot.seconds().min(*start);
    }
    let mut reasons: HashMap<&str, &str> = HashMap::new();
    let mut added: HashMap<&str, u64> = HashMap::new();
    // The part about Orbis comes last and names all others, so a run without it was cut short.
    let mut servers = HashMap::new();
    let mut sizes = HashMap::<&str, u64>::new();
    let mut whole: HashMap<&str, bool> = HashMap::new();
    for (name, snapshot) in snapshots {
        let run = snapshot.tag("run:").unwrap_or_default();
        reasons.insert(run, snapshot.tag("why:").unwrap_or_default());
        if let Some(bytes) = snapshot.number("added:") {
            *added.entry(run).or_default() += bytes;
        }
        if snapshot.tag("app:").is_none() {
            servers.insert(run, &snapshot.hostname);
            whole.insert(run, is_whole(snapshot, snapshots));
        }
        if let Some(size) = snapshot.number("bytes:") {
            let bytes = sizes.entry(run).or_default();
            *bytes = bytes.saturating_add(size);
        }
        runs.entry((starts[run], run.to_owned())).or_default().push(json!({
            "id": name,
            "app": snapshot.tag("app:"),
            "bytes": snapshot.number("bytes:"),
            "at": snapshot.seconds() * 1000,
            "complete": snapshot.is(COMPLETE),
            "empty": snapshot.is(EMPTY),
        }));
    }
    let moment = |((at, run), parts): ((i64, String), Vec<Value>)| {
        json!({
            "id": run,
            "at": at * 1000,
            "serverName": servers.get(run.as_str()),
            "bytes": sizes.get(run.as_str()),
            "why": reasons.get(run.as_str()),
            "whole": whole.get(run.as_str()).is_some_and(|whole| *whole),
            "added": added.get(run.as_str()),
            "parts": parts,
        })
    };
    runs.into_iter().rev().map(moment).collect()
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
    Repository::enter(&find(root)?.ok_or_else(|| refuse(repository::ABSENT))?, &key)?;
    files::replace(&key_file(state), key.as_bytes(), 0o600)?;
    // Whoever typed it has it.
    mark_saved(state, &key)
}

pub fn check_update(root: &Path, state: &Path) -> io::Result<()> {
    if find(root)?.is_none() {
        return Err(refuse(
            "Set up Memory Lane and make a first backup before updating Orbis.",
        ));
    }
    if condition(root)? == Condition::Full {
        return Err(refuse(
            "The Memory Lane disk is full. Free some space before updating Orbis.",
        ));
    }
    if is_locked(root, state)? {
        return Err(refuse(NEEDS_KEY));
    }
    Ok(())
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
    if let Some(folder) = chosen(root)? {
        Repository::initialize(&at, || secret_or_new(state))?;
        Chosen::save(root, folder)?;
    }
    Ok(())
}

/// Removes one moment for good. The next run frees its space.
pub fn forget(root: &Path, state: &Path, run: &str) -> io::Result<()> {
    let secret = secret(state)?.ok_or_else(|| refuse(NEEDS_KEY))?;
    let at = find(root)?.ok_or_else(|| refuse(repository::ABSENT))?;
    let mut repository = Repository::enter(&at, &secret)?;
    repository.maintain()?;
    let (snapshots, _) = repository.snapshots()?;
    remove(&repository, &snapshots, run)
}

pub fn tidying(state: &Path) -> Option<Value> {
    let file = fs::File::open(state.join("history-cleanup.json")).ok()?;
    matches!(file.try_lock_shared(), Err(fs::TryLockError::WouldBlock))
        .then(|| serde_json::from_reader(file).ok())
        .flatten()
}

/// Lets go of what became too old and frees its space. Then it reads a part of the history, so that everything was read
/// once after a month of daily runs. Returns the damaged parts.
pub fn tidy(root: &Path, state: &Path) -> io::Result<Vec<String>> {
    let preview = state.join("history-cleanup.json");
    let mut repository = open(root, state)?;
    files::save(&preview, &list(&repository)?)?;
    let held = fs::File::open(&preview)?;
    held.try_lock().map_err(io::Error::other)?;
    let result = clean(&mut repository);
    drop(repository);
    let _ = fs::remove_file(preview);
    result
}

fn clean(repository: &mut Repository) -> io::Result<Vec<String>> {
    repository.maintain()?;
    let known = list(repository)?;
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
    let ages = Vec::from_iter(ages);
    // First, because cleaning up trusts the packs it keeps.
    let damaged = repository.check(
        now.div_euclid(86_400).rem_euclid(PARTS_TO_READ) as usize,
        PARTS_TO_READ as usize,
    )?;
    if !damaged.is_empty() {
        repository.set_aside(&damaged)?;
    } else {
        let (snapshots, broken) = repository.snapshots()?;
        if !broken.is_empty() {
            return Err(invalid(DAMAGED));
        }
        for run in outdated(&ages, now) {
            remove(repository, &snapshots, run)?;
        }
    }
    repository.clean()?;
    Ok(damaged)
}

/// What a moment has of Orbis or of one app.
pub struct Part {
    tree: Id,
    snapshot: Snapshot,
}

impl Part {
    fn size(&self, repository: &Repository) -> io::Result<u64> {
        self.snapshot
            .number("bytes:")
            .map_or_else(|| tree::size(repository, &self.tree), Ok)
    }

    fn notes(&self) -> impl Iterator<Item = &str> {
        self.snapshot.tags.iter().filter_map(|tag| tag.strip_prefix("note:"))
    }
}

/// One moment, opened to take something out of it.
pub struct Moment {
    pub repository: Repository,
    whole: bool,
    orbis: Option<Part>,
    apps: BTreeMap<String, Part>,
}

impl Moment {
    pub fn open(root: &Path, state: &Path, run: &str) -> io::Result<Self> {
        let gone = || refuse("This moment is no longer in the history.");
        let at = find(root)?.ok_or_else(gone)?;
        let secret = secret(state)?.ok_or_else(|| refuse(NEEDS_KEY))?;
        Self::from_repository(Repository::open(&at, &secret)?, run, None)
    }

    pub fn from_repository(repository: Repository, run: &str, expected: Option<&str>) -> io::Result<Self> {
        let all = repository.snapshots()?.0;
        Self::select(repository, run, expected, &all)
    }

    pub(super) fn select(
        repository: Repository,
        run: &str,
        expected: Option<&str>,
        all: &BTreeMap<String, Snapshot>,
    ) -> io::Result<Self> {
        let gone = || refuse("This moment is no longer in the history.");
        let mut moment = Self {
            repository,
            whole: false,
            orbis: None,
            apps: BTreeMap::new(),
        };
        if let Some(expected) = expected {
            let parts = all.iter().filter(|(_, snapshot)| snapshot.tag("run:") == Some(run));
            if crate::history::recovery::seal(parts.map(|(id, _)| id.as_str())) != expected {
                return Err(refuse("The selected moment changed. Check it again."));
            }
        }
        for snapshot in all.values() {
            if snapshot.tag("run:") == Some(run) {
                let part = Part {
                    tree: repository::id(&snapshot.tree)?,
                    snapshot: snapshot.clone(),
                };
                match snapshot.tag("app:") {
                    Some(app) => drop(moment.apps.insert(app.to_owned(), part)),
                    None => {
                        moment.orbis = Some(part);
                        moment.whole = is_whole(snapshot, all);
                    }
                }
            }
        }
        (moment.orbis.is_some() || !moment.apps.is_empty())
            .then_some(moment)
            .ok_or_else(gone)
    }

    fn app(&self, urn: &str) -> io::Result<&Part> {
        let missing = || refuse(format!("This moment has nothing of {urn}. Choose another one."));
        self.apps.get(urn).ok_or_else(missing)
    }

    pub(super) fn trees(&self) -> impl Iterator<Item = (Option<&str>, &Id)> {
        self.orbis
            .iter()
            .map(|part| (None, &part.tree))
            .chain(self.apps.iter().map(|(urn, part)| (Some(urn.as_str()), &part.tree)))
    }

    pub fn tree(&self, app: Option<&str>) -> io::Result<&Id> {
        let missing = || refuse("This moment does not hold Orbis itself. Choose another one.");
        let part = app.map_or_else(|| self.orbis.as_ref().ok_or_else(missing), |urn| self.app(urn))?;
        Ok(&part.tree)
    }

    /// Every app it has something of, or only this one, with what can be told before it is put back.
    pub fn apps(&self, only: Option<&str>) -> io::Result<Vec<(&str, Value)>> {
        let apps = self.apps.iter().filter(|(urn, _)| only.is_none_or(|only| only == *urn));
        apps.map(|(urn, part)| {
            let about = json!({
                "app": urn,
                "at": part.snapshot.seconds() * 1000,
                "bytes": part.size(&self.repository)?,
                "complete": part.snapshot.is(COMPLETE),
                "empty": part.snapshot.is(EMPTY),
            });
            Ok((urn.as_str(), about))
        })
        .collect()
    }

    /// What this moment lacks. For one app only what is about it.
    pub fn notes(&self, app: Option<&str>) -> io::Result<Vec<&str>> {
        let mut notes = Vec::from_iter(self.orbis.iter().flat_map(Part::notes));
        if let Some(urn) = app {
            notes.retain(|note| names(note, urn));
            for note in self.app(urn)?.notes() {
                if !notes.contains(&note) {
                    notes.push(note);
                }
            }
        }
        Ok(notes)
    }

    pub fn require_complete(&self, urn: &str) -> io::Result<()> {
        let part = self.app(urn)?;
        if !part.snapshot.is(COMPLETE) {
            return Err(refuse(format!(
                "The copy of {urn} is incomplete. Download individual files or choose another moment. {}",
                part.notes().next().unwrap_or_default()
            )));
        }
        Ok(())
    }

    /// The Orbis that kept this app.
    pub fn version(&self, app: &str) -> io::Result<String> {
        Ok(self.about(app)?["orbis"].text().to_owned())
    }

    pub fn images(&self, urn: &str) -> io::Result<Vec<String>> {
        let about = self.about(urn)?;
        let mut images = Vec::from_iter(
            about["app"]["images"]
                .each()
                .filter_map(Value::as_str)
                .map(str::to_owned),
        );
        images.sort();
        Ok(images)
    }

    fn about(&self, urn: &str) -> io::Result<Value> {
        Ok(serde_json::from_slice(&self.text(&self.app(urn)?.tree, SUMMARY)?)?)
    }

    /// Whether it has data of this app.
    pub fn holds(&self, urn: &str) -> io::Result<bool> {
        let Some(node) = tree::find(&self.repository, &self.app(urn)?.tree, Path::new("data"))? else {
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
        let orbis = self.orbis.as_ref().filter(|_| self.whole).ok_or_else(|| {
            refuse("This moment does not hold the whole server. Put back single apps from it, or choose another one.")
        })?;
        let summary: Summary = serde_json::from_slice(&self.text(&orbis.tree, SUMMARY)?)?;
        // An app without its data must not come back empty.
        summary.apps.iter().try_for_each(|app| self.app(&app.urn).map(drop))?;
        Ok(summary)
    }

    /// How much Orbis and the apps need, or only this app.
    pub fn sizes(&self, app: Option<&str>) -> io::Result<(u64, u64)> {
        let size = |part: &Part| part.size(&self.repository);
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
        for (urn, Part { tree, .. }) in self
            .orbis
            .iter()
            .map(|part| (None, part))
            .chain(self.apps.iter().map(|(urn, part)| (Some(urn.as_str()), part)))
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
        self.require_complete(urn)?;
        let tree = &self.app(urn)?.tree;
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
        Ok(serde_json::from_value(self.about(urn)?["volumes"].clone())?)
    }
}

/// Whether a note is about this app and not about one whose name only begins or ends the same.
fn names(note: &str, urn: &str) -> bool {
    note.split_whitespace()
        .any(|word| word.trim_end_matches(['.', ',']) == urn)
}

/// Reads one app. `known` is what was read while it still ran. Only with that a new moment is added.
fn one_app(worker: &Worker, urn: &str, id: &str, known: Option<Before>) -> io::Result<Before> {
    let repository = open(&worker.root, &worker.state)?;
    let running = known.is_none();
    let before = match known {
        Some(before) => Some(before),
        None => latest(&repository)?.remove(&Some(urn.to_owned())),
    };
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
        counted: 0,
        // There is no record of this to show progress in.
        shown: None,
        pace: Pace::USUAL,
    };
    let (roots, about) = (run.of_app(&plan, urn), describe(&plan, urn)?);
    let texts: &[(&str, &[u8])] = &[(SUMMARY, &about)];
    let original = identities(&roots)?;
    let read = run.read(&roots, texts, &|_| false, before, running)?;
    if identities(&roots)? != original {
        return Err(refuse(format!("Storage changed while saving {urn}.")));
    }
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

/// Milliseconds for each stage of a run: reading while the apps run, the database, and stopping one app after the other.
/// After the first run hardly anything is new, so the bytes alone would say that it is nearly done when it has only begun.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct Pace(pub(super) [u64; 3]);

impl Pace {
    pub(super) const FIRST: Self = Self([88, 4, 8]);
    pub(super) const USUAL: Self = Self([35, 15, 50]);

    pub(super) fn of(root: &Path, first: bool) -> Self {
        let last = files::known(&root.join(PACE), 256).ok().flatten();
        if first {
            Self::FIRST
        } else {
            last.unwrap_or(Self::USUAL)
        }
    }

    /// No stage is so short that the number would stand still in it.
    pub(super) fn percent(self, stage: usize, part: f64) -> u8 {
        let whole = self.0.iter().sum::<u64>().max(1);
        let shares = self.0.map(|time| time.max(whole / 25).max(1) as f64);
        let before = shares[..stage].iter().sum::<f64>();
        let at = (before + shares[stage] * part.clamp(0.0, 1.0)) / shares.iter().sum::<f64>();
        1 + (at * 98.0) as u8
    }
}

struct Read {
    before: Before,
    unread: usize,
    bytes: u64,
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
    /// What the parts before the present one added to the repository.
    counted: u64,
    shown: Option<Instant>,
    pace: Pace,
}

type Roots = Vec<(String, PathBuf)>;

fn copied(pace: Pace, done: u64, total: Option<u64>) -> Option<u8> {
    total.map(|total| pace.percent(0, done as f64 / total.max(1) as f64))
}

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
        let (store, backup, shown, done, pace) = (self.store, &mut *self.backup, &mut self.shown, self.done, self.pace);
        let mut progress = |bytes: u64| {
            if running && shown.is_some_and(|shown| shown.elapsed() > Duration::from_secs(1)) {
                *shown = Some(Instant::now());
                backup.done = done + bytes;
                backup.total = backup.total.map(|total| total.max(backup.done));
                backup.percent = copied(pace, backup.done, backup.total);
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
            bytes: saver.bytes,
            notes: notes.collect(),
        };
        if running {
            self.done += read.bytes;
        }
        Ok(read)
    }

    /// The part of one app, or with `parts` that of Orbis, which names all others.
    fn keep(&mut self, app: Option<&str>, parts: Option<Parts>, read: Read, paths: &Roots) -> io::Result<String> {
        for note in &read.notes {
            if self.backup.notes.len() < MOST_NOTES && !self.backup.notes.contains(note) {
                self.backup.notes.push(note.clone());
            }
        }
        self.repository.flush()?;
        let mut tags = vec![
            app.map_or(ORBIS.to_owned(), |app| format!("app:{app}")),
            format!("run:{}", self.backup.id),
            format!("why:{}", self.backup.label.as_deref().unwrap_or("hand")),
            format!("bytes:{}", read.bytes),
            format!("added:{}", self.repository.stored - self.counted),
        ];
        self.counted = self.repository.stored;
        // The part about Orbis comes last and tells everything.
        let notes = if app.is_some() { &read.notes } else { &self.backup.notes };
        let lacks = |note: &&String| note.starts_with("Not included: ") || note.starts_with("Could not be read: ");
        let notes = Vec::from_iter(notes.iter().filter(lacks));
        tags.extend(notes.iter().take(MOST_KEPT_NOTES).map(|note| format!("note:{note}")));
        if let Some(more) = notes.len().checked_sub(MOST_KEPT_NOTES + 1) {
            tags.push(format!("note:And {} more.", more + 1));
        }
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
            hostname: if app.is_none() {
                let desktop = self.worker.root.join("state/desktop");
                let name = |id| -> Option<String> {
                    let text = files::read_trusted(&desktop.join(format!("{id}.json")), 1 << 20).ok()?;
                    let settings: Value = serde_json::from_slice(&text).ok()?;
                    Some(settings["serverName"].as_str()?.chars().take(40).collect())
                };
                name(self.backup.owner)
                    .or_else(|| name(1))
                    .filter(|name| !name.is_empty())
                    .or_else(|| fs::read_to_string("/etc/hostname").ok().map(|s| s.trim().to_owned()))
                    .unwrap_or_else(|| ORBIS.to_owned())
            } else {
                ORBIS.to_owned()
            },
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
        roots.retain(|(name, path)| name.starts_with("volume.") || files::real(path).is_dir());
        roots
    }

    fn of_orbis(&self) -> io::Result<Roots> {
        let root = &self.worker.root;
        let parts = PARTS.iter().chain(self.backup.media.then_some(&MEDIA));
        let mut roots: Roots = parts.map(|part| ((*part).to_owned(), root.join(part))).collect();
        roots.retain(|(name, path)| name == "state" || path.try_exists().unwrap_or(true));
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

/// How much a place holds without what is skipped in it. The place itself may be a link.
fn weigh(place: &Path, skip: &dyn Fn(&Path) -> bool, history: (u64, u64)) -> u64 {
    fn walk(path: &Path, info: io::Result<fs::Metadata>, skip: &dyn Fn(&Path) -> bool, history: (u64, u64)) -> u64 {
        match info {
            Ok(info) if !info.is_dir() => info.len(),
            Ok(info) if (info.dev(), info.ino()) != history => files::items(path)
                .map(|item| item.path())
                .filter(|path| !skip(path))
                .map(|path| walk(&path, fs::symlink_metadata(&path), skip, history))
                .sum(),
            _ => 0,
        }
    }
    walk(&files::real(place), fs::metadata(place), skip, history)
}

fn identities(roots: &Roots) -> io::Result<BTreeMap<PathBuf, (u64, u64)>> {
    roots
        .iter()
        .map(|(_, path)| {
            let info = fs::metadata(path).map_err(|error| crate::archive::read_error(path, error))?;
            Ok((path.clone(), (info.dev(), info.ino())))
        })
        .collect()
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
    save(worker, store, backup, None)
}

pub fn before(worker: &Worker, id: &str, running: &BTreeSet<String>) -> io::Result<()> {
    let mut backup = Backup {
        id: id.to_owned(),
        created: backup::now(),
        origin: backup::Origin::History,
        media: true,
        label: Some("before".to_owned()),
        ..Backup::default()
    };
    save(worker, &Store::new(&worker.root), &mut backup, Some(running))
}

fn save(worker: &Worker, store: &Store, backup: &mut Backup, stopped: Option<&BTreeSet<String>>) -> io::Result<()> {
    let repository = open(&worker.root, &worker.state)?;
    let data = backup::app_data(worker.docker, &worker.root)?;
    let mut known = latest(&repository)?;
    backup.step = "copy".to_owned();
    if stopped.is_none() {
        store.save(backup)?;
    }
    let mut run = Run {
        worker,
        store,
        backup,
        repository,
        data,
        done: 0,
        counted: 0,
        shown: stopped.is_none().then(Instant::now),
        pace: Pace::of(&worker.root, known.is_empty()),
    };
    let began = Instant::now();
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
    let mounts = worker.root.join(MOUNTS);
    let mut mounted: BTreeSet<PathBuf> = files::known(&mounts, 4 << 20)?.unwrap_or_default();
    let mut there = BTreeSet::new();
    let mut original = BTreeMap::new();
    let mut failures = BTreeMap::new();
    let pause = if stopped.is_none() {
        let plan = worker.plan(run.backup, &run.data, Some(&database))?.verified()?;
        let inner = places(&plan, &run.data)?;
        let skip = |path: &Path| own(path) || inner.contains(path);
        if run.backup.total.is_none() {
            let history = run.repository.identity;
            let apps = plan.stages.iter().flat_map(|urn| run.of_app(&plan, urn));
            let apps: u64 = apps.map(|(_, path)| weigh(&path, &own, history)).sum();
            let orbis = run.of_orbis()?.into_iter();
            run.backup.total = Some(apps + orbis.map(|(_, path)| weigh(&path, &skip, history)).sum::<u64>());
        }
        let read = run.read(&run.of_orbis()?, &[], &skip, known.get(&None).copied(), true)?;
        known.insert(None, read.before);
        for urn in &plan.stages {
            let key = Some(urn.clone());
            let read = (|| -> io::Result<Roots> {
                if backup::has_data(&run.data, urn)? {
                    there.insert(urn.clone());
                }
                if plan.is_installed(urn) {
                    let folder = backup::folder(urn).unwrap_or_default();
                    mounted.extend(backup::app_mounts(&run.data, &folder, &mounted, &mut Vec::new())?);
                }
                let roots = run.of_app(&plan, urn);
                original.extend(identities(&roots)?);
                Ok(roots)
            })();
            match read {
                Ok(roots) => {
                    run.backup.app = Some(urn.clone());
                    run.backup.done = run.done;
                    run.backup.percent = copied(run.pace, run.done, run.backup.total);
                    store.save(run.backup)?;
                    let read = run.read(&roots, &[], &own, known.get(&key).copied(), true)?;
                    known.insert(key, read.before);
                }
                Err(error) => {
                    failures.insert(urn.clone(), error.to_string());
                }
            }
        }
        Some(Pause::everything(worker.docker, &worker.root, &run.backup.id)?)
    } else {
        None
    };
    run.backup.step = "database".to_owned();
    run.backup.app = None;
    run.backup.done = run.done;
    run.backup.total = Some(run.done);
    run.backup.percent = Some(run.pace.percent(1, 0.0));
    let copying = began.elapsed();
    let mut missing_database = None;
    let mut plan = match worker.plan(run.backup, &run.data, Some(&database))?.verified() {
        Ok(plan) => plan,
        Err(error) if stopped.is_some() => {
            missing_database = Some(error);
            worker.plan(run.backup, &run.data, None)?
        }
        Err(error) => return Err(error),
    };
    if let Some(running) = stopped {
        for app in &mut plan.summary.apps {
            app.running = running.contains(&app.urn);
        }
    }
    failures.append(&mut plan.problems);
    run.backup.notes.clone_from(&plan.notes);
    if pause.is_some() {
        store.save(run.backup)?;
    }
    let inner = places(&plan, &run.data)?;
    let mut roots = run.of_orbis()?;
    let dump = match database.dump(&run.backup.id, false) {
        Ok(path) => {
            roots.push((DUMP.to_owned(), path.clone()));
            Some(path)
        }
        Err(error) if stopped.is_some() => {
            missing_database = Some(error);
            None
        }
        Err(error) => return Err(error),
    };
    let skip = |path: &Path| Some(path) != dump.as_deref() && (own(path) || inner.contains(path));
    let summary = serde_json::to_vec(&plan.summary)?;
    let orbis = run.read(&roots, &[(SUMMARY, &summary)], &skip, known.get(&None).copied(), false);
    if let Some(path) = dump {
        let _ = fs::remove_file(path);
    }
    // What describes the apps is read. From here on only their own data has to stand still.
    let mut waiting: Vec<&str> = plan.stages.iter().map(String::as_str).collect();
    if let Some(pause) = &pause {
        pause.only(None, &waiting)?;
    }
    let (mut orbis, orbis_roots) = (orbis?, roots);
    if let Some(error) = missing_database {
        orbis.unread += 1;
        orbis.notes.push(format!("Could not be read: {error}"));
    }

    run.backup.step = "apps".to_owned();
    let stopping = Instant::now();
    let mut parts = Parts::default();
    let mut now = BTreeSet::new();
    failures.retain(|urn, _| plan.stages.contains(urn));
    for (at, urn) in plan.stages.iter().enumerate() {
        if failures.contains_key(urn) {
            continue;
        }
        let roots = run.of_app(&plan, urn);
        let folder = backup::folder(urn).unwrap_or_default();
        let data = run.data.clone();
        let check = |notes: &mut Vec<String>| -> io::Result<_> {
            if (there.contains(urn) || plan.is_installed(urn)) && !backup::has_data(&data, urn)? {
                return Err(backup::lost(&[urn], &data));
            }
            for (path, current) in identities(&roots)? {
                if original.get(&path).is_some_and(|old| *old != current) {
                    return Err(refuse(format!(
                        "Storage changed at {} during the backup.",
                        path.display()
                    )));
                }
            }
            if plan.is_installed(urn) {
                backup::app_mounts(&data, &folder, &mounted, notes)
            } else {
                Ok(BTreeSet::new())
            }
        };
        if let Err(error) = check(&mut Vec::new()) {
            failures.insert(urn.clone(), error.to_string());
            continue;
        }
        let about = describe(&plan, urn)?;
        let mut running = Vec::new();
        if let Some(pause) = &pause {
            pause.only(Some(urn), &waiting)?;
            let containers = backup::apps(worker.docker)?.remove(urn).unwrap_or_default();
            running.extend(containers.into_iter().filter(|c| !c.stopped()).map(|c| c.id));
            run.backup.resume.extend(running.iter().cloned());
            run.backup.app = Some(urn.clone());
            run.backup.percent = Some(run.pace.percent(2, at as f64 / plan.stages.len() as f64));
            store.save(run.backup)?;
        }
        let stopped = backup::stop_all(worker.docker, &running);
        let before = known.get(&Some(urn.clone())).copied();
        let read = run.read(&roots, &[(SUMMARY, &about)], &own, before, false);
        if let Some(pause) = &pause {
            run.backup.start_apps(worker.docker);
            store.save(run.backup)?;
            waiting.retain(|one| *one != urn);
            pause.only(None, &waiting)?;
        }
        let mut read = read?;
        match check(&mut run.backup.notes) {
            Ok(mounts) => now.extend(mounts),
            Err(error) => {
                failures.insert(urn.clone(), error.to_string());
                continue;
            }
        }
        if let Err(error) = stopped {
            read.unread += 1;
            read.notes.insert(
                0,
                format!("Not included: {urn} did not stop. Only individual files can be recovered. {error}"),
            );
        }
        if read.unread > 0 {
            failures.insert(urn.clone(), read.notes[0].clone());
        }
        parts.kept.push(run.keep(Some(urn), None, read, &roots)?);
    }
    if let Some(pause) = pause {
        pause.check()?;
    }
    for (urn, reason) in &failures {
        let note = format!("Not included: {urn}. {reason}");
        if !run.backup.notes.contains(reason) {
            run.backup.notes.push(note);
        }
    }
    parts.missing = plan.stages.len() - parts.kept.len();
    let unread = orbis.unread;
    run.keep(None, Some(parts), orbis, &orbis_roots)?;
    run.backup.size = run.repository.stored;
    if let Some((urn, reason)) = failures.first_key_value() {
        return Err(refuse(format!("{reason} ({urn})")));
    }
    if unread > 0 {
        return Err(refuse(run.backup.notes.join(" ")));
    }
    if stopped.is_none() {
        files::save(&mounts, &now)?;
        let database = began.elapsed() - copying - stopping.elapsed();
        let times = [copying, database, stopping.elapsed()].map(|time| time.as_millis() as u64);
        let _ = files::save(&worker.root.join(PACE), &Pace(times));
    }
    Ok(())
}
