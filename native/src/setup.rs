//! `orbis install`, `update`, `rescue`, `pack` and `unpack`.

use std::cmp::Ordering;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, IsTerminal, Write};
use std::net::UdpSocket;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::change::{self, Record, State};
use crate::config::Config;
use crate::docker::Docker;
use crate::fresh::Wanted;
use crate::guard::identifier;
use crate::hold;
use crate::http::refuse;
use crate::install::{Installer, rescue, watch};
use crate::launch::{BUSY, at_work, explain, follow, launch, quiet};
use crate::package::{Package, Trust, pack, publishers, unpack};
use crate::place::{Place, find_root};
use crate::power::Orbis;
use crate::prerequisites;
use crate::releases::{Channel, Releases, channel, choose, compare, label};
use crate::saved::{confirmed, terminal};
use crate::systemd::Systemd;
use crate::update::{Order, Updater};

#[derive(Default)]
struct Options {
    file: Option<PathBuf>,
    package: Option<PathBuf>,
    id: Option<String>,
    /// The package somebody reviewed. Nothing else is installed under its name.
    identity: Option<String>,
    after_backup: Option<String>,
    data: Option<PathBuf>,
    address: Option<String>,
    http: Option<u16>,
    https: Option<u16>,
    key: Option<PathBuf>,
    output: Option<PathBuf>,
    watch: Option<String>,
    channel: Option<Channel>,
    unsigned: bool,
    older: bool,
    install: bool,
    to_stable: bool,
    /// Passed on to the version being installed.
    extra: Vec<String>,
}

fn unknown(text: &str) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        format!("Unexpected argument: {text}. Run orbis help."),
    )
}

fn parse(arguments: &[String]) -> io::Result<Options> {
    let mut options = Options::default();
    let mut rest = arguments.iter();
    while let Some(name) = rest.next() {
        let flag = match name.as_str() {
            "--unsigned" => Some(&mut options.unsigned),
            "--older" => Some(&mut options.older),
            "--install" => Some(&mut options.install),
            "--return-to-stable" => Some(&mut options.to_stable),
            _ => None,
        };
        if let Some(flag) = flag {
            *flag = true;
            continue;
        }
        if !name.starts_with("--") {
            if options.file.replace(name.into()).is_some() {
                return Err(unknown(name));
            }
            continue;
        }
        let value = rest.next().ok_or_else(|| unknown(name))?;
        let port = || {
            value
                .parse()
                .ok()
                .filter(|port| *port != 0)
                .ok_or_else(|| unknown(value))
        };
        match name.as_str() {
            "--package" => options.package = Some(value.into()),
            "--id" => options.id = Some(value.clone()),
            "--after-backup" => options.after_backup = Some(value.clone()),
            "--identity" => options.identity = Some(value.clone()),
            "--key" => options.key = Some(value.into()),
            "--output" => options.output = Some(value.into()),
            "--watch" => options.watch = Some(value.clone()),
            "--data" => options.data = Some(std::path::absolute(value)?),
            "--channel" => {
                options.channel = Some(Channel::parse(value).ok_or_else(|| unknown(value))?);
            }
            "--address" => options.address = Some(value.clone()),
            "--http-port" => options.http = Some(port()?),
            "--https-port" => options.https = Some(port()?),
            _ => return Err(unknown(name)),
        }
        if ["--data", "--address", "--http-port", "--https-port"].contains(&name.as_str()) {
            let value = if name == "--data" {
                std::path::absolute(value)?.to_string_lossy().into_owned()
            } else {
                value.clone()
            };
            options.extra.extend([name.clone(), value]);
        }
    }
    Ok(options)
}

/// The address other devices use. Nothing is sent.
fn address() -> String {
    let ask = || -> io::Result<String> {
        let socket = UdpSocket::bind("0.0.0.0:0")?;
        socket.connect("192.0.2.1:9")?;
        Ok(socket.local_addr()?.ip().to_string())
    };
    ask().unwrap_or_else(|_| "127.0.0.1".to_owned())
}

