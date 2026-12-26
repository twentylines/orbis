use super::{
    counters::{Counters, space},
    packages::refuse,
    sample,
};
use crate::files::{self, locked};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{CString, OsStr, OsString};
use std::fs::{self, File};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

mod cache;
pub(super) use cache::DiskUse;

const LIMIT: Duration = Duration::from_secs(8);
const BACKGROUND: Duration = Duration::from_secs(900);
const LINKS: usize = 1_500_000;

fn valid(path: &Path) -> bool {
    path.is_absolute()
        && path.as_os_str().len() <= 512
        && path.to_str().is_some_and(|s| s.chars().all(sample::printable))
        && path
            .components()
            .all(|c| matches!(c, Component::RootDir | Component::Normal(_)))
}

fn directory(parent: Option<&File>, path: &OsStr) -> io::Result<File> {
    let name = CString::new(path.as_bytes())?;
    let mut options: libc::open_how = unsafe { std::mem::zeroed() };
    options.flags = (libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC) as u64;
    options.resolve = libc::RESOLVE_NO_SYMLINKS;
    if parent.is_some() {
        options.resolve |= libc::RESOLVE_BENEATH | libc::RESOLVE_NO_XDEV;
    }
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            parent.map_or(libc::AT_FDCWD, AsRawFd::as_raw_fd),
            name.as_ptr(),
            &options,
            size_of_val(&options),
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd as i32) })
}

#[derive(Default, Serialize, Deserialize, Clone)]
struct Totals {
    folders: Vec<(u64, PathBuf, usize, usize)>,
    categories: BTreeMap<String, u64>,
    skipped: usize,
    unreadable: usize,
    limited: bool,
    link_limit: bool,
    accounted: u64,
    open: u64,
    finished: usize,
    count: usize,
    used: u64,
    at: u64,
    quotas: Vec<(PathBuf, u64, u64)>,
}

type Job = (Arc<File>, PathBuf, OsString);

#[derive(Default)]
struct Links {
    devices: HashMap<u64, HashSet<u64>>,
    count: usize,
}

struct Walk {
    deadline: Instant,
    depth: usize,
    limit: usize,
    links: Arc<Mutex<Links>>,
    places: Vec<(PathBuf, &'static str)>,
    jobs: Option<Vec<Job>>,
    progress: Option<mpsc::SyncSender<Totals>>,
    totals: Totals,
}

impl Walk {
    fn new(deadline: Instant, depth: usize, limit: usize, root: Option<&Path>) -> Self {
        let mut places: Vec<(PathBuf, _)> = [
            ("/var/lib/docker/overlay2", "Docker images and writable layers"),
            ("/var/lib/docker/image", "Docker images and writable layers"),
            ("/var/lib/docker/volumes", "Docker volumes"),
            ("/var/lib/docker/buildkit", "Docker build cache"),
            ("/var/lib/containerd", "Containerd images and layers"),
            ("/var/log/journal", "Journal"),
            ("/var/cache/apt", "Package caches"),
            ("/var/cache/dnf", "Package caches"),
            ("/var/cache/pacman", "Package caches"),
            ("/var/cache/zypp", "Package caches"),
            ("/var/cache/yum", "Package caches"),
        ]
        .into_iter()
        .map(|(p, n)| (p.into(), n))
        .collect();
        if let Some(root) = root {
            places.push((crate::place::app_data(root), "App data"));
            if let Ok(path) = crate::history::keeper::place(root) {
                places.push((path, "Orbis history"));
            }
            places.push((root.join("backups"), "Orbis backups"));
        }
        Self {
            deadline,
            depth,
            limit,
            links: Arc::default(),
            places,
            jobs: None,
            progress: None,
            totals: Totals::default(),
        }
    }

    fn unique(&mut self, (device, inode): (u64, u64)) -> bool {
        let mut links = locked(&self.links);
        if links.count >= LINKS {
            self.totals.link_limit |= !links.devices.get(&device).is_some_and(|seen| seen.contains(&inode));
            return false;
        }
        let first = links.devices.entry(device).or_default().insert(inode);
        links.count += usize::from(first);
        first
    }

    fn stopped(&mut self) -> bool {
        if Instant::now() >= self.deadline {
            self.totals.limited = true;
            return true;
        }
        false
    }

