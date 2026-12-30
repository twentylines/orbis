use std::fs::File;
use std::io::{self, IsTerminal, Write};
use std::net::IpAddr;
use std::path::Path;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::change::{self, State};
use crate::config::Config;
use crate::docker::Docker;
use crate::files;
use crate::hold;
use crate::http::refuse;
use crate::install;
use crate::launch::{self, at_work, end_network_change, explain, follow, mend, quiet, silence};
use crate::network::{Network, Order};
use crate::package::Package;
use crate::place::Place;
use crate::power::{CORE, DATABASE, Orbis, PROXY, QUEUE};
use crate::releases;
use crate::setup;
use crate::systemd::Systemd;

pub const HELP: &str = "\
Orbis   /   Local operator

  orbis                       Start or resume Orbis
  orbis suspend               Free memory until someone opens Orbis. Apps keep running
  orbis shutdown              Stop Orbis and leave apps running
  orbis restart               Restart the dashboard and repair stopped services
  orbis status                Show Orbis services
  orbis version               Show the installed release
  orbis update                Install the newest release
  orbis update --check        Only look for a newer release
  orbis update VERSION        Install one release. Add --older to go back to an earlier one
  orbis install               Install or repair Orbis. Your data stays. Add --channel preview for early builds
  orbis install FILE          The same, from an .orbis file
  orbis backup                Save everything in one file. Add --media, --output FILE, or --local for no password
  orbis backups               Show the backups on this server
  orbis restore FILE          Go back to a backup, from a file or from the list
  orbis channel [NAME]        Show or choose the update channel: stable or preview
  orbis url                   Show the dashboard address
  orbis network               Show where Orbis listens. Change it with port=80 https=443 listen=0.0.0.0
  orbis doctor                Look for problems and say how to fix them
  orbis logs [NAME] [-f]      Show logs of core, proxy, database, host or sentinel
  orbis reset-password        Choose a new operator password
  orbis unlock [ADDRESS]      Let locked devices sign in again

  orbis apps                  List installed apps and their IDs
  orbis app start ID          Also stop, restart and backup
  orbis app update ID         Update one app. Add --no-backup to skip the backup
  orbis app update all        Update every app that has an update
";

fn progress(text: &str) {
    println!("{text}…");
    let _ = io::stdout().flush();
}

fn waiting() {
    println!("Waiting for the current Orbis command to finish…");
}

pub fn version(config: &Config) -> String {
    config
        .root
        .as_deref()
        .map_or_else(|| installed(Path::new("/")), installed)
}

/// The installed version, from its own package or from the settings of an older one.
pub fn installed(root: &Path) -> String {
    #[cfg(not(test))]
    if let Ok(package) = Package::open(&Place::default().current()) {
        return package.manifest.version;
    }
    let tag = files::setting(&root.join(".env"), "RUNTIPI_VERSION");
    tag.map_or_else(|| "unknown".to_owned(), |tag| tag.trim_start_matches('v').to_owned())
}

/// What the installed release is called, and which build of it this is.
fn title(config: &Config) -> String {
    let version = version(config);
    let label = crate::releases::label(&version);
    let package = Package::open(&Place::default().current()).ok();
    let name = package.and_then(|package| package.manifest.product["name"].as_str().map(str::to_owned));
    match name.filter(|name| !name.is_empty()) {
        Some(name) => format!("{name}, {label}"),
        None => format!("Orbis {label}"),
    }
}

pub fn require_root() -> io::Result<()> {
    match unsafe { libc::geteuid() } {
        0 => Ok(()),
        _ => Err(io::ErrorKind::PermissionDenied.into()),
    }
}

