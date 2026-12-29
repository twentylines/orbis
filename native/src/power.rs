//! Stopping, starting and powering off. Nothing here refuses because something else is broken.

use std::collections::BTreeSet;
use std::fs::OpenOptions;
use std::io;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::config::Config;
use crate::docker::{Container, Docker, found};
use crate::files;
use crate::guard::is_identifier;
use crate::hold;
use crate::http::refuse;
use crate::systemd::{Systemd, Units};

pub const CORE: &str = "runtipi";
pub const DATABASE: &str = "runtipi-db";
pub const QUEUE: &str = "runtipi-queue";
pub const PROXY: &str = "runtipi-reverse-proxy";

/// What people call a container of Orbis.
pub fn called(name: &str) -> &str {
    match name {
        CORE => "Orbis",
        DATABASE => "The database",
        QUEUE => "The queue",
        PROXY => "The proxy",
        other => other,
    }
}
pub const HOST_UNIT: &str = "orbis-host.service";
const NOTICE: &str = "state/power.json";
/// Tells Sentinel, which cannot read the state itself, that Orbis sleeps on purpose.
pub const ASLEEP: &str = "/run/orbis-guard/suspended";
pub const DOOR: [&str; 2] = ["orbis-door.socket", "orbis-door.service"];

pub const OWN_UNITS: [&str; 11] = [
    "orbis-host.socket",
    HOST_UNIT,
    "orbis-sentinel.service",
    "orbis-sentinel.socket",
    "orbis-door.service",
    "orbis-door.socket",
    "orbis-local-ota.service",
    "orbis-lan@80.service",
    "orbis-lan@80.socket",
    "orbis-lan@443.service",
    "orbis-lan@443.socket",
];

pub struct Orbis<'a> {
    pub docker: &'a Docker,
    pub units: &'a dyn Units,
    pub root: Option<PathBuf>,
    pub state: PathBuf,
    pub grace: u64,
}

fn live<'a>(stack: &'a [Container], name: &str) -> Vec<&'a Container> {
    stack.iter().filter(|item| item.is(name) && !item.stopped()).collect()
}

impl<'a> Orbis<'a> {
    pub fn new(docker: &'a Docker, units: &'a dyn Units, root: Option<PathBuf>, state: &Path, grace: u64) -> Self {
        Self {
            docker,
            units,
            root,
            state: state.to_owned(),
            grace,
        }
    }

    pub fn here(config: &Config, docker: &'a Docker, grace: u64) -> Self {
        Self::new(docker, &Systemd, config.root.clone(), &config.state, grace)
    }
}

pub struct Outcome {
    pub notes: Vec<String>,
    pub survivors: Vec<String>,
}

impl Outcome {
    pub fn complete(&self) -> bool {
        self.survivors.is_empty()
    }
}

pub fn is_update_worker(unit: &str) -> bool {
    unit.strip_prefix("orbis-upgrade-")
        .map(|name| name.strip_prefix("reconcile-").unwrap_or(name))
        .and_then(|name| name.strip_suffix(".service"))
        .is_some_and(is_identifier)
}

