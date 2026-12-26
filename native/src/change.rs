//! The record of a change to this installation, and how to take it back.
//!
//! Before every step the installer writes down how to reverse it. If the step, the installer or the server fails, any
//! version of Orbis can reverse what is written here: it needs no knowledge of the version that wrote it. The kinds of
//! step below never change. Every one of them can run twice, or without its change having happened.
//!
//! The record on the disk always tells one whole truth: the old state with everything needed to go back to it, or the new
//! one. [`Record`] never holds what the disk does not have. Once the disk says that a change is complete or undone, nobody
//! says anything else, and nothing is deleted before that is certain.

use std::fs::{self, File};
use std::io;
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::docker::{Docker, found};
use crate::files;
use crate::hold;
use crate::http::refuse;
use crate::power::{self, CORE, called};
use crate::systemd::{Units, run};

pub const FILE: &str = "change.json";
/// The newest finished change, for anyone who wants to show how it went.
pub const LAST: &str = "last-change.json";
/// How the newest changes went, by their identifier, so nobody who waits for one reads the result of another.
const RESULTS: &str = "results";
const LOCK: &str = "change.lock";
pub const DAMAGED: &str = "damaged-change.json";
/// Before something that failed is tried again.
const PAUSE: Duration = Duration::from_millis(if cfg!(test) { 5 } else { 1000 });

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "undo", rename_all = "kebab-case")]
pub enum Undo {
    /// Gives `name` back to the original container. Anything else using the name is removed.
    Container {
        name: String,
        id: String,
    },
    /// Removes a container that did not exist before.
    RemoveContainer {
        name: String,
    },
    StopContainers {
        names: Vec<String>,
    },
    /// In this order. Each one may take a moment to be ready before the next.
    StartContainers {
        names: Vec<String>,
    },
    /// Puts back a copy of a file, directory or link. Without a copy, the path did not exist.
    Path {
        path: PathBuf,
        copy: Option<PathBuf>,
    },
    /// Moves back what was moved away. Whatever took its place is removed.
    Move {
        path: PathBuf,
        kept: PathBuf,
    },
    StartUnits {
        units: Vec<String>,
    },
    StopUnits {
        units: Vec<String>,
    },
    DisableUnits {
        units: Vec<String>,
    },
    EnableUnits {
        units: Vec<String>,
    },
    /// Shows the app data from the disk that is written down, instead of whatever is there now.
    ShowDisk {
        home: PathBuf,
    },
    /// Removes a folder in which no app can start, and never anything else.
    RemoveClosed {
        path: PathBuf,
    },
    /// For anything this list cannot express. The program must be inside the change's own directory.
    Run {
        arguments: Vec<String>,
    },
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    #[default]
    Changing,
    Undoing,
    Complete,
    Undone,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Change {
    pub contract: u32,
    pub id: String,
    pub from: Option<String>,
    pub to: String,
    pub state: State,
    /// The systemd unit doing the work.
    pub worker: Option<String>,
    /// Without news by this time, the change is taken back.
    pub until: u64,
    pub step: String,
    /// How much of a download is done.
    #[serde(default)]
    pub percent: Option<u8>,
    pub reason: Option<String>,
    pub undo: Vec<Undo>,
    #[serde(default)]
    pub notes: Vec<String>,
    /// Why the change could not be taken back completely yet. The steps concerned are still in `undo`.
    #[serde(default)]
    pub problems: Vec<String>,
    /// While any of these containers runs, nothing below these directories may be put back.
    #[serde(default)]
    pub writers: Vec<String>,
    #[serde(default)]
    pub written: Vec<PathBuf>,
    /// Something could not be put back at all, so whatever copies there are stay.
    #[serde(default)]
    pub lost: bool,
    /// Copies to delete once the change is settled.
    #[serde(default)]
    pub copies: Vec<PathBuf>,
    /// Containers to remove once the change is complete.
    #[serde(default)]
    pub retired: Vec<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl Change {
    pub fn new(id: &str, from: Option<String>, to: &str, mut extra: Value) -> Self {
        extra["started"] = now().into();
        Self {
            contract: crate::package::CONTRACT,
            id: id.to_owned(),
            from,
            to: to.to_owned(),
            until: now() + 300,
            step: "prepare".to_owned(),
            extra: serde_json::from_value(extra).unwrap_or_default(),
            ..Self::default()
        }
    }

    pub fn kind(&self) -> &'static str {
        if crate::restore::is_restore(self) {
            "restore"
        } else if crate::network::is_network(self) {
            "change of the network settings"
        } else if crate::relocate::is_move(self) {
            "move of the app data"
        } else {
            "update"
        }
    }

    pub fn over(&self) -> bool {
        matches!(self.state, State::Complete | State::Undone)
    }

    /// Everything is back, and only containers did not start yet. That alone is in nobody's way.
    pub fn only_starts(&self) -> bool {
        self.state == State::Undoing
            && self
                .undo
                .iter()
                .all(|step| matches!(step, Undo::StartContainers { .. }))
    }

    /// Where that is now which was at this path before the change, if there was something.
    pub fn former(&self, path: &Path) -> Option<PathBuf> {
        let covers = |step: &Undo| Some(path.strip_prefix(step.path()?).ok()?.to_owned());
        let Some((step, rest)) = self.undo.iter().find_map(|step| Some((step, covers(step)?))) else {
            return Some(path.to_owned());
        };
        let kept = match step {
            Undo::Path { copy, .. } => copy.as_ref()?,
            Undo::Move { kept, .. } => kept,
            _ => return None,
        };
        // It was not moved yet, or is back already.
        if matches!(step, Undo::Move { .. }) && matches!(exists(kept), Ok(false)) {
            return Some(path.to_owned());
        }
        Some(if rest.as_os_str().is_empty() {
            kept.clone()
        } else {
            kept.join(rest)
        })
    }

    /// Whether something that writes to this path must be stopped before it is put back.
    fn is_written(&self, step: &Undo) -> bool {
        !self.writers.is_empty()
            && step
                .path()
                .is_some_and(|path| self.written.iter().any(|place| path.starts_with(place)))
    }

    /// Whether an older step has to wait because a newer one failed.
    fn waits(&self, older: &Undo, failed: &Undo) -> bool {
        let overlaps = |one: &Path, other: &Path| one.starts_with(other) || other.starts_with(one);
        match (older.path(), failed.path()) {
            (Some(one), Some(other)) if overlaps(one, other) => return true,
            _ => {}
        }
        let same = older.container().is_some() && older.container() == failed.container();
        let runs_on_it = failed.path().is_none() || self.is_written(failed);
        same || matches!(older, Undo::StartContainers { .. }) && runs_on_it
    }
}

/// The change that is not settled yet, only to look at. Changing it takes a [`Turn`]. A record that cannot be read could
/// never be finished and would block Orbis forever, so it is put aside. The copies it names stay.
pub fn read(state: &Path) -> io::Result<Option<Change>> {
    match files::read_trusted(&state.join(FILE), 4 << 20) {
        Ok(text) => match serde_json::from_slice(&text) {
            Ok(change) => Ok(Some(change)),
            Err(error) => {
                let turn = Turn::take(state, Duration::from_secs(1))?;
                // Whoever holds it writes a new one.
                if turn.is_none() || fs::read(state.join(FILE)).ok().as_ref() != Some(&text) {
                    return Err(error.into());
                }
                eprintln!("The record of a change to Orbis is damaged: {error}");
                fs::rename(state.join(FILE), state.join(DAMAGED)).map(|()| None)
            }
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// How a change went, if it is settled.
pub fn result(state: &Path, id: &str) -> Option<Change> {
    files::load(&state.join(RESULTS).join(format!("{id}.json")), 4 << 20)
        .or_else(|| files::load(&state.join(LAST), 4 << 20))
        .filter(|change: &Change| change.id == id)
}

/// For what only came out after everything was settled.
pub fn add_note(state: &Path, id: &str, note: &str) -> io::Result<()> {
    let path = state.join(LAST);
    let mut last = files::known::<Change>(&path, 4 << 20)?.filter(|last| last.id == id);
    last.as_mut().map_or(Ok(()), |last| {
        last.notes.push(note.to_owned());
        files::save(&path, last)
    })
}

/// The right to write the record. One process has it at a time: whoever starts a change, then its worker, then its rescue.
pub struct Turn {
    directory: PathBuf,
    _lock: File,
}

impl Turn {
    /// Nothing if somebody else still has it after that time.
    pub fn take(state: &Path, limit: Duration) -> io::Result<Option<Self>> {
        let lock = files::lock_file(&state.join(LOCK))?;
        Ok(files::wait_lock(&lock, limit)?.then(|| Self {
            directory: state.to_owned(),
            _lock: lock,
        }))
    }

    /// Ends whoever has it. Only under admission, for the change that was just looked at.
    pub fn insist(state: &Path) -> io::Result<Self> {
        let lock = File::open(state.join(LOCK))?;
        if hold::end_holder(&lock) {
            return Ok(Self {
                directory: state.to_owned(),
                _lock: lock,
            });
        }
        Err(refuse(
            "A program that changes Orbis is stuck and could not be ended. Restart the server.",
        ))
    }

    /// The change that is not settled yet.
    pub fn record(self) -> io::Result<Option<Record>> {
        Ok(read(&self.directory)?.map(|change| Record { turn: self, change }))
    }

    /// Starts a change. Saved copies live in their own directory beside the record.
    pub fn begin(self, change: Change) -> io::Result<Record> {
        if self.directory.join(FILE).exists() {
            return Err(refuse("Another change to Orbis is not finished yet."));
        }
        let mut record = Record { turn: self, change };
        // First the record, so a power cut leaves no folder that nothing names.
        let begun = record.write(|_| ()).and_then(|()| fs::create_dir_all(record.copies()));
        if let Err(error) = begun {
            let _ = fs::remove_file(record.file());
            let _ = fs::remove_dir_all(record.copies());
            return Err(error);
        }
        Ok(record)
    }
}

/// An unsettled change, held by the only process that may go on with it.
pub struct Record {
    turn: Turn,
    pub change: Change,
}

pub fn now() -> u64 {
    files::clock().as_secs()
}

/// Everything written to the disk behind this path so far survives a power cut afterwards. A link and what it leads to can
/// be on two disks.
pub fn flush(path: &Path) -> io::Result<()> {
    files::point()?;
    let info = fs::symlink_metadata(path);
    if info.as_ref().is_ok_and(|info| info.is_symlink())
        && let Ok(target) = path.canonicalize()
    {
        flush(&target)?;
    }
    let is_directory = info.is_ok_and(|info| info.is_dir());
    let folder = if is_directory {
        path
    } else {
        path.parent().ok_or(io::ErrorKind::InvalidFilename)?
    };
    let opened = File::open(folder)?;
    if unsafe { libc::syncfs(opened.as_raw_fd()) } == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    Err(io::Error::new(
        error.kind(),
        format!("{} could not be written to its disk: {error}", path.display()),
    ))
}

pub fn copy(from: &Path, to: &Path) -> io::Result<()> {
    files::point()?;
    let words = [from, to].map(|path| path.to_string_lossy().into_owned());
    let arguments = ["-a", "--reflink=auto", "--", &words[0], &words[1]];
    run("cp", &arguments, Duration::from_secs(1800))
        .map_err(|error| refuse(format!("{} could not be copied: {error}", from.display())))?;
    flush(to)
}

pub fn remove(path: &Path) -> io::Result<()> {
    let result = match fs::symlink_metadata(path) {
        Ok(info) if info.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) => Err(error),
    };
    gone(result)
}

/// Something that is missing already does not have to be removed.
pub fn gone(result: io::Result<()>) -> io::Result<()> {
    result.or_else(|error| match error.kind() {
        io::ErrorKind::NotFound => Ok(()),
        _ => Err(error),
    })
}

/// `NotFound` if this can never be put back again. Behind a missing directory there may only be a disk that is not here.
fn missing(what: &Path, path: &Path) -> io::Error {
    let kind = if path.parent().is_some_and(Path::is_dir) {
        io::ErrorKind::NotFound
    } else {
        io::ErrorKind::NotConnected
    };
    io::Error::new(kind, format!("{} is missing", what.display()))
}

/// Only a certain answer counts: what cannot be read is not taken for gone, or real data would be deleted for it.
fn exists(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        result => result.map(|_| true),
    }
}

/// Removes everything except the directories that come back. Running containers hold on to those, so they must stay.
fn empty(path: &Path, saved: &Path) -> io::Result<()> {
    let is_directory = |path: &Path| fs::symlink_metadata(path).is_ok_and(|info| info.is_dir());
    for item in fs::read_dir(path)? {
        let item = item?;
        let (now, before) = (item.path(), saved.join(item.file_name()));
        if is_directory(&now) && is_directory(&before) {
            empty(&now, &before)?;
        } else {
            remove(&now)?;
        }
    }
    Ok(())
}

/// The copy stays until the change is settled, so this can start over after a power cut.
fn put_back(path: &Path, saved: Option<&Path>) -> io::Result<()> {
    files::clear_leftovers(path);
    let Some(saved) = saved else {
        return remove(path);
    };
    let folder = path.parent().ok_or(io::ErrorKind::InvalidFilename)?;
    let info = fs::symlink_metadata(saved).map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => missing(saved, path),
        _ => error,
    })?;
    fs::create_dir_all(folder)?;
    if info.is_dir() {
        if fs::symlink_metadata(path).is_ok_and(|now| !now.is_dir()) {
            remove(path)?;
        }
        fs::create_dir_all(path)?;
        empty(path, saved)?;
        return copy(&saved.join("."), path);
    }
    let name = path.file_name().ok_or(io::ErrorKind::InvalidFilename)?;
    let new = folder.join(format!(".{}.orbis-new", name.to_string_lossy()));
    remove(&new)?;
    copy(saved, &new)?;
    if fs::symlink_metadata(path).is_ok_and(|now| now.is_dir()) {
        remove(path)?;
    }
    files::rename(&new, path)?;
    files::certain(path)
}

