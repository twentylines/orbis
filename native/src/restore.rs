//! Putting a backup in place of what is there. Like an update, it either works or everything returns.

use std::fs::{self, File};
use std::io;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::archive::{self, Entry, Kind};
use crate::backup::{
    self, Backup, Contents, DUMP, Database, FILE, FIRST_LIST, MEDIA, PARTS, SUMMARY, Store, Summary, TRIAL_FILE,
    Volume, Worker,
};
use crate::change::{self, Change, Record, State, Undo, gone, now};
use crate::docker::{self, Docker};
use crate::files::{self, setting};
use crate::guard::identifier;
use crate::history::browse::Spot;
use crate::history::keeper::{Moment, keep_app, read_app};
use crate::history::tree::Before;
use crate::http::refuse;
use crate::install::{dashboard_answers, own, ports, set};
use crate::json::Json;
use crate::launch::{self, last};
use crate::package::require_spaces;
use crate::pause::{self, Pause};
use crate::place::Place;
use crate::power::{CORE, DATABASE, Orbis, PROXY, add_waiting_apps, called};
use crate::seal::Key;
use crate::systemd::Units;

/// How this server is reached and which cluster it belongs to stays as it is.
const OWN: [&str; 5] = [
    "traefik",
    "state/cluster.json",
    "state/secure-access",
    "state/cluster-sync",
    "user-config/tipi-compose.yml",
];
const OWN_SETTINGS: [&str; 15] = [
    "appDataPath",
    "demoMode",
    "dnsIp",
    "domain",
    "forwardAuthUrl",
    "guestDashboard",
    "internalIp",
    "listenIp",
    "localDomain",
    "persistTraefikConfig",
    "port",
    "postgresPort",
    "sslPort",
    "experimental_insecureCookie",
    "trustedProxyIps",
];
/// The dashboard starts these apps once this file says that the restore is final.
const APPS: &str = "state/restored-apps.json";

/// While this empty file exists, the dashboard keeps everything off that belongs to accounts from before the restore.
const ACCOUNTS: &str = "state/accounts-replaced";
const SAFETY: &str = "history-safety.json";

fn forget_warning(state: &Path) {
    let warning = state.join(SAFETY);
    if fs::remove_file(&warning).is_ok() {
        let _ = files::sync_name(&warning);
    }
}

/// Lets the dashboard start the restored apps. Until this is certain, the restore is not over. `apps` is what the record
/// says about them, should the list itself be damaged.
fn release(root: &Path, apps: Option<&Value>) -> io::Result<()> {
    let path = root.join(APPS);
    let list: Option<Value> = match fs::read(&path) {
        // The dashboard removes the list once it is done with it, which it only is after this.
        Err(error) if error.kind() == io::ErrorKind::NotFound => return files::certain(&path),
        text => serde_json::from_slice(&text?).ok(),
    };
    let list = list.or_else(|| apps.map(|apps| json!({ "apps": apps })));
    let mut list = list.ok_or_else(|| refuse("The list of restored apps is damaged."))?;
    if list["ready"] == true {
        return files::certain(&path);
    }
    list["ready"] = true.into();
    files::save(&path, &list)
}

/// Removes a container of an old app. If Docker cannot do that now, at least its name is free for the new one.
fn retire(docker: &Docker, id: &str) -> io::Result<()> {
    files::retry(Duration::from_secs(1), 200, || gone(docker.force_remove(id)))
        .or_else(|error| {
            gone(docker.rename(id, &format!("orbis-old-{}", id.get(..12).unwrap_or(id)))).map_err(|_| error)
        })
        .map_err(|error| refuse(format!("A container of the old apps could not be removed: {error}")))
}

/// What is left to do once the restored data runs. It can be repeated until all of it worked.
pub fn finish(docker: &Docker, record: &mut Record) -> io::Result<()> {
    for id in &record.change.retired {
        retire(docker, id)?;
    }
    let extra = &record.change.extra;
    if extra.contains_key("app") {
        // One that does not start now is tried again and again.
        let left = backup::start_all(docker, &Vec::<String>::deserialize(&extra["start"]).unwrap_or_default());
        if !left.is_empty() {
            add_waiting_apps(record.directory(), &Vec::from_iter(left.into_keys()))?;
        }
        return record.settle();
    }
    forget_warning(record.directory());
    // The containers of the old apps are gone, so the new ones can take their names.
    let root = extra.get("root").and_then(Value::as_str);
    release(Path::new(root.ok_or(io::ErrorKind::InvalidData)?), extra.get("apps"))?;
    record.settle()
}

fn stop_file(state: &Path, id: &str) -> PathBuf {
    state.join("keys").join(format!("{id}.stop"))
}

/// Cancelling and the moment from which that is impossible exclude each other.
fn decide<T>(state: &Path, work: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
    fs::create_dir_all(state.join("keys"))?;
    let lock = files::lock_file(&state.join("keys/cancel.lock"))?;
    if !files::wait_lock(&lock, Duration::from_secs(10))? {
        return Err(refuse("The restore does not answer. Try again."));
    }
    work()
}

/// Possible until something changed on this server.
pub fn cancel(state: &Path, id: &str) -> io::Result<Value> {
    decide(state, || {
        let change = change::read(state)?
            .filter(|change| is_restore(change) && change.id == id)
            .ok_or_else(|| refuse("This restore is over."))?;
        if change.state != State::Changing || !early(&change.step) {
            return Err(refuse("The restore cannot be cancelled any more."));
        }
        files::replace(&stop_file(state, id), b"", 0o600)
    })?;
    Ok(status(state))
}

pub const CANCELLED: &str = "The restore was cancelled.";

pub fn is_restore(change: &Change) -> bool {
    change.extra.get("kind") == Some(&json!("restore"))
}

pub fn updated_at(change: &Change) -> u64 {
    let time = |name: &str| change.extra.get(name).and_then(Value::as_u64).unwrap_or_default();
    time("restoreUpdatedAt").max(time("started").saturating_mul(1000))
}

/// The newest restore, running or finished.
pub fn status(state: &Path) -> Value {
    let change = change::read(state).ok().flatten().or_else(|| last(state));
    let Some(change) = change.filter(is_restore) else {
        return Value::Null;
    };
    json!({
        "id": change.id,
        "backup": change.extra.get("backup"),
        "app": change.extra.get("app"),
        "path": change.extra.get("path"),
        "safetyMoment": safety_moment(&change),
        "state": change.state,
        "step": change.step,
        "percent": change.percent,
        "reason": change.problems.first().or(change.reason.as_ref()),
        "started": change.extra.get("started"),
        "changed": updated_at(&change),
        "early": early(&change.step),
    })
}

