//! Moving the data of all apps to another disk. The path that everybody uses stays the same, so every container, every
//! link and every setting goes on as before.
//!
//! Most of it is copied while the apps run. Then everything that uses the data stops, the rest is copied and compared, and
//! one single step decides: until then nothing happened, and from then on the new folder is what counts. Apps may have
//! written there as soon as that step is done, so whatever goes wrong later, the move is only ever finished and never taken
//! back. The old folder stays as it is until somebody removes it.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::backup;
use crate::change::{self, Change, Record, Undo, now};
use crate::disk::{self, Disk, Mount, mounts};
use crate::docker::{Docker, found};
use crate::files::{self, real};
use crate::guard::identifier;
use crate::history::keeper;
use crate::hold;
use crate::http::refuse;
use crate::install::{Page, answers, dashboard_answers, own, ports, running};
use crate::json::Json;
use crate::launch;
use crate::mirror::{self, Mirror};
use crate::package::require_spaces;
use crate::partial::{self, MARKER, Mark};
use crate::pause::{self, Pause};
use crate::place::{self, Place};
use crate::power::{self, CORE, Orbis, PROXY};
use crate::systemd::Units;
use crate::units::DISK;

/// Folders that a move left behind, until somebody removes them.
const OLD: &str = "old-app-data.json";
const REMOVAL: &str = "orbis-old-data-*.service";
/// The containers that use the data and run, for the day its disk is not there.
const HOLDERS: &str = "app-data-containers.json";
/// The disk was away, and not everything runs on it again yet.
const AWAY: &str = "app-data-away";
/// Where a disk is tried.
const PROBE: &str = ".orbis-check";
/// How long something may work without news.
const PATIENCE: Duration = Duration::from_secs(3600);
/// Whatever runs this long without a restart has started.
const STEADY: Duration = Duration::from_millis(if cfg!(test) { 20 } else { 5000 });

const SYSTEM: [&str; 16] = [
    "/bin",
    "/boot",
    "/etc",
    "/lib",
    "/lib32",
    "/lib64",
    "/proc",
    "/run",
    "/sbin",
    "/snap",
    "/sys",
    "/usr",
    "/var/lib/containerd",
    "/var/lib/containers",
    "/var/lib/docker",
    "/var/run",
];
/// Tests work there.
const TEMPORARY: &[&str] = if cfg!(test) { &[] } else { &["/dev", "/tmp", "/var/tmp"] };

pub fn is_move(change: &Change) -> bool {
    change.extra.get("kind") == Some(&json!("move"))
}

/// Which way the data goes. The usual place never changes, only what it shows.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Way {
    /// From the usual place to another disk.
    Out,
    /// From there to yet another one.
    On,
    /// Back to the usual place itself.
    Home,
}

/// Everything that is needed to finish a move, written down before the step that decides.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Switch {
    way: Way,
    home: PathBuf,
    /// The new folder, where it is in the end.
    new: Mark,
    /// What changes places with the usual one: the closed folder on the way out, and the new data on the way back.
    beside: PathBuf,
    /// The folder that was used until then, where it is in the end.
    old: Mark,
    bytes: u64,
    unit: PathBuf,
    /// What ran and has to run again.
    live: Vec<String>,
}

fn switch(change: &Change) -> Option<Switch> {
    serde_json::from_value(change.extra.get("switch")?.clone()).ok()
}

/// Whether the new folder is what counts by now. This reads the very thing that decides it, so it is right after any power
/// cut, and also while the new disk is not there.
pub fn is_ahead(state: &Path, change: &Change) -> io::Result<bool> {
    let Some(switch) = switch(change).filter(|_| is_move(change)) else {
        return Ok(false);
    };
    Ok(match switch.way {
        Way::Out => fs::symlink_metadata(&switch.beside).is_ok() && !disk::is_closed(&switch.beside),
        Way::On => Disk::read(state)?.is_some_and(|disk| disk.mark == switch.new),
        Way::Home => disk::is_closed(&switch.beside),
    })
}

/// Finishes a move that was cut short after the step that decides.
pub fn conclude(docker: &Docker, units: &dyn Units, record: &mut Record) -> io::Result<()> {
    let state = record.directory().to_owned();
    let switch = switch(&record.change).ok_or(io::ErrorKind::NotFound)?;
    if switch.way != Way::Home {
        if disk::is_closed(&switch.home) {
            disk::lock(&switch.home)?;
        }
        if disk::missing(&state).is_some()
            && let Err(error) = disk::attach(units, &state)
        {
            // Host goes on once it is there.
            eprintln!("{error}");
            fs::write(state.join(AWAY), "")?;
        }
    }
    // Without its disk only the dashboard starts, to say so.
    let shown = switch.way == Way::Home || disk::missing(&state).is_none();
    let mut waiting = Vec::new();
    for id in &switch.live {
        let Some(details) = found(docker.inspect(id))? else {
            continue;
        };
        let wanted = shown || details["Name"].text().trim_start_matches('/') == CORE;
        if wanted && docker.start(id).is_err() {
            waiting.push(id.clone());
        }
    }
    power::add_waiting_apps(&state, &waiting)?;
    settle(units, record, &switch, &[], &[])?;
    finish(&state, record)
}

/// Writes down what the move leaves, and makes it final.
fn settle(
    units: &dyn Units,
    record: &mut Record,
    switch: &Switch,
    failed: &[Failed],
    notes: &[String],
) -> io::Result<()> {
    let state = record.directory().to_owned();
    if switch.way == Way::Home {
        disk::forget(units, &state, &switch.unit)?;
    } else {
        files::save(&state.join(HOLDERS), &BTreeSet::from_iter(&switch.live))?;
    }
    let mut all = left(&state)?;
    all.retain(|one| one.mark.marker != switch.old.marker && one.mark.marker != switch.new.marker);
    all.push(Old {
        mark: switch.old.clone(),
        bytes: switch.bytes,
        at: now(),
        unwanted: false,
        reason: None,
    });
    files::save(&state.join(OLD), &all)?;
    record.complete_and(&[&switch.home, &state], |change| {
        change.notes.extend_from_slice(notes);
        change.extra.insert("failed".to_owned(), json!(failed));
        change.problems.clear();
        change.reason = None;
    })
}