/// Frees a name of Orbis, unless somebody else's container has it by now.
fn vacate(docker: &Docker, name: &str) -> io::Result<()> {
    let Some(there) = found(docker.inspect(name))? else {
        return Ok(());
    };
    if there["Config"]["Labels"]["com.docker.compose.service"] != name {
        return Err(refuse(format!("another container is called {name}")));
    }
    gone(docker.force_remove(there["Id"].as_str().unwrap_or(name)))
}

impl Undo {
    fn apply(&self, docker: &Docker, units: &dyn Units, state: &Path, directory: &Path) -> io::Result<()> {
        match self {
            Self::Container { name, id } => {
                let original = docker.inspect(id)?;
                if original["Name"].as_str().map(|text| text.trim_start_matches('/')) == Some(name) {
                    return Ok(());
                }
                vacate(docker, name)?;
                docker.rename(id, name)
            }
            Self::RemoveContainer { name } => vacate(docker, name),
            Self::StopContainers { names } => names.iter().try_for_each(|name| docker.halt(name, 20)),
            // The record itself does this, because it keeps what did not start.
            Self::StartContainers { .. } => Ok(()),
            Self::Path { path, copy } => put_back(path, copy.as_deref()),
            Self::Move { path, kept } => {
                if !exists(kept)? {
                    // It was never moved, or is already back.
                    return if exists(path)? {
                        Ok(())
                    } else {
                        Err(missing(kept, path))
                    };
                }
                remove(path)?;
                files::rename(kept, path)?;
                files::certain(path)?;
                files::certain(kept)
            }
            Self::StartUnits { units: names } => {
                units.manage("daemon-reload", &[])?;
                units.manage("restart", names)
            }
            Self::StopUnits { units: names } => {
                let stopped = units.stop(names).or_else(|error| {
                    // systemd also complains about units it never loaded.
                    let active = units.active("orbis-*")?;
                    if names.iter().any(|name| active.contains(name)) {
                        Err(error)
                    } else {
                        Ok(())
                    }
                });
                let _ = units.manage("reset-failed", names);
                stopped
            }
            Self::EnableUnits { units: names } => units.enable(names),
            Self::ShowDisk { home } => match crate::disk::attach(units, state) {
                // It can be gone by now, and then nothing is shown and nothing can be written.
                Err(error) if crate::disk::is_mounted(home)? => Err(error),
                _ => Ok(()),
            },
            Self::RemoveClosed { path } => crate::disk::remove_closed(path),
            Self::DisableUnits { units: names } => units.manage("disable", names),
            Self::Run { arguments } => {
                let program = arguments.first().ok_or(io::ErrorKind::InvalidInput)?;
                if !Path::new(program).starts_with(directory) || program.contains("..") {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                let rest: Vec<&str> = arguments[1..].iter().map(String::as_str).collect();
                run(program, &rest, Duration::from_secs(1800)).map(drop)
            }
        }
    }
}

impl Undo {
    fn path(&self) -> Option<&Path> {
        match self {
            Self::Path { path, .. } | Self::Move { path, .. } => Some(path),
            Self::ShowDisk { home } => Some(home),
            _ => None,
        }
    }

