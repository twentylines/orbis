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
    if !matches!(action, "suspend" | "restart" | "shutdown" | "poweroff") {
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
    units.detach(
        "orbis-dashboard-power.service",
        &[
            program.to_string_lossy().into_owned(),
            "power-work".into(),
            action.into(),
        ],
    )?;
    Ok(json!({ "state": "accepted", "action": action }))
}

/// Power actions win over whoever is still starting apps after a boot. The whole server needs no lock, because the system
/// ends everything in order.
fn make_way(state: &Path, whole: bool) -> Option<std::fs::File> {
    (!whole).then(|| crate::hold::insist(state, || ())).flatten()
}

pub fn work(action: &str) -> io::Result<()> {
    // Give Core time to return the receipt before stopping it. Recheck under the power lock.
    std::thread::sleep(Duration::from_secs(2));
    let config = Config::load();
    config.installed()?;
    let docker = Docker::context(&config.context);
    let orbis = Orbis::here(&config, &docker, 60);
    check(action, &config, &orbis, Path::new("/"))?;
    let _held = make_way(&config.state, matches!(action, "poweroff" | "sleep"));
    check(action, &config, &orbis, Path::new("/"))?;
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
        for action in ["suspend", "restart", "shutdown", "poweroff"] {
            assert_eq!(queue(action).unwrap(), json!({"state":"accepted","action":action}));
            assert_eq!(units.took(), ["start orbis-dashboard-power.service"]);
            units.active.lock().unwrap().clear();
        }
        units.refused.lock().unwrap().push("orbis-dashboard-power");
        assert!(queue("suspend").is_err());
    }
}
