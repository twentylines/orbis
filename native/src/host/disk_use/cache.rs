use super::*;
use std::collections::VecDeque;
use std::io::BufReader;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::Condvar;

const MAX: usize = 1 << 20;
type Saved = BTreeMap<String, Totals>;

#[derive(Default)]
struct State {
    done: Saved,
    queue: VecDeque<(String, bool)>,
    partial: Option<Totals>,
    pause: Option<Instant>,
    background: Option<Child>,
    foreground: Option<Child>,
}

pub(in crate::host) struct DiskUse {
    state: PathBuf,
    cache: PathBuf,
    inner: Mutex<State>,
    changed: Condvar,
}

fn busy(state: &Path, units: &Path) -> bool {
    if state.join(crate::change::FILE).try_exists().unwrap_or(true) {
        return true;
    }
    for name in ["lock", "admission.lock", "change.lock"] {
        match File::open(state.join(name)) {
            Ok(file) if file.try_lock_shared().is_err() => return true,
            Err(e) if e.kind() != io::ErrorKind::NotFound => return true,
            _ => {}
        }
    }
    let Ok(entries) = fs::read_dir(units) else { return true };
    entries.flatten().any(|entry| {
        let name = entry.file_name();
        let Some(unit) = name.to_str().and_then(|s| s.strip_prefix("orbis-")) else {
            return false;
        };
        [
            "backup-",
            "watch-",
            "update-",
            "upgrade-",
            "package-",
            "dashboard-power",
            "restore-",
            "recover-",
        ]
        .iter()
        .any(|p| unit.starts_with(p))
    })
}

fn live(daily: bool) -> io::Result<Inventory> {
    let input = json!({"inventory":daily}).to_string();
    let result = crate::command::probe(&["disk-use-work", &input], Duration::from_millis(850))?;
    Ok(serde_json::from_slice(&result)?)
}

impl State {
    fn due(&self, key: &str, daily: bool) -> bool {
        let age = if daily { 86400 } else { 600 };
        self.done
            .get(key)
            .is_none_or(|s| now().saturating_sub(s.at) >= age || s.at > now())
    }

    fn enqueue(&mut self, inventory: &Inventory, daily: bool) {
        for disk in &inventory.disks {
            if (!daily || disk.ssd) && self.due(&disk.key, daily) && !self.queue.iter().any(|(k, _)| k == &disk.key) {
                self.queue.push_back((disk.key.clone(), daily));
            }
        }
    }

    fn signal(&self, signal: i32) {
        if let Some(child) = &self.background {
            unsafe {
                libc::kill(child.id() as i32, signal);
            }
        }
    }

    fn paused(&self) -> bool {
        self.pause.is_some_and(|until| until > Instant::now())
    }

    fn row(&self, disk: &Disk, folder: Option<&Path>, depth: usize, limit: usize) -> Option<Value> {
        let key = &disk.key;
        let running = self.queue.iter().any(|(id, _)| id == key);
        let progress = self
            .partial
            .as_ref()
            .filter(|_| self.queue.front().is_some_and(|(id, _)| id == key));
        let empty = Totals::default();
        let totals = self.done.get(key).or(progress).unwrap_or(&empty);
        let mut row = disk.row(totals, folder, depth, limit)?;
        row["measuring"] = running.into();
        if let Some(p) = progress {
            row["foldersMeasured"] = p.finished.into();
            row["foldersTotal"] = p.count.into();
        }
        if totals.at == 0 {
            row["partial"] = true.into();
            let reason = if running {
                "Only finished folders are included. Other folders have not been measured yet."
            } else {
                "No folder measurement is available. Try again after other server work finishes."
            };
            row["reasons"].as_array_mut()?.insert(0, reason.into());
        }
        Some(row)
    }
}

impl DiskUse {
    pub(in crate::host) fn new(state: &Path) -> Arc<Self> {
        let cache = state.join("state/disk-use.json");
        let mut done: Saved = fs::symlink_metadata(&cache)
            .ok()
            .filter(|m| m.is_file() && m.mode() & 0o077 == 0)
            .and_then(|_| files::load(&cache, MAX as u64))
            .unwrap_or_default();
        done.retain(|key, m| {
            key.len() == 64
                && m.at > 0
                && m.at <= now()
                && m.used <= sample::SAFE
                && m.accounted <= sample::SAFE
                && m.folders.iter().all(|(_, p, d, _)| valid(p) && (1..=4).contains(d))
        });
        Arc::new(Self {
            state: state.into(),
            cache,
            inner: Mutex::new(State {
                done,
                ..State::default()
            }),
            changed: Condvar::new(),
        })
    }