pub fn run(command: &str, arguments: &[String], config: &Config) -> io::Result<i32> {
    let mut options = parse(arguments)?;
    if command == "pack" {
        let directory = options.file.ok_or_else(|| unknown("nothing to pack"))?;
        let output = options.output.ok_or_else(|| unknown("no --output"))?;
        let key = options.key.map(fs::read).transpose()?;
        pack(&directory, key.as_deref(), File::create(output)?)?;
        return Ok(0);
    }
    if command == "unpack" {
        let file = options.file.ok_or_else(|| unknown("nothing to unpack"))?;
        let output = options.output.ok_or_else(|| unknown("no --output"))?;
        let package = unpack(File::open(file)?, &output, &publishers(), Trust::Official)?;
        println!("{}", package.directory.display());
        return Ok(0);
    }
    crate::cli::require_root()?;
    let place = Place::default();
    let docker = Docker::context(&config.context);
    if command == "rescue" {
        match options.watch {
            Some(id) => {
                watch(&place, &docker, &Systemd, &id)?;
                // Whoever has the lock may be waiting for this program to end, and starting Orbis does the same.
                if let Ok(Some(_held)) = hold::attempt(&place.state, Duration::from_secs(2)) {
                    Orbis::here(config, &docker, 30).reconnect()?;
                }
            }
            None => {
                let orbis = Orbis::here(config, &docker, 30);
                // Docker restarted during an update, which deals with that itself.
                let deals = |unit: &String| !unit.starts_with("orbis-update-fetch-");
                if orbis.update_workers()?.iter().any(deals) {
                    return Ok(0);
                }
                let reason = match crate::change::read(&place.state) {
                    Ok(Some(change)) if crate::relocate::is_move(&change) => {
                        "The server went down while app data was being moved."
                    }
                    _ => "The server went down before the change was finished.",
                };
                let taken_back = rescue(&place, &docker, &Systemd, reason);
                if matches!(taken_back, Ok(Some(_))) {
                    return Ok(0);
                }
                if orbis.root.is_none() || orbis.incomplete() {
                    taken_back?;
                } else if orbis.intent() == "on" {
                    // Containers that did not start again get another chance here.
                    let _held = quiet(&place, &docker, &Systemd, || {})?;
                    orbis.after_boot()?;
                } else {
                    taken_back?;
                    let _held = hold::wait(&place.state, || {})?;
                    orbis.reconnect()?;
                }
            }
        }
        return Ok(0);
    }
    if let Some(directory) = &options.package {
        let id = options.id.as_deref().ok_or_else(|| unknown("no --id"))?;
        return work(&place, &docker, config, directory, id, &options).map(|()| 0);
    }
    let releases = Releases::new(config.releases.clone());
    let updater = Updater {
        place: &place,
        docker: &docker,
        units: &Systemd,
        releases: &releases,
    };
    let named = options.file.as_ref().and_then(|file| file.to_str());
    if command == "fetch" {
        let (Some(tag), Some(id)) = (named, &options.id) else {
            return Err(unknown("no release"));
        };
        return in_the_background(&updater, config, tag, id, &options);
    }
    if command == "install" {
        let root = config.root.clone().or_else(|| find_root(&place, &docker));
        let chosen = root.as_deref().is_some_and(|root| channel(root).1 != "initial");
        if options.file.is_none() && options.channel.is_none() && !chosen {
            options.channel = ask();
        }
        prerequisites::docker(&docker, &Systemd)?;
    }
    place.create()?;
    if let Some(change) = change::read(&place.state)?
        && at_work(&Systemd, &change)?
    {
        // Before anything is downloaded for nothing.
        return Err(refuse(BUSY));
    }
    let id = identifier();
    let file = options.file.as_ref().filter(|file| file.is_file());
    if let Some(file) = file {
        println!("Checking {}", file.display());
        let trust = if options.unsigned {
            Trust::Anyone
        } else {
            Trust::Official
        };
        let package = unpack(File::open(file)?, &place.releases(), &publishers(), trust)?;
        launch(&place, &docker, &Systemd, &package, &id, &options.extra)?;
    } else {
        let Some(tag) = wanted(command, named, config, &releases, &options)? else {
            return Ok(0);
        };
        println!("Downloading Orbis {}", label(&tag));
        let order = Order {
            id: &id,
            tag: &tag,
            identity: None,
            install: true,
            extra: &options.extra,
        };
        let terminal = io::stdout().is_terminal();
        let started = updater.run(&order, |job| {
            if let Some(all) = job.all.filter(|all| terminal && *all > 0) {
                print!("\rDownloading {}%\x1b[K", job.done * 100 / all);
                let _ = io::stdout().flush();
            }
        });
        if terminal {
            print!("\r\x1b[K");
        }
        started?;
    }
    let change = follow(&place, &docker, &Systemd, &id)?;
    if change.state == State::Complete {
        println!("Orbis {} is ready.", label(&change.to));
        for note in &change.notes {
            println!("Needs attention: {note}");
        }
        // A first installation has saved where it lives by now.
        let root = Config::load().root;
        if let (Some(root), Some(wanted)) = (&root, options.channel)
            && channel(root).0 != wanted
        {
            choose(root, wanted)?;
        }
        if let (None, Some(root)) = (&config.root, &root) {
            println!("Open {}", crate::operate::address(root, &address()));
        }
        return Ok(0);
    }
    let what = format!("Orbis {} was not installed.", label(&change.to));
    explain(&what, &change, change.from.is_some() || config.root.is_some());
    Ok(1)
}

fn ask() -> Option<Channel> {
    let terminal = terminal().ok()?;
    let mut lines = BufReader::new(&terminal);
    loop {
        write!(
            &terminal,
            "Which releases do you want?\n  1  Stable\n  2  Preview, with early builds of what comes next\nChoose 1 or 2 [1]: "
        )
        .ok()?;
        let mut line = String::new();
        if lines.read_line(&mut line).ok()? == 0 {
            return None;
        }
        match line.trim() {
            "" | "1" => return Some(Channel::Stable),
            "2" => return Some(Channel::Nightly),
            _ => {}
        }
    }
}