/// What is left to do once the move is final. It can be repeated until all of it worked.
pub fn finish(state: &Path, record: &mut Record) -> io::Result<()> {
    partial::keep(state, &record.change.id)?;
    if let Some(switch) = switch(&record.change) {
        match switch.way {
            Way::Home => {
                disk::remove_closed(&switch.beside)?;
                disk::unmark(&switch.home)?;
            }
            // The usual place was a link. What it led to is the old copy, not the link.
            Way::Out if switch.beside.is_symlink() => change::remove(&switch.beside)?,
            _ => {}
        }
    }
    if let Some(root) = record.change.extra.get("root").and_then(Value::as_str) {
        pause::release(Path::new(root), &record.change.id);
    }
    record.settle()
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Old {
    #[serde(flatten)]
    mark: Mark,
    bytes: u64,
    /// When it stopped being the one in use.
    at: u64,
    /// Somebody wants it removed.
    #[serde(default)]
    unwanted: bool,
    /// Why it could not be removed.
    #[serde(default)]
    reason: Option<String>,
}

const CHANGED: &str = "The available app data changed. Check the options and choose again.";

fn recovery_id(disk: &Disk, old: Option<&Old>, replacement: Option<&Mark>) -> io::Result<String> {
    let mark = replacement.or_else(|| old.map(|one| &one.mark));
    let here = match mark {
        Some(mark) => Some(files::identity(&mark.path)?.ok_or_else(|| refuse(CHANGED))?),
        None => None,
    };
    let choice = (&disk.mark, old.map(|one| one.at), mark, here);
    Ok(crate::package::hex(Sha256::digest(serde_json::to_vec(&choice)?)))
}

/// Also those on disks that are not here now.
fn left(state: &Path) -> io::Result<Vec<Old>> {
    Ok(files::known(&state.join(OLD), 1 << 20)?.unwrap_or_default())
}

fn is_remote(mount: &Mount) -> bool {
    ["nfs", "nfs4", "cifs", "smb3", "smbfs", "9p", "ceph"].contains(&mount.kind.as_str())
}

fn there(path: &Path) -> &Path {
    path.ancestors().find(|path| path.is_dir()).unwrap_or(Path::new("/"))
}

/// Whether a disk keeps what apps need, tried in this folder.
fn probe(folder: &Path) -> io::Result<()> {
    let own = folder.join(PROBE);
    change::remove(&own)
        .and_then(|()| fs::create_dir(&own))
        .map_err(|error| refuse(format!("Nothing can be written to {}: {error}", folder.display())))?;
    let works = || -> io::Result<bool> {
        let file = own.join("file");
        fs::write(&file, "x")?;
        let root = unsafe { libc::geteuid() } == 0;
        let (user, group) = if root {
            (1000, 1001)
        } else {
            unsafe { (libc::geteuid(), libc::getegid()) }
        };
        std::os::unix::fs::chown(&file, Some(user), Some(group))?;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o640))?;
        symlink("file", own.join("link"))?;
        fs::hard_link(&file, own.join("same"))?;
        files::try_lock(&fs::File::open(&file)?)?;
        let info = fs::metadata(&file)?;
        Ok(
            (info.uid(), info.gid(), info.mode() & 0o7777, info.nlink()) == (user, group, 0o640, 2)
                && fs::read_link(own.join("link"))? == Path::new("file"),
        )
    };
    let result = works();
    let _ = change::remove(&own);
    if matches!(result, Ok(true)) {
        return Ok(());
    }
    Err(refuse(format!(
        "The disk at {} cannot keep the owners, rights and links that apps need. Choose a folder on a disk with ext4, XFS or Btrfs.",
        folder.display()
    )))
}

/// The folder as it was typed, without the part that Orbis adds itself.
fn typed(folder: &str) -> io::Result<PathBuf> {
    let folder = folder.trim();
    let path = Path::new(folder);
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err(refuse("Type the full path of a folder on this server, like /mnt/disk."));
    }
    if folder.contains([':', '\'', '"', '$', '\\', '`', '#', ',']) || folder.contains(char::is_control) {
        return Err(refuse(
            "Choose a folder without : ' \" $ \\ ` # or , in its path. Apps cannot use those.",
        ));
    }
    let mut base = real(path);
    while base.ends_with("app-data") {
        base.pop();
    }
    // What a link led to can have such a character as well.
    if base
        .to_str()
        .is_none_or(|text| text.contains([':', '\'', '"', '$', '\\', '`', '#', ',']))
    {
        return Err(refuse(format!(
            "Apps cannot use the path {}. Choose another folder.",
            base.display()
        )));
    }
    Ok(base)
}

struct Order {
    home: PathBuf,
    way: Way,
    /// The disk that is shown now.
    now: Option<Disk>,
    base: PathBuf,
    to: PathBuf,
    notes: Vec<String>,
}

struct Plan<'a> {
    order: Order,
    mirror: RefCell<Mirror>,
    new: Mark,
    pause: Pause<'a>,
    bytes: u64,
}

/// How well a container was before the move. Only that much is asked of it afterwards.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Level {
    Off,
    /// It runs, but not well.
    Ill,
    Up,
    Healthy,
}

fn level(details: &Value) -> Level {
    let state = &details["State"];
    match state["Health"]["Status"].text() {
        _ if state["Running"] != true => Level::Off,
        _ if state["Restarting"] == true => Level::Ill,
        "unhealthy" => Level::Ill,
        "healthy" => Level::Healthy,
        _ => Level::Up,
    }
}

/// A container that sees the data, whoever made it.
struct Holder {
    id: String,
    name: String,
    /// The app it belongs to, if it does.
    app: Option<String>,
    details: Value,
}

impl Holder {
    fn is_core(&self) -> bool {
        self.name == CORE
    }

    fn runs(&self) -> bool {
        level(&self.details) > Level::Off || self.details["State"]["Restarting"] == true
    }

    fn key(&self) -> &str {
        self.app.as_deref().unwrap_or(&self.name)
    }

    fn called(&self) -> &str {
        self.app.as_deref().map_or(&self.name, called)
    }
}

/// Something that does not run as well as before the move.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Failed {
    app: String,
    reason: String,
}

/// Whether this path goes through the usual place, even if that is a link.
fn passes(path: &Path, home: &Path) -> bool {
    path.ancestors().any(|path| match (path.parent(), path.file_name()) {
        (Some(above), Some(name)) => Some(name) == home.file_name() && Some(&*real(above)) == home.parent(),
        _ => false,
    })
}

pub struct Mover<'a> {
    pub place: &'a Place,
    pub docker: &'a Docker,
    pub units: &'a dyn Units,
    pub root: PathBuf,
    pub patience: Duration,
}

impl<'a> Mover<'a> {
    /// The usual place, as every container names it. It can be a link.
    fn home(&self) -> io::Result<PathBuf> {
        let core = found(self.docker.inspect(CORE))?.unwrap_or_default();
        let mut mounts = core["Mounts"].each();
        let named = mounts.find(|mount| mount["Destination"] == "/app-data");
        let named = named.map_or_else(
            || place::app_data(&self.root),
            |mount| PathBuf::from(mount["Source"].text()),
        );
        let above = named.parent().ok_or(io::ErrorKind::InvalidFilename)?;
        Ok(real(above).join(named.file_name().ok_or(io::ErrorKind::InvalidFilename)?))
    }

    /// Where apps keep their data now, if that is somewhere else than where Orbis looks for it.
    fn split(&self, home: &Path) -> Option<PathBuf> {
        let used = place::app_data(&self.root);
        (real(&used) != real(home)).then_some(used)
    }

