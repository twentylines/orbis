//! Commands that look at Orbis or pass a request on to the dashboard.

use std::ffi::OsStr;
use std::io::{self, IsTerminal};
use std::net::IpAddr;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::Command;

use crate::change;
use crate::config::Config;
use crate::docker::Docker;
use crate::files;
use crate::http::refuse;
use crate::install::LISTEN;
use crate::launch::at_work;
use crate::package::Package;
use crate::place::Place;
use crate::power::{CORE, DATABASE, Orbis, PROXY, called};
use crate::releases::{self, Channel, Releases};
use crate::systemd::{Systemd, Units};

const LOCAL: &str = "127.0.0.1";

/// Where Orbis can be opened from another device, or at `usual` if its settings do not say. If it only listens on one
/// address, it is that one.
pub fn address(root: &Path, usual: &str) -> String {
    let setting = |key: &str| files::setting(&root.join(".env"), key).filter(|value| !value.is_empty());
    let only = setting(LISTEN).filter(|one| one.parse::<IpAddr>().is_ok_and(|one| !one.is_unspecified()));
    let mut host = only
        .or_else(|| setting("INTERNAL_IP"))
        .unwrap_or_else(|| usual.to_owned());
    if host.contains(':') {
        host = format!("[{host}]");
    }
    match setting("NGINX_PORT").filter(|port| port != "80") {
        Some(port) => format!("http://{host}:{port}"),
        None => format!("http://{host}"),
    }
}

/// This program is replaced by the other one, which then has the terminal to itself.
fn become_other(program: &str, arguments: impl IntoIterator<Item = impl AsRef<OsStr>>) -> io::Error {
    let error = Command::new(program).args(arguments).exec();
    if error.kind() == io::ErrorKind::NotFound {
        return refuse(format!("The {program} command is missing on this server."));
    }
    error
}

fn dashboard(config: &Config, arguments: &[String]) -> io::Result<i32> {
    let docker = Docker::context(&config.context);
    let running = docker.inspect(CORE).is_ok_and(|core| core["State"]["Running"] == true);
    if !running {
        return Err(refuse("Orbis is not running. Start it with: orbis"));
    }
    let mut command = vec!["--context", &config.context, "exec", "-i"];
    if io::stdin().is_terminal() && io::stderr().is_terminal() {
        command.push("-t");
    }
    command.extend([CORE, "orbis-cli"]);
    command.extend(arguments.iter().map(String::as_str));
    Err(become_other("docker", command))
}

fn logs(config: &Config, arguments: &[String]) -> io::Result<i32> {
    let mut name = "core";
    let mut follow = false;
    for argument in arguments {
        match argument.as_str() {
            "-f" | "--follow" => follow = true,
            other => name = other,
        }
    }
    let container = match name {
        "core" => CORE,
        "proxy" => PROXY,
        "db" | "database" => DATABASE,
        "host" | "sentinel" | "guard" => {
            let unit = format!("orbis-{name}.service");
            let mut command = vec!["-u", &unit, "-n", "200", "--no-hostname"];
            command.push(if follow { "-f" } else { "--no-pager" });
            return Err(become_other("journalctl", command));
        }
        _ => return Err(refuse("Choose core, proxy, database, host or sentinel.")),
    };
    let mut command = vec!["--context", &config.context, "logs", "--tail", "200"];
    if follow {
        command.push("-f");
    }
    command.push(container);
    Err(become_other("docker", command))
}