    fn visit(&mut self, dir: &File, path: &Path, depth: usize) -> u64 {
        if self.stopped() {
            return 0;
        }
        if depth > 96 {
            self.totals.unreadable += 1;
            return 0;
        }
        let Ok(meta) = dir.metadata() else {
            self.totals.unreadable += 1;
            return 0;
        };
        let Ok(entries) = fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd())) else {
            self.totals.unreadable += 1;
            return 0;
        };
        let mut own = meta.blocks().saturating_mul(512);
        let mut total = 0u64;
        let mut children = 0;
        let mut deferred = Vec::new();
        let prioritize = depth < 5 && self.places.iter().any(|(p, _)| p.starts_with(path) && path != p);
        let parent = self
            .jobs
            .as_ref()
            .filter(|_| depth == 0)
            .and_then(|_| dir.try_clone().ok())
            .map(Arc::new);
        for entry in entries {
            if self.stopped() {
                break;
            }
            let Ok(entry) = entry else {
                self.totals.unreadable += 1;
                continue;
            };
            let Ok(kind) = entry.file_type() else {
                self.totals.unreadable += 1;
                continue;
            };
            if kind.is_dir() {
                children += 1;
                let name = entry.file_name();
                if let (Some(jobs), Some(parent)) = (&mut self.jobs, &parent)
                    && depth == 0
                    && jobs.len() < 4096
                {
                    jobs.push((parent.clone(), path.into(), name));
                } else if prioritize
                    && deferred.len() < 1024
                    && !self.places.iter().any(|(p, _)| p.starts_with(path.join(&name)))
                {
                    deferred.push(name);
                } else {
                    total = total.saturating_add(self.child(dir, path, &name, depth));
                }
            } else {
                let Ok(info) = entry.metadata() else {
                    self.totals.unreadable += 1;
                    continue;
                };
                if info.dev() != meta.dev() {
                    self.totals.skipped += 1;
                    continue;
                }
                if info.nlink() > 1 && !self.unique((info.dev(), info.ino())) {
                    continue;
                }
                own = own.saturating_add(info.blocks().saturating_mul(512));
            }
        }
        for name in deferred {
            if self.stopped() {
                break;
            }
            total = total.saturating_add(self.child(dir, path, &name, depth));
        }
        if let Some((place, name)) = self.places.iter().find(|(p, _)| path.starts_with(p)) {
            *self.totals.categories.entry((*name).to_owned()).or_default() += own;
            if path == place
                && let Some(progress) = &self.progress
            {
                let _ = progress.send(Totals {
                    categories: std::mem::take(&mut self.totals.categories),
                    ..Totals::default()
                });
            }
        }
        total = total.saturating_add(own);
        if depth > 0 && depth <= self.depth && valid(path) {
            self.totals.folders.push((total, path.into(), depth, children));
            if self.totals.folders.len() >= self.limit * 5 {
                self.totals.rank(self.limit);
            }
        }
        total
    }
    fn child(&mut self, dir: &File, path: &Path, name: &OsStr, depth: usize) -> u64 {
        match directory(Some(dir), name) {
            Ok(child) => {
                if !dir
                    .metadata()
                    .and_then(|parent| child.metadata().map(|descendant| descendant.dev() == parent.dev()))
                    .unwrap_or(false)
                {
                    self.totals.skipped += 1;
                    return 0;
                }
                self.visit(&child, &path.join(name), depth + 1)
            }
            Err(e) => {
                if e.raw_os_error() == Some(libc::EXDEV) {
                    self.totals.skipped += 1;
                } else {
                    self.totals.unreadable += 1;
                }
                0
            }
        }
    }
}

impl Totals {
    fn rank(&mut self, limit: usize) {
        self.folders.sort_unstable_by_key(|row| std::cmp::Reverse(row.0));
        let mut counts = [0; 5];
        self.folders.retain(|(_, _, depth, _)| {
            counts[*depth] += 1;
            counts[*depth] <= limit
        });
    }

    fn merge(&mut self, other: Totals, limit: usize) {
        self.accounted = self.accounted.saturating_add(other.accounted);
        self.unreadable += other.unreadable;
        self.skipped += other.skipped;
        self.limited |= other.limited;
        self.link_limit |= other.link_limit;
        for (key, bytes) in other.categories {
            *self.categories.entry(key).or_default() += bytes;
        }
        self.folders.extend(other.folders);
        if self.folders.len() > limit * 5 {
            self.rank(limit);
        }
        self.finished += other.finished;
    }

