//! Restarting the server from the dashboard.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::packages::{end, refuse, restart_needed};
use crate::systemd::{HostPower, Units};

const REVIEW: Duration = Duration::from_secs(120);

pub struct Restart {
    job: PathBuf,
    boot: String,
    units: Box<dyn Units>,
    plan: Mutex<Option<(String, Instant)>>,
    /// Held while a restart or work on packages is let in. Each looks for the other first.
    entrance: Mutex<()>,
}

pub fn now() -> f64 {
    crate::files::clock().as_secs_f64()
}

impl Restart {
    pub fn new(state: &Path, units: Box<dyn Units>) -> Arc<Self> {
        Arc::new(Self {
            job: state.join("restart-job.json"),
            boot: super::sample::small(Path::new("/proc/sys/kernel/random/boot_id")).unwrap_or_default(),
            units,
            plan: Mutex::default(),
            entrance: Mutex::default(),
        })
    }

    fn save(&self, job: &Value) -> io::Result<()> {
        crate::files::save(&self.job, job)
    }

    pub fn status(&self) -> Value {
        let mut job: Value = crate::files::load(&self.job, 1 << 16).unwrap_or_default();
        if job["state"] == "restarting" && job["bootId"] != self.boot.as_str() {
            end(&mut job, "complete", "The server restarted.");
            let _ = self.save(&job);
        }
        let shown = job["id"].is_string().then(|| {
            json!({
                "id": job["id"], "state": job["state"], "createdAt": job["createdAt"],
                "finishedAt": job["finishedAt"], "message": job["message"],
            })
        });
        json!({ "available": true, "rebootRequired": restart_needed(), "job": shown })
    }

    /// Whether the server is about to go down, so that nothing starts what this would cut off.
    fn soon(&self) -> bool {
        let job: Value = crate::files::load(&self.job, 1 << 16).unwrap_or_default();
        let recent = |at: f64| (-5.0..REVIEW.as_secs_f64()).contains(&(now() - at));
        job["state"] == "restarting"
            && job["bootId"] == self.boot.as_str()
            && job["createdAt"].as_f64().is_some_and(recent)
    }

    /// Starts work that a restart must not cut off.
    pub fn before<T>(&self, start: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
        let _entrance = crate::files::locked(&self.entrance);
        if self.soon() {
            return Err(refuse("The server is restarting. Try again when it is back."));
        }
        start()
    }

    fn require_quiet(&self) -> io::Result<()> {
        if crate::power::packages_active(&*self.units, Path::new("/")) {
            return Err(refuse(
                "System packages are being installed. Restart the server when that is done.",
            ));
        }
        Ok(())
    }

    pub fn review(&self) -> io::Result<Value> {
        self.require_quiet()?;
        let id = crate::guard::identifier();
        *crate::files::locked(&self.plan) = Some((id.clone(), Instant::now()));
        let until = now() + REVIEW.as_secs_f64();
        Ok(json!({ "planId": id, "expiresAt": until, "rebootRequired": restart_needed() }))
    }

    pub fn apply(self: &Arc<Self>, id: &str) -> io::Result<Value> {
        let plan = crate::files::locked(&self.plan).take();
        if !plan.is_some_and(|(plan, at)| plan == id && at.elapsed() < REVIEW) {
            return Err(refuse("Confirm the restart again."));
        }
        let _entrance = crate::files::locked(&self.entrance);
        self.require_quiet()?;
        let mut job = json!({
            "id": id, "bootId": self.boot, "state": "restarting", "createdAt": now(),
            "message": "The server is restarting. Orbis reconnects when it returns.",
        });
        // Restarting matters more than the record of it.
        let _ = self.save(&job);
        let own = Arc::clone(self);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            let error = own.units.power(HostPower::Restart);
            end(&mut job, "failed", format!("The server did not restart: {error}"));
            let _ = own.save(&job);
        });
        Ok(json!({ "jobId": id, "state": "restarting" }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_starts_right_before_the_server_goes_down() {
        let root = crate::fake::Folder::new("restart");
        std::fs::create_dir_all(&*root).unwrap();
        let restart = Restart::new(&root, Box::new(crate::systemd::Systemd));
        assert!(!restart.soon());
        let job = |state: &str, boot: &str, at: f64| {
            let job = json!({ "id": "x", "state": state, "bootId": boot, "createdAt": at });
            restart.save(&job).unwrap();
            restart.soon()
        };
        assert!(job("restarting", &restart.boot, now()));
        assert!(!job("failed", &restart.boot, now()));
        assert!(!job("restarting", "earlier", now()));
        assert!(!job("restarting", &restart.boot, now() - 600.0));
    }
}
