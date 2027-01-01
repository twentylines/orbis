//! What a server that Orbis Setup made shows on its own display.

use std::io;
use std::path::Path;
use std::time::{Duration, Instant};

use orbis_screen::server::{Server, Status};
use orbis_screen::tty;
use serde_json::Value;

use crate::backup::{self, Origin, Store};
use crate::config::Config;
use crate::files;
use crate::host::ssh;
use crate::json::Json;
use crate::systemd::Systemd;
use crate::{change, http, launch, power, restore, update};

const FIRST_UPDATE: &str = "/run/orbis-first-update";
const HOST: &str = "/run/orbis/host.sock";
/// In GB. With less than this, apps start to fail.
const TIGHT: f32 = 5.;

/// The owner is the first account that arranged a desktop.
fn preferences(root: &Path) -> Option<Value> {
    let mut all: Vec<(u64, std::path::PathBuf)> = std::fs::read_dir(root.join("state/desktop"))
        .ok()?
        .flatten()
        .filter_map(|item| {
            Some((
                item.file_name().to_str()?.strip_suffix(".json")?.parse().ok()?,
                item.path(),
            ))
        })
        .collect();
    all.sort_unstable();
    all.iter().find_map(|(_, path)| files::load(path, 1 << 20))
}

fn ago(then: u64, now: u64) -> String {
    match now.saturating_sub(then) / 60_000 {
        0 => "just now".into(),
        minutes @ 1..60 => format!("{minutes} min ago"),
        minutes @ 60..1440 => format!("{} h ago", minutes / 60),
        1440..2880 => "yesterday".into(),
        minutes => format!("{} days ago", minutes / 1440),
    }
}

/// How the last finished backup went, and when.
fn last_backup(root: &Path) -> Option<(bool, u64)> {
    let ended = |run: &backup::Backup| matches!(run.state, backup::State::Ready | backup::State::Failed);
    let runs = Store::new(root).list().into_iter();
    let last = runs.filter(|run| run.origin == Origin::History).find(ended)?;
    Some((last.state == backup::State::Ready, last.changed))
}

/// Long names of drives do not fit on the card.
fn short(name: &str) -> String {
    match name.char_indices().nth(22) {
        Some((end, _)) => format!("{}…", name[..end].trim_end()),
        None => name.to_owned(),
    }
}

fn failed_drive() -> io::Result<Option<String>> {
    let reply = http::call(
        Path::new(HOST),
        "GET",
        "/v1/drives",
        &[],
        None,
        2 << 20,
        Duration::from_secs(5),
    )?;
    let drives = reply.json()?;
    let failed = drives["drives"].each().find(|drive| drive["health"] == "failed");
    Ok(failed.map(|drive| short(drive["model"].text())))
}

/// What is being updated right now.
fn updating(state: &Path) -> Option<Status> {
    let orbis = |k: Option<f32>| Some(Status::Updating("Orbis".into(), k));
    if let Ok(Some(change)) = change::read(state)
        && change.kind() == "update"
        && !restore::is_restore(&change)
        && !change.over()
        && launch::at_work(&Systemd, &change).unwrap_or(false)
    {
        return orbis(change.percent.map(|percent| f32::from(percent) / 100.));
    }
    if let Some(job) = update::job(state).filter(|job| job.install && job.state == update::State::Downloading) {
        return orbis(job.all.filter(|all| *all > 0).map(|all| job.done as f32 / all as f32));
    }
    let debian = Path::new(FIRST_UPDATE).exists() || power::packages_active(&Systemd, Path::new("/"));
    debian.then(|| Status::Updating("Debian".into(), None))
}

/// Remembers what takes long to find out.
struct Watch {
    config: Config,
    looks: u32,
    backup: Option<(bool, u64)>,
    backup_at: Option<Instant>,
    drive: Option<String>,
    drive_at: Option<Instant>,
}

fn due(at: &mut Option<Instant>, every: u64) -> bool {
    let due = at.is_none_or(|at| at.elapsed() >= Duration::from_secs(every));
    if due {
        *at = Some(Instant::now());
    }
    due
}

impl Watch {
    fn new(config: Config) -> Self {
        Self {
            config,
            looks: 0,
            backup: None,
            backup_at: None,
            drive: None,
            drive_at: None,
        }
    }

