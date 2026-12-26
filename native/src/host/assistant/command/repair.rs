use super::*;

fn service_name(name: &str) -> bool {
    name.len() <= 200
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.@-".contains(&c))
}

pub(super) fn service(command: &str, mode: Access) -> io::Result<bool> {
    let mut words = command.split_ascii_whitespace();
    if words.next() != Some("systemctl") {
        return Ok(false);
    }
    let args = words
        .filter(|s| !matches!(*s, "--no-pager" | "--show-transaction"))
        .collect::<Vec<_>>();
    if command.contains(['\r', '\n']) {
        return Err(refuse("Run systemctl by itself, on one line."));
    }
    match args.as_slice() {
        ["status" | "is-active" | "is-enabled" | "is-failed" | "cat", name] if service_name(name) => (),
        ["list-units" | "list-unit-files" | "--failed"] => (),
        ["restart" | "reload" | "start" | "stop", name] if service_name(name) => {
            if mode == Access::Read {
                return Err(refuse(
                    "This changes a service. Request repair access for this exact command.",
                ));
            }
            let base = name.strip_suffix(".service").unwrap_or(name);
            if (base.contains('.') && !name.ends_with(".service"))
                || base.contains('@')
                || base.starts_with("orbis")
                || base.starts_with("runtipi")
                || matches!(
                    base,
                    "docker"
                        | "containerd"
                        | "dbus"
                        | "systemd-logind"
                        | "systemd-journald"
                        | "systemd-udevd"
                        | "systemd"
                        | "init"
                )
                || (base.starts_with("systemd-") && !matches!(base, "systemd-resolved" | "systemd-timesyncd"))
            {
                return Err(refuse(
                    "Choose a single ordinary service. Use Orbis controls for apps, Orbis and power.",
                ));
            }
            let unit = format!("{base}.service");
            let id = crate::systemd::run(
                "systemctl",
                &["show", "--property=Id", "--value", &unit],
                Duration::from_secs(4),
            )?;
            if id.trim() != unit {
                return Err(refuse("Use the service's own name instead of an alias."));
            }
        }
        _ => {
            return Err(refuse(
                "Use systemctl status SERVICE or a separate start, stop, restart or reload command for one service. Use Orbis controls for power.",
            ));
        }
    }
    Ok(true)
}

pub(super) fn change(command: &str) -> Option<(&str, String)> {
    let mut words = command
        .split_ascii_whitespace()
        .filter(|word| !matches!(*word, "--no-pager" | "--show-transaction"));
    if words.next()? != "systemctl" {
        return None;
    }
    let verb = words.next()?;
    let name = words.next()?;
    matches!(verb, "start" | "stop" | "restart" | "reload").then(|| {
        (
            verb,
            format!("{}.service", name.strip_suffix(".service").unwrap_or(name)),
        )
    })
}

fn queued(output: &str, jobs: &str, verb: &str, unit: &str) -> Option<u32> {
    let id = output.lines().find_map(|line| {
        line.strip_prefix("Enqueued anchor job ")?
            .strip_suffix(&format!(" {unit}/{verb}."))?
            .parse::<u32>()
            .ok()
    })?;
    let expected = [id.to_string(), unit.to_owned(), verb.to_owned(), "waiting".to_owned()];
    jobs.lines()
        .any(|line| line.split_whitespace().eq(expected.iter()))
        .then_some(id)
}

fn state(status: &str, verb: &str) -> &'static str {
    let field = |key: &str| status.lines().find_map(|line| line.strip_prefix(key));
    match (field("ActiveState="), field("SubState=")) {
        (Some("activating" | "deactivating"), _) if verb == "restart" => "is still restarting",
        (Some("active"), Some("running")) => "is running",
        (Some("active"), _) => "is active",
        (Some("activating"), _) => "is starting",
        (Some("deactivating"), _) => "is stopping",
        (Some("reloading"), _) => "is reloading",
        (Some("inactive"), _) => "is stopped",
        (Some("failed"), _) => "has failed",
        _ => "has an unknown state",
    }
}