    fn report(&self, kind: &str, used: u64, accounted: u64, focused: bool, deleted: u64) -> Value {
        let mut reasons = vec![];
        if self.limited {
            reasons.push("The scan reached its time limit. Narrow the folder to continue.");
        }
        if self.link_limit {
            reasons.push("Too many hard links to track. Additional linked files were left out.");
        }
        if self.unreadable > 0 {
            reasons.push("Some entries could not be read or changed during the scan.");
        }
        if self.skipped > 0 {
            reasons.push("Other mounts or subvolumes were skipped. Mounts can also hide files underneath them.");
        }
        if focused {
            reasons.push("Only the requested folder was scanned. Other folders on this disk are outside this total.");
        }
        if deleted > 0 {
            reasons.push("Deleted files are still open. Their allocated blocks are included separately.");
        }
        if kind == "btrfs" {
            reasons.push("Btrfs can retain blocks in snapshots or unmounted subvolumes. Shared extents and compression can make folder totals differ from physical use.");
        }
        if used > accounted {
            reasons.push("Filesystem metadata can also consume space.");
        }
        if used < accounted {
            reasons.push("Shared blocks can be counted in more than one file. Do not add parent and child rows.");
        }
        let mut categories = self
            .categories
            .iter()
            .map(|(name, bytes)| json!({"name":name,"bytes":bytes}))
            .collect::<Vec<_>>();
        if deleted > 0 {
            categories.push(json!({"name":"Deleted files still open","bytes":deleted}));
        }
        let folders = self
            .folders
            .iter()
            .map(|(bytes, path, depth, _)| json!({"folder":path,"depth":depth,"bytes":bytes}))
            .collect::<Vec<_>>();
        json!({"accountedBytes":accounted,"unaccounted":used as i64-accounted as i64,"partial":self.limited||self.unreadable>0||self.link_limit,
            "reasons":reasons,"folders":folders,"categories":categories,"skippedMounts":self.skipped,"unreadable":self.unreadable})
    }
}

fn deleted_files(proc: &Path, local: &HashSet<String>, until: Instant) -> HashMap<u64, u64> {
    let mut sizes = HashMap::new();
    let mut seen = HashSet::new();
    for process in crate::files::items(proc) {
        if Instant::now() >= until {
            break;
        }
        if !process.file_name().as_bytes().iter().all(u8::is_ascii_digit) {
            continue;
        }
        for fd in crate::files::items(process.path().join("fd")) {
            if Instant::now() >= until || seen.len() >= 8192 {
                return sizes;
            }
            let info = process.path().join("fdinfo").join(fd.file_name());
            if sample::read(&info, 4096).is_ok_and(|text| {
                text.lines()
                    .filter_map(|line| line.strip_prefix("mnt_id:"))
                    .any(|id| local.contains(id.trim()))
            }) && let Ok(meta) = fs::metadata(fd.path())
                && meta.is_file()
                && meta.nlink() == 0
                && seen.insert((meta.dev(), meta.ino()))
            {
                *sizes.entry(meta.dev()).or_default() += meta.blocks().saturating_mul(512);
            }
        }
    }
    sizes
}

#[derive(Serialize, Deserialize, Clone)]
struct Disk {
    key: String,
    kind: String,
    mounts: Vec<PathBuf>,
    ids: HashSet<String>,
    ssd: bool,
    size: u64,
    free: u64,
    available: u64,
}

#[derive(Serialize, Deserialize)]
struct Inventory {
    disks: Vec<Disk>,
    omitted: usize,
}

fn solid(device: &Path) -> bool {
    let device = if device.join("partition").exists() {
        device.join("..")
    } else {
        device.into()
    };
    sample::small(&device.join("queue/rotational")).as_deref() == Some("0")
}