    fn busy(&self) -> bool {
        busy(&self.state, Path::new("/run/systemd/transient"))
    }

    pub(in crate::host) fn stop(&self) {
        let mut state = locked(&self.inner);
        state.pause = Some(Instant::now() + Duration::from_secs(3));
        state.signal(libc::SIGKILL);
        if let Some(child) = state.foreground.as_mut() {
            let _ = child.kill();
        }
        self.changed.notify_all();
    }

    fn schedule(self: &Arc<Self>, inventory: &Inventory, daily: bool) -> bool {
        let mut state = locked(&self.inner);
        if !daily {
            state.done.retain(|k, _| inventory.disks.iter().any(|d| &d.key == k));
        }
        if state.paused() || self.busy() {
            return false;
        }
        let start = state.queue.is_empty();
        let cold = start && !inventory.disks.iter().any(|disk| state.done.contains_key(&disk.key));
        state.enqueue(inventory, daily);
        if start && !state.queue.is_empty() {
            let own = self.clone();
            thread::spawn(move || own.run());
        }
        cold
    }

    fn run(&self) {
        loop {
            let Some((key, daily)) = locked(&self.inner).queue.front().cloned() else {
                return;
            };
            let result = self.scan(&key, None, daily);
            let mut state = locked(&self.inner);
            state.queue.pop_front();
            state.partial = None;
            if state.paused() || self.busy() {
                state.queue.clear();
            }
            let save = result
                .ok()
                .filter(|t| !t.limited || !state.done.contains_key(&key))
                .map(|totals| {
                    state.done.insert(key, totals);
                    state.done.clone()
                });
            let last = state.queue.is_empty();
            self.changed.notify_all();
            drop(state);
            if let Some(mut done) = save {
                while let Ok(bytes) = serde_json::to_vec(&done) {
                    if bytes.len() <= MAX {
                        let _ = files::replace(&self.cache, &bytes, 0o600);
                        break;
                    }
                    if done.values().all(|m| m.folders.is_empty()) {
                        break;
                    }
                    for m in done.values_mut() {
                        m.folders.truncate(m.folders.len() / 2);
                    }
                }
            }
            if last {
                return;
            }
        }
    }

