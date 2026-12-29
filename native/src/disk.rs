//! The app data on another disk, without anybody noticing a different path.
//!
//! The folder of the apps never moves. The one on the other disk is put over it by a small script that systemd runs before
//! Docker starts, and that needs nothing of Orbis. Below it is a closed folder: if the disk is not there, no container can
//! create anything in it, so no app starts empty, whatever else is broken.

use std::ffi::CString;
use std::fs::{self, File};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::change;
use crate::files;
use crate::http::refuse;
use crate::partial::{MARKER, Mark};
use crate::systemd::Units;
use crate::units;

pub(crate) mod returning;
pub use returning::{check, probe, recover, report};

/// The record of the disk and the script that is made from it are one file, so they can never disagree.
pub const SCRIPT: &str = "app-data.sh";
/// In the closed folder, for whoever looks into it: where the data really is.
pub const NOTE: &str = ".orbis-disk-missing";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Mount {
    id: u64,
    device: String,
    root: PathBuf,
    pub place: PathBuf,
    pub kind: String,
    source: PathBuf,
}

/// Every disk that is mounted.
pub fn mounts() -> io::Result<Vec<Mount>> {
    Ok(parse(&fs::read_to_string("/proc/self/mountinfo")?))
}

fn parse(text: &str) -> Vec<Mount> {
    let path = |text: &str| PathBuf::from(std::ffi::OsStr::from_bytes(&files::unescape(text, b'\\', 3, 8)));
    let mount = |line: &str| {
        let (first, last) = line.split_once(" - ")?;
        let mut last = last.split(' ');
        let mut first = first.split(' ');
        Some(Mount {
            id: first.next()?.parse().ok()?,
            device: first.nth(1)?.to_owned(),
            root: path(first.next()?),
            place: path(first.next()?),
            kind: last.next()?.to_owned(),
            source: path(last.next()?),
        })
    };
    text.lines().filter_map(mount).collect()
}

pub(crate) fn overview() -> io::Result<serde_json::Value> {
    let mounts = mounts()?;
    let mut rows = Vec::new();
    for entry in fs::read_dir("/sys/class/block")? {
        let path = entry?.path();
        if let Some(row) = block(&path, Path::new("/run/udev/data"), &mounts) {
            rows.push(row);
        }
    }
    rows.sort_by(|a, b| a["device"].as_str().cmp(&b["device"].as_str()));
    let omitted = rows.len().saturating_sub(128);
    rows.truncate(128);
    Ok(serde_json::json!({"devices":rows,"omitted":omitted}))
}

fn block(path: &Path, udev: &Path, mounts: &[Mount]) -> Option<serde_json::Value> {
    use crate::host::sample;
    let name = path.file_name()?.to_str()?;
    if ["loop", "ram", "zram", "sr", "fd"]
        .iter()
        .any(|prefix| name.strip_prefix(prefix).and_then(sample::digits).is_some())
    {
        return None;
    }
    let dev = sample::small(&path.join("dev"))?;
    let data = sample::read(&udev.join(format!("b{dev}")), 65536).unwrap_or_default();
    let field = |prefix: &str| {
        data.lines()
            .find_map(|line| line.strip_prefix(prefix))
            .map(|v| sample::line(v, 128))
    };
    let source = Path::new("/dev").join(name);
    let mounted = mounts
        .iter()
        .find(|m| (m.device == dev || m.source == source) && m.source.starts_with("/dev"));
    let size = sample::small(&path.join("size"))
        .and_then(|s| sample::digits(&s))?
        .checked_mul(512)?;
    let parent = path
        .join("partition")
        .exists()
        .then(|| {
            path.canonicalize()
                .ok()?
                .parent()?
                .file_name()?
                .to_str()
                .map(str::to_owned)
        })
        .flatten();
    Some(serde_json::json!({
        "device":source, "parent":parent, "sizeBytes":sample::safe(size),
        "filesystem": field("E:ID_FS_TYPE=").or_else(||mounted.map(|m|m.kind.clone())),
        "label":field("E:ID_FS_LABEL="), "uuid":field("E:ID_FS_UUID="),
        "mount":mounted.map(|m|sample::line(&m.place.to_string_lossy(),256))
    }))
}