    fn container(&self) -> Option<&str> {
        match self {
            Self::Container { name, .. } | Self::RemoveContainer { name } => Some(name),
            _ => None,
        }
    }

    /// Orbis must not run as if everything was right while one of these failed, so they are tried again.
    fn essential(&self) -> bool {
        self.path().is_some() || self.container().is_some() || matches!(self, Self::StopContainers { .. })
    }

    fn words(&self) -> String {
        match self {
            Self::Container { name, .. } => format!("The old container {name} could not be put back"),
            Self::RemoveContainer { name } => format!("The new container {name} could not be removed"),
            Self::StopContainers { names } => format!("{} could not be stopped", names.join(", ")),
            Self::StartContainers { names } => format!("{} did not start", names.join(", ")),
            Self::Path { path, .. } | Self::Move { path, .. } | Self::ShowDisk { home: path } => {
                format!("{} could not be put back", path.display())
            }
            Self::StartUnits { units }
            | Self::StopUnits { units }
            | Self::DisableUnits { units }
            | Self::EnableUnits { units } => format!("systemd could not change {}", units.join(", ")),
            Self::RemoveClosed { path } => format!("{} could not be removed", path.display()),
            Self::Run { arguments } => format!("{} failed", arguments.join(" ")),
        }
    }
}

impl Record {
    /// This change, unless it is settled or somebody else has it for all of that time.
    pub fn of(state: &Path, id: &str, limit: Duration) -> io::Result<Option<Self>> {
        let record = Turn::take(state, limit)?.map(Turn::record).transpose()?.flatten();
        Ok(record.filter(|record| record.change.id == id))
    }