fn identity(source: &str, kind: &str) -> (Option<String>, bool) {
    if !source.starts_with("/dev/") {
        return (None, false);
    }
    let Ok(path) = fs::canonicalize(source) else {
        return (None, false);
    };
    let uuid = files::items("/dev/disk/by-uuid")
        .find(|link| fs::canonicalize(link.path()).is_ok_and(|target| target == path))
        .and_then(|link| link.file_name().into_string().ok());
    let ssd = if kind == "btrfs" {
        uuid.as_ref().is_some_and(|id| {
            let devices = Path::new("/sys/fs/btrfs").join(id).join("devices");
            let mut found = files::items(devices).peekable();
            found.peek().is_some() && found.all(|d| solid(&d.path()))
        })
    } else {
        path.file_name()
            .is_some_and(|name| solid(&Path::new("/sys/class/block").join(name)))
    };
    (uuid, ssd)
}

fn inventory(counters: &Counters, daily: bool, only: Option<&str>) -> io::Result<Inventory> {
    let mut groups = BTreeMap::new();
    let mut omitted = 0;
    for (mount, info) in counters.mounts()? {
        let path = PathBuf::from(OsStr::from_bytes(&mount));
        if !valid(&path)
            || !matches!(
                info.kind.as_str(),
                "ext2"
                    | "ext3"
                    | "ext4"
                    | "xfs"
                    | "btrfs"
                    | "f2fs"
                    | "zfs"
                    | "vfat"
                    | "exfat"
                    | "ntfs3"
                    | "bcachefs"
                    | "jfs"
                    | "reiserfs"
            )
        {
            omitted += 1;
            continue;
        }
        groups
            .entry((info.kind, info.source))
            .or_insert_with(Vec::new)
            .push((info.root, path, info.id));
    }
    let mut disks = Vec::new();
    for ((kind, source), entries) in groups {
        let (uuid, ssd) = identity(&source, &kind);
        if daily && !ssd {
            continue;
        }
        let mut hash = Sha256::new();
        hash.update(serde_json::to_vec(&(&kind, &source, &uuid))?);
        if uuid.is_none() {
            hash.update(sample::small(&counters.proc.join("sys/kernel/random/boot_id")).unwrap_or_default());
        }
        let mut roots = BTreeMap::<PathBuf, PathBuf>::new();
        let mut ids = HashSet::new();
        for (root, path, id) in entries {
            let at = PathBuf::from(root);
            if uuid.is_none() {
                hash.update(id.as_bytes());
            }
            ids.insert(id);
            if roots.contains_key(&at) || (kind != "btrfs" && roots.keys().any(|r| at.starts_with(r))) {
                continue;
            }
            if kind != "btrfs" {
                roots.retain(|r, _| !r.starts_with(&at));
            }
            roots.insert(at, path);
        }
        hash.update(serde_json::to_vec(&roots)?);
        let key = crate::package::hex(hash.finalize());
        if only.is_some_and(|k| k != key) {
            continue;
        }
        let mut mounts = roots.into_values().collect::<Vec<_>>();
        mounts.sort();
        mounts.retain(|p| directory(None, p.as_os_str()).is_ok());
        if mounts.is_empty() {
            omitted += 1;
            continue;
        }
        let mut disk = Disk {
            key,
            kind,
            mounts,
            ids,
            ssd,
            size: 0,
            free: 0,
            available: 0,
        };
        if let Ok(space) = disk.space() {
            (disk.size, disk.free, disk.available) = space;
            disks.push(disk);
        } else {
            omitted += 1
        }
    }
    disks.sort_by_key(|disk| (disk.mounts[0] != Path::new("/"), !disk.ssd));
    omitted += disks.len().saturating_sub(24);
    disks.truncate(24);
    Ok(Inventory { disks, omitted })
}

fn quota(path: &Path, dir: &File) -> Option<(PathBuf, u64, u64)> {
    let pinned = format!("/proc/{}/fd/{}", std::process::id(), dir.as_raw_fd());
    let output = crate::command::output(
        "btrfs",
        &["qgroup", "show", "-f", "--raw", &pinned],
        65536,
        Duration::from_secs(2),
    )
    .ok()?
    .good("btrfs")
    .ok()?;
    std::str::from_utf8(&output).ok()?.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        words.next()?.strip_prefix("0/")?.parse::<u64>().ok()?;
        Some((path.into(), words.next()?.parse().ok()?, words.next()?.parse().ok()?))
    })
}

fn now() -> u64 {
    files::clock().as_secs()
}