#[test]
fn disk_overview_joins_kernel_mounts_and_device_metadata() {
    let root = crate::fake::Folder::new("disk-overview");
    let path = root.join("vda/vda1");
    fs::create_dir_all(&path).unwrap();
    for (name, data) in [("dev", "8:1"), ("size", "2048"), ("partition", "1")] {
        fs::write(path.join(name), data).unwrap();
    }
    let table = parse("1 0 8:1 / /media/data rw - ext4 /dev/vda1 rw");
    let row = block(&path, &root, &table).unwrap();
    assert_eq!(row["parent"], "vda");
    assert_eq!(row["sizeBytes"], 1048576);
    assert_eq!(row["filesystem"], "ext4");
    assert_eq!(row["mount"], "/media/data");
    fs::write(
        root.join("b8:1"),
        "E:ID_FS_LABEL=Data\nE:ID_FS_UUID=abc\nE:ID_FS_TYPE=xfs\nE:ID_SERIAL=omit",
    )
    .unwrap();
    let row = block(&path, &root, &[]).unwrap();
    assert_eq!(row["label"], "Data");
    assert_eq!(row["filesystem"], "xfs");
    assert_eq!(row["uuid"], "abc");
    assert!(row["mount"].is_null() && !row.to_string().contains("omit"));
}

/// The disk that a path is on, or will be.
pub fn of<'a>(mounts: &'a [Mount], path: &Path) -> Option<&'a Mount> {
    let above = mounts.iter().filter(|mount| path.starts_with(&mount.place));
    // Of several at one place, the last one counts.
    above.max_by_key(|mount| mount.place.components().count())
}

pub fn same_tree(mounts: &[Mount], path: &Path, root: &Path) -> bool {
    let Some((one, other)) = of(mounts, path).zip(of(mounts, root)) else {
        return false;
    };
    let inner = |mount: &Mount, path: &Path| mount.root.join(path.strip_prefix(&mount.place).unwrap());
    let actual = inner(one, path);
    (one.device == other.device && actual.starts_with(inner(other, root)))
        || mounts
            .iter()
            .any(|mount| mount.device == one.device && mount.place.starts_with(root) && actual.starts_with(&mount.root))
}

pub fn same_disk(mounts: &[Mount], path: &Path, other: &Path) -> bool {
    let Some((one, two)) = of(mounts, path).zip(of(mounts, other)) else {
        return true;
    };
    let disk = |mount: &Mount| {
        let mut block = Path::new("/sys/dev/block").join(&mount.device).canonicalize().ok()?;
        if block.join("partition").exists() {
            block.pop();
        }
        Some(block)
    };
    one.device == two.device
        || (one.source.starts_with("/dev") && one.source == two.source)
        || disk(one).zip(disk(two)).is_some_and(|(a, b)| a == b)
}

pub fn require_mounts(mounts: &[Mount], path: &Path) -> io::Result<()> {
    let table = match fs::read_to_string("/etc/fstab") {
        Err(error) if error.kind() == io::ErrorKind::NotFound => String::new(),
        other => other?,
    };
    check_mounts(
        mounts,
        path,
        &table,
        &[
            "/etc/systemd/system",
            "/run/systemd/system",
            "/run/systemd/transient",
            "/run/systemd/generator",
            "/usr/local/lib/systemd/system",
            "/usr/lib/systemd/system",
            "/lib/systemd/system",
        ],
    )
}