    /// Everything that can be known at once, without changing anything.
    fn review(&self, folder: &str) -> io::Result<Order> {
        disk::require(&self.place.state)?;
        if own(self.docker, CORE, &self.root)?.is_none() {
            return Err(refuse("Orbis itself is missing. Install Orbis again first."));
        }
        let home = self.home()?;
        let (from, root) = (real(&home), real(&self.root));
        let base = typed(folder)?;
        let to = base.join("app-data");
        if self.units.busy(backup::UNITS) {
            return Err(refuse("Wait for the current backup to finish."));
        }
        if self.units.busy(REMOVAL) {
            return Err(refuse("Wait until the old copy of the app data is removed."));
        }
        if let Some(used) = self.split(&home) {
            return Err(refuse(format!(
                "Apps use {}, but Orbis looks for their data in {}. Use one folder for both first.",
                used.display(),
                home.display()
            )));
        }
        let now = Disk::read(&self.place.state)?;
        let way = match &now {
            Some(disk) if disk.mark.path == to => None,
            Some(_) if to == home => Some(Way::Home),
            Some(_) => Some(Way::On),
            None if to == from || to == home => None,
            None => Some(Way::Out),
        };
        let Some(way) = way else {
            return Err(refuse(format!("The app data is already in {}.", to.display())));
        };
        let within = |place: &Path| to.starts_with(place);
        let around = home.starts_with(&to) || root.starts_with(&to);
        if way != Way::Home && (within(&from) || within(&home) || around) {
            return Err(refuse(format!(
                "{} cannot be inside the app data it has now, or around it. Choose another folder.",
                to.display()
            )));
        }
        let own = [&self.place.state, &self.place.program].map(|path| real(path));
        let system = SYSTEM.iter().chain(TEMPORARY).map(PathBuf::from).chain(own);
        let inside = within(&root) && way != Way::Home && base != root;
        if inside || !within(&root) && system.into_iter().any(|place| within(&place)) || base == Path::new("/") {
            return Err(refuse(format!(
                "{} belongs to the system or to Orbis. Choose a folder of your own, like /mnt/disk.",
                base.display()
            )));
        }
        let mut notes = Vec::new();
        if way != Way::Home {
            self.is_free(&to)?;
            notes = self.disks(&from, &home, &to, now.is_some())?;
        }
        if way == Way::Out && !disk::can_close(home.parent().unwrap_or(&home)) {
            return Err(refuse(format!(
                "The disk at {} cannot protect the folder while another disk is away. Orbis needs ext4, XFS or Btrfs there.",
                home.display()
            )));
        }
        probe(there(&base))?;
        notes.extend(self.strangers(&home)?);
        Ok(Order {
            home,
            way,
            now,
            base,
            to,
            notes,
        })
    }