fn safety_moment(change: &Change) -> Option<&str> {
    change.extra.get("safetyMoment").and_then(Value::as_str)
}

pub fn outcome(change: &Change) -> Option<Value> {
    if !is_restore(change) || change.extra.get("history") != Some(&Value::Bool(true)) || !change.over() {
        return None;
    }
    Some(json!({
        "id": change.id,
        "state": change.state,
        "moment": change.extra.get("backup"),
        "app": change.extra.get("app"),
        "path": change.extra.get("path"),
        "safetyMoment": safety_moment(change),
        "at": change.until * 1000,
        "reason": change.reason,
    }))
}

pub fn notice(state: &Path) -> Value {
    last(state)
        .as_ref()
        .and_then(outcome)
        .or_else(|| files::load(&state.join("last-restore.json"), 4 << 20))
        .unwrap_or_default()
}

/// Until then everything still runs as before.
pub fn early(step: &str) -> bool {
    matches!(step, "prepare" | "open")
}

/// `send` gives the work to the unit it is told.
pub fn begin(
    place: &Place,
    docker: &Docker,
    units: &dyn Units,
    root: &Path,
    backup: &str,
    spot: Option<&Spot>,
    send: impl FnOnce(&str) -> io::Result<()>,
) -> io::Result<Value> {
    let version = crate::cli::installed(Path::new("/"));
    let mut extra = json!({ "kind": "restore", "backup": backup, "root": root });
    if let Some(spot) = spot {
        extra["history"] = true.into();
        if !spot.path.is_empty() {
            extra["path"] = spot.path.clone().into();
        }
    }
    if let Some(app) = spot.and_then(|spot| spot.app.as_deref()) {
        extra["app"] = app.into();
        extra["start"] = json!([]);
    }
    let change = Change::new(&identifier(), Some(version.clone()), &version, extra);
    launch::start(place, docker, units, change, send)?;
    Ok(status(&place.state))
}

pub struct Restorer<'a> {
    pub place: &'a Place,
    pub docker: &'a Docker,
    pub units: &'a dyn Units,
    pub root: PathBuf,
    pub patience: Duration,
}