fn check_mounts(mounts: &[Mount], path: &Path, table: &str, directories: &[&str]) -> io::Result<()> {
    let configured = table
        .lines()
        .map(str::trim)
        .filter(|line| !line.starts_with('#'))
        .filter_map(|line| line.split_whitespace().nth(1))
        .map(|target| PathBuf::from(std::ffi::OsStr::from_bytes(&files::unescape(target, b'\\', 3, 8))))
        .collect::<Vec<_>>();
    for parent in path.ancestors() {
        if mounts
            .iter()
            .any(|mount| mount.place == parent && mount.kind != "autofs")
        {
            continue;
        }
        let unit = format!("{}.mount", escape(parent));
        let mut missing = configured.iter().any(|target| target == parent);
        if unit.len() <= 255 {
            for directory in directories {
                if Path::new(directory).join(&unit).try_exists()? {
                    missing = true;
                    break;
                }
            }
        }
        if missing {
            return Err(refuse(format!(
                "The backup disk at {} is configured but not mounted. Mount it before choosing this folder.",
                parent.display()
            )));
        }
    }
    Ok(())
}

#[test]
fn configured_backup_mounts_must_be_present() {
    let mounts = parse("1 0 8:1 / / rw - ext4 /dev/sda1 rw");
    let path = Path::new("/mnt/a b/archive");
    let table = r"UUID=123 /mnt/a\040b ext4 defaults";
    assert!(
        check_mounts(&mounts, path, table, &[])
            .unwrap_err()
            .to_string()
            .contains("not mounted")
    );
    let server = crate::whole::Server::new("mount-unit");
    server.write(r"mnt-a\x20b.mount", "[Mount]");
    let dirs = [server.root.to_str().unwrap()];
    assert!(check_mounts(&mounts, path, "", &dirs).is_err());
    let mounted = parse(r"2 1 8:2 / /mnt/a\040b rw - ext4 /dev/sdb1 rw");
    check_mounts(&mounted, path, table, &dirs).unwrap();
}

pub fn on_disk(mounts: &[Mount], path: &Path) -> bool {
    #[cfg(test)]
    if crate::fake::mounted().iter().any(|mount| path.starts_with(mount)) {
        return true;
    }
    of(mounts, path)
        .is_some_and(|mount| mount.place != Path::new("/") && (mount.source.starts_with("/dev") || mount.kind == "zfs"))
}

#[cfg(test)]
#[test]
fn a_bind_of_a_child_still_belongs_to_the_same_tree() {
    let mounts = parse(
        "1 0 8:1 / / rw - ext4 /dev/sda1 rw
2 1 8:1 /apps/one/data /usb rw - ext4 /dev/sda1 rw
3 1 0:3 / /run rw - tmpfs tmpfs rw
4 1 8:2 /live /apps/two/data rw - ext4 /dev/sdb1 rw
5 1 8:2 / /backup rw - ext4 /dev/sdb1 rw",
    );
    assert!(same_tree(&mounts, Path::new("/usb/new"), Path::new("/apps")));
    assert!(!same_tree(&mounts, Path::new("/usb/new"), Path::new("/apps/two")));
    assert!(same_tree(&mounts, Path::new("/backup/live/new"), Path::new("/apps")));
    assert!(!same_tree(&mounts, Path::new("/backup/other"), Path::new("/apps")));
    assert!(!on_disk(&mounts, Path::new("/mnt/missing")));
    assert!(!on_disk(&mounts, Path::new("/run")));
}

/// The number of the disk that a path is on. Not every kind has one.
pub fn number(path: &Path) -> String {
    let mounts = mounts().unwrap_or_default();
    let device = of(&mounts, path).and_then(|mount| mount.source.canonicalize().ok());
    let mut known = files::items("/dev/disk/by-uuid");
    let found = known.find(|item| device.is_some() && item.path().canonicalize().ok() == device);
    found.map_or_else(String::new, |item| item.file_name().to_string_lossy().into_owned())
}