    /// Continues a change that somebody else started, once they let go of it.
    /// Not if it was stopped before its worker came this far.
    pub fn claim(state: &Path, id: &str) -> io::Result<Self> {
        Self::of(state, id, Duration::from_secs(60))?
            .filter(|record| record.change.state == State::Changing)
            .ok_or_else(|| refuse("This change to Orbis is no longer wanted."))
    }

    /// Prepares the work while everything still runs, and does it while no other command can change Orbis. Whatever goes
    /// wrong is taken back, even a mistake in this program. The lock is returned for what is left to do.
    pub fn carry_out<T>(
        &mut self,
        docker: &Docker,
        units: &dyn Units,
        prepare: impl FnOnce(&mut Self) -> io::Result<T>,
        work: impl FnOnce(&mut Self, &T) -> io::Result<()>,
    ) -> io::Result<(T, Option<File>)> {
        let mistake = format!("The {} stopped because of a mistake in Orbis.", self.change.kind());
        let mut held = None;
        let all = std::panic::AssertUnwindSafe(|| {
            let plan = prepare(self)?;
            held = Some(hold::wait(self.directory(), || {})?);
            work(self, &plan).map(|()| plan)
        });
        let result = std::panic::catch_unwind(all).unwrap_or_else(|panic| {
            #[cfg(test)]
            let panic = crate::fake::uncut(panic);
            drop(panic);
            Err(refuse(mistake))
        });
        match result {
            Ok(plan) => Ok((plan, held)),
            // It is final already, and only finishing it has to be tried again.
            Err(error) if self.change.over() => Err(error),
            Err(error) => {
                self.undo(docker, units, &error.to_string())?;
                Err(error)
            }
        }
    }

    pub fn directory(&self) -> &Path {
        &self.turn.directory
    }

    pub fn copies(&self) -> PathBuf {
        self.directory().join("changes").join(&self.change.id)
    }

    fn file(&self) -> PathBuf {
        self.directory().join(FILE)
    }

    fn save(&mut self, next: &Change) -> io::Result<()> {
        let mut next = next.clone();
        if crate::restore::is_restore(&next) {
            let updated = crate::restore::updated_at(&self.change).max(crate::backup::now());
            next.extra.insert("restoreUpdatedAt".into(), updated.into());
        }
        files::swap(&self.file(), &serde_json::to_vec_pretty(&next)?, 0o600)?;
        self.change = next;
        files::certain(&self.file())
    }

    /// Changes the record on the disk, and only then in memory. After a failure both still agree.
    pub fn write(&mut self, edit: impl FnOnce(&mut Change)) -> io::Result<()> {
        let mut next = self.change.clone();
        edit(&mut next);
        self.save(&next)
    }

    /// What the record says survives a power cut from here on.
    pub fn certain(&self) -> io::Result<()> {
        files::certain(&self.file())
    }

    /// From here on no worker goes on with this change. Whoever takes it back has time to do so.
    pub fn stop(&mut self, reason: &str) -> io::Result<()> {
        self.write(|change| {
            change.until = now() + 900;
            if change.state == State::Changing {
                change.state = State::Undoing;
                change.reason.get_or_insert_with(|| reason.to_owned());
            }
        })
    }

    /// Announces the next step and how long it may take without news.
    pub fn step(&mut self, step: &str, limit: Duration) -> io::Result<()> {
        self.write(|change| {
            step.clone_into(&mut change.step);
            change.percent = None;
            change.until = now() + limit.as_secs();
        })
    }

    /// Must be called before the change it reverses.
    pub fn can_undo(&mut self, undo: Undo) -> io::Result<()> {
        self.write(|change| change.undo.push(undo))
    }

    /// Saves a copy of a path that is about to change.
    pub fn keep(&mut self, path: &Path) -> io::Result<()> {
        let saved = self.copies().join(format!("{:02}", self.change.undo.len()));
        self.keep_at(path, &saved)
    }

    /// Large data stays on its own disk, where a copy can be instant.
    pub fn keep_at(&mut self, path: &Path, saved: &Path) -> io::Result<()> {
        let saved = exists(path)?.then(|| saved.to_owned());
        if let Some(saved) = &saved {
            if !saved.starts_with(self.copies()) {
                self.write(|change| change.copies.push(saved.clone()))?;
            }
            remove(saved)?;
            copy(path, saved)?;
        }
        self.can_undo(Undo::Path {
            path: path.to_owned(),
            copy: saved,
        })
    }

