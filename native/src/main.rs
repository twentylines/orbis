use std::io::{self, Read};
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use orbis::backup::{Store, Worker};
use orbis::config::Config;
use orbis::docker::Docker;
use orbis::guard::{self, Guard};
use orbis::host::Host;
use orbis::host::packages::Packages;
use orbis::host::restart::Restart;
use orbis::network::Network;
use orbis::observer::Observer;
use orbis::place::Place;
use orbis::relocate::Mover;
use orbis::restore::{Restorer, Source};
use orbis::seal::Key;
use orbis::sentinel::{Entrance, Sentinel};
use orbis::{cli, systemd, tls};

type Outcome = Result<(), Box<dyn std::error::Error>>;

fn variable(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn unix_socket(name: &str, fallback: &str) -> io::Result<UnixListener> {
    match systemd::listeners().into_iter().next() {
        Some((_, descriptor)) => Ok(unsafe { systemd::unix_listener(descriptor) }),
        None => UnixListener::bind(variable(name).unwrap_or_else(|| fallback.to_owned())),
    }
}

fn run_guard(exit_when_idle: bool) -> Outcome {
    let setup = Config::load()
        .guard()
        .ok_or("Orbis is not configured on this server.")?;
    let listener = unix_socket("ORBIS_GUARD_SOCKET", guard::SOCKET)?;
    Ok(Guard::new(setup).run(listener, exit_when_idle)?)
}

fn sentinel(observer: Observer) -> Arc<Sentinel> {
    let guard = variable("ORBIS_GUARD_SOCKET").unwrap_or_else(|| guard::SOCKET.to_owned());
    Arc::new(Sentinel::new(guard.into(), observer))
}

fn run_sentinel() -> Outcome {
    let path = |name| variable(name).map(PathBuf::from);
    let sentinel = sentinel(Observer::new(
        path("ORBIS_HOST_PROGRESS"),
        path("ORBIS_UPDATE_PROGRESS"),
    ));
    let listener = unix_socket("ORBIS_SENTINEL_SOCKET", "/run/orbis-sentinel/api.sock")?;
    if let Some(address) = variable("ORBIS_HTTP_ADDRESS").and_then(|address| address.parse().ok()) {
        let sentinel = Arc::clone(&sentinel);
        std::thread::spawn(move || sentinel.watch_proxy(address));
    }
    systemd::notify("READY=1");
    Ok(sentinel.inside(listener)?)
}

fn run_packages(id: &str) -> Outcome {
    let state = Config::load().state.join("state");
    let restart = Restart::new(&state, Box::new(systemd::Systemd));
    Ok(Packages::new(&state, std::env::current_exe()?, Box::new(systemd::Systemd), restart).work(id)?)
}

fn run_backup(arguments: &[String]) -> Outcome {
    let [action, id] = arguments else {
        return Err("Unexpected argument. Run orbis help.".into());
    };
    let config = Config::load();
    let root = config.root.ok_or("Orbis is not configured on this server.")?;
    let docker = Docker::context(&config.context);
    let worker = Worker {
        root: root.clone(),
        state: config.state.clone(),
        docker: &docker,
    };
    if action == "search" {
        let wanted = serde_json::from_reader(std::io::stdin().take(16 << 10))?;
        let found = orbis::history::browse::search(&root, &config.state, &wanted)?;
        return Ok(serde_json::to_writer(std::io::stdout(), &found)?);
    }
    if action == "browse" {
        let spot = serde_json::from_reader(std::io::stdin().take(16 << 10))?;
        let found = orbis::history::browse::list(&root, &config.state, &spot)?;
        return Ok(serde_json::to_writer(std::io::stdout(), &found)?);
    }
    if action == "desk" {
        let wanted = serde_json::from_reader(std::io::stdin().take(16 << 10))?;
        let found = orbis::history::browse::desk(&root, &config.state, &wanted)?;
        return Ok(serde_json::to_writer(std::io::stdout(), &found)?);
    }
    let place = Place {
        state: config.state.clone(),
        ..Place::default()
    };
    let restorer = Restorer {
        place: &place,
        docker: &docker,
        units: &systemd::Systemd,
        root: root.clone(),
        patience: Duration::from_secs(300),
    };
    if action == "read-history" {
        return Ok(orbis::history::reader::serve(&restorer)?);
    }
    if action == "inspect" {
        let wanted: serde_json::Value = serde_json::from_reader(std::io::stdin().take(16 << 10))?;
        let selected: orbis::history::recovery::Selection = serde_json::from_value(wanted["source"].clone())?;
        let found = restorer.inspect(&selected.open(wanted["moment"].as_str().unwrap_or_default())?, None)?;
        return Ok(serde_json::to_writer(std::io::stdout(), &found)?);
    }
    if action == "look" {
        let spot: orbis::history::browse::Spot = serde_json::from_reader(std::io::stdin().take(32 << 10))?;
        let found = if spot.path.is_empty() {
            restorer.look(&spot.moment, spot.app.as_deref())?
        } else {
            restorer.look_item(&spot)?
        };
        return Ok(serde_json::to_writer(std::io::stdout(), &found)?);
    }
    if action != "restore" && action != "go-back" {
        return Ok(worker.run(action, id)?);
    }
    let key = worker.key(id)?;
    if action == "go-back" && key == b"no-room" {
        return Ok(restorer.run(&Source::WithoutSafety(id))?);
    }
    if action == "go-back" && key != b"-" {
        return Ok(restorer.run(&Source::External(id, &serde_json::from_slice(&key)?))?);
    }
    if action == "go-back" {
        return Ok(restorer.run(&Source::Moment(id))?);
    }
    let key = Key::from(&key).ok_or(io::Error::from(io::ErrorKind::InvalidData))?;
    Ok(restorer.run(&Source::File(&Store::new(&root).read(id)?, &key))?)
}

fn run_app_data(arguments: &[String]) -> Outcome {
    let [action, what] = arguments else {
        return Err("Unexpected argument. Run orbis help.".into());
    };
    let config = Config::load();
    let docker = Docker::context(&config.context);
    let place = Place {
        state: config.state,
        ..Place::default()
    };
    let mover = Mover {
        place: &place,
        docker: &docker,
        units: &systemd::Systemd,
        root: config.root.ok_or("Orbis is not configured on this server.")?,
        patience: Duration::from_secs(300),
    };
    Ok(match action.as_str() {
        "status" => {
            print!("{}", mover.status()?);
            Ok(())
        }
        "watch" => {
            if let Err(error) = mover.watch_disk() {
                print!("{error}");
            }
            Ok(())
        }
        "recover" => {
            let disk = orbis::disk::Disk::read(&place.state)?.ok_or("The disk record changed.")?;
            if disk.mark.marker != *what || orbis::change::read(&place.state)?.is_some() {
                return Err("The app data is changing.".into());
            }
            if let Err(error) = orbis::disk::recover(&place.state, &disk) {
                print!("{error}");
            }
            Ok(())
        }
        "clear" => orbis::partial::clear(&place.state),
        "remove" => mover.remove_now(what),
        _ => mover.run(what),
    }?)
}

fn run_network(id: &str) -> Outcome {
    let config = Config::load();
    let docker = Docker::context(&config.context);
    let place = Place {
        state: config.state,
        ..Place::default()
    };
    let network = Network {
        place: &place,
        docker: &docker,
        units: &systemd::Systemd,
        root: config.root.ok_or("Orbis is not configured on this server.")?,
        patience: Duration::from_secs(60),
    };
    Ok(network.run(id)?)
}

fn run_host() -> Outcome {
    let config = Config::load();
    let listener = unix_socket("ORBIS_HOST_SOCKET", "/run/orbis/host.sock")?;
    let host = Host::new(config, std::env::current_exe()?);
    systemd::notify("READY=1");
    Ok(host.run(&listener)?)
}

fn run_door() -> Outcome {
    let sentinel = sentinel(Observer::default());
    let credentials = variable("CREDENTIALS_DIRECTORY").map(|path| PathBuf::from(path).join("certificates"));
    let config = credentials
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|text| serde_json::from_slice(&text).ok())
        .and_then(|pairs| tls::server(&pairs).ok());
    let mut doors = Vec::new();
    for (name, descriptor) in systemd::listeners() {
        let listener = unsafe { systemd::tcp_listener(descriptor) };
        let port = listener.local_addr().map_or(0, |address| address.port());
        let secure = name == "https" || variable("ORBIS_HTTPS_PORT").is_some_and(|https| https == port.to_string());
        let tls = secure.then(|| config.clone());
        // Without a usable certificate, plain HTTP still leads to recovery.
        if tls.as_ref().is_some_and(Option::is_none) {
            continue;
        }
        let sentinel = Arc::clone(&sentinel);
        doors.push(std::thread::spawn(move || {
            sentinel.outside(&listener, tls.flatten(), Entrance::Door)
        }));
    }
    if doors.is_empty() {
        return Err("systemd passed no address to serve.".into());
    }
    systemd::notify("READY=1");
    for door in doors {
        door.join().map_err(|_| "The recovery page stopped.")??;
    }
    Ok(())
}

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let result = match arguments.first().map(String::as_str) {
        Some("guard") => run_guard(!arguments.iter().any(|value| value == "--stay")),
        Some("sentinel") => run_sentinel(),
        Some("door") => run_door(),
        Some("host") => run_host(),
        Some("power-work") => orbis::host::orbis_power::work(
            arguments.get(1).map_or("", String::as_str),
            arguments.get(2).map_or("", String::as_str),
        )
        .map_err(Into::into),
        Some("backup-work") => run_backup(&arguments[1..]),
        Some("ai-usage") => orbis::host::ai_usage::work().map_err(Into::into),
        Some("command-work") => orbis::host::assistant::command_work().map_err(Into::into),
        Some("assistant-work") => Err(orbis::host::assistant::work().into()),
        Some("network-work") => run_network(arguments.get(1).map_or("", String::as_str)),
        Some("disk-use-work") => {
            orbis::host::disk_use::work(arguments.get(1).map_or("", String::as_str)).map_err(Into::into)
        }
        Some("disk-check") => orbis::disk::check(arguments.get(1).map_or("", String::as_str)).map_err(Into::into),
        Some("app-data-work") => run_app_data(&arguments[1..]),
        Some("system-packages") => run_packages(arguments.get(1).map_or("", String::as_str)),
        Some("screen") => orbis::screen::work(&arguments[1..]).map_err(Into::into),
        _ => return ExitCode::from(cli::main(&arguments) as u8),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