/// The folder on another disk that is shown at the usual place.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Disk {
    /// Where every container and Orbis look for the data.
    pub home: PathBuf,
    /// The same folder inside its disk, wherever that is mounted.
    pub inner: PathBuf,
    #[serde(flatten)]
    pub mark: Mark,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    encrypted: Option<String>,
}

impl Disk {
    pub fn new(home: &Path, mark: Mark) -> io::Result<Self> {
        let mounts = mounts()?;
        let place = of(&mounts, &mark.path).map_or(Path::new("/"), |mount| &mount.place);
        let inner = mark.path.strip_prefix(place).unwrap_or(&mark.path);
        Ok(Self {
            home: home.to_owned(),
            inner: Path::new("/").join(inner),
            encrypted: returning::encrypted(&mark.uuid),
            mark,
        })
    }

    pub fn read(state: &Path) -> io::Result<Option<Self>> {
        let text = match files::read_trusted(&state.join(SCRIPT), 1 << 20) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            text => String::from_utf8_lossy(&text?).into_owned(),
        };
        let record = text.lines().nth(1).and_then(|line| line.strip_prefix("# "));
        Ok(Some(serde_json::from_str(record.unwrap_or_default())?))
    }

    /// From here on this is the disk with the app data, also at the next start of the server.
    pub fn write(&self, state: &Path) -> io::Result<()> {
        let text = |path: &Path| quoted(&path.to_string_lossy());
        let script = include_str!("app-data.sh")
            .replace("{record}", &serde_json::to_string(self)?)
            .replace("{home}", &text(&self.home))
            .replace("{path}", &text(&self.mark.path))
            .replace("{inner}", &text(&self.inner))
            .replace("{uuid}", &quoted(&self.mark.uuid))
            .replace("{number}", &self.mark.number.to_string())
            .replace("{marker}", &quoted(&self.mark.marker));
        let path = state.join(SCRIPT);
        files::swap(&path, script.as_bytes(), 0o700)?;
        files::certain(&path)
    }

    /// Whether the usual place shows this very folder. A disk that was taken out and put back is another device, and what
    /// was shown from it before is dead.
    pub fn is_shown(&self) -> bool {
        self.check_shown().unwrap_or(false)
    }

    pub(crate) fn check_shown(&self) -> io::Result<bool> {
        if cfg!(test) {
            return Ok(self.shown_here());
        }
        let record = serde_json::to_string(self)?;
        probe("disk-check", &record, 2)
            .map(|answer| answer == "yes")
            .map_err(|e| {
                refuse(format!(
                    "Could not check the app data at {}. {e} Check the disk and its connection.",
                    self.mark.path.display()
                ))
            })
    }

    fn shown_here(&self) -> bool {
        if !self.mark.uuid.is_empty() && !returning::on_disk(self, &self.home) {
            return false;
        }
        let same = || {
            let (home, now) = (fs::metadata(&self.home).ok()?, fs::metadata(&self.mark.path).ok()?);
            Some((home.dev(), home.ino()) == (now.dev(), now.ino()))
        };
        self.mark.fits(&files::real(&self.home)) && (!self.mark.is_here() || same() == Some(true))
    }

    /// Whether the folder is anywhere on this server now.
    pub fn is_near(&self) -> bool {
        let inner = self.inner.strip_prefix("/").unwrap_or(&self.inner);
        self.mark.is_here()
            || !self.mark.uuid.is_empty()
                && files::mounts().is_ok_and(|all| all.iter().any(|place| self.mark.fits(&place.join(inner))))
    }

    pub(crate) fn words(&self, state: &Path) -> String {
        returning::reason(state, self).unwrap_or_else(|| {
            format!(
                "The app data at {} is unavailable. Connect and unlock its disk, then check that it is mounted.",
                self.mark.path.display()
            )
        })
    }
}

fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// The disk that should be there and is not.
pub fn missing(state: &Path) -> Option<Disk> {
    Disk::read(state).ok().flatten().filter(|disk| !disk.is_shown())
}