pub(super) fn report(verb: &str, unit: &str, interrupted: Option<&str>) -> String {
    let run = |args: &[&str]| crate::systemd::run("systemctl", args, Duration::from_secs(1)).unwrap_or_default();
    if let Some(output) = interrupted
        && output.contains("Enqueued anchor job ")
        && let Some(id) = queued(
            output,
            &run(&["list-jobs", "--no-legend", "--no-pager", "--full"]),
            verb,
            unit,
        )
    {
        run(&["cancel", &id.to_string()]);
    }
    let status = run(&["show", "--property=ActiveState,SubState", unit]);
    format!("{unit} {}.", state(&status, verb))
}

const TARGETS: [&str; 5] = [
    "/etc/motd",
    "/etc/issue",
    "/etc/hosts",
    "/etc/systemd/resolved.conf",
    "/etc/systemd/timesyncd.conf",
];
pub(super) const LIMIT: u64 = 65536;

pub(super) struct Edit {
    pub target: PathBuf,
    pub copy: PathBuf,
    pending: PathBuf,
    id: String,
    old: Vec<u8>,
    original: fs::Metadata,
}

fn remove(copy: &Path, stage: &Path, pending: &Path) {
    for path in [copy, stage, pending] {
        if let Err(e) = fs::remove_file(path)
            && e.kind() != io::ErrorKind::NotFound
        {
            return;
        }
    }
}

impl Drop for Edit {
    fn drop(&mut self) {
        remove(&self.copy, &self.stage(), &self.pending);
    }
}

fn token(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit())
}

fn backup_path(state: &Path, id: &str, target: &Path) -> PathBuf {
    state
        .join("repairs")
        .join(format!("{id}.{}", target.file_name().unwrap().to_string_lossy()))
}

pub(crate) fn cleanup(state: &Path) {
    clear_pending(state, Path::new("/"));
}

fn clear_pending(state: &Path, root: &Path) {
    let pending = state.join("pending-repair");
    files::clear_leftovers(&pending);
    if let Some((target, id)) = files::load::<(String, String)>(&pending, 256)
        && TARGETS.contains(&target.as_str())
        && token(&id)
    {
        let name = format!(".orbis-repair-{id}");
        let target = root.join(target.trim_start_matches('/'));
        files::clear_leftovers(&backup_path(state, &id, &target));
        remove(&root.join("run").join(&name), &target.with_file_name(name), &pending);
    }
}

pub(super) fn prepare(body: &Value, mode: Access, state: &Path, id: &str) -> io::Result<Option<Edit>> {
    if body["file"].is_null() {
        return Ok(None);
    }
    let file = body["file"].text();
    if mode != Access::Repair || !TARGETS.contains(&file) {
        return Err(refuse("Choose a supported configuration file with repair access."));
    }
    let target = PathBuf::from(file);
    let info = target.symlink_metadata()?;
    if target.canonicalize()? != target
        || !info.is_file()
        || info.uid() != 0
        || info.gid() != 0
        || info.nlink() != 1
        || info.mode() & 0o7022 != 0
    {
        return Err(refuse(
            "The configuration file must be an ordinary protected file owned by root.",
        ));
    }
    let old = files::read_trusted(&target, LIMIT)?;
    let copy = PathBuf::from(format!("/run/.orbis-repair-{id}"));
    let pending = state.join("pending-repair");
    cleanup(state);
    if pending.try_exists()? || copy.try_exists()? || target.with_file_name(copy.file_name().unwrap()).try_exists()? {
        return Err(refuse("A previous repair could not be cleaned up."));
    }
    files::save(&pending, &(file, id))?;
    let edit = Edit {
        target,
        copy,
        pending,
        old,
        original: info,
        id: id.to_owned(),
    };
    create(&edit.copy)?.write_all(&edit.old)?;
    Ok(Some(edit))
}

fn create(path: &Path) -> io::Result<File> {
    fs::OpenOptions::new()
        .write(true)
        .mode(0o600)
        .create_new(true)
        .open(path)
}