impl Orbis<'_> {
    /// Only this installation's own services. Apps are never part of the result.
    pub fn stack(&self) -> io::Result<Vec<Container>> {
        Ok(self
            .docker
            .list()?
            .into_iter()
            .filter(|container| self.owns(container))
            .collect())
    }

    fn owns(&self, container: &Container) -> bool {
        let Some(service) = container.label("com.docker.compose.service") else {
            return false;
        };
        [CORE, DATABASE, QUEUE, PROXY].contains(&service)
            && container.is(service)
            && container.label("com.docker.compose.project") == Some("runtipi")
            && self.root.as_ref().is_none_or(|root| {
                container.label("com.docker.compose.project.working_dir").map(Path::new) == Some(root)
            })
    }

    /// Ask, then force. Docker applies the grace period to every container at the same time.
    fn halt(&self, containers: &[&Container]) -> Vec<String> {
        std::thread::scope(|scope| {
            let work: Vec<_> = containers
                .iter()
                .map(|container| {
                    scope.spawn(|| {
                        let alive = self.docker.halt(&container.id, self.grace).is_err();
                        alive.then(|| container.names.first().unwrap_or(&container.id).clone())
                    })
                })
                .collect();
            work.into_iter().filter_map(|work| work.join().ok().flatten()).collect()
        })
    }

    pub fn update_workers(&self) -> io::Result<Vec<String>> {
        // The watcher goes first, or it would bring the old version back.
        let mut units = self.units.active("orbis-watch-*.service")?;
        units.extend(self.units.active("orbis-update-*.service")?);
        let old = self.units.active("orbis-upgrade-*.service")?;
        units.extend(old.into_iter().filter(|unit| is_update_worker(unit)));
        Ok(units)
    }

    /// The same without a move of the app data, which leaves the proxy alone and can take hours.
    pub fn proxy_workers(&self) -> io::Result<Vec<String>> {
        let mut units = self.update_workers()?;
        if let Some(moving) = self.moving() {
            units.retain(|unit| !unit.contains(&moving));
        }
        Ok(units)
    }

    pub fn moving(&self) -> Option<String> {
        let change = crate::change::read(&self.state).ok().flatten();
        change.filter(crate::relocate::is_move).map(|change| change.id)
    }

    /// Updates of any version, except the one doing this. What is only being downloaded can go on.
    pub fn stop_other_updates(&self, own: &str) {
        let mut workers = self.update_workers().unwrap_or_default();
        workers.retain(|unit| !unit.contains(own) && !unit.starts_with("orbis-update-fetch-"));
        let _ = self.units.end(&workers);
    }

    pub fn stop_update(&self) -> bool {
        let Ok(workers) = self.update_workers() else {
            return false;
        };
        let _ = self.units.end(&workers);
        self.update_workers().is_ok_and(|workers| workers.is_empty())
    }

    /// The dashboard passes this on to open browsers as it stops, so they can say what happened.
    pub fn announce(&self, action: &str) {
        let Some(root) = &self.root else { return };
        let notice = json!({ "action": action, "at": files::clock().as_secs() });
        let _ = files::save(&root.join(NOTICE), &notice);
    }

    /// Runs what stops the dashboard for good. While it stops, it tells the paired servers that this one is no longer one of them.
    pub fn part<T>(&self, stop: impl FnOnce() -> T) -> T {
        self.announce("unpair");
        let stopped = stop();
        if let Some(root) = &self.root {
            let _ = std::fs::remove_file(root.join(NOTICE));
        }
        stopped
    }

    /// Stops Orbis and nothing else. Every step runs even if the ones before it failed.
    pub fn shut_down(&self, mut progress: impl FnMut(&str)) -> Outcome {
        let mut notes = Vec::new();
        self.announce("stop-orbis");
        if let Some(root) = &self.root {
            crate::backup::give_way(root, self.docker, self.units);
        }
        if !self.stop_update() {
            notes.push("An update worker may still be running.".to_owned());
        }
        let units = match self.units.active("orbis-*") {
            Ok(active) => active
                .into_iter()
                .filter(|unit| OWN_UNITS.contains(&unit.as_str()))
                .collect(),
            Err(_) => {
                notes.push("Could not list the Orbis services.".to_owned());
                OWN_UNITS[..6].iter().map(|unit| unit.to_string()).collect::<Vec<_>>()
            }
        };
        if self.remember(&units).is_err() {
            notes.push("Could not save which services were running. Run orbis to start them.".to_owned());
        }
        let mut survivors = Vec::new();
        match self.stack() {
            Ok(stack) => {
                let live = |name: &str| live(&stack, name);
                progress("Stopping the dashboard");
                survivors.extend(self.halt(&live(CORE)));
                progress("Stopping Orbis services");
                let rest: Vec<_> = [PROXY, QUEUE, DATABASE].into_iter().flat_map(live).collect();
                survivors.extend(self.halt(&rest));
            }
            Err(_) => survivors.push("Docker".to_owned()),
        }
        // Host and Sentinel go last, so a failure above can still be handled from the browser.
        let _ = self.units.end(&units);
        Outcome { notes, survivors }
    }

    fn resume_file(&self) -> PathBuf {
        self.state.join("resume.json")
    }

    /// What somebody wanted last: `on`, `suspended` or `off`.
    pub fn intent(&self) -> &'static str {
        match (self.suspended(), self.stopped_on_purpose()) {
            (true, _) => "suspended",
            (_, true) => "off",
            _ => "on",
        }
    }

    pub fn stopped_on_purpose(&self) -> bool {
        self.resume_file().exists() && !self.suspended()
    }

    pub fn suspended(&self) -> bool {
        self.resume().get("suspended") == Some(&Value::Bool(true))
    }

    /// Kept across a restart of the server, where Sentinel's own copy is lost.
    pub fn show_suspended(&self) {
        if self.suspended() {
            let _ = files::replace(Path::new(ASLEEP), b"", 0o644);
        } else {
            let _ = std::fs::remove_file(ASLEEP);
        }
    }

    /// Suspending waits for others. It never ends an update or a backup.
    pub fn can_suspend(&self) -> io::Result<()> {
        // An update that is done keeps its unit for a moment.
        let gone = || self.update_workers().is_ok_and(|workers| workers.is_empty());
        if crate::change::read(&self.state)?.is_some() || !files::wait_for(hold::SOON, 100, gone) {
            return Err(refuse("Wait for the update to finish."));
        }
        if self.units.busy(crate::backup::UNITS) {
            return Err(refuse("Wait for the backup to finish."));
        }
        Ok(())
    }

    /// Stops what Orbis itself needs. Apps, the proxy, Host and Sentinel stay, so anyone can wake it from a browser.
    pub fn suspend(&self, mut progress: impl FnMut(&str)) -> io::Result<()> {
        self.can_suspend()?;
        let stack = self.stack()?;
        let live = |name: &str| live(&stack, name);
        let mut saved = self.resume();
        saved.insert("suspended".to_owned(), Value::Bool(true));
        files::save(&self.resume_file(), &saved)?;
        self.show_suspended();
        progress("Suspending Orbis");
        let mut survivors = self.halt(&live(CORE));
        survivors.extend(self.halt(&[QUEUE, DATABASE].into_iter().flat_map(live).collect::<Vec<_>>()));
        if survivors.is_empty() {
            return Ok(());
        }
        let _ = self.start(|_| ());
        Err(refuse(format!("{} did not stop.", called(&survivors[0]))))
    }

    fn resume(&self) -> Map<String, Value> {
        files::load(&self.resume_file(), 1 << 20).unwrap_or_default()
    }

    fn strings(saved: &Map<String, Value>, key: &str) -> BTreeSet<String> {
        let values = saved.get(key).and_then(Value::as_array).into_iter().flatten();
        values.filter_map(Value::as_str).map(str::to_owned).collect()
    }

    fn remember(&self, units: &[String]) -> io::Result<()> {
        let mut saved = self.resume();
        saved.remove("suspended");
        let mut all = Self::strings(&saved, "units");
        all.extend(units.iter().cloned());
        saved.insert("units".to_owned(), json!(all));
        files::save(&self.resume_file(), &saved)
    }

    /// Brings Orbis back in dependency order. Also repairs a half-running stack.
    pub fn start(&self, mut progress: impl FnMut(&str)) -> io::Result<()> {
        let saved = self.resume();
        progress("Starting Orbis services");
        let _ = self.units.stop(&DOOR.map(str::to_owned));
        let mut units: BTreeSet<String> = Self::strings(&saved, "units");
        units.retain(|unit| OWN_UNITS.contains(&unit.as_str()) && !DOOR.contains(&unit.as_str()));
        units.extend(
            [
                "orbis-host.socket",
                HOST_UNIT,
                "orbis-sentinel.socket",
                "orbis-sentinel.service",
            ]
            .map(str::to_owned),
        );
        for unit in &units {
            let _ = self.units.start(std::slice::from_ref(unit));
        }
        let stack = match self.stack() {
            Ok(stack) => stack,
            Err(_) => {
                progress("Starting Docker");
                let _ = self.units.start(&["docker.service".to_owned()]);
                self.stack()?
            }
        };
        let find = |name: &str| stack.iter().find(|item| item.is(name));
        let missing: Vec<&str> = [DATABASE, CORE, PROXY]
            .into_iter()
            .filter(|name| find(name).is_none())
            .collect();
        if !missing.is_empty() {
            return Err(refuse(format!(
                "{} is missing. Reinstall Orbis to restore it.",
                missing.join(", ")
            )));
        }
        for name in [QUEUE, DATABASE] {
            if let Some(container) = find(name) {
                self.ensure_running(container)?;
            }
        }
        if find(DATABASE).is_some() {
            self.docker.wait_healthy(DATABASE, Duration::from_secs(120))?;
        }
        start_waiting_apps(self.docker, self.units, &self.state);
        progress("Connecting to the dashboard");
        for name in [CORE, PROXY] {
            if let Some(container) = find(name) {
                self.ensure_running(container)?;
            }
        }
        if find(CORE).is_some() {
            self.docker.wait_healthy(CORE, Duration::from_secs(180))?;
        }
        let _ = std::fs::remove_file(self.resume_file());
        self.show_suspended();
        if let Some(root) = &self.root {
            let _ = std::fs::remove_file(root.join(NOTICE));
        }
        Ok(())
    }

    fn ensure_running(&self, container: &Container) -> io::Result<()> {
        match container.state.as_str() {
            "paused" | "restarting" => self.docker.restart(&container.id, 10),
            _ => self.docker.revive(&container.id),
        }
    }

    /// Restarts the dashboard. If anything it needs is down, the whole stack is brought back.
    pub fn restart(&self, mut progress: impl FnMut(&str)) -> io::Result<()> {
        progress("Restarting the dashboard");
        if let Some(core) = self.stack()?.into_iter().find(|item| item.is(CORE) && !item.stopped())
            && self.docker.restart(&core.id, self.grace).is_err()
        {
            let _ = self.docker.kill(&core.id);
        }
        self.start(progress)
    }

    /// Whether everything that the dashboard needs runs.
    pub fn is_up(&self) -> bool {
        self.stack().is_ok_and(|stack| {
            [DATABASE, CORE, PROXY]
                .iter()
                .all(|name| stack.iter().any(|item| item.is(name) && item.state == "running"))
        })
    }

    /// A part was deleted, which only an installation can put back.
    pub fn incomplete(&self) -> bool {
        self.stack().is_ok_and(|stack| {
            [DATABASE, CORE, PROXY]
                .iter()
                .any(|name| !stack.iter().any(|item| item.is(name)))
        })
    }

    pub fn remove_dashboard(&self) -> io::Result<()> {
        for core in self.stack()?.iter().filter(|item| item.is(CORE)) {
            self.part(|| self.halt(&[core]));
            found(self.docker.force_remove(&core.id))?;
        }
        Ok(())
    }

    pub fn proxy_down(&self) -> io::Result<bool> {
        let stack = self.stack()?;
        Ok(stack.iter().all(|item| !item.is(PROXY) || item.state != "running"))
    }

    /// After the server or Docker started. Docker leaves alone what was stopped before, whatever the reason was.
    pub fn after_boot(&self) -> io::Result<()> {
        start_waiting_apps(self.docker, self.units, &self.state);
        if files::wait_for(Duration::from_secs(10), 500, || self.is_up()) {
            self.reconnect()
        } else {
            self.start(|_| ())
        }
    }

    /// Gives what runs of Orbis the socket of a Docker that restarted without it.
    pub fn reconnect(&self) -> io::Result<()> {
        let stack = self.stack()?;
        let mut running = stack.iter().filter(|item| !item.stopped());
        running.try_for_each(|item| self.docker.reconnect(&item.id, self.grace))
    }
}