fn doctor(config: &Config) -> io::Result<i32> {
    let root = config.installed()?;
    let mut problems = 0;
    let mut say = |good: bool, what: &str, help: &str| {
        problems += i32::from(!good);
        println!(
            "  {} {what}{}",
            if good { "✓" } else { "✗" },
            if good || help.is_empty() {
                String::new()
            } else {
                format!(". {help}")
            }
        );
    };
    let place = Place::default();
    let docker = Docker::context(&config.context);
    let orbis = Orbis::here(config, &docker, 60);
    let installed = Package::open(&place.current()).and_then(Package::verified);
    let help = installed
        .as_ref()
        .err()
        .map(|error| format!("{error} Run orbis install to repair them"));
    say(installed.is_ok(), "Installed files", &help.unwrap_or_default());
    let change = change::read(&place.state).ok().flatten();
    let working = change
        .as_ref()
        .is_some_and(|change| at_work(&Systemd, change).unwrap_or(false));
    if let Some(change) = change.as_ref().filter(|_| working) {
        println!("  - Orbis is working on this right now: {}.", change.kind());
    } else {
        let problem = change.as_ref().and_then(|change| change.problems.first());
        let help = "Run orbis to go back to the version you had";
        let help = problem.map_or_else(|| help.to_owned(), |problem| format!("{problem}. {help}"));
        say(change.is_none(), "No interrupted update", &help);
    }
    let stack = orbis.stack();
    say(
        stack.is_ok(),
        "Docker answers",
        "Start Docker with: sudo systemctl start docker",
    );
    if let Some(missing) = crate::disk::told(&config.state) {
        say(false, "Disk with the app data", &missing);
    }
    let asleep = orbis.suspended();
    for name in [DATABASE, CORE, PROXY] {
        let state = stack
            .as_ref()
            .ok()
            .and_then(|stack| stack.iter().find(|item| item.is(name)));
        let state = state.map_or("missing", |item| item.state.as_str());
        let well = state == "running" || asleep && state == "exited" && name != PROXY;
        let note = if asleep && name != PROXY { "suspended" } else { state };
        let help = if state == "missing" {
            "Run orbis install to repair it"
        } else {
            "Run orbis to start it"
        };
        say(well, &format!("{} is {note}", called(name)), help);
    }
    let units = Systemd.active("orbis-*").unwrap_or_default();
    for (unit, name) in [
        ("orbis-host.service", "Host"),
        ("orbis-sentinel.service", "Sentinel"),
        ("orbis-guard.socket", "Recovery"),
    ] {
        say(
            units.iter().any(|one| one == unit),
            &format!("{name} runs"),
            "Run orbis to start it",
        );
    }
    let space = crate::package::free_space(root).unwrap_or(u64::MAX);
    say(space > 2 << 30, "Enough free space", "Orbis needs 2 GB free to update");
    if place.state.join(change::DAMAGED).exists() {
        println!(
            "  - The record of an earlier update was damaged. Copies from before it may be in {}.",
            place.state.join("changes").display()
        );
    }
    for name in ["snapshots", "retained"] {
        let copies = place.state.join(name);
        if files::items(&copies).next().is_some() {
            println!(
                "  - {} holds copies from an older Orbis. Nothing uses them, so you can delete it.",
                copies.display()
            );
        }
    }
    println!();
    if problems == 0 {
        println!("Everything looks good. {}", address(root, LOCAL));
    } else {
        println!(
            "{problems} {} attention.",
            if problems == 1 { "thing needs" } else { "things need" }
        );
    }
    Ok(i32::from(problems > 0))
}

fn check(config: &Config) -> io::Result<i32> {
    let channel = config
        .root
        .as_deref()
        .map_or(Channel::Stable, |root| releases::channel(root).0);
    let tag = Releases::new(config.releases.clone()).latest(channel)?;
    let installed = crate::cli::version(config);
    if releases::compare(&tag, &installed) == Some(std::cmp::Ordering::Greater) {
        println!(
            "Orbis {} is available. You have {}. Install it with: orbis update",
            releases::label(&tag),
            releases::label(&installed)
        );
    } else {
        println!("Orbis {} is the newest release.", releases::label(&installed));
    }
    Ok(0)
}

pub fn takes(command: &str, rest: &[String]) -> bool {
    matches!(
        command,
        "apps" | "app" | "reset-password" | "unlock" | "logs" | "doctor" | "url"
    ) || command == "update" && rest == ["--check"]
}

pub fn run(command: &str, rest: &[String], config: &Config) -> io::Result<i32> {
    if matches!(command, "apps" | "reset-password" | "doctor" | "url") && !rest.is_empty() {
        return Err(refuse("Unexpected argument. Run orbis help."));
    }
    match command {
        "logs" => logs(config, rest),
        "doctor" => doctor(config),
        "update" => check(config),
        "url" => {
            println!("{}", address(config.installed()?, LOCAL));
            Ok(0)
        }
        _ => {
            let mut arguments = vec![command.to_owned()];
            arguments.extend(rest.iter().cloned());
            dashboard(config, &arguments)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gives_an_address_people_can_open() {
        let root = crate::fake::Folder::new("address");
        assert_eq!(address(&root, LOCAL), "http://127.0.0.1");
        std::fs::write(root.join(".env"), "INTERNAL_IP=fd00::2\nNGINX_PORT=8080\n").unwrap();
        assert_eq!(address(&root, LOCAL), "http://[fd00::2]:8080");
        for (listen, shown) in [
            ("0.0.0.0", "[fd00::2]"),
            ("::", "[fd00::2]"),
            ("192.168.0.9", "192.168.0.9"),
        ] {
            crate::install::set(&root.join(".env"), LISTEN, listen).unwrap();
            assert_eq!(address(&root, LOCAL), format!("http://{shown}:8080"));
        }
    }
}