    /// Moves something out of the way for large data that would take too long to copy. Both must be on one disk.
    pub fn move_away(&mut self, path: &Path, kept: &Path) -> io::Result<()> {
        if !exists(path)? {
            return self.can_undo(Undo::Path {
                path: path.to_owned(),
                copy: None,
            });
        }
        fs::create_dir_all(kept.parent().ok_or(io::ErrorKind::InvalidFilename)?)?;
        remove(kept)?;
        self.can_undo(Undo::Move {
            path: path.to_owned(),
            kept: kept.to_owned(),
        })?;
        files::rename(path, kept)?;
        files::certain(kept)?;
        files::certain(path)
    }

    /// Makes the change final once everything on the disks behind `places` is certain to survive a power cut.
    pub fn complete(&mut self, places: &[&Path]) -> io::Result<()> {
        self.complete_and(places, |_| ())
    }

    /// The same, together with what is only true from that moment on.
    pub fn complete_and(&mut self, places: &[&Path], edit: impl FnOnce(&mut Change)) -> io::Result<()> {
        places.iter().try_for_each(|place| flush(place))?;
        self.write(|change| {
            edit(change);
            change.state = State::Complete;
            change.undo.clear();
            change.until = now() + 900;
        })
    }

    /// Files a finished change away and deletes its own copies. It can be repeated until all of it worked.
    pub fn settle(&mut self) -> io::Result<()> {
        self.certain()?;
        if !self.change.lost {
            for copy in &self.change.copies {
                let _ = remove(copy);
                files::clear_leftovers(copy);
            }
            let _ = fs::remove_dir_all(self.copies());
            let _ = fs::remove_dir(self.directory().join("changes"));
        }
        self.write(|change| {
            change.until = now();
            if !change.lost {
                change.copies.clear();
            }
        })?;
        let last = self.directory().join(LAST);
        files::rename(&self.file(), &last)?;
        if self.change.state == State::Complete {
            self.awake();
        }
        // Whoever waits for the result may go on with something that is refused during a change.
        let _ = self.publish();
        // If a power cut brings the record back, it is filed away once more.
        let _ = files::certain(&last);
        Ok(())
    }

    /// Whoever takes the rest back leaves this container gone. Returns the ones that were kept to come back under its name.
    pub fn give_up(&mut self, name: &str) -> io::Result<Vec<String>> {
        let kept = self.change.undo.iter().filter_map(|step| match step {
            Undo::Container { name: one, id } if one == name => Some(id.clone()),
            _ => None,
        });
        let kept = Vec::from_iter(kept);
        let other = |one: &String| one != name && !kept.contains(one);
        self.write(|change| {
            change.undo.retain_mut(|step| match step {
                Undo::Container { name: one, .. } | Undo::RemoveContainer { name: one } => one != name,
                Undo::StartContainers { names } | Undo::StopContainers { names } => {
                    names.retain(other);
                    !names.is_empty()
                }
                _ => true,
            });
        })?;
        Ok(kept)
    }

    /// Lets go of a change that is taken back except for containers that do not start.
    pub fn leave_starts(&mut self) -> io::Result<()> {
        self.write(|change| {
            change.notes.append(&mut change.problems);
            change.undo.clear();
            change.state = State::Undone;
        })?;
        self.settle()
    }

    /// What was changed or put back runs now, even if Orbis was suspended or shut down before.
    fn awake(&self) {
        let _ = fs::remove_file(self.directory().join("resume.json"));
        let _ = fs::remove_file(crate::power::ASLEEP);
    }

    /// Leaves the result for whoever waits for this change, and only the newest few.
    fn publish(&self) -> io::Result<()> {
        if let Some(notice) = crate::restore::outcome(&self.change) {
            let _ = files::save(&self.directory().join("last-restore.json"), &notice);
        }
        let results = self.directory().join(RESULTS);
        fs::create_dir_all(&results)?;
        files::save(&results.join(format!("{}.json", self.change.id)), &self.change)?;
        let mut all: Vec<_> = fs::read_dir(&results)?
            .flatten()
            .filter_map(|item| Some((item.metadata().ok()?.modified().ok()?, item.path())))
            .collect();
        all.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
        all.iter().skip(8).try_for_each(|(_, path)| fs::remove_file(path))
    }

    fn reverse(&self, now: &Change, step: &Undo, docker: &Docker, units: &dyn Units) -> io::Result<()> {
        if now.is_written(step) {
            // Docker starts them again by itself when the server restarts in between.
            for name in &now.writers {
                docker.halt(name, 60).map_err(|error| {
                    // Only the data itself can be lost for good, not what writes to it.
                    refuse(format!("{} could not be stopped: {error}", called(name)))
                })?;
            }
        }
        step.apply(docker, units, self.directory(), &self.copies())
    }

    /// Starts what ran before and returns what did not start, to be tried again. Host takes care of apps from then on.
    fn start_again(&mut self, docker: &Docker, names: &[String], now: &mut Change) -> (Vec<String>, Vec<String>) {
        let (mut left, mut problems) = (Vec::new(), Vec::new());
        for name in names {
            let app = power::is_container(name);
            let start = || {
                if app {
                    return docker.start(name);
                }
                docker.revive(name)?;
                docker.wait_healthy(name, Duration::from_secs(120))
            };
            let Err(error) = start().or_else(|_| {
                std::thread::sleep(PAUSE);
                start()
            }) else {
                continue;
            };
            let problem = format!("{} did not start: {error}", if app { "An app" } else { called(name) });
            if error.kind() == io::ErrorKind::NotFound {
                now.notes.push(problem);
            } else if app && power::add_waiting_apps(self.directory(), std::slice::from_ref(name)).is_ok() {
                now.notes.push(format!("{problem}. Orbis keeps trying to start it"));
            } else {
                problems.push(problem);
                left.push(name.clone());
            }
        }
        (left, problems)
    }