impl Disk {
    fn open(&self, mount: &Path) -> io::Result<File> {
        let dir = directory(None, mount.as_os_str())?;
        let fd = dir.as_raw_fd();
        let info = sample::read(Path::new(&format!("/proc/self/fdinfo/{fd}")), 4096)?;
        if !info
            .lines()
            .filter_map(|l| l.strip_prefix("mnt_id:"))
            .any(|id| self.ids.contains(id.trim()))
        {
            return Err(refuse("The mount changed."));
        }
        Ok(dir)
    }

    fn space(&self) -> io::Result<(u64, u64, u64)> {
        let dir = self.open(&self.mounts[0])?;
        space(Path::new(&format!("/proc/self/fd/{}", dir.as_raw_fd())))
    }

    fn mount(&self, folder: &Path) -> Option<&PathBuf> {
        self.mounts
            .iter()
            .filter(|p| folder.starts_with(p))
            .max_by_key(|p| p.as_os_str().len())
    }

    fn measure(
        &self,
        root: Option<&Path>,
        folder: Option<&Path>,
        until: Instant,
        mut progress: impl FnMut(&Totals),
    ) -> io::Result<Totals> {
        let mut walk = Walk::new(until, 4, 128, root);
        let mut deleted = if folder.is_none() {
            walk.jobs = Some(Vec::new());
            deleted_files(
                Path::new("/proc"),
                &self.ids,
                Instant::now() + Duration::from_millis(150),
            )
        } else {
            HashMap::new()
        };
        for mount in &self.mounts {
            if folder.is_some_and(|p| self.mount(p) != Some(mount)) {
                continue;
            }
            let path = folder.unwrap_or(mount);
            let opened = self.open(mount).and_then(|parent| {
                if path == mount {
                    Ok(parent)
                } else {
                    directory(Some(&parent), path.strip_prefix(mount).unwrap().as_os_str())
                }
            });
            let Ok(dir) = opened else {
                if folder.is_some() {
                    return Err(refuse("Choose a folder on a listed local disk."));
                }
                walk.totals.unreadable += 1;
                continue;
            };
            if let Ok(meta) = dir.metadata() {
                walk.totals.open += deleted.remove(&meta.dev()).unwrap_or(0);
            }
            let bytes = walk.visit(&dir, path, 0);
            walk.totals.accounted = walk.totals.accounted.saturating_add(bytes);
        }
        let mut jobs = walk.jobs.take().unwrap_or_default();
        jobs.sort_by_cached_key(|(_, parent, name)| !walk.places.iter().any(|(p, _)| p.starts_with(parent.join(name))));
        let mut result = std::mem::take(&mut walk.totals);
        result.accounted = result.accounted.saturating_add(result.open);
        result.count = jobs.len();
        if !jobs.is_empty() {
            progress(&result);
            let workers = if self.ssd {
                (thread::available_parallelism().map_or(1, usize::from) / 2).clamp(1, 4)
            } else {
                1
            };
            let jobs = Mutex::new(jobs.into_iter());
            thread::scope(|scope| {
                let (send, recv) = mpsc::sync_channel(workers);
                for _ in 0..workers.min(result.count) {
                    let tx = send.clone();
                    let jobs = &jobs;
                    let mut one = Walk::new(until, 4, walk.limit, None);
                    one.places = walk.places.clone();
                    one.links = walk.links.clone();
                    one.progress = Some(tx.clone());
                    scope.spawn(move || {
                        loop {
                            let Some((parent, path, name)) = locked(jobs).next() else {
                                break;
                            };
                            one.totals.accounted = one.child(&parent, &path, &name, 0);
                            let stop = one.totals.limited;
                            one.totals.finished = usize::from(!stop);
                            if tx.send(std::mem::take(&mut one.totals)).is_err() || stop {
                                break;
                            }
                        }
                    });
                }
                drop(send);
                let mut sent = Instant::now();
                for one in recv {
                    let category = one.finished == 0;
                    result.merge(one, walk.limit);
                    if category || result.finished <= 32 || sent.elapsed() >= Duration::from_millis(150) {
                        progress(&result);
                        sent = Instant::now();
                    }
                }
            });
        }
        if self.kind == "btrfs" && folder.is_none() && !result.limited {
            for mount in self.mounts.iter().take(16) {
                if let Ok(dir) = self.open(mount)
                    && let Some(group) = quota(mount, &dir)
                {
                    result.quotas.push(group);
                }
            }
        }
        result.rank(walk.limit);
        result.used = self.space().map(|(size, free, _)| size - free)?;
        result.at = now();
        Ok(result)
    }