pub fn main(arguments: &[String]) -> i32 {
    let asks = |word: &String| word == "--help" || word == "-h";
    let rest = arguments.get(1..).unwrap_or_default();
    let command = match arguments.first() {
        Some(_) if rest.first().is_some_and(asks) => "help",
        first => first.map_or("start", String::as_str),
    };
    let rest = if command == "help" { &[] } else { rest };
    if matches!(
        command,
        "help" | "--help" | "-h" | "version" | "status" | "backups" | "url" | "doctor"
    ) || command == "network" && rest.is_empty()
    {
        // These only print, so a closed pipe ends them quietly.
        unsafe { libc::signal(libc::SIGPIPE, libc::SIG_DFL) };
    }
    let takes_more = matches!(command, "install" | "update" | "fetch" | "rescue" | "pack" | "unpack");
    let saves = matches!(command, "backup" | "backups" | "restore");
    let looks = crate::operate::takes(command, rest);
    if !rest.is_empty()
        && !looks
        && !takes_more
        && !saves
        && command != "network"
        && (command != "channel" || rest.len() > 1)
    {
        eprintln!("Unexpected argument. Run orbis help.");
        return 2;
    }
    let config = Config::load();
    let result = if config.denied && (looks || matches!(command, "shutdown" | "network")) {
        Err(io::ErrorKind::PermissionDenied.into())
    } else if looks {
        crate::operate::run(command, rest, &config)
    } else if takes_more {
        setup::run(command, rest, &config)
    } else if saves {
        crate::saved::run(command, rest, &config)
    } else if command == "network" {
        network(rest, &config)
    } else if command == "channel" {
        channel(rest.first().map(String::as_str), &config)
    } else {
        run(command, &config)
    };
    match result {
        Ok(code) => code,
        Err(error) => {
            if error.kind() == io::ErrorKind::PermissionDenied && require_root().is_err() {
                eprintln!("Run this command with sudo.");
            } else {
                eprintln!("{error}");
            }
            1
        }
    }
}

fn channel(name: Option<&str>, config: &Config) -> io::Result<i32> {
    let root = config.installed()?;
    if let Some(name) = name {
        let channel = releases::Channel::parse(name).ok_or_else(|| refuse("Choose stable or preview."))?;
        if channel != releases::channel(root).0 {
            releases::choose(root, channel)?;
        }
    }
    println!("{}", releases::channel(root).0.shown());
    Ok(0)
}

/// Also works when nobody can open Orbis because of what was chosen there.
fn network(words: &[String], config: &Config) -> io::Result<i32> {
    let root = config.installed()?;
    let docker = Docker::context(&config.context);
    let place = Place::default();
    let network = Network {
        place: &place,
        docker: &docker,
        units: &Systemd,
        root: root.to_owned(),
        patience: Duration::ZERO,
    };
    let mut settings = network.now()?;
    let mut changes = Map::new();
    for word in words {
        let unknown = || refuse(format!("Unexpected argument: {word}. Run orbis help."));
        let (name, value) = word.split_once('=').ok_or_else(unknown)?;
        let port = || value.parse::<u16>().map(Value::from).map_err(|_| unknown());
        let (key, value) = match name {
            "port" => ("port", port()?),
            "https" => ("sslPort", port()?),
            "listen" => ("listenIp", json!(value.parse::<IpAddr>().map_err(|_| unknown())?)),
            _ => return Err(unknown()),
        };
        changes.insert(key.to_owned(), value);
    }
    if !words.is_empty() {
        require_root()?;
        let order = Order {
            before: settings,
            changes,
            proxy_file: None,
        };
        let (id, _) = network.start(&order, &std::env::current_exe()?)?;
        let change = follow(&place, &docker, &Systemd, &id)?;
        if change.state != State::Complete {
            explain("The network settings were not changed.", &change, true);
            return Ok(1);
        }
        // The dashboard only reads them when it starts.
        let orbis = Orbis::here(config, &docker, 60);
        let held = begin(&orbis)?;
        orbis.restart(progress)?;
        drop(held);
        settings = network.now()?;
    }
    println!("  HTTP port    {}", settings.port);
    println!("  HTTPS port   {}", settings.ssl_port);
    println!("  Listens on   {}", settings.listen_ip);
    println!("  Address      {}", crate::operate::address(root, "127.0.0.1"));
    Ok(0)
}

/// Power actions win over a move of the app data.
fn make_way(orbis: &Orbis, cut: bool) -> io::Result<()> {
    if orbis.moving().is_none() {
        return Ok(());
    }
    progress("Stopping the move of the app data");
    let result = launch::make_way(&Place::default(), &Systemd, launch::WAY, cut);
    if let (Err(error), true) = (&result, cut) {
        eprintln!("{error}");
        return Ok(());
    }
    result
}