    /// Reverses the change, newest step first. What fails stays in the record for the next attempt, and Orbis does not
    /// start on data that is not back yet. Everything that does not depend on it still happens.
    pub fn undo(&mut self, docker: &Docker, units: &dyn Units, reason: &str) -> io::Result<()> {
        // The apps may have written to the new folder already, so there is only the way forward.
        if crate::relocate::is_ahead(&self.turn.directory, &self.change)? {
            return crate::relocate::conclude(docker, units, self);
        }
        // A full disk must not keep anything from coming back, so this can be ahead of the record. Every step before the
        // containers start can run again.
        let mut now = self.change.clone();
        now.state = State::Undoing;
        now.until = self::now() + 900;
        now.reason.get_or_insert_with(|| reason.to_owned());
        let mut unsaved = self.save(&now).err();
        // Its old folder was only ever read, so there apps can start whatever the record says.
        let moving = crate::relocate::is_move(&now);
        let mut problems = Vec::new();
        let mut failed: Vec<Undo> = Vec::new();
        for at in (0..now.undo.len()).rev() {
            let step = now.undo[at].clone();
            if failed.iter().any(|one| now.waits(&step, one)) {
                continue;
            }
            now.until = self::now() + 900;
            if let Undo::StartContainers { names } = &step {
                // They write to the data, so from here on the record must not ask for it to be put back.
                unsaved = self.save(&now).err();
                if unsaved.is_some() && !moving {
                    continue;
                }
                let (left, reasons) = self.start_again(docker, names, &mut now);
                if names.iter().any(|name| name == CORE) && !left.iter().any(|name| name == CORE) {
                    self.awake();
                }
                problems.extend(reasons);
                now.writers.clear();
                if left.is_empty() {
                    now.undo.remove(at);
                } else {
                    now.undo[at] = Undo::StartContainers { names: left };
                }
                unsaved = self.save(&now).err();
                continue;
            }
            let result = self.reverse(&now, &step, docker, units).or_else(|_| {
                std::thread::sleep(PAUSE);
                self.reverse(&now, &step, docker, units)
            });
            // Services run on what is there, and once more when their files are back.
            let units_again = matches!(step, Undo::StartUnits { .. } | Undo::EnableUnits { .. })
                && failed.iter().any(|one| one.path().is_some());
            match result {
                Err(error) if step.essential() && error.kind() != io::ErrorKind::NotFound => {
                    problems.push(format!("{}: {error}", step.words()));
                    failed.push(step);
                    continue;
                }
                _ if units_again => continue,
                Err(error) => {
                    now.lost |= step.path().is_some();
                    now.notes.push(format!("{}: {error}", step.words()));
                }
                Ok(()) => {}
            }
            now.undo.remove(at);
            unsaved = self.save(&now).err();
        }
        if unsaved.is_some() {
            unsaved = self.save(&now).err();
        }
        problems.extend(unsaved.map(|error| format!("The progress could not be saved: {error}")));
        if problems.is_empty() && now.undo.is_empty() {
            now.state = State::Undone;
            now.problems.clear();
            self.save(&now)?;
            return self.settle();
        }
        now.problems.clone_from(&problems);
        let _ = self.save(&now);
        Err(refuse(format!("Not everything is back yet. {}", problems.join(". "))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::{Fake, FakeUnits, Fault, Folder, faulty};
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::sync::atomic::Ordering;

    fn undo(record: &mut Record, docker: &Docker, reason: &str) -> io::Result<()> {
        record.undo(docker, &no_units(), reason)
    }

    fn no_units() -> FakeUnits {
        FakeUnits {
            fixed: true,
            ..Default::default()
        }
    }

    fn begin(state: &Path, change: Change) -> io::Result<Record> {
        Turn::take(state, Duration::from_secs(1))?.unwrap().begin(change)
    }

    #[test]
    fn restore_timestamps_survive_shorter_deadlines_restarts_and_a_clock_going_back() {
        let root = Folder::new("restore-time");
        let change = Change::new("restore", None, "1", serde_json::json!({"kind": "restore"}));
        let started = crate::backup::now();
        let mut record = begin(&root, change).unwrap();
        let changed = || crate::restore::status(&root)["changed"].as_u64().unwrap();
        assert!((started..=crate::backup::now()).contains(&changed()));
        record.step("open", Duration::from_secs(3600)).unwrap();
        let reading = changed();
        record.step("stop", Duration::from_secs(10)).unwrap();
        assert!(changed() >= reading);
        let future = changed() + 60_000;
        record.change.extra.insert("restoreUpdatedAt".into(), future.into());
        record.complete(&[]).unwrap();
        drop(record);
        assert_eq!(changed(), future);
        again(&root).settle().unwrap();
        assert_eq!(changed(), future);
    }

    fn again(state: &Path) -> Record {
        let turn = Turn::take(state, Duration::from_secs(1)).unwrap().unwrap();
        turn.record().unwrap().unwrap()
    }

    fn lab(name: &str) -> (Folder, Record) {
        let root = Folder::new(name);
        fs::create_dir_all(root.join("data/inner")).unwrap();
        fs::write(root.join("data/inner/file"), "old").unwrap();
        fs::set_permissions(root.join("data"), fs::Permissions::from_mode(0o750)).unwrap();
        fs::write(root.join("setting"), "old").unwrap();
        fs::set_permissions(root.join("setting"), fs::Permissions::from_mode(0o600)).unwrap();
        symlink("releases/1", root.join("current")).unwrap();
        let record = begin(
            &root,
            serde_json::from_str(
                r#"{"contract":1,"id":"a","from":"1.0.0","to":"2.0.0","state":"changing","worker":null,
                    "until":0,"step":"","reason":null,"undo":[],"later":{"kept":true}}"#,
            )
            .unwrap(),
        )
        .unwrap();
        (root, record)
    }

    fn change_everything(root: &Path, record: &mut Record) {
        for name in ["data", "setting", "current", "added"] {
            record.keep(&root.join(name)).unwrap();
        }
        fs::write(root.join("data/inner/file"), "new").unwrap();
        fs::write(root.join("data/extra"), "new").unwrap();
        fs::set_permissions(root.join("data"), fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(root.join("setting"), "new").unwrap();
        fs::remove_file(root.join("current")).unwrap();
        symlink("releases/2", root.join("current")).unwrap();
        fs::create_dir(root.join("added")).unwrap();
    }

    fn assert_old(root: &Path) {
        assert_eq!(fs::read_to_string(root.join("data/inner/file")).unwrap(), "old");
        assert!(!root.join("data/extra").exists());
        assert_eq!(fs::read_to_string(root.join("setting")).unwrap(), "old");
        assert_eq!(
            root.join("setting").metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            root.join("data").metadata().unwrap().permissions().mode() & 0o777,
            0o750
        );
        assert_eq!(fs::read_link(root.join("current")).unwrap(), Path::new("releases/1"));
        assert!(!root.join("added").exists());
    }

    #[test]
    fn what_cannot_be_looked_at_is_not_taken_for_gone() {
        let (root, mut record) = lab("unreadable");
        // Looking behind a file fails in a way that says nothing about what is there.
        let unknown = root.join("setting/inner");
        assert!(record.keep(&unknown).is_err());
        assert!(record.move_away(&unknown, &root.join("kept")).is_err());
        assert!(record.change.undo.is_empty());
        let moved = Undo::Move {
            path: root.join("data"),
            kept: unknown,
        };
        assert!(
            moved
                .apply(&Docker::at(root.join("none")), &no_units(), &root, &root)
                .is_err()
        );
        assert!(root.join("data/inner/file").exists());
    }

    #[test]
    fn everything_returns_even_if_one_step_fails() {
        let (root, mut record) = lab("undo");
        let nothing = Docker::at("/nonexistent");
        record
            .can_undo(Undo::StartUnits {
                units: vec!["x".into()],
            })
            .unwrap();
        let inner = std::os::unix::fs::MetadataExt::ino(&root.join("data/inner").metadata().unwrap());
        change_everything(&root, &mut record);
        fs::write(root.join(".setting.4194999.tmp"), "half").unwrap();
        record
            .can_undo(Undo::Run {
                arguments: vec!["/bin/true".into()],
            })
            .unwrap();
        drop(record);
        let mut later = again(&root);
        undo(&mut later, &nothing, "It did not start.").unwrap();
        assert_old(&root);
        assert!(!root.join(".setting.4194999.tmp").exists());
        let after = std::os::unix::fs::MetadataExt::ino(&root.join("data/inner").metadata().unwrap());
        assert_eq!(inner, after, "a mounted directory is still the same one");
        assert!(read(&root).unwrap().is_none());
        let settled: Change = serde_json::from_slice(&fs::read(root.join(LAST)).unwrap()).unwrap();
        assert_eq!(
            (settled.state, settled.notes.len()),
            (State::Undone, 2),
            "{:?}",
            settled.notes
        );
        assert_eq!(settled.reason.as_deref(), Some("It did not start."));
        assert_eq!(settled.extra["later"]["kept"], true, "fields from other versions stay");
    }

    #[test]
    fn what_was_moved_away_moves_back() {
        let (root, mut record) = lab("move");
        let kept = root.join("kept/data");
        record.move_away(&root.join("data"), &kept).unwrap();
        record.move_away(&root.join("new"), &root.join("kept/new")).unwrap();
        assert!(!root.join("data").exists() && kept.join("inner/file").exists());
        fs::create_dir(root.join("data")).unwrap();
        fs::write(root.join("new"), "new").unwrap();
        let step = record.change.undo[0].clone();
        let nothing = Docker::at("/nonexistent");
        drop(record);
        let mut later = again(&root);
        undo(&mut later, &nothing, "It did not start.").unwrap();
        step.apply(&nothing, &no_units(), &root, &root).unwrap();
        assert_old(&root);
        assert!(!root.join("new").exists() && later.change.notes.is_empty());
    }

    #[test]
    fn undoing_can_be_cut_short_anywhere() {
        for cut in 0..4 {
            let (root, mut record) = lab(&format!("cut{cut}"));
            change_everything(&root, &mut record);
            for step in record.change.undo.iter().rev().take(cut + 1) {
                step.apply(&Docker::at("/nonexistent"), &no_units(), &root, &root)
                    .unwrap();
            }
            drop(record);
            let mut later = again(&root);
            undo(&mut later, &Docker::at("/nonexistent"), "power").unwrap();
            assert_old(&root);
            assert!(later.change.notes.is_empty(), "{:?}", later.change.notes);
            assert!(!later.copies().exists());
        }
    }

    #[test]
    fn a_beginning_cut_short_leaves_nothing_without_a_name() {
        for at in 0.. {
            let root = Folder::new(&format!("begin{at}"));
            let change = Change::new("a", None, "2.0.0", serde_json::json!({}));
            let (_, begun) = faulty(Some((at, Fault::Cut)), || begin(&root, change).map(drop));
            assert!(root.join(FILE).exists() || !root.join("changes").exists(), "cut {at}");
            if begun.is_some() {
                assert!(at > 0);
                break;
            }
        }
    }

    /// The new version runs on the changed data, as after a failed health check.
    fn running_change(name: &str) -> (Folder, Record, Fake) {
        let (root, mut record) = lab(name);
        let fake = Fake::new(&root, &["runtipi", "runtipi-db"]);
        record.change.writers = vec!["runtipi".into(), "runtipi-db".into()];
        record.change.written = vec![root.join("data")];
        let names = ["runtipi-db", "runtipi"].map(str::to_owned).to_vec();
        record.can_undo(Undo::StartContainers { names }).unwrap();
        change_everything(&root, &mut record);
        (root, record, fake)
    }

    #[test]
    fn data_only_returns_while_nothing_writes_to_it() {
        let (root, mut record, fake) = running_change("writers");
        fake.broken.store(true, Ordering::SeqCst);
        let docker = fake.docker();
        let error = undo(&mut record, &docker, "It did not start.").unwrap_err().to_string();
        assert!(
            error.contains("could not be stopped") && error.contains("stuck"),
            "{error}"
        );
        assert_eq!(fs::read_to_string(root.join("data/inner/file")).unwrap(), "new");
        assert_eq!(
            fs::read_to_string(root.join("setting")).unwrap(),
            "old",
            "the rest returns"
        );
        assert!(!fake.calls.lock().unwrap().contains(&"start runtipi-db".to_owned()));
        let waiting = &read(&root).unwrap().unwrap();
        assert_eq!(
            (waiting.state, waiting.undo.len(), waiting.problems.len()),
            (State::Undoing, 2, 1)
        );
        drop(record);

        // The server restarted, and Docker started everything by itself again.
        fs::write(root.join("resume.json"), r#"{"suspended":true}"#).unwrap();
        fake.broken.store(false, Ordering::SeqCst);
        fake.running.lock().unwrap().push("runtipi".to_owned());
        fake.calls.lock().unwrap().clear();
        undo(&mut again(&root), &docker, "The server went down.").unwrap();
        assert_old(&root);
        assert_eq!(*fake.running.lock().unwrap(), ["runtipi-db", "runtipi"]);
        assert_eq!(fake.calls.lock().unwrap().last().unwrap(), "start runtipi");
        assert!(!root.join("resume.json").exists(), "it does not sleep any more");
        assert_eq!(result(&root, "a").unwrap().reason.as_deref(), Some("It did not start."));
        assert!(!root.join("changes").exists());
    }

    #[test]
    fn a_copy_that_does_not_fit_is_tried_again() {
        let (root, mut record, fake) = running_change("retry");
        let docker = fake.docker();
        let other = root.join("changes/other");
        fs::create_dir_all(&other).unwrap();
        let step = record.change.undo[1].clone();
        // A file is in the way of the directory.
        let blocked = root.join("data/extra/data");
        let copy = Some(record.copies().join("01"));
        record.change.undo[1] = Undo::Path { path: blocked, copy };
        let error = undo(&mut record, &docker, "It did not start.").unwrap_err().to_string();
        assert!(error.contains("data/extra/data could not be put back"), "{error}");
        assert!(!fake.running.lock().unwrap().contains(&"runtipi-db".to_owned()));
        record.change.undo[1] = step;
        undo(&mut record, &docker, "again").unwrap();
        assert_old(&root);
        assert!(other.exists(), "copies of another change are not touched");
    }

    #[test]
    fn a_change_has_one_owner() {
        let (root, record) = lab("owner");
        let change = record.change.clone();
        assert!(
            Turn::take(&root, Duration::ZERO).unwrap().is_none(),
            "somebody works on it"
        );
        drop(record);
        assert!(
            begin(
                &root,
                Change {
                    id: "b".into(),
                    ..change
                }
            )
            .is_err(),
            "nobody replaces it"
        );
        assert!(Record::claim(&root, "b").is_err());
        let mut worker = Record::claim(&root, "a").unwrap();
        worker.complete(&[&root]).unwrap();
        drop(worker);
        assert!(Record::claim(&root, "a").is_err(), "it is over");
        again(&root).settle().unwrap();
        assert_eq!(result(&root, "a").unwrap().state, State::Complete);
        assert!(result(&root, "b").is_none());
    }

    #[test]
    fn a_change_is_over_once_its_result_is_there() {
        let (root, record) = lab("over");
        let change = record.change.clone();
        drop(record);
        fs::remove_file(root.join(FILE)).unwrap();
        for number in 0..40 {
            let id = number.to_string();
            let change = Change {
                id: id.clone(),
                ..change.clone()
            };
            let mut record = begin(&root, change).unwrap();
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    while result(&root, &id).is_none() {}
                    assert!(read(&root).unwrap().is_none());
                });
                record.complete(&[]).unwrap();
                record.settle().unwrap();
            });
        }
    }