    fn direct(&self, totals: &Totals, depth: usize) -> Value {
        let mut row = self.row(totals, None, depth, 36).unwrap();
        row["measuring"] = false.into();
        row["reasons"].as_array_mut().unwrap().insert(
            0,
            json!("Only the requested folder was scanned. Other folders on this disk are outside this total."),
        );
        row
    }

    fn row(&self, totals: &Totals, folder: Option<&Path>, depth: usize, limit: usize) -> Option<Value> {
        let mut report = totals.clone();
        if let Some(path) = folder {
            let (bytes, _, start, expected) = totals.folders.iter().find(|(_, p, _, _)| p == path)?;
            if start + depth > 4 {
                return None;
            }
            report.accounted = *bytes;
            report.open = 0;
            report.categories.clear();
            report.quotas.clear();
            report.folders.retain_mut(|(_, p, d, _)| {
                if p != path && p.starts_with(path) && *d > *start {
                    *d -= start;
                    true
                } else {
                    false
                }
            });
            let children = report.folders.iter().filter(|(_, _, d, _)| *d == 1).count();
            if children < (*expected).min(limit) {
                return None;
            }
        }
        report.folders.retain(|(_, _, d, _)| *d <= depth);
        report.folders.sort_unstable_by_key(|row| std::cmp::Reverse(row.0));
        report.folders.truncate(limit);
        let used = self.size - self.free;
        let mut row = report.report(&self.kind, used, report.accounted, folder.is_some(), report.open);
        row["mount"] = json!(self.mounts[0]);
        row["mounts"] = json!(self.mounts.iter().take(16).collect::<Vec<_>>());
        row["filesystem"] = json!(self.kind);
        row["sizeBytes"] = self.size.into();
        row["usedBytes"] = used.into();
        row["freeBytes"] = self.free.into();
        row["availableBytes"] = self.available.into();
        if totals.at > 0 {
            row["measuredAt"] = sample::iso(std::time::UNIX_EPOCH + Duration::from_secs(totals.at)).into();
            row["usedChangeBytes"] = (used as i64 - totals.used as i64).into();
        }
        if !report.quotas.is_empty() {
            row["quotaGroups"] = json!(
                report
                    .quotas
                    .iter()
                    .map(|(mount, r, e)| json!({"mount":mount,"referencedBytes":r,"exclusiveBytes":e}))
                    .collect::<Vec<_>>()
            );
        }
        Some(row)
    }
}

fn answer(rows: Vec<Value>, omitted: usize, folder: Option<&Path>) -> Value {
    json!({"partial":omitted>0||rows.iter().any(|r|r["partial"]==true),"measuring":rows.iter().any(|r|r["measuring"]==true),"disks":rows,"omittedMounts":omitted,"folder":folder,
        "note":"Allocated bytes. Categories overlap the ranked folders. Parent folders include their children."})
}

fn collect(
    counters: &Counters,
    root: Option<&Path>,
    folder: Option<&Path>,
    depth: usize,
    until: Instant,
) -> io::Result<Value> {
    let inventory = inventory(counters, false, None)?;
    let mut rows = Vec::new();
    let selected = folder.and_then(|path| inventory.select(path));
    for disk in &inventory.disks {
        if folder.is_some() && selected != Some(&disk.key) {
            continue;
        }
        let totals = disk.measure(root, folder, until, |_| {})?;
        let row = if folder.is_some() {
            disk.direct(&totals, depth)
        } else {
            disk.row(&totals, None, depth, 36).unwrap()
        };
        rows.push(row);
    }
    if folder.is_some() && rows.is_empty() {
        return Err(refuse("Choose a folder on a listed local disk."));
    }
    Ok(answer(rows, inventory.omitted, folder))
}

impl Inventory {
    fn select(&self, path: &Path) -> Option<&String> {
        self.disks
            .iter()
            .filter_map(|d| Some((d.mount(path)?.as_os_str().len(), &d.key)))
            .max()
            .map(|(_, key)| key)
    }
}