/// Apps that something stopped and could not start again: Beta 1 together with Orbis, a backup that is gone, or a change
/// that was taken back. Read and written only with the power lock.
pub const WAITING_APPS: &str = "waiting-apps.json";

/// Docker's own identifier, which nothing else can take over.
pub fn is_container(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn waiting_apps(state: &Path) -> io::Result<BTreeSet<String>> {
    let mut ids: BTreeSet<String> = files::known(&state.join(WAITING_APPS), 1 << 20)?.unwrap_or_default();
    ids.retain(|id| is_container(id));
    Ok(ids)
}

fn save_waiting_apps(state: &Path, ids: &BTreeSet<String>) -> io::Result<()> {
    let path = state.join(WAITING_APPS);
    if ids.is_empty() {
        return crate::change::remove(&path);
    }
    files::save(&path, ids)
}

pub fn add_waiting_apps(state: &Path, ids: &[String]) -> io::Result<()> {
    let mut all = waiting_apps(state)?;
    all.extend(ids.iter().cloned());
    save_waiting_apps(state, &all)
}

/// Whether all of them run now. One that does not start stays in the list, and one that was removed does not. A backup
/// may be copying the data of any of them, so they wait for it, and also for a disk that is not there.
pub fn start_waiting_apps(docker: &Docker, units: &dyn Units, state: &Path) -> bool {
    let Ok(ids) = waiting_apps(state) else { return false };
    if ids.is_empty() || units.busy(crate::backup::UNITS) || crate::disk::missing(state).is_some() {
        return ids.is_empty();
    }
    let left = crate::backup::start_all(docker, &Vec::from_iter(ids.clone()));
    let left = BTreeSet::from_iter(left.into_keys());
    if left != ids {
        let _ = save_waiting_apps(state, &left);
    }
    left.is_empty()
}

/// True only when a package manager is certainly working. Uncertainty never blocks power.
pub fn packages_active(units: &dyn Units, root: &Path) -> bool {
    let locks = [
        "var/lib/dpkg/lock-frontend",
        "var/lib/dpkg/lock",
        "usr/lib/sysimage/rpm/.rpm.lock",
        "var/lib/rpm/.rpm.lock",
    ];
    locks.into_iter().any(|path| record_locked(&root.join(path)))
        || root.join("var/lib/pacman/db.lck").exists()
        || units.busy("orbis-package-*.service")
}

/// Whether another program has a lock on this file, as package managers take it.
pub fn record_locked(path: &Path) -> bool {
    let Ok(file) = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
    else {
        return false;
    };
    let mut lock: libc::flock = unsafe { std::mem::zeroed() };
    lock.l_type = libc::F_WRLCK as _;
    lock.l_whence = libc::SEEK_SET as _;
    let descriptor = std::os::fd::AsRawFd::as_raw_fd(&file);
    unsafe { libc::fcntl(descriptor, libc::F_GETLK, &mut lock) == 0 && i32::from(lock.l_type) != libc::F_UNLCK }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dashboard_hears_that_it_goes_only_while_it_stops() {
        let folder = crate::fake::Folder::new("power-part");
        std::fs::create_dir_all(folder.join("state")).unwrap();
        let docker = Docker::context("orbis-test");
        let units = crate::fake::FakeUnits::default();
        let orbis = Orbis::new(&docker, &units, Some(folder.to_path_buf()), &folder, 1);
        let told = orbis.part(|| std::fs::read_to_string(folder.join(NOTICE)).unwrap());
        assert!(told.contains(r#""action":"unpair""#), "{told}");
        assert!(!folder.join(NOTICE).exists());
    }

    #[test]
    fn recognises_only_update_workers() {
        let id = "12345678-1234-4234-8234-123456789abc";
        assert!(is_update_worker(&format!("orbis-upgrade-{id}.service")));
        assert!(is_update_worker(&format!("orbis-upgrade-reconcile-{id}.service")));
        for name in [
            "orbis-upgrade-.service",
            "orbis-upgrade-observer.service",
            "orbis-host.service",
        ] {
            assert!(!is_update_worker(name));
        }
    }
}