    fn is_free(&self, to: &Path) -> io::Result<()> {
        let old = left(&self.place.state)?;
        if old.iter().any(|one| one.mark.path == to && one.mark.is_here()) {
            return Err(refuse(format!(
                "{} still has the data from before an earlier move. Remove that old copy first, or choose another folder.",
                to.display()
            )));
        }
        match fs::symlink_metadata(to) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(refuse(format!("{} cannot be read: {error}", to.display()))),
            Ok(info) if info.is_dir() && fs::read_dir(to)?.next().is_none() => Ok(()),
            Ok(_) => Err(refuse(format!(
                "{} is there already and not empty. Rename or remove it, or choose another folder.",
                to.display()
            ))),
        }
    }

    fn disks(&self, from: &Path, home: &Path, to: &Path, shown: bool) -> io::Result<Vec<String>> {
        let mounts = mounts()?;
        let at = |place: &Path| mounts.iter().any(|mount| mount.place == place);
        if !shown && at(home) {
            return Err(refuse(format!(
                "A disk is mounted at {} itself, so nothing can be moved away from there. Mount it somewhere else and put a link to it at {}, then try again.",
                home.display(),
                home.display()
            )));
        }
        if at(to) {
            return Err(refuse(format!(
                "A disk is mounted at {} itself. Choose a folder on that disk, like {}.",
                to.display(),
                to.join("orbis").display()
            )));
        }
        let below = |mount: &&Mount| mount.place != from && mount.place.starts_with(from);
        if let Some(mount) = mounts.iter().find(below) {
            return Err(refuse(format!(
                "Another disk is mounted inside the app data, at {}. Unmount it first, or mount it outside the app data.",
                mount.place.display()
            )));
        }
        let table = fs::read_to_string(self.place.configuration.join("fstab")).unwrap_or_default();
        let lines = table.lines().filter(|line| !line.trim_start().starts_with('#'));
        let named: Vec<PathBuf> = lines
            .filter_map(|line| line.split_whitespace().nth(1))
            .map(|text| PathBuf::from(std::ffi::OsStr::from_bytes(&files::unescape(text, b'\\', 3, 8))))
            .collect();
        let mounted = |place: &PathBuf| mounts.iter().any(|mount| mount.place == real(place));
        if let Some(place) = named.iter().find(|place| to.starts_with(place) && !mounted(place)) {
            return Err(refuse(format!(
                "The disk for {} is not mounted right now. Mount it first, then try again.",
                place.display()
            )));
        }
        let Some(disk) = disk::of(&mounts, to) else {
            return Ok(Vec::new());
        };
        if !cfg!(test) && ["tmpfs", "ramfs", "overlay", "squashfs"].contains(&disk.kind.as_str()) {
            return Err(refuse(format!(
                "{} is not a real disk, and its files are gone after a restart. Choose a folder on a disk.",
                disk.place.display()
            )));
        }
        if disk.place == Path::new("/") || named.iter().any(|place| real(place) == disk.place) {
            return Ok(Vec::new());
        }
        if ["/media", "/run/media"]
            .iter()
            .any(|place| disk.place.starts_with(place))
        {
            return Err(refuse(format!(
                "The disk at {} is only there while somebody is signed in to this server. Add it to /etc/fstab first, so apps find their data after a restart.",
                disk.place.display()
            )));
        }
        Ok(vec![format!(
            "The disk at {} is not in /etc/fstab. Make sure it is mounted every time this server starts, or your apps stay off until it is.",
            disk.place.display()
        )])
    }

    /// All containers that see the data in any way: a part of it, all of it, or a folder around it.
    fn holders(&self, home: &Path) -> io::Result<Vec<Holder>> {
        let volumes = self.docker.volumes()?;
        let bound: HashMap<&str, &str> = volumes["Volumes"]
            .each()
            .filter_map(|volume| Some((volume["Name"].as_str()?, volume["Options"]["device"].as_str()?)))
            .collect();
        let from = real(home);
        let mut holders = Vec::new();
        for container in self.docker.list()? {
            let Some(details) = found(self.docker.inspect(&container.id))? else {
                continue;
            };
            let sees = details["Mounts"].each().any(|mount| {
                let device = bound.get(mount["Name"].text()).copied();
                let path = Path::new(device.unwrap_or(mount["Source"].text()));
                let place = real(path);
                path.is_absolute()
                    && (passes(path, home)
                        || [home, &from]
                            .iter()
                            .any(|home| place.starts_with(home) || home.starts_with(&place)))
            });
            if sees {
                let managed = container.label("runtipi.managed") == Some("true");
                holders.push(Holder {
                    name: details["Name"].text().trim_start_matches('/').to_owned(),
                    app: container.label("runtipi.appurn").filter(|_| managed).map(str::to_owned),
                    id: container.id,
                    details,
                });
            }
        }
        holders.sort_by_key(|one| {
            let started = one.details["State"]["StartedAt"].text().to_owned();
            (!one.is_core(), started)
        });
        Ok(holders)
    }

    /// Containers that Orbis does not manage stop and start with the apps. Whoever has them wants to know that.
    fn strangers(&self, home: &Path) -> io::Result<Vec<String>> {
        let mut notes = Vec::new();
        let from = real(home);
        for one in self.holders(home)? {
            let mut mounts = one.details["Mounts"]
                .each()
                .map(|mount| Path::new(mount["Source"].text()));
            if from != home && mounts.any(|path| real(path).starts_with(&from) && !passes(path, home)) {
                return Err(refuse(format!(
                    "{} names {} itself, and {} is only a link to it. Give it the path {} first, then try again.",
                    one.called(),
                    from.display(),
                    home.display(),
                    home.display()
                )));
            }
            if one.app.is_none() && !one.is_core() && one.runs() {
                notes.push(format!(
                    "The container {} sees the app data as well. It stops and starts again together with the apps.",
                    one.name
                ));
            }
        }
        Ok(notes)
    }

    /// What a move to this folder would mean, without doing it.
    pub fn check(&self, folder: &str) -> io::Result<Value> {
        let order = self.review(folder)?;
        let mounts = mounts()?;
        Ok(json!({
            "from": order.now.map_or_else(|| real(&order.home), |disk| disk.mark.path),
            "to": order.to,
            "disk": disk::of(&mounts, &order.to).map(|disk| &disk.place),
            "free": crate::package::free_space(there(&order.to))?,
            "notes": order.notes,
        }))
    }

    /// `send` gives the work to the unit it is told, for the change with this identifier.
    pub fn begin(&self, folder: &str, send: impl FnOnce(&str, &str) -> io::Result<()>) -> io::Result<Value> {
        let order = self.review(folder)?;
        let version = crate::cli::installed(&self.root);
        let extra = json!({
            "kind": "move",
            "root": real(&self.root),
            "source": order.now.map_or_else(|| real(&order.home), |disk| disk.mark.path),
            "target": order.to,
            "base": order.base,
        });
        let id = identifier();
        let change = Change::new(&id, Some(version.clone()), &version, extra);
        launch::start(self.place, self.docker, self.units, change, |unit| send(unit, &id))?;
        self.status()
    }

    pub fn cancel(&self, id: &str) -> io::Result<Value> {
        let change = change::read(&self.place.state)?.filter(|change| is_move(change) && change.id == id);
        if change.is_none() {
            return Err(refuse("This move is over."));
        }
        launch::interrupt(self.place, self.units, id)?;
        self.status()
    }

    /// Where the data is, how the newest move goes or went, and what earlier ones left.
    pub fn status(&self) -> io::Result<Value> {
        let state = &self.place.state;
        let home = self.home()?;
        let disk = Disk::read(state)?;
        let missing = disk.as_ref().filter(|disk| !disk.is_shown());
        let data = disk.as_ref().map_or_else(|| real(&home), |disk| disk.mark.path.clone());
        let change = change::read(state)?.or_else(|| launch::last(state)).filter(is_move);
        let mut failed: Vec<Failed> = change
            .as_ref()
            .and_then(|change| serde_json::from_value(change.extra.get("failed")?.clone()).ok())
            .unwrap_or_default();
        if !failed.is_empty() {
            let holders = self.holders(&home)?;
            let well = |one: &Holder| level(&one.details) >= Level::Up;
            failed.retain(|failed| holders.iter().any(|one| one.key() == failed.app && !well(one)));
        }
        let told = |change: &Change| {
            json!({
                "id": change.id,
                "state": change.state,
                "step": change.step,
                "percent": change.percent,
                "reason": change.problems.first().or(change.reason.as_ref()),
                "notes": change.notes,
                "failed": failed,
                "from": change.extra.get("source"),
                "to": change.extra.get("target"),
                "started": change.extra.get("started"),
                "changed": change.until,
            })
        };
        let removing = self.units.busy(REMOVAL);
        let old = left(state)?.into_iter().filter(|old| old.mark.is_here()).map(|old| {
            json!({
                "path": old.mark.path, "bytes": old.bytes, "since": old.at,
                "removing": removing && old.unwanted, "reason": old.reason,
            })
        });
        let missing = missing.map(|disk| -> io::Result<Value> {
            let old = self.newest(disk)?;
            let replacement = self.replaced(disk);
            Ok(json!({
                "path": disk.mark.path,
                "reason": disk.words(state),
                "replaced": replacement.is_some(),
                "copyId": replacement.as_ref().map(|mark| recovery_id(disk, None, Some(mark))).transpose()?,
                "since": old.as_ref().map(|old| old.at),
                "fallbackId": recovery_id(disk, old.as_ref(), None)?,
            }))
        });
        Ok(json!({
            "folder": data.parent().filter(|_| data.ends_with("app-data")).unwrap_or(&data),
            "path": data,
            "home": home,
            "split": self.split(&home),
            "missing": missing.transpose()?,
            "move": change.as_ref().map(told),
            "old": old.collect::<Vec<_>>(),
        }))
    }

    pub fn run(&self, id: &str) -> io::Result<()> {
        let mut record = Record::claim(&self.place.state, id)?;
        if !is_move(&record.change) {
            return Err(refuse("This move is no longer wanted."));
        }
        let prepare = |record: &mut Record| self.prepare(record);
        let (plan, _held) = record.carry_out(self.docker, self.units, prepare, |record, plan| {
            self.switch(record, plan)
        })?;
        let result = finish(&self.place.state, &mut record);
        drop(plan);
        result
    }

    /// Copies while everything runs, and again what changed meanwhile, so little is left for later.
    fn prepare(&self, record: &mut Record) -> io::Result<Plan<'a>> {
        record.step("prepare", PATIENCE)?;
        let base = record.change.extra.get("base").and_then(Value::as_str);
        let base = base.unwrap_or_default().to_owned();
        let home = self.home()?;
        for path in disk::tried(home.parent().unwrap_or(&home)) {
            record.can_undo(Undo::RemoveClosed { path })?;
        }
        record.can_undo(Undo::Path {
            path: there(&typed(&base)?).join(PROBE),
            copy: None,
        })?;
        let order = self.review(&base)?;
        let hold = self.root.join(pause::HOLD);
        record.can_undo(Undo::Path { path: hold, copy: None })?;
        let pause = Pause::moving(self.docker, &self.root, &record.change.id)?;
        let from = real(&order.home);
        let size = mirror::measure(&from, &mut news(record, None, None))?;
        require_spaces(&[(&order.to, size.bytes)])?;
        require_files(there(&order.to), size.files)?;
        partial::clear(&self.place.state)?;
        let place = order.base.join(format!(".orbis-app-data-{}", record.change.id));
        let (copy, new) = partial::begin(&self.place.state, &record.change.id, &place, &order.to)?;
        if size.attributes && !mirror::keeps_attributes(&place) {
            return Err(refuse(format!(
                "The disk at {} cannot keep the access lists and attributes that some app files have. Choose a folder on a disk with ext4, XFS or Btrfs.",
                order.base.display()
            )));
        }
        let mounts = mounts()?;
        let remote = disk::of(&mounts, &from).is_some_and(is_remote);
        let mut mirror = Mirror::new(&from, &place, copy, &self.place.state, remote)?;
        record.step("copy", PATIENCE)?;
        let room = Some(&*place);
        mirror.pass(true, &mut news(record, Some(size.bytes), room))?;
        if mirror.written {
            record.step("compare", PATIENCE)?;
            mirror.compare(&mut news(record, Some(size.bytes), room))?;
        }
        record.step("again", PATIENCE)?;
        mirror.pass(true, &mut news(record, None, room))?;
        pause.still()?;
        Ok(Plan {
            order,
            mirror: mirror.into(),
            new,
            pause,
            bytes: size.bytes,
        })
    }

    fn switch(&self, record: &mut Record, plan: &Plan) -> io::Result<()> {
        let (order, id) = (&plan.order, record.change.id.clone());
        let (home, state) = (&order.home, &self.place.state);
        Orbis::new(self.docker, self.units, Some(self.root.clone()), state, 30).stop_other_updates(&id);
        backup::give_way(&self.root, self.docker, self.units);
        plan.pause.check()?;
        self.strangers(home)?;
        let answers_now = || {
            let proxy = found(self.docker.inspect(PROXY))?;
            io::Result::Ok(answers(&ports(&self.root, proxy.as_ref()), Page::Dashboard))
        };
        let answered = answers_now()?;
        if self.home()? != *home || Disk::read(state)? != order.now {
            return Err(refuse("Orbis was changed during the move. Try again."));
        }
        let mut holders = self.holders(home)?;
        holders.retain(Holder::runs);
        let ids = |core: bool| -> Vec<String> {
            let some = holders.iter().filter(|one| one.is_core() == core);
            some.map(|one| one.id.clone()).collect()
        };
        let (core, others) = (ids(true), ids(false));
        record.write(|change| {
            if !core.is_empty() {
                change.undo.push(Undo::StartContainers {
                    names: vec![CORE.to_owned()],
                });
            }
            if !others.is_empty() {
                change.undo.push(Undo::StartContainers { names: others.clone() });
            }
        })?;
        record.step("stop", Duration::from_secs(900))?;
        backup::stop_all(self.docker, &others)?;
        let mut mirror = plan.mirror.borrow_mut();
        let room = Some(plan.new.path.as_path());
        record.step("rest", PATIENCE)?;
        mirror.pass(false, &mut news(record, None, room))?;
        record.step("switch", PATIENCE)?;
        for id in &core {
            self.docker
                .halt(id, 30)
                .map_err(|error| refuse(format!("The dashboard could not be stopped: {error}")))?;
        }
        if let Some(name) = writer(&real(home)) {
            return Err(refuse(format!(
                "The program {name} on this server has a file of the app data open for writing. Stop it, then try again."
            )));
        }
        mirror.pass(false, &mut news(record, None, room))?;
        mirror.verify(&mut news(record, None, room))?;
        drop(mirror);

        let switch = self.commit(record, plan, [core, others].concat())?;
        let (failed, notes) = self.start(record, &holders, answered)?;
        let notes = [order.notes.clone(), notes].concat();
        settle(self.units, record, &switch, &failed, &notes)
    }

    /// Everything before the last step in here can be taken back, and nothing after it.
    fn commit(&self, record: &mut Record, plan: &Plan, live: Vec<String>) -> io::Result<Switch> {
        let Order { home, way, now, to, .. } = &plan.order;
        let (state, id) = (&self.place.state, record.change.id.clone());
        let unit = self.place.units.join(DISK);
        let mut new = plan.new.clone();
        let beside = match way {
            Way::Out => home.with_file_name(format!("app-data.before-{}", id.get(..8).unwrap_or(&id))),
            Way::On => PathBuf::new(),
            Way::Home => new.path.clone(),
        };
        if *way != Way::Home {
            // An empty folder may be there already, and gives way.
            files::rename(&new.path, to)?;
            files::certain(to)?;
        }
        new.path.clone_from(to);
        let old = if let Some(disk) = now {
            disk.mark.clone()
        } else {
            let from = real(home);
            record.can_undo(Undo::Path {
                path: from.join(MARKER),
                copy: None,
            })?;
            let mut mark = Mark::make(&from)?;
            if !home.is_symlink() {
                mark.path.clone_from(&beside);
            }
            mark
        };
        let switch = Switch {
            way: *way,
            home: home.clone(),
            new: new.clone(),
            beside: beside.clone(),
            old,
            bytes: plan.bytes,
            unit: unit.clone(),
            live: live.clone(),
        };
        record.write(|change| {
            change.extra.insert("switch".to_owned(), json!(switch));
            // Docker can start them again by itself when the server restarts in between.
            change.writers = live;
            change.written = vec![home.clone()];
            if now.is_some() {
                change.undo.push(Undo::ShowDisk { home: home.clone() });
            }
        })?;
        let shown = Disk::new(home, new)?;
        match way {
            Way::Out => {
                record.can_undo(Undo::RemoveClosed { path: beside.clone() })?;
                disk::close(&beside, &real(home), to)?;
                for path in [&unit, &state.join(disk::SCRIPT)] {
                    record.keep(path)?;
                }
                record.can_undo(Undo::DisableUnits {
                    units: vec![DISK.to_owned()],
                })?;
                disk::enable(self.units, state, &unit, to)?;
                shown.write(state)?;
                change::flush(to)?;
                disk::exchange(home, &beside)?;
                // Nothing was started yet, so here it can still be exchanged once more.
                let result = disk::lock(home).and_then(|()| disk::attach(self.units, state));
                result.or_else(|error| {
                    disk::detach(self.units, home)?;
                    disk::unlock(home)?;
                    disk::exchange(home, &beside)?;
                    Err(error)
                })?;
            }
            Way::On => {
                record.keep(&unit)?;
                disk::enable(self.units, state, &unit, to)?;
                disk::detach(self.units, home)?;
                change::flush(to)?;
                shown.write(state)?;
                disk::attach(self.units, state).or_else(|error| {
                    now.as_ref().map_or(Ok(()), |now| now.write(state))?;
                    Err(error)
                })?;
            }
            Way::Home => {
                disk::detach(self.units, home)?;
                change::flush(&beside)?;
                disk::unlock(home)?;
                disk::exchange(home, &beside)?;
                disk::forget(self.units, state, &unit)?;
            }
        }
        Ok(switch)
    }

    /// Starts everything that ran before, and waits until it runs as well as it did. Returns what does not.
    fn start(&self, record: &mut Record, holders: &[Holder], answered: bool) -> io::Result<(Vec<Failed>, Vec<String>)> {
        let mut notes = Vec::new();
        record.step("start", self.patience * 4)?;
        if holders.iter().any(Holder::is_core) {
            let up = || {
                self.docker.revive(CORE)?;
                self.docker.wait_healthy(CORE, self.patience)
            };
            if let Err(error) = up().or_else(|_| self.docker.halt(CORE, 30).and_then(|()| up())) {
                notes.push(format!("The dashboard did not start again: {error}"));
            } else if answered {
                record.step("check", Duration::from_secs(300))?;
                let proxy = found(self.docker.inspect(PROXY))?;
                // Sentinel can have the address by now, if the proxy is gone for a reason of its own.
                if proxy.as_ref().is_some_and(running)
                    && !dashboard_answers(self.docker, &ports(&self.root, proxy.as_ref()))
                {
                    notes.push("The dashboard runs but does not answer at the usual address.".to_owned());
                }
            }
        }
        record.step("apps", PATIENCE)?;
        let mut failed: Vec<Failed> = Vec::new();
        for (holder, reason) in self.watch(holders) {
            if !failed.iter().any(|one| one.app == holder.key()) {
                failed.push(Failed {
                    app: holder.key().to_owned(),
                    reason,
                });
            }
        }
        Ok((failed, notes))
    }

    /// Starts these containers and sees whether each gets as well as it was. Returns those that do not, and why.
    fn watch<'h>(&self, holders: &'h [Holder]) -> Vec<(&'h Holder, String)> {
        let mut problems = Vec::new();
        let mut waiting: Vec<(&Holder, Instant)> = Vec::new();
        for one in holders.iter().filter(|one| !one.is_core()) {
            // Whatever had its port or its files may just be ending.
            match files::retry(STEADY, 500, || self.docker.start(&one.id)) {
                Ok(()) => waiting.push((one, Instant::now() + self.patience.min(patience(&one.details)))),
                Err(error) => problems.push((one, error.to_string())),
            }
        }
        let mut steady: BTreeMap<&str, (String, Instant)> = BTreeMap::new();
        while !waiting.is_empty() {
            waiting.retain(|(one, until)| {
                let details = self.docker.inspect(&one.id).unwrap_or_default();
                let (state, now) = (&details["State"], level(&details));
                if now == Level::Off {
                    let again = details["RestartCount"].as_u64().unwrap_or(0) > 0;
                    if state["ExitCode"] == 0 && !again {
                        // It did what it had to do.
                        return false;
                    }
                }
                if now < Level::Up {
                    steady.remove(&*one.id);
                } else {
                    let started = state["StartedAt"].text();
                    let since = steady
                        .entry(&one.id)
                        .or_insert_with(|| (started.to_owned(), Instant::now()));
                    if since.0 != started {
                        *since = (started.to_owned(), Instant::now());
                    }
                    if since.1.elapsed() >= STEADY && now >= level(&one.details) {
                        return false;
                    }
                }
                if Instant::now() < *until {
                    return true;
                }
                if level(&one.details) >= Level::Up {
                    let what = if now >= Level::Up {
                        "It runs, but its own check does not say that it works."
                    } else {
                        "It does not stay on."
                    };
                    problems.push((one, format!("{what} {}", self.docker.last_words(&one.id))));
                }
                false
            });
            std::thread::sleep(STEADY / 10);
        }
        problems
    }

    /// The newest folder that an earlier move left and that is still there.
    fn newest(&self, disk: &Disk) -> io::Result<Option<Old>> {
        let mut old = left(&self.place.state)?;
        old.retain(|one| one.mark.marker != disk.mark.marker && one.mark.is_here());
        Ok(old.into_iter().max_by_key(|one| one.at))
    }

    /// Another disk in the place of the missing one, with a copy of everything that somebody made by hand.
    fn replaced(&self, disk: &Disk) -> Option<Mark> {
        let there = partial::marker(&disk.mark.path)? == disk.mark.marker && !disk.is_near();
        there.then(|| Mark::make(&disk.mark.path).ok()).flatten()
    }

    /// Goes on with what is there instead of the missing disk, because somebody decided so. `copy` is the one that was
    /// made by hand. Otherwise it is the data from before the last move, or nothing at all. The missing disk is only an old
    /// copy from then on, so there are never two that count.
    pub fn go_on(&self, body: &Value) -> io::Result<Value> {
        let (Some(copy), Some(id)) = (body["copy"].as_bool(), body["id"].as_str()) else {
            return Err(refuse("Reload the page and confirm which app data to use."));
        };
        let state = &self.place.state;
        let _held = hold::attempt(state, hold::SOON)?.ok_or_else(|| refuse(launch::BUSY))?;
        if change::read(state)?.is_some() {
            return Err(refuse(launch::BUSY));
        }
        let disk = disk::missing(state).ok_or_else(|| refuse("The disk with the app data is there."))?;
        let home = &disk.home;
        let (next, replacement) = if copy {
            (None, Some(self.replaced(&disk).ok_or_else(|| refuse(CHANGED))?))
        } else {
            (self.newest(&disk)?, None)
        };
        if id != recovery_id(&disk, next.as_ref(), replacement.as_ref())? {
            return Err(refuse(CHANGED));
        }
        fs::write(state.join(AWAY), "")?;
        if let Some(mark) = replacement {
            Disk::new(home, mark)?.write(state)?;
            disk::attach(self.units, state)?;
            return self.status();
        }
        for one in self.holders(home)?.iter().filter(|one| one.runs()) {
            self.docker.halt(&one.id, 30)?;
        }
        disk::detach(self.units, home)?;
        if next.as_ref().is_some_and(|old| !old.mark.is_here()) {
            return Err(refuse(CHANGED));
        }
        let mut old = left(state)?;
        old.retain(|one| {
            Some(&one.mark) != next.as_ref().map(|next| &next.mark) && one.mark.marker != disk.mark.marker
        });
        old.push(Old {
            mark: disk.mark.clone(),
            bytes: 0,
            at: now(),
            unwanted: false,
            reason: None,
        });
        files::save(&state.join(OLD), &old)?;
        let unit = self.place.units.join(DISK);
        // It was cut short after this the last time if the usual place has data already.
        if disk::is_closed(home) {
            match next {
                Some(next) if next.mark.path.parent() == home.parent() => {
                    disk::unlock(home)?;
                    disk::exchange(home, &next.mark.path)?;
                    disk::remove_closed(&next.mark.path)?;
                }
                Some(next) => {
                    disk::enable(self.units, state, &unit, &next.mark.path)?;
                    Disk::new(home, next.mark)?.write(state)?;
                    disk::attach(self.units, state)?;
                    return self.status();
                }
                None => {
                    disk::unlock(home)?;
                    for item in files::items(home) {
                        change::remove(&item.path())?;
                    }
                }
            }
        }
        disk::forget(self.units, state, &unit)?;
        disk::unmark(home)?;
        self.status()
    }

    /// Whether this copy can go. Nothing may use it any more.
    fn removable(&self, path: &Path) -> io::Result<Mark> {
        let old = left(&self.place.state)?.into_iter().find(|old| old.mark.path == path);
        let mark = old
            .map(|old| old.mark)
            .filter(Mark::is_here)
            .ok_or_else(|| refuse("This copy is not there any more."))?;
        if change::read(&self.place.state)?.is_some() {
            return Err(refuse(launch::BUSY));
        }
        disk::require(&self.place.state)?;
        let history = real(&keeper::place(&self.root)?);
        if files::within(&history, path)? {
            return Err(refuse("This copy holds your backup history, so it cannot be removed."));
        }
        if files::within(path, &history)? {
            return Err(refuse(
                "This copy is inside your backup history, so it cannot be removed.",
            ));
        }
        let home = self.home()?;
        let used = [real(&home), home, place::app_data(&self.root), real(&self.root)];
        let shown = Disk::read(&self.place.state)?.is_some_and(|disk| disk.mark.marker == mark.marker);
        let overlaps = |used: &PathBuf| used.starts_with(path) || path.starts_with(used);
        if shown || real(path) != path || used[..3].iter().any(overlaps) || used[3].starts_with(path) {
            return Err(refuse(format!(
                "{} is in use again, so it was not removed.",
                path.display()
            )));
        }
        if let Some(mount) = mounts()?.iter().find(|mount| mount.place.starts_with(path)) {
            return Err(refuse(format!(
                "Another disk is mounted at {}. Unmount it first.",
                mount.place.display()
            )));
        }
        for container in self.docker.list()? {
            let details = found(self.docker.inspect(&container.id))?.unwrap_or_default();
            let mut sources = details["Mounts"]
                .each()
                .map(|mount| real(Path::new(mount["Source"].text())));
            if sources.any(|source| source.starts_with(path)) {
                let name = container.names.first().unwrap_or(&container.id).trim_start_matches('/');
                return Err(refuse(format!(
                    "The container {name} still uses {}. Remove or change it first.",
                    path.display()
                )));
            }
        }
        Ok(mark)
    }

    /// Only after somebody confirmed it. `send` gives the work to the unit it is told.
    pub fn remove(&self, path: &str, send: impl FnOnce(&str) -> io::Result<()>) -> io::Result<Value> {
        if self.units.busy(REMOVAL) {
            return Err(refuse("An old copy is already being removed."));
        }
        self.removable(Path::new(path))?;
        self.note(Path::new(path), true, None)?;
        send(&REMOVAL.replace('*', &identifier()))?;
        self.status()
    }

    pub fn remove_now(&self, path: &str) -> io::Result<()> {
        let path = Path::new(path);
        let remove = |_held| self.removable(path)?.delete(path);
        if let Err(error) = keeper::hold_place(&self.place.state).and_then(remove) {
            self.note(path, false, Some(error.to_string()))?;
            return Err(error);
        }
        let mut all = left(&self.place.state)?;
        all.retain(|old| old.mark.path != path);
        files::save(&self.place.state.join(OLD), &all)
    }

    fn note(&self, path: &Path, unwanted: bool, reason: Option<String>) -> io::Result<()> {
        let mut all = left(&self.place.state)?;
        for old in all.iter_mut().filter(|old| old.mark.path == path) {
            old.unwanted = unwanted;
            old.reason.clone_from(&reason);
        }
        files::save(&self.place.state.join(OLD), &all)
    }

    fn available(&self, disk: Option<&Disk>) -> io::Result<Option<fs::File>> {
        let state = &self.place.state;
        let Some(power) = hold::idle(state)? else {
            return Ok(None);
        };
        if change::read(state)?.is_some()
            || Disk::read(state)?.as_ref() != disk
            || !self
                .units
                .active_within(backup::UNITS, Duration::from_secs(1))?
                .is_empty()
        {
            return Ok(None);
        }
        Ok(Some(power))
    }

    pub(crate) fn bring_back(&self, disk: Option<&Disk>) -> io::Result<bool> {
        let state = &self.place.state;
        let away = state.join(AWAY);
        if change::read(state)?.is_some() {
            return Ok(false);
        }
        if let Some(disk) = disk
            && !disk.check_shown()?
        {
            let missing = disk::returning::missing_reason(disk);
            let Some(power) = self.available(Some(disk))? else {
                return Ok(false);
            };
            if !away.exists() || away.metadata()?.len() != 0 {
                files::replace(&away, b"", 0o600)?;
            }
            if cfg!(test) {
                if !disk.is_near() {
                    return Ok(false);
                }
                disk::attach(self.units, state)?;
            } else {
                if let Some(reason) = missing {
                    disk::report(state, disk, &reason)?;
                    return Ok(false);
                }
                let result = disk::probe("recover", &disk.mark.marker, 5).map_err(|e| {
                    refuse(format!(
                        "Could not reconnect the app data at {}. {e} Check the disk and its mount settings.",
                        disk.mark.path.display()
                    ))
                })?;
                if !result.is_empty() {
                    return Err(refuse(result));
                }
            }
            drop(power);
            if !disk.is_shown() {
                return Err(refuse(
                    "The app data disk did not answer. Check the disk and its connection.",
                ));
            }
        }
        if let Some(disk) = disk {
            disk::returning::observe(state, disk)?;
        }
        if !away.exists() {
            return Ok(true);
        }
        let home = self.home()?;
        let holders = self.holders(&home)?;
        let wanted: BTreeSet<String> = files::known(&state.join(HOLDERS), 1 << 20)?.unwrap_or_default();
        let Some(power) = self.available(disk)? else {
            return Ok(false);
        };
        let mut pending: BTreeSet<String> = if away.metadata()?.len() == 0 {
            let mut ids = BTreeSet::new();
            for one in &holders {
                if one.runs() || wanted.contains(&one.id) {
                    ids.insert(one.id.clone());
                }
            }
            files::save(&state.join(HOLDERS), &ids)?;
            files::save(&away, &ids)?;
            ids
        } else {
            files::known(&away, 1 << 20)?.unwrap_or_default()
        };
        drop(power);
        let mut failed = None;
        for one in holders {
            if !pending.contains(&one.id) {
                continue;
            }
            if disk.is_some_and(|disk| !disk.is_shown()) {
                return Err(refuse("The app data disk stopped responding. Check its connection."));
            }
            let Some(_power) = self.available(disk)? else {
                return Ok(false);
            };
            let orbis = Orbis::new(self.docker, self.units, Some(self.root.clone()), state, 30);
            if !one.is_core() || orbis.intent() == "on" {
                let docker = self.docker.within(Duration::from_secs(5));
                let restart = || {
                    if one.runs() {
                        docker.stop(&one.id, 3)?;
                    }
                    if disk.is_some_and(|disk| !disk.is_shown()) {
                        return Err(refuse("The app data disk stopped responding. Check its connection."));
                    }
                    docker.start(&one.id)
                };
                if let Err(error) = found(restart()) {
                    failed = Some(refuse(format!("{} could not start. {error}", one.called())));
                    continue;
                }
            }
            pending.remove(&one.id);
            files::save(&away, &pending)?;
        }
        if let Some(error) = failed {
            return Err(error);
        }
        let Some(_power) = self.available(disk)? else {
            return Ok(false);
        };
        change::remove(&away)?;
        Ok(true)
    }

    pub fn watch_disk(&self) -> io::Result<()> {
        let state = &self.place.state;
        let disk = Disk::read(state)?;
        if !self.bring_back(disk.as_ref())? || disk.is_none() {
            return Ok(());
        }
        let path = state.join("app-data-users.json");
        let before: HashMap<String, bool> = files::known(&path, 1 << 20)?.unwrap_or_default();
        let mut seen = before.clone();
        self.remember(&mut seen)?;
        if seen != before {
            files::save(&path, &seen)?;
        }
        Ok(())
    }

    /// Writes down which containers run on the data. Docker stops them all when the server shuts down, which means nothing.
    pub(crate) fn remember(&self, seen: &mut HashMap<String, bool>) -> io::Result<()> {
        let path = self.place.state.join(HOLDERS);
        let before: BTreeSet<String> = files::known(&path, 1 << 20)?.unwrap_or_default();
        let list = self.docker.list()?;
        if list.iter().any(|one| !seen.contains_key(&one.id)) {
            let holders = self.holders(&self.home()?)?;
            *seen = list.iter().map(|one| (one.id.clone(), false)).collect();
            seen.extend(holders.into_iter().map(|one| (one.id, true)));
        }
        let runs = list
            .iter()
            .filter(|one| !one.stopped() && seen.get(&one.id) == Some(&true));
        let now: BTreeSet<String> = runs.map(|one| one.id.clone()).collect();
        if now == before || !before.is_subset(&now) && !self.units.busy("docker.service") {
            return Ok(());
        }
        let disk = Disk::read(&self.place.state)?;
        if disk.as_ref().is_none_or(|disk| !disk.is_shown()) {
            return Ok(());
        }
        let Some(_power) = self.available(disk.as_ref())? else {
            return Ok(());
        };
        files::save(&path, &now)
    }
}