    fn health(&self, free: f32) -> Status {
        let size = format!("{:.1}\u{a0}GB free", free);
        match (&self.drive, self.backup) {
            (Some(drive), _) => Status::Wrong("Drive failing".into(), drive.clone()),
            _ if free < TIGHT => Status::Wrong("Almost full".into(), size),
            (_, Some((false, at))) => Status::Wrong("Backup failed".into(), ago(at, backup::now())),
            (_, Some((true, at))) => Status::Good(format!("Backed up {}", ago(at, backup::now()))),
            _ => Status::Good(format!("{}\u{a0}GB free", free.round())),
        }
    }

    fn learn(&mut self) -> Server {
        let mut server = Server {
            switch: ssh::made_by_setup(),
            ..tty::machine()
        };
        self.looks += 1;
        let busy = updating(&self.config.state);
        let Some((root, saved)) = self
            .config
            .root
            .as_deref()
            .and_then(|root| Some((root, preferences(root)?)))
        else {
            server.status = busy.unwrap_or_default();
            return server;
        };
        server.look = saved["preset"].as_str().map(str::to_owned);
        let name = saved["serverName"].text().trim();
        server.name = Some(if name.is_empty() || name == "Server" {
            "Orbis".to_owned()
        } else {
            name.chars().filter(|letter| !letter.is_control()).take(60).collect()
        });
        if due(&mut self.backup_at, 60) {
            self.backup = last_backup(root);
        }
        // The picture does not wait for the drives.
        if self.looks > 1 && due(&mut self.drive_at, 600) {
            match failed_drive() {
                Ok(failed) => self.drive = failed,
                Err(_) => self.drive_at = None,
            }
        }
        server.status = busy.unwrap_or_else(|| self.health(server.free));
        server
    }
}

pub fn work(arguments: &[String]) -> io::Result<()> {
    let has = |word: &str| arguments.iter().any(|value| value == word);
    if has("--check") {
        println!("{}", if has("--multi") { tty::SIGN_MULTI } else { tty::SIGN });
        return Ok(());
    }
    let mut watch = Watch::new(Config::load());
    tty::run(has("--still"), has("--alone"), move || watch.learn())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_name_and_the_look_come_from_the_first_account() {
        let root = std::env::temp_dir().join(format!("orbis-screen-{}", std::process::id()));
        let folder = root.join("state/desktop");
        std::fs::create_dir_all(&folder).unwrap();
        let config = Config {
            root: Some(root.clone()),
            context: "default".into(),
            state: root.clone(),
            releases: None,
            denied: false,
        };
        let mut watch = Watch::new(config);
        assert_eq!(watch.learn().name, None);
        std::fs::write(folder.join("10.json"), r#"{"serverName":"Later"}"#).unwrap();
        std::fs::write(folder.join("2.json"), r#"{"serverName":"Attic","preset":"ocean"}"#).unwrap();
        std::fs::write(folder.join("shared.json"), "{}").unwrap();
        let server = watch.learn();
        assert_eq!(
            (server.name.as_deref(), server.look.as_deref()),
            (Some("Attic"), Some("ocean"))
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn trouble_is_named_before_anything_good() {
        let mut watch = Watch::new(Config::load());
        let wrong = |what: &str, more: &str| Status::Wrong(what.into(), more.into());
        assert_eq!(watch.health(248.4), Status::Good("248\u{a0}GB free".into()));
        watch.backup = Some((true, backup::now() - 2 * 3_600_000));
        assert_eq!(watch.health(248.4), Status::Good("Backed up 2 h ago".into()));
        watch.backup = Some((false, backup::now() - 30 * 3_600_000));
        assert_eq!(watch.health(248.4), wrong("Backup failed", "yesterday"));
        assert_eq!(watch.health(3.21), wrong("Almost full", "3.2\u{a0}GB free"));
        watch.drive = Some("WD Red".into());
        assert_eq!(watch.health(3.21), wrong("Drive failing", "WD Red"));
    }

    #[test]
    fn times_are_told_like_people_do() {
        let minute = 60_000;
        for (minutes, said) in [
            (0, "just now"),
            (59, "59 min ago"),
            (61, "1 h ago"),
            (1500, "yesterday"),
            (4400, "3 days ago"),
        ] {
            assert_eq!(ago(minute, (minutes + 1) * minute), said);
        }
        assert_eq!(ago(9 * minute, 0), "just now");
        assert_eq!(short("Samsung SSD 870 EVO 4TB Enterprise"), "Samsung SSD 870 EVO 4T…");
        assert_eq!(short("WD Red"), "WD Red");
    }
}