/// Where the restored data comes from.
pub enum Source<'a> {
    File(&'a Backup, &'a Key),
    /// A moment in the history.
    Moment(&'a str),
    WithoutSafety(&'a str),
    External(&'a str, &'a crate::history::recovery::Selection),
}

/// What was unpacked, and where.
struct Found {
    /// Next to Orbis's own data.
    near: PathBuf,
    /// Next to the app data, which can be on another disk.
    apps: PathBuf,
    data: PathBuf,
    summary: Summary,
}

fn directory_present(root: &Path, relative: &Path) -> io::Result<bool> {
    let mut path = root.to_owned();
    for name in relative {
        path.push(name);
        match fs::symlink_metadata(&path) {
            Ok(info) if info.is_dir() => {}
            Ok(_) => return Ok(false),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(archive::read_error(&path, error)),
        }
    }
    Ok(true)
}

fn covered(root: &Path, relative: &Path) -> io::Result<bool> {
    Ok(directory_present(root, relative)? && backup::populated(&root.join(relative))?)
}

fn missing(name: &str) -> io::Error {
    refuse(format!(
        "This backup does not hold the data of {name}, which is still on this server. Choose another backup."
    ))
}

impl Found {
    fn protect(&self, docker: &Docker) -> io::Result<Vec<PathBuf>> {
        let mounts = files::mounts()?;
        let mut fixed = backup::linked(&self.data)?;
        for urn in backup::folders(&self.data)? {
            let base = backup::folder(&urn).unwrap();
            let live = self.data.join(&base);
            let home = files::real(&live);
            let new = self.apps.join(&base);
            let store = new.parent().unwrap();
            if !covered(&self.apps, &base)? {
                if !self.summary.apps.iter().any(|app| app.urn == urn) {
                    change::remove(if store.is_symlink() { store } else { &new })?;
                    fixed.push(home);
                    continue;
                }
                let (link, original) = if store.is_symlink() {
                    (store, live.parent().unwrap())
                } else {
                    (new.as_path(), live.as_path())
                };
                if original.is_symlink() && link.is_symlink() && fs::read_link(original)? == fs::read_link(link)? {
                    continue;
                }
                if backup::populated(&home)? {
                    return Err(missing(&urn));
                }
            }
            protect_mounts(&home, &self.apps, &base, &mounts)?;
        }
        if self.summary.media && fs::symlink_metadata(self.near.join("data/media")).is_ok_and(|info| info.is_dir()) {
            let media = files::real(&self.near.parent().unwrap().join(MEDIA));
            protect_mounts(&media, &self.near, Path::new("data/media"), &mounts)?;
        }
        for volume in &self.summary.volumes {
            let relative = Path::new("volumes").join(&volume.name);
            if let Some(details) = docker::found(docker.volume(&volume.name))?
                && details["Options"]["device"].is_null()
                && let Some(path) = details["Mountpoint"].as_str()
            {
                let path = Path::new(path);
                if backup::populated(path)? && !directory_present(&self.near, &relative)? {
                    return Err(missing(&volume.name));
                }
                protect_mounts(path, &self.near, &relative, &mounts)?;
            }
        }
        fixed.extend(mounts);
        Ok(fixed)
    }
}

fn protect_mounts(live: &Path, root: &Path, base: &Path, mounts: &[PathBuf]) -> io::Result<()> {
    for path in mounts {
        if let Ok(rest) = path.strip_prefix(live)
            && path.is_dir()
            && backup::populated(path)?
            && !covered(root, &base.join(rest))?
        {
            return Err(missing(&path.display().to_string()));
        }
    }
    Ok(())
}

/// Copies one of this server's own things over what came from the backup.
fn keep_own(from: &Path, to: &Path) -> io::Result<()> {
    change::remove(to)?;
    if fs::symlink_metadata(from).is_err() {
        return Ok(());
    }
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    change::copy(from, to)
}

/// A moment that was made while a disk was missing would delete the only data there is.
fn has_app(moment: &Moment, data: &Path, urn: &str) -> io::Result<()> {
    match backup::has_data(data, urn)? && !moment.holds(urn)? {
        true => Err(missing(urn)),
        false => Ok(()),
    }
}

/// The settings from the backup, except for what describes this server.
fn settings(mine: &Path, theirs: &Path) -> io::Result<()> {
    let read = |path: &Path| -> io::Result<Option<Map<String, Value>>> {
        match fs::read(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            text => Ok(Some(serde_json::from_slice(&text?).unwrap_or_default())),
        }
    };
    let (mine, theirs_now) = (read(mine)?, read(theirs)?);
    if mine.is_none() && theirs_now.is_none() {
        return Ok(());
    }
    let (mine, mut result) = (mine.unwrap_or_default(), theirs_now.unwrap_or_default());
    for key in OWN_SETTINGS {
        match mine.get(key) {
            Some(value) => result.insert(key.to_owned(), value.clone()),
            None => result.remove(key),
        };
    }
    files::save(theirs, &result)
}

impl Restorer<'_> {
    fn claim(&self, source: &str) -> io::Result<Record> {
        let state = &self.place.state;
        let id = change::read(state)?
            .filter(|change| is_restore(change) && change.extra["backup"] == source)
            .map(|change| change.id)
            .ok_or_else(|| refuse("This restore is no longer wanted."))?;
        Record::claim(state, &id)
    }

    pub fn run(&self, source: &Source) -> io::Result<()> {
        let state = &self.place.state;
        let mut record = self.claim(match source {
            Source::File(backup, _) => &backup.id,
            Source::Moment(id) | Source::WithoutSafety(id) | Source::External(id, _) => id,
        })?;
        let id = record.change.id.clone();
        if let (Source::Moment(moment), Some(app)) = (source, record.change.extra.get("app")) {
            let app = app.text().to_owned();
            let result = self.put_back(&mut record, moment, &app);
            let _ = fs::remove_file(stop_file(state, &id));
            return result;
        }
        let open = |record: &mut Record| self.open(record, source);
        let result = record.carry_out(self.docker, self.units, open, |record, found| {
            self.go_ahead(record)?;
            backup::give_way(&self.root, self.docker, self.units);
            self.change(record, found, source)?;
            // From here on nothing is taken back, so it has to survive a power cut.
            let written = record.change.written.clone();
            record.complete(&Vec::from_iter(written.iter().map(PathBuf::as_path)))
        });
        let _ = fs::remove_file(stop_file(state, &id));
        let _held = result?.1;
        finish(self.docker, &mut record)
    }

    /// Nobody can cancel any more once this returns.
    fn go_ahead(&self, record: &mut Record) -> io::Result<()> {
        decide(&self.place.state, || {
            self.wanted(record)?;
            record.step("stop", Duration::from_secs(300))
        })
    }

    fn wanted(&self, record: &Record) -> io::Result<()> {
        if stop_file(&self.place.state, &record.change.id).exists() {
            return Err(refuse(CANCELLED));
        }
        Ok(())
    }

    fn show(&self, record: &mut Record, done: u64, total: u64) -> io::Result<()> {
        self.wanted(record)?;
        let percent = (done.saturating_mul(100) / total.max(1)).min(99) as u8;
        if record.change.percent != Some(percent) {
            record.write(|change| {
                change.percent = Some(percent);
                change.until = now() + 3600;
            })?;
        }
        Ok(())
    }

    /// Unpacks everything while the server keeps working.
    fn open(&self, record: &mut Record, source: &Source) -> io::Result<Found> {
        let data = backup::app_data(self.docker, &self.root)?;
        let [near, apps] = [&self.root, &data].map(|place| place.join(format!(".orbis-restore-{}", record.change.id)));
        record.step("open", Duration::from_secs(3600))?;
        let summary = match source {
            Source::File(backup, key) => self.open_file(record, backup, key, &near, &apps, &data)?,
            Source::Moment(id) | Source::WithoutSafety(id) => self.open_moment(
                record,
                Moment::open(&self.root, &self.place.state, id)?,
                &near,
                &apps,
                &data,
                source,
            )?,
            Source::External(id, selected) => {
                self.open_moment(record, selected.open(id)?, &near, &apps, &data, source)?
            }
        };
        self.prepare(record, near, apps, data, summary)
    }

    fn make_room(&self, record: &mut Record, places: &[&Path]) -> io::Result<()> {
        record.write(|change| change.copies.extend(places.iter().map(|path| path.to_path_buf())))?;
        for path in places {
            change::remove(path)?;
            files::directory(path, 0o700)?;
        }
        Ok(())
    }

    /// Whether the whole server can go back to this moment, and how much that unpacks.
    fn fits(&self, moment: &Moment, data: &Path) -> io::Result<(Summary, u64)> {
        let summary = moment.summary()?;
        self.compatible(&summary.orbis)?;
        for app in &summary.apps {
            has_app(moment, data, &app.urn)?;
        }
        let (orbis, apps) = moment.sizes(None)?;
        require_spaces(&[(&self.root, orbis), (data, apps)])?;
        Ok((summary, orbis + apps))
    }

    fn compatible(&self, version: &str) -> io::Result<()> {
        if crate::releases::compare(version, &crate::cli::installed(&self.root)) == Some(std::cmp::Ordering::Greater) {
            return Err(refuse(format!(
                "This moment was kept by Orbis {version}. Update Orbis first."
            )));
        }
        Ok(())
    }

    fn item_path(&self, spot: &Spot, data: &Path, owned: &[(String, PathBuf)]) -> io::Result<(PathBuf, PathBuf)> {
        let (app, root, relative) = spot.item()?;
        let folder = backup::folder(app).ok_or_else(|| refuse("Unknown app."))?;
        let base = if root == "data" {
            if !directory_present(data, &folder)? {
                return Err(refuse("The app’s data folder is missing or is a link."));
            }
            data.join(&folder)
        } else {
            owned
                .iter()
                .find(|(name, _)| root.strip_prefix("volume.") == Some(name.as_str()))
                .map(|(_, path)| path.clone())
                .ok_or_else(|| refuse("This storage no longer belongs to the app."))?
        };
        let staging = if root == "data" {
            data
        } else {
            base.parent()
                .ok_or_else(|| refuse("The volume has no parent folder."))?
        };
        let path = base.join(relative);
        let protected = |mount: &Path| {
            mount.starts_with(&path) || (mount != staging && mount.starts_with(staging) && path.starts_with(mount))
        };
        let mounts = files::mounts()?;
        let previous: Vec<PathBuf> =
            files::known(&self.root.join(crate::history::keeper::MOUNTS), 4 << 20)?.unwrap_or_default();
        if mounts.iter().any(|mount| protected(mount)) || previous.iter().any(|mount| protected(&data.join(mount))) {
            return Err(refuse(
                "This path crosses a mount. Choose a file or folder on the app’s own disk.",
            ));
        }
        if base.canonicalize()? != base || !directory_present(&base, relative.parent().unwrap_or(Path::new("")))? {
            return Err(refuse(
                "The enclosing folder is missing or is a link. Choose its parent folder instead.",
            ));
        }
        match fs::symlink_metadata(&path) {
            Ok(info) if info.is_dir() || info.is_file() => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(archive::read_error(&path, error)),
            _ => return Err(refuse("A link or special file is in the way. Nothing was replaced.")),
        }
        Ok((path, staging.to_owned()))
    }

    fn fits_app(
        &self,
        worker: &Worker,
        moment: &Moment,
        data: &Path,
        app: &str,
        item: Option<&Spot>,
    ) -> io::Result<(u64, PathBuf)> {
        let folder = backup::folder(app).ok_or_else(|| refuse("Unknown app."))?;
        moment.require_complete(app)?;
        self.compatible(&moment.version(app)?)?;
        has_app(moment, data, app)?;
        let home = data.join(folder);
        if [Some(&*home), home.parent()]
            .into_iter()
            .flatten()
            .any(|path| path.is_symlink() && !path.exists())
        {
            return Err(backup::lost(&[app], data));
        }
        let owned = self.owns_volumes(worker, app, data, &moment.volumes(app)?)?;
        let (total, staging) = if let Some(spot) = item {
            let (_, staging) = self.item_path(spot, data, &owned)?;
            (spot.selected_size(moment)?, staging)
        } else {
            (moment.sizes(Some(app))?.1, data.to_owned())
        };
        require_spaces(&[(&staging, total)])?;
        Ok((total, staging))
    }

    /// Tells what going back would replace, or why it cannot be done. Nothing is changed.
    pub fn look(&self, moment: &str, app: Option<&str>) -> io::Result<Value> {
        self.review(moment, app, crate::history::repository::ROOM + (32 << 20))
    }

    pub(crate) fn review(&self, moment: &str, app: Option<&str>, room: u64) -> io::Result<Value> {
        let moment = Moment::open(&self.root, &self.place.state, moment)?;
        self.review_open(&moment, app, room)
    }

    pub(crate) fn preview(&self, moment: &Moment, spot: &Spot) -> io::Result<Value> {
        if spot.path.is_empty() {
            self.review_open(
                moment,
                spot.app.as_deref(),
                crate::history::repository::ROOM + (32 << 20),
            )
        } else {
            let (app, _, _) = spot.item()?;
            self.inspect_target(moment, Some(app), Some(spot))
        }
    }

    fn review_open(&self, moment: &Moment, app: Option<&str>, room: u64) -> io::Result<Value> {
        let mut review = self.inspect(moment, app)?;
        if app.is_none() {
            let (orbis, apps) = moment.sizes(None)?;
            let data = backup::app_data(self.docker, &self.root)?;
            let at = crate::history::keeper::place(&self.root)?;
            let needs = [(&*self.root, orbis), (&*data, apps), (&*at, room)];
            let warning = match files::load::<String>(&self.place.state.join(SAFETY), 64 << 10) {
                Some(reason) => Some(format!("Orbis could not save everything on this server. {reason} If you continue, any data Orbis cannot save will be lost.")),
                None => match require_spaces(&needs) {
                    Ok(()) => None,
                    Err(error) if error.kind() == io::ErrorKind::StorageFull => Some(
                        "There is not enough space for a safety moment. If you continue, any data Orbis cannot save will be lost.".to_owned()
                    ),
                    Err(error) => return Err(error),
                },
            };
            if let Some(warning) = warning {
                review["withoutSafety"] = true.into();
                if let Some(notes) = review["notes"].as_array_mut() {
                    notes.push(warning.into());
                }
            }
        }
        Ok(review)
    }

    pub fn inspect(&self, moment: &Moment, app: Option<&str>) -> io::Result<Value> {
        self.inspect_target(moment, app, None)
    }

    pub fn look_item(&self, spot: &Spot) -> io::Result<Value> {
        let (app, _, _) = spot.item()?;
        let moment = Moment::open(&self.root, &self.place.state, &spot.moment)?;
        self.inspect_target(&moment, Some(app), Some(spot))
    }

    fn inspect_target(&self, moment: &Moment, app: Option<&str>, item: Option<&Spot>) -> io::Result<Value> {
        let data = backup::app_data(self.docker, &self.root)?;
        let worker = self.worker();
        let (version, bytes, media) = match app {
            Some(app) => (
                moment.version(app)?,
                self.fits_app(&worker, moment, &data, app, item)?.0,
                false,
            ),
            None => {
                let (summary, bytes) = self.fits(moment, &data)?;
                (summary.orbis, bytes, summary.media)
            }
        };
        let mut now = worker.present(&data)?;
        let mut apps = moment.apps(app)?;
        for (urn, about) in &mut apps {
            if item.is_some() {
                about["bytes"] = bytes.into();
            }
            about["replaces"] = now.remove(*urn).into();
        }
        now.retain(|_| app.is_none());
        let mut notes: Vec<String> = moment.notes(app)?.into_iter().map(str::to_owned).collect();
        if let Some(urn) = app {
            let was = moment.images(urn)?;
            let mut current = Vec::new();
            for container in backup::apps(self.docker)?.remove(urn).unwrap_or_default() {
                let details = self.docker.inspect(&container.id)?;
                current.extend(details["Config"]["Image"].as_str().map(str::to_owned));
            }
            current.sort();
            if !was.is_empty() && !current.is_empty() && was != current {
                notes.push(format!(
                    "{urn} now uses a different container image. Its current version may not open the older data."
                ));
            } else if apps.iter().any(|(_, about)| about["replaces"] == false) {
                notes.push(format!(
                    "{urn} is no longer here. This will restore its data without reinstalling the app."
                ));
            }
        }
        Ok(json!({
            "orbis": version,
            "path": item.map(|spot| &spot.path),
            "installed": crate::cli::installed(&self.root),
            "bytes": bytes,
            "media": media,
            "apps": Vec::from_iter(apps.into_iter().map(|(_, about)| about)),
            // They were added later, so they and their data would be gone.
            "gone": now,
            "notes": notes,
        }))
    }

    fn worker(&self) -> Worker<'_> {
        Worker {
            root: self.root.clone(),
            state: self.place.state.clone(),
            docker: self.docker,
        }
    }

    fn failed_safety(&self, source: &Source, error: io::Error) -> io::Result<()> {
        let _ = files::save(&self.place.state.join(SAFETY), &error.to_string());
        if matches!(source, Source::WithoutSafety(_)) {
            Ok(())
        } else {
            Err(error)
        }
    }

    fn open_moment(
        &self,
        record: &mut Record,
        moment: Moment,
        near: &Path,
        apps: &Path,
        data: &Path,
        source: &Source,
    ) -> io::Result<Summary> {
        let (summary, total) = self.fits(&moment, data)?;
        self.make_room(record, &[near, apps])?;
        moment.unpack(near, apps, &mut |done| self.show(record, done, total))?;
        let (dump, database) = (near.join(DUMP), Database::of(self.docker, &self.root)?);
        record.write(|change| change.copies.push(database.outside.join(TRIAL_FILE)))?;
        if let Err(error) = database.trial(fs::metadata(&dump)?.len(), |to| fs::copy(&dump, to).map(drop)) {
            if matches!(source, Source::External(..)) {
                return Err(error);
            }
            record.write(|change| change.copies.push(database.outside.join(".orbis-apps.json")))?;
            let Err(current) = database.installed() else {
                return Err(error);
            };
            self.failed_safety(
                source,
                refuse(format!("The current database could not be read. {current}")),
            )?;
        }
        Ok(summary)
    }

    /// Exchanges what one app stored. The app itself stays the version it is, and it is only away for the last part.
    fn put_back(&self, record: &mut Record, moment: &str, app: &str) -> io::Result<()> {
        let data = backup::app_data(self.docker, &self.root)?;
        let folder = backup::folder(app).ok_or_else(|| refuse("Unknown app."))?;
        let id = record.change.id.clone();
        let item = record.change.extra.get("path").map(|path| Spot {
            moment: moment.to_owned(),
            app: Some(app.to_owned()),
            path: path.text().to_owned(),
        });
        let worker = self.worker();
        let open = |record: &mut Record| {
            record.step("open", Duration::from_secs(3600))?;
            let moment = Moment::open(&self.root, &self.place.state, moment)?;
            let (total, staging) = self.fits_app(&worker, &moment, &data, app, item.as_ref())?;
            let near = staging.join(format!(".orbis-restore-{id}"));
            self.make_room(record, &[&near])?;
            let mut progress = |done| self.show(record, done, total);
            let volumes = if let Some(spot) = &item {
                files::sync_name(&near)?;
                let mut reader = crate::history::tree::Restorer::new(&moment.repository, &mut progress);
                reader.place(&spot.find(&moment)?, &near.join("item"))?;
                if let Some(problem) = reader.problems.first() {
                    return Err(refuse(problem));
                }
                moment.volumes(app)?
            } else {
                moment.unpack_app(app, &near, &mut progress)?
            };
            Ok((near, volumes, read_app(&worker, app, &id)?))
        };
        let work = |record: &mut Record, (near, volumes, known): &(PathBuf, Vec<Volume>, Before)| {
            self.go_ahead(record)?;
            backup::give_way(&self.root, self.docker, self.units);
            // After a cut this file must not hold the app back.
            record.write(|change| change.copies.push(self.root.join(pause::HOLD)))?;
            let pause = Pause::everything(self.docker, &self.root, &id)?;
            pause.only(Some(app), &[])?;
            let containers = backup::apps(self.docker)?.remove(app).unwrap_or_default();
            let running = containers.iter().filter(|container| !container.stopped());
            let running = Vec::from_iter(running.map(|container| container.id.clone()));
            record.write(|change| {
                change.writers = containers.into_iter().map(|container| container.id).collect();
                change.extra.insert("start".to_owned(), json!(running));
            })?;
            record.can_undo(Undo::StartContainers { names: running.clone() })?;
            backup::stop_all(self.docker, &running)?;
            // What is replaced can be brought back as well.
            keep_app(&worker, app, &id, *known)?;
            record.write(|change| {
                change.extra.insert("safetyMoment".to_owned(), json!(id));
            })?;
            let owned = self.owns_volumes(&worker, app, &data, volumes)?;
            pause.check()?;
            record.step("replace", Duration::from_secs(1800))?;
            if let Some(spot) = &item {
                let (path, staging) = self.item_path(spot, &data, &owned)?;
                if near.parent() != Some(&staging) {
                    return Err(refuse("The app’s storage changed while opening this moment."));
                }
                record.write(|change| change.written.push(path.clone()))?;
                record.move_away(&path, &near.join("before"))?;
                files::rename(&near.join("item"), &path)
                    .map_err(|error| refuse(format!("The selection could not be put back. {error}")))?;
                return record.complete(&[&path]);
            }
            let mut fixed = files::mounts()?;
            let mut places = vec![("data".to_owned(), backup::place(&data, &folder))];
            places.extend(owned.into_iter().map(|(name, path)| (format!("volume.{name}"), path)));
            for (name, path) in &places {
                protect_mounts(&files::real(path), near, Path::new(name), &fixed)?;
            }
            fixed.extend(backup::linked(&data)?);
            for (name, path) in places {
                let new = near.join(name);
                if new.is_dir() {
                    self.exchange(record, &new, &path, &fixed)?;
                }
            }
            let written = record.change.written.clone();
            record.complete(&Vec::from_iter(written.iter().map(PathBuf::as_path)))
        };
        let _held = record.carry_out(self.docker, self.units, open, work)?.1;
        finish(self.docker, record)
    }

    /// The name of a volume says nothing about whose it is now, and a running program must not lose its data.
    fn owns_volumes(
        &self,
        worker: &Worker,
        app: &str,
        data: &Path,
        volumes: &[Volume],
    ) -> io::Result<Vec<(String, PathBuf)>> {
        let wanted = |name: &str| volumes.iter().any(|volume| volume.name == name);
        let taken = |name: &str, by: &str| {
            Err(refuse(format!(
                "{name} is also used by {by}, so it cannot be replaced for this app alone."
            )))
        };
        if volumes.is_empty() {
            return Ok(Vec::new());
        }
        let mut plan = worker.plan(&Backup::default(), data, None)?;
        for (urn, own) in &plan.volumes {
            if let Some((name, _)) = own.iter().find(|(name, _)| urn != app && wanted(name)) {
                return taken(name, urn);
            }
        }
        const PROJECT: &str = "com.docker.compose.project";
        for volume in volumes {
            let owned = plan
                .volumes
                .get(app)
                .is_some_and(|own| own.iter().any(|(name, _)| *name == volume.name));
            let current = plan.summary.volumes.iter().find(|now| now.name == volume.name);
            if !owned
                || !current.is_some_and(|now| {
                    now.labels[PROJECT] == volume.labels[PROJECT]
                        && volume.created.as_ref().is_none_or(|_| volume.created == now.created)
                })
            {
                return Err(refuse(format!(
                    "The storage {} no longer belongs to {app}. Download its files instead.",
                    volume.name
                )));
            }
        }
        for container in self.docker.list()? {
            if container.label("runtipi.appurn") == Some(app) && container.label("runtipi.managed") == Some("true") {
                continue;
            }
            // One that disappears right now uses nothing.
            let details = docker::found(self.docker.inspect(&container.id))?.unwrap_or_default();
            let mounts = details["Mounts"].each().filter(|mount| mount["Type"] == "volume");
            if let Some(name) = mounts.map(|mount| mount["Name"].text()).find(|name| wanted(name)) {
                return taken(name, details["Name"].text().trim_start_matches('/'));
            }
        }
        let mut owned = plan.volumes.remove(app).unwrap_or_default();
        owned.retain(|(name, _)| wanted(name));
        Ok(owned)
    }

    fn fill_volumes(
        &self,
        record: &mut Record,
        volumes: &[Volume],
        from: impl Fn(&str) -> PathBuf,
        fixed: &[PathBuf],
    ) -> io::Result<()> {
        for volume in volumes {
            let new = from(&volume.name);
            let details = match docker::found(self.docker.volume(&volume.name))? {
                Some(details) => details,
                None => self.docker.create_volume(&volume.name, &volume.labels)?,
            };
            if let Some(path) = details["Mountpoint"]
                .as_str()
                .filter(|_| new.is_dir() && details["Options"]["device"].is_null())
            {
                self.exchange(record, &new, Path::new(path), fixed)?;
            }
        }
        Ok(())
    }

    fn open_file(
        &self,
        record: &mut Record,
        backup: &Backup,
        key: &Key,
        near: &Path,
        apps: &Path,
        data: &Path,
    ) -> io::Result<Summary> {
        let review = backup.review.clone().unwrap_or_default();
        let total = review["bytes"].as_u64().unwrap_or(backup.size).max(1);
        let app_bytes = review["appBytes"].as_u64().unwrap_or(0).min(total);
        require_spaces(&[(&self.root, total - app_bytes), (data, app_bytes)])?;
        self.make_room(record, &[near, apps])?;
        let file = File::open(Store::new(&self.root).of(&backup.id).join(FILE))?;
        let mut contents = Contents::open(file, key)?;
        let mut folders: Vec<(Entry, PathBuf)> = Vec::new();
        let mut done = 0;
        while let Some(mut entry) = contents.advance()? {
            done += entry.size;
            self.show(record, done, total)?;
            if [SUMMARY, FIRST_LIST].iter().any(|name| entry.path == Path::new(name)) {
                continue;
            }
            let below = match entry.path.strip_prefix("app-data") {
                Ok(rest) => {
                    entry.path = rest.to_owned();
                    apps
                }
                Err(_) => near,
            };
            if entry.path.as_os_str().is_empty() {
                continue;
            }
            contents.unpacker.place(&entry, below)?;
            let path = below.join(&entry.path);
            if entry.kind == Kind::Directory {
                folders.push((entry, path));
            } else if entry.path != Path::new(DUMP) {
                archive::finish(&entry, &path)?;
            }
        }
        for (entry, path) in folders.iter().rev() {
            archive::finish(entry, path)?;
        }
        if let Some(list) = contents.first {
            finish_first(&list, near, apps)?;
        }
        let summary = contents
            .summary
            .ok_or_else(|| refuse("This file is not a complete Orbis backup."))?;
        Ok(summary)
    }

    fn prepare(
        &self,
        record: &mut Record,
        near: PathBuf,
        apps: PathBuf,
        data: PathBuf,
        summary: Summary,
    ) -> io::Result<Found> {
        for needed in [DUMP, "data/.env", "data/state"] {
            if !near.join(needed).exists() {
                return Err(refuse("This file is not a complete Orbis backup."));
            }
        }
        let theirs = near.join("data");
        for part in PARTS {
            if theirs.join(part).is_symlink() {
                return Err(refuse(format!(
                    "This backup only holds a link to the directory {part}, not what was in it."
                )));
            }
        }
        settings(
            &self.root.join("state/settings.json"),
            &theirs.join("state/settings.json"),
        )?;
        for name in OWN {
            keep_own(&self.root.join(name), &theirs.join(name))?;
        }
        for left in [
            "state/power.json",
            APPS,
            "state/orbis-reset",
            pause::HOLD,
            pause::CHANGES,
        ] {
            change::remove(&theirs.join(left))?;
        }
        let wanted: Vec<&str> = summary
            .apps
            .iter()
            .filter(|app| app.running)
            .map(|app| app.urn.as_str())
            .collect();
        files::save(&theirs.join(APPS), &json!({ "ready": false, "apps": wanted }))?;
        record.write(|change| {
            change.extra.insert("apps".to_owned(), json!(wanted));
        })?;
        files::replace(&theirs.join(ACCOUNTS), b"", 0o600)?;
        let found = Found {
            near,
            apps,
            data,
            summary,
        };
        found.protect(self.docker)?;
        Ok(found)
    }

    /// Puts one directory in place of another, or an empty one with the same rights. Links to it stay, and what was there
    /// is kept beside it, on the same disk. `fixed` cannot be moved.
    fn exchange(&self, record: &mut Record, new: &Path, path: &Path, fixed: &[PathBuf]) -> io::Result<()> {
        let path = files::real(path);
        if path.is_dir() && fixed.iter().any(|one| one.starts_with(&path)) {
            return self.refill(record, new, &path, fixed);
        }
        let name = path
            .file_name()
            .ok_or(io::ErrorKind::InvalidFilename)?
            .to_string_lossy();
        let kept = path.with_file_name(format!(".orbis-before-{}-{name}", record.change.id));
        record.write(|change| {
            change.copies.push(kept.clone());
            change.written.push(path.clone());
        })?;
        let before = fs::metadata(&path).ok();
        record.move_away(&path, &kept)?;
        if new.is_dir() {
            // The new one can be on another disk.
            return files::rename(new, &path).or_else(|_| change::copy(new, &path));
        }
        fs::create_dir(&path)?;
        if let Some(info) = before {
            std::os::unix::fs::chown(&path, Some(info.uid()), Some(info.gid()))?;
            fs::set_permissions(&path, fs::Permissions::from_mode(info.mode() & 0o7777))?;
        }
        Ok(())
    }

    /// Exchanges what is in a directory that has to stay, because it is a disk of its own or has one below it.
    fn refill(&self, record: &mut Record, new: &Path, path: &Path, fixed: &[PathBuf]) -> io::Result<()> {
        let old = path.join(format!(".orbis-before-{}", record.change.id));
        record.write(|change| {
            change.copies.push(old.clone());
            change.written.push(path.to_owned());
        })?;
        for item in fs::read_dir(path)? {
            let item = item?;
            let (now, next) = (item.path(), new.join(item.file_name()));
            if item.file_name().to_string_lossy().starts_with(".orbis-") {
                continue;
            }
            let stays = now.is_dir() && fixed.iter().any(|one| one.starts_with(&now));
            let comes = fs::symlink_metadata(&next).is_ok_and(|info| info.is_dir());
            if stays && !comes && fixed.contains(&now) {
                continue;
            }
            if stays && (comes || !now.is_symlink()) {
                self.exchange(record, &next, &now, fixed)?;
            } else {
                record.move_away(&now, &old.join(item.file_name()))?;
            }
        }
        if !new.is_dir() {
            return Ok(());
        }
        for item in fs::read_dir(new)? {
            let item = item?;
            let to = path.join(item.file_name());
            if fs::symlink_metadata(&to).is_ok() {
                continue;
            }
            record.can_undo(Undo::Path {
                path: to.clone(),
                copy: None,
            })?;
            files::rename(&item.path(), &to).or_else(|_| change::copy(&item.path(), &to))?;
        }
        Ok(())
    }

    fn change(&self, record: &mut Record, found: &Found, source: &Source) -> io::Result<()> {
        let id = record.change.id.clone();
        let orbis = Orbis::new(self.docker, self.units, Some(self.root.clone()), &self.place.state, 30);
        orbis.stop_other_updates(&id);
        let safety = matches!(source, Source::Moment(_) | Source::WithoutSafety(_));
        let mut writers = Vec::new();
        let mut restart = Vec::new();
        for name in [CORE, DATABASE, PROXY] {
            let there = own(self.docker, name, &self.root)?;
            let there =
                there.ok_or_else(|| refuse(format!("{} is missing. Install Orbis again first.", called(name))))?;
            writers.push(there["Id"].text().to_owned());
            if there["State"]["Running"] == true {
                restart.push(name.to_owned());
            }
        }
        writers.pop();
        restart.sort_by_key(|name| name != DATABASE);
        // Apps and what they consist of, as they are now.
        let look = |record: &mut Record| -> io::Result<Vec<String>> {
            let apps = Vec::from_iter(backup::apps(self.docker)?.into_values().flatten());
            let live = apps
                .iter()
                .filter(|app| !app.stopped())
                .map(|app| app.id.clone())
                .collect();
            let all: Vec<String> = apps.into_iter().map(|app| app.id).collect();
            record.write(|change| {
                change.undo = vec![
                    Undo::StartContainers { names: live },
                    Undo::StartContainers { names: restart.clone() },
                ];
                // Docker brings some of them back by itself when the server restarts, and they write to the same places.
                change.writers = [&writers[..], &all].concat();
                change.written = vec![files::real(&self.root), found.data.clone()];
                change.retired.clone_from(&all);
            })?;
            Ok(all)
        };
        look(record)?;
        orbis.announce("restore");
        backup::stop_all(self.docker, &writers[..1])?;
        // Until the dashboard was gone it could still start, stop or replace them.
        let all = look(record)?;
        let running = if safety {
            backup::apps(self.docker)?
                .into_iter()
                .filter(|(_, containers)| containers.iter().any(|container| !container.stopped()))
                .map(|(urn, _)| urn)
                .collect()
        } else {
            Default::default()
        };
        backup::stop_all(self.docker, &all)?;
        if safety {
            let postgres = self.root.join("data/postgres");
            record.write(|change| {
                change.copies.push(postgres.join(".orbis-apps.json"));
                change.copies.push(postgres.join(format!(".orbis-{id}.dump")));
            })?;
            record.step("safety", Duration::from_secs(3600))?;
            match crate::history::keeper::before(&self.worker(), &id, &running) {
                Ok(()) => {
                    record.write(|change| {
                        change.extra.insert("safetyMoment".to_owned(), json!(id));
                    })?;
                    forget_warning(&self.place.state);
                }
                Err(error) => self.failed_safety(source, error)?,
            }
        }
        backup::stop_all(self.docker, &writers[1..])?;

        let fixed = found.protect(self.docker)?;
        record.step("replace", Duration::from_secs(1800))?;
        let root = files::real(&self.root);
        record.keep(&root.join(".env"))?;
        let secret = setting(&found.near.join("data/.env"), "JWT_SECRET");
        if let Some(secret) = secret.filter(|secret| !secret.contains('\'')) {
            set(&root.join(".env"), "JWT_SECRET", &secret)?;
        }
        let parts = PARTS.iter().chain(found.summary.media.then_some(&MEDIA));
        for part in parts.filter(|part| !OWN.contains(part)) {
            let new = found.near.join("data").join(part);
            // Earlier versions saved a link to the media instead of the media.
            if part != &MEDIA || fs::symlink_metadata(&new).is_ok_and(|info| info.is_dir()) {
                self.exchange(record, &new, &root.join(part), &fixed)?;
            }
        }
        // The directory itself stays, because it can be a disk of its own.
        self.refill(record, &found.apps, &found.data, &fixed)?;
        let volumes = found.near.join("volumes");
        self.fill_volumes(record, &found.summary.volumes, |name| volumes.join(name), &fixed)?;
        let database = Database::of(self.docker, &self.root)?;
        self.exchange(record, &found.near.join("data/postgres"), &database.outside, &fixed)?;
        // The dashboard must not find anything of this without the rest, whatever happens to the server.
        for place in &record.change.written {
            change::flush(place)?;
        }

        record.step("start", self.patience * 3 + Duration::from_secs(3600))?;
        record.can_undo(Undo::StopContainers {
            names: [DATABASE, CORE].map(str::to_owned).to_vec(),
        })?;
        self.docker.start(DATABASE)?;
        database.fill(&found.near.join(DUMP))?;
        for name in [CORE, PROXY] {
            self.docker.revive(name)?;
            self.docker.wait_healthy(name, self.patience)?;
        }
        record.step("check", Duration::from_secs(120))?;
        let proxy = self.docker.inspect(PROXY).ok();
        let ports = ports(&self.root, proxy.as_ref());
        if !dashboard_answers(self.docker, &ports) {
            return Err(refuse(
                "Orbis runs with the restored data but does not answer at the usual address.",
            ));
        }
        Ok(())
    }
}