pub fn require(state: &Path) -> io::Result<()> {
    missing(state).map_or(Ok(()), |disk| Err(refuse(disk.words(state))))
}

pub fn told(state: &Path) -> Option<String> {
    missing(state).map(|disk| disk.words(state))
}

pub fn is_mounted(place: &Path) -> io::Result<bool> {
    #[cfg(test)]
    if crate::fake::below(place).exists() {
        return Ok(true);
    }
    Ok(files::mounts()?.iter().any(|mount| mount == place))
}

fn unit() -> Vec<String> {
    vec![units::DISK.to_owned()]
}

/// Shows the disk that is written down, with the same unit that does it when the server starts.
pub fn attach(units: &dyn Units, state: &Path) -> io::Result<()> {
    let disk = Disk::read(state)?.ok_or(io::ErrorKind::NotFound)?;
    units.manage("daemon-reload", &[])?;
    units.manage("restart", &unit())?;
    if disk.is_shown() {
        let _ = returning::observe(state, &disk);
        return Ok(());
    }
    Err(refuse(disk.words(state)))
}

/// Only while nothing uses it.
pub fn detach(units: &dyn Units, home: &Path) -> io::Result<()> {
    let _ = units.stop(&unit());
    while is_mounted(home)? {
        let place = home.to_string_lossy();
        crate::systemd::run("umount", &[&place], Duration::from_secs(60))
            .map_err(|error| refuse(format!("{place} could not be let go: {error}")))?;
    }
    Ok(())
}

/// Puts the unit in place that shows the disk before Docker starts. It waits for that disk for as long as systemd does.
pub fn enable(units: &dyn Units, state: &Path, path: &Path, folder: &Path) -> io::Result<()> {
    let mounts: Vec<String> = folder
        .ancestors()
        .filter(|path| *path != Path::new("/"))
        .map(|path| format!("{}.mount", escape(path)))
        .collect();
    let text = units::DISK_UNIT
        .replace("{script}", &state.join(SCRIPT).to_string_lossy())
        .replace("{mounts}", &mounts.join(" "));
    files::replace(path, text.as_bytes(), 0o644)?;
    units.enable(&unit())
}

/// After this, nothing of it is left and Docker waits for nothing.
pub fn forget(units: &dyn Units, state: &Path, path: &Path) -> io::Result<()> {
    change::remove(&state.join(SCRIPT))?;
    if path.exists() {
        let _ = units.manage("disable", &unit());
        change::remove(path)?;
        let _ = units.manage("daemon-reload", &[]);
    }
    Ok(())
}

/// Makes a folder in which no app can start. Docker cannot create the folder of an app where its store is a file, so this
/// holds from the first moment, even before [`lock`].
pub fn close(place: &Path, like: &Path, path: &Path) -> io::Result<()> {
    let new = unnamed(place);
    let _ = fs::remove_dir_all(&new);
    files::directory(&new, 0o755)?;
    for item in files::items(like) {
        let is_plain = !item.file_name().to_string_lossy().starts_with('.');
        if is_plain && fs::metadata(item.path()).is_ok_and(|info| info.is_dir()) {
            File::create_new(new.join(item.file_name()))?;
        }
    }
    files::replace(&new.join(NOTE), format!("{}\n", path.display()).as_bytes(), 0o644)?;
    files::rename(&new, place)?;
    files::certain(place)
}

/// Where a closed folder is made, so it is complete as soon as it has its name.
fn unnamed(place: &Path) -> PathBuf {
    let name = place.file_name().unwrap_or_default().to_string_lossy();
    place.with_file_name(format!(".orbis-closed-{name}"))
}

/// Whether this is such a folder and nothing else came into it.
pub fn is_closed(place: &Path) -> bool {
    let plain = |item: fs::DirEntry| item.file_type().is_ok_and(|kind| kind.is_file());
    place.join(NOTE).is_file() && files::items(place).all(plain)
}