/// How long a container may take to say that it works.
fn patience(details: &Value) -> Duration {
    let check = &details["Config"]["Healthcheck"];
    let time = |key: &str, usual: u64| {
        let nanoseconds = check[key].as_u64().filter(|value| *value > 0);
        nanoseconds.map_or(usual, |value| value / 1_000_000_000)
    };
    let tries = check["Retries"].as_u64().filter(|value| *value > 0).unwrap_or(3);
    let round = time("Interval", 30) + time("Timeout", 30);
    Duration::from_secs((time("StartPeriod", 0) + round * (tries + 1) + 30).clamp(90, 900))
}

/// A program of this server, outside of any container that was stopped, that can still write to a file in this folder.
fn writer(folder: &Path) -> Option<String> {
    for process in files::items("/proc") {
        let name = process.file_name().to_string_lossy().into_owned();
        if !name.bytes().all(|byte| byte.is_ascii_digit()) || name == std::process::id().to_string() {
            continue;
        }
        for file in files::items(process.path().join("fd")) {
            if !fs::read_link(file.path()).is_ok_and(|path| path.starts_with(folder)) {
                continue;
            }
            let about = fs::read_to_string(process.path().join("fdinfo").join(file.file_name())).unwrap_or_default();
            let flags = about.lines().find_map(|line| line.strip_prefix("flags:"));
            let flags = flags
                .and_then(|flags| u32::from_str_radix(flags.trim(), 8).ok())
                .unwrap_or(0);
            if flags & libc::O_ACCMODE as u32 != 0 {
                let called = fs::read_to_string(process.path().join("comm")).unwrap_or_default();
                return Some(format!("{} ({name})", called.trim()));
            }
        }
    }
    None
}