    #[test]
    fn a_change_is_complete_on_the_disk_or_not_at_all() {
        // Everything fails from one place on, for longer than anybody tries.
        for at in 0..4 {
            let (root, mut record) = lab(&format!("commit{at}"));
            change_everything(&root, &mut record);
            let steps = record.change.undo.len();
            let (_, result) = faulty(Some((at, Fault::Fail(500))), || record.complete(&[&root]));
            result.unwrap().unwrap_err();
            let there = read(&root).unwrap().unwrap();
            assert_eq!(there.state, record.change.state, "{at}");
            if there.state == State::Complete {
                // The name is there and only its sync failed, so it is never said to have been undone.
                assert_eq!(at, 3);
                record.settle().unwrap();
                assert_eq!(result_of(&root), State::Complete);
                assert!(root.join("added").exists());
                continue;
            }
            assert_eq!((there.undo.len(), record.change.undo.len()), (steps, steps));
            undo(&mut record, &Docker::at("/nonexistent"), "It could not be saved.").unwrap();
            assert_eq!(result_of(&root), State::Undone);
            assert_old(&root);
        }
    }

    fn result_of(root: &Path) -> State {
        result(root, "a").unwrap().state
    }

    #[test]
    fn a_damaged_record_does_not_block_orbis_forever() {
        let (root, record) = lab("damaged");
        fs::write(root.join(FILE), "{\"contract\":1,").unwrap();
        assert!(read(&root).is_err(), "its worker writes a new one");
        drop(record);
        assert!(read(&root).unwrap().is_none());
        assert!(root.join(DAMAGED).exists() && root.join("changes/a").exists());
    }
}