fn prune(folder: &Path, keep: &Path) {
    let mut copies = files::items(folder)
        .filter(|entry| entry.path() != keep && entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter(|entry| {
            entry.file_name().to_str().is_some_and(|name| {
                name.split_once('.').is_some_and(|(id, file)| {
                    token(id)
                        && TARGETS
                            .iter()
                            .any(|path| Path::new(path).file_name() == Some(file.as_ref()))
                })
            })
        })
        .collect::<Vec<_>>();
    copies.sort_by_cached_key(|entry| std::cmp::Reverse(entry.metadata().and_then(|info| info.modified()).ok()));
    for entry in copies.into_iter().skip(19) {
        let _ = fs::remove_file(entry.path());
    }
}

impl Edit {
    fn stage(&self) -> PathBuf {
        self.target.with_file_name(self.copy.file_name().unwrap())
    }

    fn unchanged(&self) -> io::Result<()> {
        let current = files::read_trusted(&self.target, LIMIT)?;
        let now = self.target.symlink_metadata()?;
        let before = &self.original;
        if self.old != current
            || before.dev() != now.dev()
            || before.ino() != now.ino()
            || before.uid() != now.uid()
            || before.gid() != now.gid()
            || before.mode() != now.mode()
            || before.nlink() != now.nlink()
            || before.ctime() != now.ctime()
            || before.ctime_nsec() != now.ctime_nsec()
        {
            return Err(refuse("The configuration changed during the repair. Read it again."));
        }
        Ok(())
    }

    pub fn save(&self, state: &Path, check: impl Fn() -> io::Result<()>) -> io::Result<String> {
        File::open(&self.copy)?.sync_all()?;
        let new = files::read_trusted(&self.copy, LIMIT)?;
        if new.contains(&0) || std::str::from_utf8(&new).is_err() {
            return Err(refuse(
                "The configuration must be UTF-8 text. The file was not changed.",
            ));
        }
        self.unchanged()?;
        if self.old == new {
            return Ok(String::new());
        }
        let stage = self.stage();
        let mut file = create(&stage)?;
        file.write_all(&new)?;
        if file.metadata()?.gid() != self.original.gid() {
            std::os::unix::fs::fchown(&file, None, Some(self.original.gid()))?;
        }
        file.set_permissions(fs::Permissions::from_mode(self.original.mode() & 0o777))?;
        if Path::new("/sys/fs/selinux/enforce").try_exists()? {
            crate::systemd::run(
                "chcon",
                &["--reference", self.target.to_str().unwrap(), stage.to_str().unwrap()],
                Duration::from_secs(5),
            )?;
        }
        file.sync_all()?;
        let folder = state.join("repairs");
        files::directory(&folder, 0o700)?;
        files::certain(&folder)?;
        let backup = backup_path(state, &self.id, &self.target);
        files::replace(&backup, &self.old, 0o600)?;
        prune(&folder, &backup);
        check()?;
        self.unchanged()?;
        files::rename(&stage, &self.target)?;
        files::certain(&self.target).map_err(|_| {
            io::Error::other(format!(
                "The file was replaced but could not be synced. Saved copy: {}",
                backup.display()
            ))
        })?;
        Ok(backup.display().to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_cancel_our_waiting_job_and_report_the_actual_state() {
        let output = "Enqueued anchor job 32 php8.2-fpm.service/restart.";
        let job = |jobs| queued(output, jobs, "restart", "php8.2-fpm.service");
        assert_eq!(job("32 php8.2-fpm.service restart waiting"), Some(32));
        assert_eq!(job("32 php8.2-fpm.service restart running"), None);
        assert_eq!(job("33 php8.2-fpm.service restart waiting"), None);
        assert_eq!(job("32 other.service restart waiting"), None);
        assert_eq!(state("SubState=running\nActiveState=active", "start"), "is running");
        assert_eq!(state("ActiveState=deactivating", "restart"), "is still restarting");
        assert_eq!(state("", "stop"), "has an unknown state");
        assert_eq!(
            change("systemctl --show-transaction restart php8.2-fpm.service"),
            Some(("restart", "php8.2-fpm.service".to_owned()))
        );
    }

    fn example(root: &Path, n: u32) -> Edit {
        let target = root.join("motd");
        let copy = root.join(format!("run/.orbis-repair-{n:032x}"));
        fs::create_dir_all(copy.parent().unwrap()).unwrap();
        files::replace(&target, b"old", 0o640).unwrap();
        files::replace(&copy, b"updated", 0o600).unwrap();
        Edit {
            original: target.metadata().unwrap(),
            id: format!("{n:032x}"),
            target,
            copy,
            pending: root.join("pending-repair"),
            old: b"old".to_vec(),
        }
    }

    #[test]
    fn commit_checks_again_after_staging() {
        let root = crate::fake::Folder::new("repair-changed");
        for which in 0..3 {
            let edit = example(&root, which);
            let target = &edit.target;
            assert!(
                edit.save(&root, || match which {
                    0 => fs::write(target, b"someone else's change"),
                    1 => fs::set_permissions(target, fs::Permissions::from_mode(0o600)),
                    _ => files::replace(target, b"old", 0o640),
                })
                .is_err()
            );
            assert_ne!(fs::read(target).unwrap(), b"updated");
        }
    }

    #[test]
    fn interrupted_and_oversize_repairs_leave_the_original_and_prior_backup() {
        let root = crate::fake::Folder::new("repair-interruption");
        let edit = example(&root, 1);
        let backup = edit.save(&root, || Ok(())).unwrap();
        assert_eq!(fs::read(&backup).unwrap(), b"old");
        assert_eq!(edit.target.metadata().unwrap().mode() & 0o777, 0o640);
        drop(edit);
        let mut edit = example(&root, 2);
        fs::write(&edit.target, b"another").unwrap();
        edit.original = edit.target.metadata().unwrap();
        edit.old = b"another".to_vec();
        assert!(edit.save(&root, || Err(refuse("Stopped"))).is_err());
        assert_eq!(fs::read(&backup).unwrap(), b"old");
        let stage = edit.stage();
        assert!(stage.exists());
        drop(edit);
        assert!(!stage.exists());
        let edit = example(&root, 3);
        fs::write(&edit.copy, vec![b'a'; LIMIT as usize + 1]).unwrap();
        assert!(edit.save(&root, || Ok(())).is_err());
        assert_eq!(fs::read(&edit.target).unwrap(), b"old");
    }

    #[test]
    fn startup_only_removes_the_recorded_staging_files() {
        let root = crate::fake::Folder::new("pending-repair");
        let id = "a".repeat(32);
        let pending = root.join("pending-repair");
        for dir in ["run", "etc/systemd"] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(format!("{dir}/.orbis-repair-{id}")), "staged").unwrap();
        }
        let other = root.join(format!("run/.orbis-repair-{}", "b".repeat(32)));
        fs::write(&other, "keep").unwrap();
        files::save(&pending, &("/etc/systemd/resolved.conf", &id)).unwrap();
        clear_pending(&root, &root);
        assert!(!root.join(format!("run/.orbis-repair-{id}")).exists());
        assert!(!root.join(format!("etc/systemd/.orbis-repair-{id}")).exists());
        assert!(other.exists() && !pending.exists());
    }

    #[test]
    fn keeps_twenty_across_targets_including_this_copy() {
        let root = crate::fake::Folder::new("repair-retention");
        let keep = root.join(format!("{:032x}.motd", 0));
        fs::write(&keep, "keep").unwrap();
        for n in 1..25 {
            fs::write(root.join(format!("{n:032x}.hosts")), "copy").unwrap();
        }
        fs::write(root.join("notes"), "ignore").unwrap();
        prune(&root, &keep);
        assert!(keep.exists() && root.join("notes").exists());
        assert_eq!(files::items(&*root).count(), 21);
    }
}