fn retry_delay(seconds: u64) -> u64 {
    (seconds * 2).min(120)
}

/// What the dashboard may ask for.
pub struct Desk {
    root: PathBuf,
    place: Place,
    docker: Docker,
    units: Box<dyn Units>,
    program: PathBuf,
}

impl Desk {
    pub fn new(root: &Path, state: PathBuf, docker: Docker, units: Box<dyn Units>, program: PathBuf) -> Self {
        let place = Place {
            state,
            ..Place::default()
        };
        Self {
            root: root.to_owned(),
            place,
            docker,
            units,
            program,
        }
    }

    /// Finishes what a move left, and starts the apps once their disk is back. Never returns.
    pub fn keep(&self) {
        let mut delay = 5;
        loop {
            match self.look_after() {
                Ok(()) => delay = 5,
                Err(error) => {
                    eprintln!("{error}");
                    delay = retry_delay(delay);
                }
            }
            std::thread::sleep(Duration::from_secs(delay));
        }
    }

    fn look_after(&self) -> io::Result<()> {
        let state = &self.place.state;
        if partial::is_due(state) && !self.units.busy(REMOVAL) {
            let words = [&*self.program.to_string_lossy(), "app-data-work", "clear", "unfinished"].map(str::to_owned);
            let _ = self.units.detach(&REMOVAL.replace('*', &identifier()), &words);
        }
        let disk = Disk::read(state)?;
        if change::read(state)?.is_some() || disk.is_none() && !state.join(AWAY).exists() {
            return Ok(());
        }
        let reason = match disk::probe("watch", "disk", 20) {
            Ok(message) if message.is_empty() => return Ok(()),
            Ok(message) => message,
            Err(error) => format!("Orbis could not check the app data. {error} Check the disk and its connection."),
        };
        if let Some(disk) = disk {
            disk::report(state, &disk, &reason)?;
        }
        Err(refuse(reason))
    }