/// Removes a closed folder that is not needed any more.
pub fn remove_closed(place: &Path) -> io::Result<()> {
    change::remove(&unnamed(place))?;
    let empty = place.is_dir() && !place.is_symlink() && files::items(place).next().is_none();
    if !empty && !is_closed(place) || is_mounted(place)? {
        return Ok(());
    }
    flag(place, false)?;
    for item in files::items(place) {
        fs::remove_file(item.path())?;
    }
    fs::remove_dir(place)
}

/// Exchanges two folders on one disk. The usual place is never without one, not even for a moment.
pub fn exchange(one: &Path, other: &Path) -> io::Result<()> {
    const EXCHANGE: libc::c_uint = 2;
    files::point()?;
    if is_mounted(one)? || is_mounted(other)? {
        return Err(refuse(format!("{} is still in use.", one.display())));
    }
    let [from, to] = [one, other].map(|path| CString::new(path.as_os_str().as_bytes()));
    let (from, to, here) = (from?, to?, libc::AT_FDCWD);
    let result = unsafe { libc::syscall(libc::SYS_renameat2, here, from.as_ptr(), here, to.as_ptr(), EXCHANGE) };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    files::certain(one)
}

/// Nothing can be created in it from here on, not by root either, and this is certain when it returns.
pub fn lock(folder: &Path) -> io::Result<()> {
    files::point()?;
    flag(folder, true)?;
    let test = folder.join(".orbis-test");
    if !cfg!(test) && File::create_new(&test).is_ok() {
        let _ = fs::remove_file(&test);
        return Err(io::ErrorKind::Unsupported.into());
    }
    Ok(())
}

pub fn unlock(folder: &Path) -> io::Result<()> {
    flag(folder, false)
}

fn flag(folder: &Path, on: bool) -> io::Result<()> {
    const GET: u64 = 0x8008_6601;
    const SET: u64 = 0x4008_6602;
    const IMMUTABLE: libc::c_long = 0x10;
    // Only root may do this.
    if cfg!(test) {
        return Ok(());
    }
    let file = File::open(folder)?;
    let mut flags: libc::c_long = 0;
    if unsafe { libc::ioctl(file.as_raw_fd(), GET as _, &mut flags) } != 0 {
        return if on { Err(io::Error::last_os_error()) } else { Ok(()) };
    }
    let wanted = if on { flags | IMMUTABLE } else { flags & !IMMUTABLE };
    if wanted != flags && unsafe { libc::ioctl(file.as_raw_fd(), SET as _, &wanted) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// The two folders that [`can_close`] tries it with.
pub fn tried(above: &Path) -> [PathBuf; 2] {
    ["a", "b"].map(|end| above.join(format!(".orbis-check-{end}")))
}

/// Whether the disk of this folder can close one, and exchange two of them.
pub fn can_close(above: &Path) -> bool {
    let [one, other] = tried(above);
    let works = || -> io::Result<()> {
        remove_closed(&one)?;
        remove_closed(&other)?;
        fs::create_dir(&one)?;
        fs::create_dir(&other)?;
        exchange(&one, &other)?;
        lock(&one)
    };
    let result = works();
    for path in [&one, &other] {
        let _ = remove_closed(path);
    }
    result.is_ok()
}

/// How systemd names the unit of a mounted path.
fn escape(path: &Path) -> String {
    let mut name = String::new();
    for byte in path.as_os_str().as_bytes().iter().skip(1) {
        match byte {
            b'/' => name.push('-'),
            b'.' if name.is_empty() => name.push_str("\\x2e"),
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b':' | b'_' | b'.' => name.push(char::from(*byte)),
            _ => name.push_str(&format!("\\x{byte:02x}")),
        }
    }
    name
}

/// Removes the marker from a folder that is only itself again.
pub fn unmark(folder: &Path) -> io::Result<()> {
    change::remove(&folder.join(MARKER))
}
