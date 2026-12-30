//! Remote sign-in. Orbis Setup brings its own program, which also keeps SSH to private networks. On every other
//! server only the service is started or stopped, and how SSH is set up stays as it is.

use std::io;
use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use crate::http::refuse;
use crate::{command, files};

const PROGRAM: &str = "/usr/local/bin/orbis-ssh";
const SETTINGS: &str = "/var/lib/orbis-start/settings";
const SHOWN: &str = "/run/orbis-start/screen";
const UNITS: [&str; 4] = ["ssh.socket", "ssh.service", "sshd.socket", "sshd.service"];
/// What SSH was started by before somebody turned it off. A socket can have a port of its own.
const STARTER: &str = "ssh-unit";

/// Having an SSH service does not count: only these servers have a screen with a setup code.
pub fn made_by_setup() -> bool {
    Path::new(PROGRAM).is_file() && Path::new(SETTINGS).is_file()
}

#[derive(Debug, PartialEq, Eq)]
struct Unit {
    name: String,
    active: bool,
    enabled: bool,
}

impl Unit {
    fn is_service(&self) -> bool {
        self.name.ends_with(".service")
    }
}

/// One name can stand for another unit, so each is taken once and by its own name.
fn units(shown: &str) -> Vec<Unit> {
    let mut units: Vec<Unit> = Vec::new();
    for block in shown.split("\n\n") {
        let value = |key: &str| {
            block
                .lines()
                .find_map(|line| line.trim().split_once('=').filter(|(name, _)| *name == key))
                .map_or("", |(_, value)| value)
        };
        let name = value("Id");
        if value("LoadState") == "loaded" && UNITS.contains(&name) && units.iter().all(|unit| unit.name != name) {
            units.push(Unit {
                name: name.to_owned(),
                active: ["active", "activating", "reloading"].contains(&value("ActiveState")),
                enabled: value("UnitFileState").starts_with("enabled"),
            });
        }
    }
    units
}

fn systemctl(words: &[&str]) -> io::Result<String> {
    let said = command::output("systemctl", words, 16 << 10, Duration::from_secs(40))?.good("systemctl")?;
    Ok(String::from_utf8_lossy(&said).into_owned())
}

fn look() -> Vec<Unit> {
    let mut words = vec!["show", "--property=Id,LoadState,ActiveState,UnitFileState"];
    words.extend(UNITS);
    let units = systemctl(&words).map(|shown| units(&shown)).unwrap_or_default();
    if units.iter().any(Unit::is_service) {
        units
    } else {
        Vec::new()
    }
}

fn active(units: &[Unit]) -> bool {
    units.iter().any(|unit| unit.active)
}

/// A socket would start the service again, so everything that lets somebody in goes at once.
fn doors(units: &[Unit]) -> Vec<&str> {
    let open = units.iter().filter(|unit| unit.active || unit.enabled);
    open.map(|unit| unit.name.as_str()).collect()
}

fn starter<'a>(units: &'a [Unit], before: &str) -> Option<&'a str> {
    let known = units.iter().find(|unit| unit.name == before);
    known
        .or_else(|| units.iter().find(|unit| unit.is_service()))
        .map(|unit| unit.name.as_str())
}

pub(super) fn read() -> Value {
    let units = look();
    if made_by_setup() {
        return json!({
            "available": true,
            "enabled": active(&units),
            "user": files::setting(Path::new(SETTINGS), "user"),
            "address": files::setting(Path::new(SHOWN), "address").filter(|address| !address.is_empty()),
        });
    }
    if units.is_empty() {
        return json!({ "available": false });
    }
    json!({ "available": true, "enabled": active(&units), "user": null, "address": null })
}

pub(super) fn choose(state: &Path, enabled: &Value) -> io::Result<Value> {
    let enabled = enabled.as_bool().ok_or_else(|| refuse("Choose on or off."))?;
    if made_by_setup() {
        let word = if enabled { "on" } else { "off" };
        command::output(PROGRAM, &[word], 16 << 10, Duration::from_secs(40))?.good("orbis-ssh")?;
    } else {
        let units = look();
        let memory = state.join(STARTER);
        if enabled {
            let before = files::read_trusted(&memory, 64).unwrap_or_default();
            let unit = starter(&units, &String::from_utf8_lossy(&before))
                .ok_or_else(|| refuse("This server has no SSH service."))?;
            systemctl(&["enable", "--now", unit])?;
        } else if let Some(first) = units.iter().find(|unit| unit.active) {
            files::replace(&memory, first.name.as_bytes(), 0o600)?;
            let mut words = vec!["disable", "--now"];
            words.extend(doors(&units));
            systemctl(&words)?;
        }
    }
    if active(&look()) != enabled {
        return Err(refuse("SSH did not change. Look at the SSH service on this server."));
    }
    Ok(read())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(name: &str, load: &str, active: &str, file: &str) -> String {
        format!("Id={name}\nLoadState={load}\nActiveState={active}\nUnitFileState={file}\n")
    }

    #[test]
    fn finds_what_lets_somebody_in_on_each_distribution() {
        let ubuntu = units(
            &[
                shown("ssh.socket", "loaded", "active", "enabled"),
                shown("ssh.service", "loaded", "inactive", "disabled"),
                shown("sshd.socket", "not-found", "inactive", ""),
                shown("sshd.service", "not-found", "inactive", ""),
            ]
            .join("\n"),
        );
        assert!(active(&ubuntu), "it waits behind its socket");
        assert_eq!(doors(&ubuntu), ["ssh.socket"]);
        assert_eq!(starter(&ubuntu, "ssh.socket"), Some("ssh.socket"));

        let debian = units(
            &[
                shown("ssh.socket", "loaded", "inactive", "disabled"),
                shown("ssh.service", "loaded", "active", "enabled"),
                shown("sshd.socket", "not-found", "inactive", ""),
                shown("ssh.service", "loaded", "active", "enabled"),
            ]
            .join("\n"),
        );
        assert_eq!(debian.len(), 2, "sshd is another name there");
        assert_eq!(doors(&debian), ["ssh.service"]);
        assert_eq!(starter(&debian, ""), Some("ssh.service"));

        let fedora = units(
            &[
                shown("ssh.service", "not-found", "inactive", ""),
                shown("sshd.socket", "loaded", "inactive", "disabled"),
                shown("sshd.service", "loaded", "inactive", "disabled"),
            ]
            .join("\n"),
        );
        assert!(!active(&fedora));
        assert_eq!(starter(&fedora, "ssh.socket"), Some("sshd.service"));
    }

    #[test]
    fn takes_both_away_when_the_socket_already_started_the_service() {
        let both = units(
            &[
                shown("ssh.socket", "loaded", "active", "enabled"),
                shown("ssh.service", "loaded", "active", "disabled"),
            ]
            .join("\n"),
        );
        assert_eq!(doors(&both), ["ssh.socket", "ssh.service"]);
        assert_eq!(both.iter().find(|unit| unit.active).unwrap().name, "ssh.socket");
    }

    #[test]
    fn leaves_a_service_alone_that_somebody_masked() {
        assert_eq!(units(&shown("ssh.service", "masked", "inactive", "masked")), []);
    }
}