/// An update that was cut short is taken back before anything starts.
fn begin(orbis: &Orbis) -> io::Result<File> {
    make_way(orbis, true)?;
    let (place, docker) = (Place::default(), orbis.docker);
    if let Some(change) = change::read(&place.state)?
        && !at_work(&Systemd, &change)?
        && !change.over()
        && !crate::network::is_network(&change)
    {
        progress("Going back to the version you had");
    }
    quiet(&place, docker, &Systemd, waiting)
}

/// Deleted parts come back by themselves, from the version that is installed.
fn ready(result: io::Result<()>, orbis: &Orbis) -> io::Result<i32> {
    if result.is_err() && orbis.incomplete() {
        progress("Putting missing parts back");
        let place = Place::default();
        let id = mend(&place, orbis.docker, &Systemd)?;
        let change = follow(&place, orbis.docker, &Systemd, &id)?;
        if change.state != State::Complete {
            return Err(refuse(
                change.reason.unwrap_or_else(|| "Orbis did not start.".to_owned()),
            ));
        }
    } else {
        result?;
    }
    // The proxy needs a moment after its container started.
    let proxy = orbis.docker.inspect(PROXY).ok();
    let ports = install::ports(orbis.root.as_deref().unwrap_or(Path::new("/")), proxy.as_ref());
    if files::wait_for(Duration::from_secs(20), 100, || {
        install::answers(&ports, install::Page::Dashboard)
    }) {
        println!("Orbis is ready.");
    } else {
        println!("Orbis runs, but its page does not answer yet. Look for the reason with: orbis doctor");
    }
    Ok(0)
}

fn run(command: &str, config: &Config) -> io::Result<i32> {
    let docker = Docker::context(&config.context);
    let orbis = Orbis::here(config, &docker, 60);
    match command {
        "help" | "--help" | "-h" => print!("{HELP}"),
        "version" | "--version" | "-v" => println!("{}", title(config)),
        "status" => {
            println!(
                "{}{}",
                title(config),
                if orbis.suspended() { ", suspended" } else { "" }
            );
            let stack = orbis.stack()?;
            for name in [DATABASE, QUEUE, CORE, PROXY] {
                let state = stack.iter().find(|item| item.is(name)).map(|item| item.state.as_str());
                if state.is_some() || name != QUEUE {
                    println!(
                        "  {:22} {}",
                        name.replace("runtipi", "orbis"),
                        state.unwrap_or("missing")
                    );
                }
            }
        }
        "start" | "resume" if orbis.moving().is_some() && orbis.is_up() => {
            println!("Orbis runs. Its app data is still being moved.");
        }
        "start" | "resume" | "restart" => {
            let held = begin(&orbis)?;
            let result = match command {
                "restart" => orbis.restart(progress),
                _ => orbis.start(progress),
            };
            drop(held);
            return ready(result, &orbis);
        }
        "suspend" => {
            end_network_change(&Place::default(), &docker, &Systemd)?;
            make_way(&orbis, false)?;
            orbis.can_suspend()?;
            let _held = hold::wait(&config.state, waiting)?;
            orbis.suspend(progress)?;
            println!(
                "Orbis is suspended. Your apps are still running. Open Orbis in a browser or run orbis to wake it."
            );
        }
        "shutdown" => {
            make_way(&orbis, true)?;
            let _held = silence(&orbis, waiting);
            let outcome = orbis.shut_down(progress);
            for note in &outcome.notes {
                println!("{note}");
            }
            if !outcome.complete() {
                println!(
                    "Still running: {}. Restart the server to stop Orbis fully.",
                    outcome.survivors.join(", ")
                );
                return Ok(1);
            }
            println!("Orbis shut down. Your apps are still running.");
        }
        _ => {
            eprintln!("Unknown command. Run orbis help.");
            return Ok(2);
        }
    }
    if io::stdout().is_terminal() {
        println!();
    }
    Ok(0)
}