    fn scan(&self, key: &str, folder: Option<&Path>, daily: bool) -> io::Result<Totals> {
        let mut request = json!({"disk":key,"daily":daily});
        if let Some(path) = folder {
            request["folder"] = json!(path)
        }
        let until = Instant::now() + if folder.is_some() { LIMIT } else { BACKGROUND } + Duration::from_millis(500);
        let mut command = Command::new("/proc/self/exe");
        command
            .arg("disk-use-work")
            .arg(request.to_string())
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped());
        unsafe {
            command.pre_exec(|| {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                Ok(())
            });
        }
        let mut state = locked(&self.inner);
        if folder.is_none() {
            state = self
                .changed
                .wait_while(state, |s| s.foreground.is_some() && !s.paused())
                .unwrap();
        }
        if state.paused() || self.busy() || state.foreground.is_some() {
            return Err(refuse("Other server work has priority."));
        }
        let mut child = command.spawn()?;
        let stdout = child.stdout.take().unwrap();
        if folder.is_some() {
            state.signal(libc::SIGSTOP);
            state.foreground = Some(child);
        } else {
            state.background = Some(child);
        }
        drop(state);
        let (tx, rx) = mpsc::sync_channel(1);
        thread::spawn(move || {
            for value in serde_json::Deserializer::from_reader(BufReader::new(stdout)).into_iter::<Totals>() {
                let Ok(totals) = value else { break };
                if tx.send(totals).is_err() {
                    break;
                }
            }
        });
        let result = loop {
            if Instant::now() >= until || self.busy() || locked(&self.inner).paused() {
                break Err(refuse("Disk measurement was interrupted."));
            }
            match rx.recv_timeout(Duration::from_millis(200)) {
                Ok(totals) if totals.at > 0 => break Ok(totals),
                Ok(totals) => locked(&self.inner).partial = Some(totals),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => break Err(refuse("The scan failed. Choose a folder on a listed local disk.")),
            }
        };
        let mut state = locked(&self.inner);
        let child = if folder.is_some() {
            state.signal(libc::SIGCONT);
            self.changed.notify_all();
            state.foreground.take()
        } else {
            state.background.take()
        };
        if let Some(mut child) = child {
            if result.is_err() {
                let _ = child.kill();
            }
            thread::spawn(move || {
                let _ = child.wait();
            });
        }
        result
    }

    pub(in crate::host) fn read(self: &Arc<Self>, body: &Value) -> io::Result<Value> {
        let (folder, depth) = options(body)?;
        let began = Instant::now();
        let inventory = live(false)?;
        if let Some(path) = folder.as_deref() {
            let key = inventory
                .select(path)
                .ok_or_else(|| refuse("Choose a folder on a listed local disk."))?;
            let disk = inventory.disks.iter().find(|d| &d.key == key).unwrap();
            let cached = locked(&self.inner).row(disk, Some(path), depth, 36);
            if let Some(mut row) = cached {
                self.schedule(&inventory, false);
                row["measuring"] = locked(&self.inner).queue.iter().any(|(id, _)| id == key).into();
                return Ok(answer(vec![row], inventory.omitted, Some(path)));
            }
            let totals = self.scan(key, Some(path), false)?;
            let row = disk.direct(&totals, depth);
            return Ok(answer(vec![row], inventory.omitted, Some(path)));
        }
        let cold = self.schedule(&inventory, false);
        let mut state = locked(&self.inner);
        if cold {
            let left = Duration::from_millis(1400).saturating_sub(began.elapsed());
            state = self
                .changed
                .wait_timeout_while(state, left, |s| !s.queue.is_empty() && !s.paused())
                .unwrap()
                .0;
        }
        let limit = (96 / inventory.disks.len().max(1)).min(36);
        let rows = inventory
            .disks
            .iter()
            .filter_map(|d| state.row(d, None, depth, limit))
            .collect();
        Ok(answer(rows, inventory.omitted, None))
    }

    pub(in crate::host) fn keep(self: Arc<Self>) {
        loop {
            thread::sleep(Duration::from_secs(60 * 15));
            let cpus = thread::available_parallelism().map_or(1, usize::from);
            let idle = sample::small(Path::new("/proc/loadavg"))
                .and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok())
                .is_some_and(|load| load < cpus as f64 * 0.75);
            if idle
                && !self.busy()
                && locked(&self.inner).queue.is_empty()
                && let Ok(inventory) = live(true)
            {
                self.schedule(&inventory, true);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn disk() -> Disk {
        Disk {
            key: "a".repeat(64),
            kind: "ext4".into(),
            mounts: vec!["/".into()],
            ids: HashSet::new(),
            ssd: true,
            size: 1000,
            free: 300,
            available: 200,
        }
    }

    fn saved(age: u64) -> Totals {
        Totals {
            at: now() - age,
            used: 600,
            accounted: 550,
            folders: vec![(550, "/one".into(), 1, 1), (500, "/one/two".into(), 2, 0)],
            ..Totals::default()
        }
    }

    #[test]
    fn reopens_the_last_measurement_with_live_space_and_drills_down() {
        let state = crate::fake::Folder::new("saved-usage");
        fs::create_dir(state.join("state")).unwrap();
        let disk = disk();
        let cache = state.join("state/disk-use.json");
        files::save(&cache, &Saved::from([(disk.key.clone(), saved(10))])).unwrap();
        let usage = DiskUse::new(&state);
        fs::remove_file(cache).unwrap();
        let data = locked(&usage.inner);
        let row = data.row(&disk, None, 1, 5).unwrap();
        assert_eq!(row["usedChangeBytes"], 100);
        assert_eq!(row["unaccounted"], 150);
        assert_eq!(row["freeBytes"], 300);
        assert_eq!(row["measuring"], false);
        assert!(!data.due(&disk.key, false));
        let inside = data.row(&disk, Some(Path::new("/one")), 1, 5).unwrap();
        assert_eq!(inside["folders"][0], json!({"folder":"/one/two","depth":1,"bytes":500}));
        assert!(data.row(&disk, Some(Path::new("/one/two")), 4, 5).is_none());
    }

    #[test]
    fn refreshes_behind_an_old_answer_only_once() {
        let disks = Inventory {
            disks: vec![disk()],
            omitted: 0,
        };
        let disk = &disks.disks[0];
        let mut state = State::default();
        state.done.insert(disk.key.clone(), saved(700));
        state.enqueue(&disks, true);
        assert!(state.queue.is_empty());
        state.enqueue(&disks, false);
        state.enqueue(&disks, false);
        assert_eq!(state.queue.len(), 1);
        let row = state.row(disk, None, 1, 5).unwrap();
        assert_eq!(row["measuring"], true);
        assert_eq!(row["accountedBytes"], 550);
        assert!(row["measuredAt"].is_string());
    }

    #[test]
    fn refuses_broken_and_oversized_files() {
        let state = crate::fake::Folder::new("broken-usage");
        fs::create_dir(state.join("state")).unwrap();
        let cache = state.join("state/disk-use.json");
        for bytes in [b"{".to_vec(), vec![b'x'; MAX + 1]] {
            files::replace(&cache, &bytes, 0o600).unwrap();
            assert!(locked(&DiskUse::new(&state).inner).done.is_empty());
        }
    }

    #[test]
    fn another_disk_at_the_same_mount_starts_empty_and_rotating_disks_wait_for_a_question() {
        let mut disk = disk();
        let mut state = State::default();
        state.done.insert(disk.key.clone(), saved(0));
        disk.key = "b".repeat(64);
        disk.ssd = false;
        let row = state.row(&disk, None, 4, 5).unwrap();
        assert_eq!(row["partial"], true);
        assert_eq!(row["folders"], json!([]));
        assert!(row["measuredAt"].is_null());
        let inventory = Inventory {
            disks: vec![disk],
            omitted: 0,
        };
        state.enqueue(&inventory, true);
        assert!(state.queue.is_empty());
        state.enqueue(&inventory, false);
        assert_eq!(state.queue.len(), 1);
    }

    #[test]
    fn first_scan_reports_only_finished_folders_and_the_remaining_gap() {
        let disk = disk();
        let mut state = State::default();
        state.queue.push_back((disk.key.clone(), false));
        state.partial = Some(Totals {
            finished: 3,
            count: 9,
            at: 0,
            ..saved(0)
        });
        let row = state.row(&disk, None, 1, 5).unwrap();
        assert_eq!(row["partial"], true);
        assert!(row["measuredAt"].is_null());
        assert_eq!(row["foldersMeasured"], 3);
        assert_eq!(row["foldersTotal"], 9);
        assert_eq!(row["unaccounted"], 150);
        assert_eq!(row["folders"][0]["folder"], "/one");
    }

    #[test]
    fn backup_stops_a_running_worker_and_prevents_new_measurements() {
        let root = crate::fake::Folder::new("backup-before-disk");
        let usage = DiskUse::new(&root);
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        locked(&usage.inner).background = Some(child);
        assert!(!busy(&root, &root));
        fs::write(root.join("orbis-backup-test.service"), []).unwrap();
        assert!(busy(&root, &root));
        usage.stop();
        let mut state = locked(&usage.inner);
        assert!(state.paused());
        assert!(!state.background.take().unwrap().wait().unwrap().success());
    }

    #[test]
    fn hard_links_stay_bounded_and_overflow_is_explicit() {
        let mut walk = Walk::new(Instant::now() + LIMIT, 1, 5, None);
        for ino in 0..LINKS {
            assert!(walk.unique((1, ino as u64)));
        }
        assert!(!walk.unique((1, 0)));
        assert!(!walk.totals.link_limit);
        assert!(!walk.unique((2, 0)));
        assert_eq!(locked(&walk.links).count, LINKS);
        assert_eq!(walk.totals.report("ext4", 0, 0, false, 0)["partial"], true);
    }
}