    fn mover(&self) -> Mover<'_> {
        Mover {
            place: &self.place,
            docker: &self.docker,
            units: &*self.units,
            root: self.root.clone(),
            patience: Duration::ZERO,
        }
    }

    pub fn answer(&self, method: &str, path: &str, body: &Value) -> io::Result<Value> {
        let mover = self.mover();
        let send = |unit: &str, action: &str, what: &str| {
            let words = [&*self.program.to_string_lossy(), "app-data-work", action, what].map(str::to_owned);
            self.units.detach(unit, &words)
        };
        let (folder, copy) = (body["folder"].text(), body["path"].text());
        match (method, path) {
            ("GET", "/v1/app-data") if self.place.state.join(disk::SCRIPT).exists() => {
                Ok(serde_json::from_str(&disk::probe("status", "disk", 5)?)?)
            }
            ("GET", "/v1/app-data") => mover.status(),
            ("POST", "/v1/app-data/check") => mover.check(folder),
            ("POST", "/v1/app-data/move") => mover.begin(folder, |unit, id| send(unit, "move", id)),
            ("POST", "/v1/app-data/go-on") => mover.go_on(body),
            ("POST", "/v1/app-data/cancel") => mover.cancel(body["id"].text()),
            ("POST", "/v1/app-data/old/remove") => mover.remove(copy, |unit| send(unit, "remove", copy)),
            _ => Err(refuse("This server cannot do that.")),
        }
    }
}

