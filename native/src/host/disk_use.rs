use super::{
    counters::{Counters, space},
    packages::refuse,
    sample,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{CString, OsStr};
use std::fs::{self, File};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};

const LIMIT: Duration = Duration::from_secs(8);
static BUSY: Mutex<()> = Mutex::new(());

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

struct Walk {
    deadline: Instant,
    depth: usize,
    limit: usize,
    links: HashSet<(u64, u64)>,
    folders: Vec<(u64, PathBuf, usize)>,
    categories: BTreeMap<&'static str, u64>,
    places: Vec<(PathBuf, &'static str)>,
    skipped: usize,
    unreadable: usize,
    limited: bool,
    visited: u64,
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
            links: HashSet::new(),
            folders: vec![],
            categories: BTreeMap::new(),
            places,
            skipped: 0,
            unreadable: 0,
            limited: false,
            visited: 0,
        }
    }

    fn stopped(&mut self) -> bool {
        if self.visited >= 2_000_000 || Instant::now() >= self.deadline {
            self.limited = true;
            return true;
        }
        false
    }

    fn visit(&mut self, dir: &File, path: &Path, depth: usize) -> u64 {
        if self.stopped() {
            return 0;
        }
        if depth > 96 {
            self.unreadable += 1;
            return 0;
        }
        let Ok(meta) = dir.metadata() else {
            self.unreadable += 1;
            return 0;
        };
        let Ok(entries) = fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd())) else {
            self.unreadable += 1;
            return 0;
        };
        let mut own = meta.blocks().saturating_mul(512);
        let mut total = 0u64;
        let mut deferred = Vec::new();
        let prioritize = depth < 5 && self.places.iter().any(|(p, _)| p.starts_with(path) && path != p);
        for entry in entries {
            if self.stopped() {
                break;
            }
            self.visited += 1;
            let Ok(entry) = entry else {
                self.unreadable += 1;
                continue;
            };
            let Ok(kind) = entry.file_type() else {
                self.unreadable += 1;
                continue;
            };
            if kind.is_dir() {
                let name = entry.file_name();
                if prioritize
                    && deferred.len() < 1024
                    && !self.places.iter().any(|(p, _)| p.starts_with(path.join(&name)))
                {
                    deferred.push(name);
                } else {
                    total = total.saturating_add(self.child(dir, path, &name, depth));
                }
            } else {
                let Ok(info) = entry.metadata() else {
                    self.unreadable += 1;
                    continue;
                };
                if info.dev() != meta.dev() {
                    self.skipped += 1;
                    continue;
                }
                if info.nlink() > 1 {
                    if self.links.len() >= 100_000 {
                        self.unreadable += 1;
                        continue;
                    }
                    if !self.links.insert((info.dev(), info.ino())) {
                        continue;
                    }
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
        if let Some((_, name)) = self.places.iter().find(|(p, _)| path.starts_with(p)) {
            *self.categories.entry(name).or_default() += own;
        }
        total = total.saturating_add(own);
        if depth > 0 && depth <= self.depth && valid(path) {
            self.folders.push((total, path.into(), depth));
            self.folders.sort_unstable_by_key(|row| std::cmp::Reverse(row.0));
            self.folders.truncate(self.limit);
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
                    self.skipped += 1;
                    return 0;
                }
                self.visit(&child, &path.join(name), depth + 1)
            }
            Err(e) => {
                if e.raw_os_error() == Some(libc::EXDEV) {
                    self.skipped += 1;
                } else {
                    self.unreadable += 1;
                }
                0
            }
        }
    }

    fn report(&self, kind: &str, used: u64, accounted: u64, focused: bool, deleted: u64) -> Value {
        let mut reasons = vec![];
        if self.limited {
            reasons.push("The scan reached its time or entry limit. Narrow the folder to continue.");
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
            .map(|(bytes, path, depth)| json!({"folder":path,"depth":depth,"bytes":bytes}))
            .collect::<Vec<_>>();
        json!({"accountedBytes":accounted,"unaccounted":used as i64-accounted as i64,"partial":self.limited||self.unreadable>0,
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

fn collect(
    counters: &Counters,
    root: Option<&Path>,
    folder: Option<&Path>,
    depth: usize,
    until: Instant,
) -> io::Result<Value> {
    let mut disks: BTreeMap<(String, String), BTreeMap<PathBuf, PathBuf>> = BTreeMap::new();
    let mut local = HashSet::new();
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
        if folder.is_some_and(|p| !p.starts_with(&path)) {
            continue;
        }
        if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        local.insert(info.id);
        let btrfs = info.kind == "btrfs";
        let mounts = disks.entry((info.kind, info.source)).or_default();
        let at = PathBuf::from(info.root);
        if mounts.contains_key(&at) || (!btrfs && mounts.keys().any(|existing| at.starts_with(existing))) {
            continue;
        }
        if !btrfs {
            mounts.retain(|existing, _| !existing.starts_with(&at));
        }
        mounts.insert(at, path);
    }
    if let Some(folder) = folder {
        let selected = disks
            .values()
            .flat_map(|m| m.values())
            .max_by_key(|p| p.as_os_str().len())
            .cloned();
        disks.retain(|_, m| m.values().any(|p| Some(p) == selected.as_ref()));
        if disks.is_empty() || !valid(folder) {
            return Err(refuse("Choose a folder on a listed local disk."));
        }
    }
    let mut deleted = if folder.is_none() {
        deleted_files(&counters.proc, &local, Instant::now() + Duration::from_millis(250))
    } else {
        HashMap::new()
    };
    let count = disks.len().min(24);
    omitted += disks.len() - count;
    let mut rows = vec![];
    for (i, ((kind, _), paths)) in disks.into_iter().take(count).enumerate() {
        let mut mounts = paths.into_values().collect::<Vec<_>>();
        mounts.sort();
        let mount = &mounts[0];
        let Ok((size, free, available)) = space(mount) else {
            omitted += 1;
            continue;
        };
        let mut walk = Walk::new(until, depth, (96 / count).min(36), root);
        let mut accounted = 0u64;
        let mut open = 0u64;
        let mut start = Instant::now();
        let end = start + until.saturating_duration_since(start) / (count - i) as u32;
        for (n, path) in mounts.iter().enumerate() {
            if folder.is_some_and(|f| {
                !f.starts_with(path)
                    || mounts
                        .iter()
                        .any(|other| other != path && other.starts_with(path) && f.starts_with(other))
            }) {
                continue;
            }
            let from = folder.unwrap_or(path);
            start = Instant::now();
            walk.deadline = start + end.saturating_duration_since(start) / (mounts.len() - n) as u32;
            let opened = directory(None, path.as_os_str()).and_then(|dir| {
                if from == path {
                    return Ok(dir);
                }
                directory(Some(&dir), from.strip_prefix(path).unwrap().as_os_str())
            });
            let Ok(dir) = opened else {
                walk.unreadable += 1;
                continue;
            };
            if let Ok(meta) = dir.metadata()
                && folder.is_none()
            {
                open += deleted.remove(&meta.dev()).unwrap_or(0);
            }
            accounted = accounted.saturating_add(walk.visit(&dir, from, 0));
        }
        let mut row = walk.report(
            &kind,
            size - free,
            accounted.saturating_add(open),
            folder.is_some(),
            open,
        );
        row["mount"] = json!(mount);
        row["mounts"] = json!(mounts.iter().take(16).collect::<Vec<_>>());
        row["filesystem"] = json!(kind);
        row["sizeBytes"] = size.into();
        row["usedBytes"] = (size - free).into();
        row["freeBytes"] = free.into();
        row["availableBytes"] = available.into();
        rows.push(row);
    }
    Ok(
        json!({"partial":omitted>0||rows.iter().any(|r|r["partial"]==true),"disks":rows,"omittedMounts":omitted,"folder":folder,
        "note":"Allocated bytes. Categories overlap the ranked folders. Parent folders include their children."}),
    )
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
    let (folder, depth) = options(&serde_json::from_str(input)?)?;
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 19);
        libc::syscall(libc::SYS_ioprio_set, 1, 0, 3 << 13);
    }
    let value = collect(
        &Counters::new("/proc", "/sys"),
        crate::config::Config::load().root.as_deref(),
        folder.as_deref(),
        depth,
        Instant::now() + LIMIT,
    )?;
    serde_json::to_writer(io::stdout(), &value)?;
    Ok(())
}

pub(super) fn read(body: &Value) -> io::Result<Value> {
    let (folder, depth) = options(body)?;
    let _guard = BUSY.try_lock().map_err(|_| refuse("A disk scan is already running."))?;
    let mut request = json!({"depth":depth});
    if let Some(path) = folder {
        request["folder"] = json!(path);
    }
    let mut child = Command::new("/proc/self/exe")
        .arg("disk-use-work")
        .arg(request.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let _ = tx.send(serde_json::from_reader(stdout));
    });
    let result = rx.recv_timeout(LIMIT + Duration::from_secs(1));
    if result.is_err() {
        let _ = child.kill();
    }
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    match result {
        Ok(value) => value.map_err(|_| refuse("The scan failed. Choose a folder on a listed local disk.")),
        Err(_) => {
            Ok(json!({"partial":true,"disks":[],"reason":"A disk stopped responding. Retry with a single folder."}))
        }
    }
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
        let report = scan.report("btrfs", found + 123, found, false, 0);
        assert_eq!(report["partial"], false);
        assert_eq!(report["unaccounted"], 123);
        assert_eq!(report["folders"][0]["bytes"], scan.categories["App data"]);
        assert_eq!(
            scan.categories["App data"],
            [&private, &data, &root.join("app-data")]
                .iter()
                .map(|path| fs::metadata(path).unwrap().blocks() * 512)
                .sum::<u64>()
        );
        assert!(scan.categories["Orbis history"] >= 8192);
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
        fs::write(
            proc.join("self/mountinfo"),
            format!(
                "21 0 0:24 /@ {} rw - btrfs /dev/fake rw\n22 0 0:25 /@home {} rw - btrfs /dev/fake rw\n",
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
    fn a_budget_exhausted_mid_scan_reports_the_gap() {
        let root = crate::fake::Folder::new("disk-deadline");
        let mut walk = Walk::new(Instant::now(), 1, 10, None);
        assert_eq!(walk.visit(&File::open(root.as_path()).unwrap(), &root, 0), 0);
        let report = walk.report("ext4", 800, 0, false, 0);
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
