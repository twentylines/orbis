//! What both labs need: a systemd that only takes notes, so nothing can reach services on the machine running them.

use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use orbis::systemd::{HostPower, Units};

/// The disposable Docker API socket, if this is a lab.
pub fn socket() -> Option<PathBuf> {
    let socket = PathBuf::from(std::env::var_os("ORBIS_LAB_DOCKER")?);
    let live = ["/run/docker.sock", "/var/run/docker.sock"];
    assert!(!live.iter().any(|live| Path::new(live) == socket));
    Some(socket)
}

pub fn podman(arguments: &[&str]) -> String {
    let output = Command::new("podman").args(arguments).output().unwrap();
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

type Hook = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Default, Clone)]
pub struct FakeUnits {
    pub active: Arc<Mutex<Vec<String>>>,
    pub calls: Arc<Mutex<Vec<String>>>,
    pub broken: bool,
    /// Told about every request before it counts.
    pub hook: Option<Hook>,
}

impl FakeUnits {
    fn note(&self, verb: &str, units: &[String]) -> io::Result<()> {
        let call = format!("{verb} {}", units.join(" "));
        self.calls.lock().unwrap().push(call.clone());
        if let Some(hook) = &self.hook {
            hook(&call);
        }
        if self.broken {
            return Err(io::Error::other("systemd"));
        }
        let mut active = self.active.lock().unwrap();
        if matches!(verb, "start" | "restart" | "stop" | "kill") {
            active.retain(|unit| !units.contains(unit));
        }
        if matches!(verb, "start" | "restart") {
            active.extend(units.iter().cloned());
        }
        Ok(())
    }
}

impl Units for FakeUnits {
    fn active(&self, pattern: &str) -> io::Result<Vec<String>> {
        if self.broken {
            return Err(io::Error::other("systemd"));
        }
        let prefix = pattern.split('*').next().unwrap();
        let active = self.active.lock().unwrap();
        Ok(active.iter().filter(|unit| unit.starts_with(prefix)).cloned().collect())
    }
    fn stop(&self, units: &[String]) -> io::Result<()> {
        self.note("stop", units)
    }
    fn kill(&self, units: &[String]) -> io::Result<()> {
        self.note("kill", units)
    }
    fn start(&self, units: &[String]) -> io::Result<()> {
        self.note("start", units)
    }
    fn detach(&self, unit: &str, _: &[String]) -> io::Result<()> {
        self.note("detach", &[unit.to_owned()])
    }
    fn manage(&self, verb: &str, units: &[String]) -> io::Result<()> {
        self.note(verb, units)
    }
    fn power(&self, action: HostPower) -> io::Error {
        self.calls.lock().unwrap().push(format!("power {action:?}"));
        io::Error::other("fake")
    }
}