/// Some disks can only hold so many files.
fn require_files(folder: &Path, files: u64) -> io::Result<()> {
    let path = std::ffi::CString::new(folder.as_os_str().as_bytes())?;
    let mut info: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut info) } != 0 || info.f_files == 0 {
        return Ok(());
    }
    #[allow(clippy::unnecessary_cast)]
    if (info.f_favail as u64) < files {
        return Err(refuse(format!(
            "The disk at {} has room for {} more files, but the app data has {files}. Choose another disk.",
            folder.display(),
            info.f_favail
        )));
    }
    Ok(())
}

/// How an app is called when there is only its identifier.
fn called(app: &str) -> &str {
    app.split(':').next().unwrap_or(app)
}

/// Shows how far it is, and that somebody still works on it. A disk is never filled up to its end.
fn news(record: &mut Record, total: Option<u64>, room: Option<&Path>) -> impl FnMut(u64) -> io::Result<()> {
    let (mut all, mut shown, mut at) = (0u64, None, Instant::now());
    move |bytes| {
        all += bytes;
        let percent = total.map(|total| (all * 100 / total.max(1)).min(100) as u8);
        if percent == shown && at.elapsed() < Duration::from_secs(20) {
            return Ok(());
        }
        (shown, at) = (percent, Instant::now());
        room.map_or(Ok(()), |place| require_spaces(&[(place, 0)]))?;
        record.write(|change| {
            change.percent = percent;
            change.until = now() + PATIENCE.as_secs();
        })
    }
}

#[test]
fn failing_disk_retries_slowly_up_to_two_minutes() {
    let mut delay = 5;
    for expected in [10, 20, 40, 80, 120, 120] {
        delay = retry_delay(delay);
        assert_eq!(delay, expected);
    }
}