fn options(body: &Value) -> io::Result<(Option<PathBuf>, usize)> {
    if !body.is_object()
        || body.get("folder").is_some_and(|v| !v.is_string())
        || body.get("depth").is_some_and(|v| !v.is_u64())
    {
        return Err(refuse("Choose a folder and a whole depth from 1 to 4."));
    }
    let folder = body.get("folder").and_then(Value::as_str).map(PathBuf::from);
    let depth = body.get("depth").and_then(Value::as_u64).unwrap_or(1);
    if !(1..=4).contains(&depth) || folder.as_deref().is_some_and(|path| !valid(path)) {
        return Err(refuse("Choose a listed folder and depth 1 to 4."));
    }
    Ok((folder, depth as usize))
}

pub fn work(input: &str) -> io::Result<()> {
    let request: Value = serde_json::from_str(input)?;
    let (folder, depth) = options(&request)?;
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 19);
        libc::syscall(libc::SYS_ioprio_set, 1, 0, 3 << 13);
    }
    let counters = Counters::new("/proc", "/sys");
    if let Some(daily) = request["inventory"].as_bool() {
        serde_json::to_writer(io::stdout(), &inventory(&counters, daily, None)?)?;
        return Ok(());
    }
    let config = crate::config::Config::load();
    if let Some(key) = request["disk"].as_str() {
        let disk = inventory(&counters, request["daily"] == true, Some(key))?
            .disks
            .pop()
            .ok_or_else(|| refuse("The disk changed."))?;
        let send = |totals: &Totals| {
            if serde_json::to_writer(io::stdout(), totals).is_ok() {
                println!()
            }
        };
        let limit = if folder.is_some() { LIMIT } else { BACKGROUND };
        let root = config.root.as_deref().filter(|p| {
            request["daily"] != true
                || counters.mounts().is_ok_and(|all| {
                    all.iter()
                        .filter(|(path, _)| p.starts_with(Path::new(OsStr::from_bytes(path))))
                        .max_by_key(|(path, _)| path.len())
                        .is_some_and(|(_, mount)| disk.ids.contains(&mount.id))
                })
        });
        let totals = disk.measure(root, folder.as_deref(), Instant::now() + limit, send)?;
        send(&totals);
    } else {
        serde_json::to_writer(
            io::stdout(),
            &collect(
                &counters,
                config.root.as_deref(),
                folder.as_deref(),
                depth,
                Instant::now() + LIMIT,
            )?,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn counts_blocks_once_without_following_links_or_listing_files() {
        let root = crate::fake::Folder::new("disk-use");
        let data = root.join("app-data/photos");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(root.join("backups/history")).unwrap();
        let private = data.join("private.txt");
        fs::write(&private, [1; 65536]).unwrap();
        fs::hard_link(&private, data.join("another.txt")).unwrap();
        fs::write(root.join("backups/history/archived"), [42; 8192]).unwrap();
        symlink(&data, root.join("alias")).unwrap();
        let dir = directory(None, root.as_os_str()).unwrap();
        assert!(directory(Some(&dir), OsStr::new("alias")).is_err());
        assert!(directory(Some(&dir), OsStr::new("..")).is_err());
        assert!(!valid(Path::new("/var/../srv")));
        let mut scan = Walk::new(Instant::now() + LIMIT, 2, 20, Some(&root));
        let found = scan.visit(&dir, &root, 0);
        scan.totals.rank(20);
        let report = scan.totals.report("btrfs", found + 123, found, false, 0);
        assert_eq!(report["partial"], false);
        assert_eq!(report["unaccounted"], 123);
        assert_eq!(report["folders"][0]["bytes"], scan.totals.categories["App data"]);
        assert_eq!(
            scan.totals.categories["App data"],
            [&private, &data, &root.join("app-data")]
                .iter()
                .map(|path| fs::metadata(path).unwrap().blocks() * 512)
                .sum::<u64>()
        );
        assert!(scan.totals.categories["Orbis history"] >= 8192);
        let text = report.to_string();
        assert!(text.contains("snapshots"));
        for private in ["private.txt", "another.txt", "archived", "alias"] {
            assert!(!text.contains(private));
        }
    }

    #[test]
    fn joins_subvolumes_without_counting_duplicate_mounts_and_supports_drill_down() {
        let base = crate::fake::Folder::new("usage-mounts");
        let proc = base.join("proc");
        let disk = base.join("data");
        let home = base.join("home");
        fs::create_dir_all(proc.join("self")).unwrap();
        fs::create_dir_all(disk.join("app-data/media")).unwrap();
        fs::create_dir_all(home.join("shared")).unwrap();
        fs::write(home.join("shared/secret.txt"), [3; 8192]).unwrap();
        let opened = directory(None, base.as_os_str()).unwrap();
        let info = fs::read_to_string(format!("/proc/self/fdinfo/{}", opened.as_raw_fd())).unwrap();
        let id = info.lines().find_map(|l| l.strip_prefix("mnt_id:")).unwrap().trim();
        fs::write(
            proc.join("self/mountinfo"),
            format!(
                "{id} 0 0:24 /@ {} rw - btrfs /dev/fake rw\n{id} 0 0:25 /@home {} rw - btrfs /dev/fake rw\n",
                disk.display(),
                home.display()
            ),
        )
        .unwrap();
        let counters = Counters::new(proc, base.join("sys"));
        let run = |folder: Option<&Path>| collect(&counters, Some(&disk), folder, 1, Instant::now() + LIMIT).unwrap();
        let result = run(None);
        assert_eq!(result["disks"].as_array().unwrap().len(), 1);
        let row = &result["disks"][0];
        assert_eq!(row["mounts"], json!([disk, home]));
        assert_eq!(
            row["usedBytes"].as_i64().unwrap() - row["accountedBytes"].as_i64().unwrap(),
            row["unaccounted"]
        );
        assert_eq!(row["folders"][0]["folder"], json!(home.join("shared")));
        assert!(!result.to_string().contains("secret.txt"));
        let deeper = run(Some(&disk.join("app-data")));
        assert_eq!(
            deeper["disks"][0]["folders"][0]["folder"],
            json!(disk.join("app-data/media"))
        );
    }

    #[test]
    fn known_places_arrive_before_their_parent_finishes_without_counting_twice() {
        let root = crate::fake::Folder::new("places");
        let data = root.join("app-data");
        fs::create_dir(&data).unwrap();
        fs::write(data.join("private"), [42; 8192]).unwrap();
        let mut walk = Walk::new(Instant::now() + LIMIT, 4, 10, Some(&root));
        let (tx, rx) = mpsc::sync_channel(1);
        walk.progress = Some(tx);
        walk.visit(&directory(None, root.as_os_str()).unwrap(), &root, 0);
        let place = rx.try_recv().unwrap();
        assert_eq!(place.finished, 0);
        assert!(place.categories["App data"] >= 8192);
        assert!(!walk.totals.categories.contains_key("App data"));
        walk.totals.merge(place, 10);
        assert_eq!(walk.totals.categories["App data"], walk.totals.folders[0].0);
    }

    #[test]
    fn a_budget_exhausted_mid_scan_reports_the_gap() {
        let root = crate::fake::Folder::new("disk-deadline");
        let mut walk = Walk::new(Instant::now(), 1, 10, None);
        assert_eq!(walk.visit(&File::open(root.as_path()).unwrap(), &root, 0), 0);
        let report = walk.totals.report("ext4", 800, 0, false, 0);
        assert_eq!(report["partial"], true);
        assert_eq!(report["unaccounted"], 800);
    }

    #[test]
    fn counts_an_unlinked_open_file_only_once() {
        let root = crate::fake::Folder::new("disk-deleted");
        let path = root.join("removed");
        fs::write(&path, [1; 8192]).unwrap();
        let file = File::open(&path).unwrap();
        let meta = file.metadata().unwrap();
        fs::remove_file(path).unwrap();
        fs::create_dir_all(root.join("10/fd")).unwrap();
        for i in 1..=2 {
            symlink(
                format!("/proc/self/fd/{}", file.as_raw_fd()),
                root.join(format!("10/fd/{i}")),
            )
            .unwrap();
        }
        fs::create_dir_all(root.join("10/fdinfo")).unwrap();
        for i in 1..=2 {
            fs::write(root.join(format!("10/fdinfo/{i}")), "mnt_id: 17\n").unwrap();
        }
        assert!(deleted_files(&root, &HashSet::from(["18".into()]), Instant::now() + LIMIT).is_empty());
        let deleted = deleted_files(&root, &HashSet::from(["17".into()]), Instant::now() + LIMIT);
        assert_eq!(deleted[&meta.dev()], meta.blocks() * 512);
    }
}