/// Backups of earlier versions keep owners, permissions and links in their list.
fn finish_first(list: &Value, near: &Path, apps: &Path) -> io::Result<()> {
    let place = |item: &Value| {
        let name = item["name"].text();
        let plain = !name.is_empty()
            && Path::new(name)
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)));
        let path = match name.strip_prefix("app-data/") {
            Some(rest) => apps.join(rest),
            None => near.join(name),
        };
        plain.then_some(path)
    };
    let number = |item: &Value, key: &str| item[key].as_u64().unwrap_or_default() as u32;
    let each = |key: &str| list[key].each();
    for item in each("symlinks") {
        if let (Some(path), Some(target)) = (place(item), item["target"].as_str())
            && path.parent().is_some_and(Path::is_dir)
        {
            symlink(target, &path)?;
            std::os::unix::fs::lchown(&path, Some(number(item, "uid")), Some(number(item, "gid")))?;
        }
    }
    let mut folders: Vec<&Value> = each("directories").collect();
    folders.sort_by_key(|item| std::cmp::Reverse(item["name"].text().len()));
    for (item, kind) in each("files")
        .map(|item| (item, Kind::File))
        .chain(folders.into_iter().map(|item| (item, Kind::Directory)))
    {
        let Some(path) = place(item).filter(|path| fs::symlink_metadata(path).is_ok_and(|info| !info.is_symlink()))
        else {
            continue;
        };
        let entry = Entry {
            kind,
            mode: number(item, "mode"),
            owner: number(item, "uid"),
            group: number(item, "gid"),
            changed: (item["mtime"].as_f64().unwrap_or_default() / 1000.0) as i64,
            ..Entry::file("", 0)
        };
        archive::finish(&entry, &path)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::change::Turn;
    use crate::fake::{Fake, Fault, Folder, faulty};

    fn record(root: &Path) -> Record {
        let change = Change::new("a", None, "1.0.0", json!({ "kind": "restore", "root": root }));
        let mut record = Turn::take(root, Duration::from_secs(5))
            .unwrap()
            .unwrap()
            .begin(change)
            .unwrap();
        record.step("open", Duration::from_secs(60)).unwrap();
        record
    }

    #[test]
    fn a_restore_is_cancelled_in_time_or_not_at_all() {
        let root = Folder::new("cancel");
        let mut record = record(&root);
        let docker = Docker::at("/nonexistent");
        let restorer = Restorer {
            place: &Place {
                state: root.to_path_buf(),
                ..Place::under(&root)
            },
            docker: &docker,
            units: &crate::fake::FakeUnits::default(),
            root: root.to_path_buf(),
            patience: Duration::ZERO,
        };
        assert!(cancel(&root, "b").is_err());
        cancel(&root, "a").unwrap();
        assert_eq!(restorer.go_ahead(&mut record).unwrap_err().to_string(), CANCELLED);
        assert_eq!(record.change.step, "open");
        fs::remove_file(stop_file(&root, "a")).unwrap();
        // A request that is just being accepted counts.
        std::thread::scope(|scope| {
            let (deciding, start) = std::sync::mpsc::channel();
            let root = &root;
            scope.spawn(move || {
                decide(root, || {
                    deciding.send(()).unwrap();
                    std::thread::sleep(Duration::from_millis(300));
                    fs::write(stop_file(root, "a"), "")
                })
            });
            start.recv().unwrap();
            assert!(restorer.go_ahead(&mut record).is_err());
        });
        fs::remove_file(stop_file(&root, "a")).unwrap();
        restorer.go_ahead(&mut record).unwrap();
        assert!(cancel(&root, "a").is_err(), "nobody is told that it was cancelled");
        assert!(!stop_file(&root, "a").exists());
    }

    #[test]
    fn a_list_that_was_handed_over_is_made_certain_again() {
        let root = Folder::new("certain");
        fs::create_dir(root.join("state")).unwrap();
        let broken = |list: Option<&str>| {
            if let Some(text) = list {
                fs::write(root.join(APPS), text).unwrap();
            }
            let (_, result) = faulty(Some((0, Fault::Fail(500))), || release(&root, None));
            result.unwrap().is_err()
        };
        assert!(broken(None), "the dashboard is done with it already");
        assert!(broken(Some(r#"{"ready":true,"apps":[]}"#)));
        release(&root, None).unwrap();
        fs::write(root.join(APPS), "{").unwrap();
        assert!(release(&root, None).is_err(), "nobody knows what was in it");
        assert_eq!(fs::read_to_string(root.join(APPS)).unwrap(), "{");
    }

    #[test]
    fn a_restore_is_over_once_its_apps_can_start() {
        let root = Folder::new("handoff");
        let mut record = record(&root);
        let fake = Fake::new(&root, &["old"]);
        let docker = fake.docker();
        let list = root.join(APPS);
        fs::create_dir_all(list.parent().unwrap()).unwrap();
        fs::write(&list, r#"{"ready":false,"apps":["one:store"]}"#).unwrap();
        record.change.retired = vec!["old".into()];
        record.complete(&[&root]).unwrap();
        fake.refuse("old", "busy");
        assert!(finish(&docker, &mut record).unwrap_err().to_string().contains("busy"));
        fake.refused.lock().unwrap().clear();
        // The list cannot be read or written now.
        fs::rename(&list, root.join("aside")).unwrap();
        fs::create_dir(&list).unwrap();
        assert!(finish(&docker, &mut record).is_err());
        assert_eq!(
            change::read(&root).unwrap().unwrap().state,
            State::Complete,
            "it is tried again"
        );
        fs::remove_dir(&list).unwrap();
        fs::rename(root.join("aside"), &list).unwrap();
        drop(record);
        let place = Place {
            state: root.to_path_buf(),
            ..Place::under(&root)
        };
        crate::install::rescue(&place, &docker, &crate::fake::FakeUnits::default(), "power").unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&list).unwrap()).unwrap();
        assert_eq!(saved, json!({ "ready": true, "apps": ["one:store"] }));
        assert!(change::read(&root).unwrap().is_none() && fake.running.lock().unwrap().is_empty());
    }
}

#[test]
fn an_app_restore_does_not_promise_a_safety_moment_while_opening() {
    let change = Change::new("a", None, "restore", json!({"app":"photos:store"}));
    assert_eq!(safety_moment(&change), None);
}