/// The release to install, or nothing if there is nothing to do.
fn wanted(
    command: &str,
    named: Option<&str>,
    config: &Config,
    releases: &Releases,
    options: &Options,
) -> io::Result<Option<String>> {
    let installed = crate::cli::version(config);
    if let Some(name) = named {
        let Some(tag) = releases.named(name)? else {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("{name} is neither a file nor a version of Orbis."),
            ));
        };
        if !options.older && compare(&tag, &installed) == Some(Ordering::Less) {
            return Err(refuse(format!(
                "Orbis {} is older than Orbis {}. Add --older to go back to it.",
                label(&tag),
                label(&installed)
            )));
        }
        return Ok(Some(tag));
    }
    let saved = config.root.as_deref().map(|root| channel(root).0);
    let channel = options.channel.or(saved).unwrap_or(Channel::Stable);
    println!("Looking for the newest release");
    let tag = newest(releases, channel, |preview| {
        command == "install" && confirmed(&format!("Install the preview {preview}? Your data stays")).unwrap_or(false)
    })?;
    // Installing again repairs what is there. Updating has nothing to do.
    let order = compare(&tag, &installed);
    if order == Some(Ordering::Less) || (order == Some(Ordering::Equal) && command == "update") {
        println!("Orbis {} is the newest release.", label(&installed));
        return Ok(None);
    }
    Ok(Some(tag))
}

/// Before the first stable release that can be installed, only a preview can. Nobody gets one without choosing it.
fn newest(releases: &Releases, channel: Channel, offer: impl FnOnce(&str) -> bool) -> io::Result<String> {
    let missing = match releases.latest(channel) {
        Err(error) if channel == Channel::Stable && error.kind() == io::ErrorKind::NotFound => error,
        result => return result,
    };
    let Ok(preview) = releases.latest(Channel::Nightly) else {
        return Err(missing);
    };
    let version = &label(&preview);
    println!("There is no stable release of Orbis to install yet.");
    if offer(version) {
        return Ok(preview);
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!("The newest preview is Orbis {version}. To install it, add: --channel preview"),
    ))
}

/// What the dashboard asked for. It reads the result from the files this leaves.
fn in_the_background(updater: &Updater, config: &Config, tag: &str, id: &str, options: &Options) -> io::Result<i32> {
    let order = Order {
        id,
        tag,
        identity: options.identity.as_deref(),
        install: options.install,
        extra: &[],
    };
    let backup = match options.after_backup.as_deref() {
        Some(id) => Some((
            config
                .root
                .as_deref()
                .ok_or_else(|| refuse("Memory Lane is unavailable."))?,
            id,
        )),
        None => None,
    };
    updater.run_after(&order, backup, |_| {})?;
    if let (true, true, Some(root)) = (options.install, options.to_stable, &config.root)
        && follow(updater.place, updater.docker, updater.units, id)?.state == State::Complete
    {
        choose(root, Channel::Stable)?;
    }
    Ok(0)
}

/// The part that runs in its own unit, started by whichever version was installed before.
fn work(
    place: &Place,
    docker: &Docker,
    config: &Config,
    directory: &Path,
    id: &str,
    options: &Options,
) -> io::Result<()> {
    let package = Package::open(directory)?;
    let mut record = Record::claim(&place.state, id)?;
    let installer = Installer {
        place,
        docker,
        units: &Systemd,
        package: &package,
        patience: Duration::from_secs(300),
    };
    let wanted = Wanted {
        address: options.address.clone().unwrap_or_else(address),
        http: options.http,
        https: options.https,
    };
    let root = options.data.clone().or_else(|| config.root.clone());
    installer.install(&mut record, root, &wanted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::{Folder, release, serve};

    #[test]
    fn a_preview_is_offered_and_never_chosen_for_anyone() {
        let root = Folder::new("preview");
        let (package, keys) = release(&root, "9.9.9-beta.1", "one");
        let feed =
            "<id>tag:github.com,2008:Repository/1/v9.9.9-beta.1</id><id>tag:github.com,2008:Repository/1/v9.9.8</id>";
        let mut releases = Releases::new(Some(serve(&[
            ("/releases.atom", feed.as_bytes()),
            ("/releases/download/v9.9.9-beta.1/orbis.orbis", &package),
        ])));
        releases.keys = keys;
        let error = newest(&releases, Channel::Stable, |_| false).unwrap_err().to_string();
        assert!(
            error.contains("9.9.9-beta.1") && error.contains("--channel preview"),
            "{error}"
        );
        assert_eq!(newest(&releases, Channel::Stable, |_| true).unwrap(), "v9.9.9-beta.1");
        assert_eq!(
            newest(&releases, Channel::Nightly, |_| unreachable!()).unwrap(),
            "v9.9.9-beta.1"
        );
    }
}
