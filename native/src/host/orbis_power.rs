use std::io;
use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use crate::config::Config;
use crate::docker::Docker;
use crate::http::refuse;
use crate::power::{Orbis, packages_active};
use crate::systemd::{Systemd, Units};

fn check(action: &str, config: &Config, orbis: &Orbis, root: &Path) -> io::Result<()> {
    if !matches!(action, "suspend" | "restart" | "shutdown" | "poweroff" | "sleep") {
        return Err(refuse("Unknown power action."));
    }
    config.installed()?;
    orbis.can_suspend()?;
    if packages_active(orbis.units, root) {
        return Err(refuse("Wait for the system packages to finish installing."));
    }
    Ok(())
}

pub(super) fn queue(config: &Config, action: &str) -> io::Result<Value> {
    enqueue(config, action, &Systemd, Path::new("/"))
}

fn enqueue(config: &Config, action: &str, units: &dyn Units, root: &Path) -> io::Result<Value> {
    let docker = Docker::context(&config.context);
    let orbis = Orbis::new(&docker, units, config.root.clone(), &config.state, 60);
    check(action, config, &orbis, root)?;
    let program = std::env::current_exe()?;
    let id = crate::guard::identifier();
    units.detach(
        "orbis-dashboard-power.service",
        &[
            program.to_string_lossy().into_owned(),
            "power-work".into(),
            action.into(),
            id.clone(),
        ],
    )?;
    Ok(json!({ "state": "accepted", "action": action, "jobId":id }))
}

fn sleep_count() -> Option<u64> {
    std::fs::read_to_string("/sys/power/suspend_stats/success")
        .ok()?
        .trim()
        .parse()
        .ok()
}

pub(super) fn status(config: &Config) -> Value {
    let mut job: Value = crate::files::load(&config.state.join("orbis-power-job.json"), 65536).unwrap_or_default();
    if job["action"] == "poweroff" && job["state"] == "accepted" {
        let boot = super::sample::small(Path::new("/proc/sys/kernel/random/boot_id")).unwrap_or_default();
        if !boot.is_empty()
            && job["boot"]
                .as_str()
                .is_some_and(|before| !before.is_empty() && before != boot)
        {
            job["state"] = json!("unconfirmed");
            job["message"] = json!("The server booted again. Orbis cannot verify how it was turned off.");
        }
    }
    if let Some(fields) = job.as_object_mut() {
        fields.remove("boot");
    }
    json!({"job":job})
}

pub fn work(action: &str, id: &str) -> io::Result<()> {
    if !crate::guard::is_identifier(id) {
        return Err(refuse("Invalid power job."));
    }
    let config = Config::load();
    let path = config.state.join("orbis-power-job.json");
    let boot = super::sample::small(Path::new("/proc/sys/kernel/random/boot_id")).unwrap_or_default();
    let mut job = json!({"id":id,"action":action,"state":"accepted","boot":boot,"createdAt":super::restart::now()});
    crate::files::save(&path, &job)?;
    let before = if action == "sleep" { sleep_count() } else { None };
    let result = perform(&config, action);
    let (state, message) = match &result {
        Err(reason) => ("failed", reason.to_string()),
        Ok(()) if action == "poweroff" => return Ok(()),
        Ok(()) if action == "sleep" && !before.zip(sleep_count()).is_some_and(|(old, new)| new > old) => (
            "unconfirmed",
            "The server is reachable. Orbis cannot verify that it slept.".to_string(),
        ),
        Ok(()) => ("complete", format!("The Host completed the {action} request.")),
    };
    job["state"] = json!(state);
    job["message"] = json!(message);
    crate::files::save(&path, &job)?;
    result
}

/// Power actions win over whoever is still starting apps after a boot. The whole server needs no lock, because the system
/// ends everything in order.
fn make_way(state: &Path, whole: bool) -> Option<std::fs::File> {
    (!whole).then(|| crate::hold::insist(state, || ())).flatten()
}

fn perform(config: &Config, action: &str) -> io::Result<()> {
    // Give Core time to return the receipt before stopping it. Recheck under the power lock.
    std::thread::sleep(Duration::from_secs(2));
    config.installed()?;
    let docker = Docker::context(&config.context);
    let orbis = Orbis::here(config, &docker, 60);
    check(action, config, &orbis, Path::new("/"))?;
    let _held = make_way(&config.state, matches!(action, "poweroff" | "sleep"));
    check(action, config, &orbis, Path::new("/"))?;
    let progress = |message: &str| eprintln!("{message}");
    match action {
        "suspend" => orbis.suspend(progress),
        "restart" => orbis.restart(progress),
        "shutdown" => {
            let outcome = orbis.shut_down(progress);
            if outcome.complete() {
                Ok(())
            } else {
                Err(refuse(format!("Still running: {}", outcome.survivors.join(", "))))
            }
        }
        "sleep" => crate::systemd::run("systemctl", &["suspend"], Duration::from_secs(120)).map(drop),
        "poweroff" => crate::systemd::run("systemctl", &["poweroff", "--no-block"], Duration::from_secs(30)).map(drop),
        _ => Err(refuse("Unknown power action.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::{FakeUnits, Folder};

    #[test]
    fn wins_over_whoever_holds_the_power_lock() {
        let state = Folder::new("power-held");
        let lock = state.join("lock");
        std::fs::write(&lock, "").unwrap();
        let mut holder = std::process::Command::new("flock")
            .arg(&lock)
            .args(["sleep", "60"])
            .spawn()
            .unwrap();
        while crate::hold::attempt(&state, Duration::ZERO).unwrap().is_some() {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(make_way(&state, true).is_none());
        assert!(holder.try_wait().unwrap().is_none());
        assert!(make_way(&state, false).is_some());
        let _ = holder.kill();
        holder.wait().unwrap();
    }

    #[test]
    fn accepts_only_known_actions_on_an_idle_installation() {
        let root = Folder::new("power-request");
        let config = Config {
            root: Some(root.clone()),
            context: "default".into(),
            state: root.clone(),
            releases: None,
            denied: false,
        };
        let job = root.join("orbis-power-job.json");
        crate::files::save(
            &job,
            &json!({"state":"accepted","action":"poweroff","boot":"another-boot"}),
        )
        .unwrap();
        assert_eq!(status(&config)["job"]["state"], "unconfirmed");
        assert!(status(&config)["job"].get("boot").is_none());
        let units = FakeUnits::default();
        let queue = |action| enqueue(&config, action, &units, &root);
        for action in ["", "power-work", "restart --force", "install"] {
            assert!(queue(action).is_err());
        }
        assert!(units.took().is_empty());
        for busy in ["orbis-backup-1.service", "orbis-package-2.service"] {
            units.active.lock().unwrap().insert(busy.into());
            assert!(queue("poweroff").is_err());
            assert!(units.took().is_empty());
            units.active.lock().unwrap().clear();
        }
        for action in ["suspend", "restart", "shutdown", "poweroff", "sleep"] {
            let receipt = queue(action).unwrap();
            assert!(crate::guard::is_identifier(receipt["jobId"].as_str().unwrap()));
            assert_eq!(receipt["state"], "accepted");
            assert_eq!(receipt["action"], action);
            assert_eq!(units.took(), ["start orbis-dashboard-power.service"]);
            units.active.lock().unwrap().clear();
        }
        units.refused.lock().unwrap().push("orbis-dashboard-power");
        assert!(queue("suspend").is_err());
    }
}
