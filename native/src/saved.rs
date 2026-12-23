//! `orbis backup`, `orbis backups` and `orbis restore`.

use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, IsTerminal, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::backup::{Backup, Backups, FILE, Order, State, Store};
use crate::change::{self, Change};
use crate::config::Config;
use crate::docker::Docker;
use crate::http::refuse;
use crate::json::Json;
use crate::launch::{explain, follow};
use crate::place::Place;
use crate::seal::Lock;
use crate::systemd::Systemd;

fn megabytes(bytes: u64) -> String {
    match bytes.div_ceil(1_000_000) {
        size if size < 10_000 => format!("{size} MB"),
        size => format!("{} GB", size / 1000),
    }
}

fn date(milliseconds: u64) -> String {
    let time = (milliseconds / 1000) as _;
    let mut parts: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&time, &mut parts) };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        parts.tm_year + 1900,
        parts.tm_mon + 1,
        parts.tm_mday,
        parts.tm_hour,
        parts.tm_min
    )
}

/// The terminal itself, because the input can be a script.
pub fn terminal() -> io::Result<File> {
    File::options().read(true).write(true).open("/dev/tty")
}

/// Asks without showing what is typed. Scripts can pass the password in `ORBIS_BACKUP_PASSWORD`.
fn password(question: &str) -> io::Result<String> {
    if let Ok(password) = std::env::var("ORBIS_BACKUP_PASSWORD") {
        return Ok(password);
    }
    let terminal =
        terminal().map_err(|_| refuse("Set ORBIS_BACKUP_PASSWORD, because there is no terminal to ask on."))?;
    let handle = terminal.as_raw_fd();
    let mut before: libc::termios = unsafe { std::mem::zeroed() };
    unsafe { libc::tcgetattr(handle, &mut before) };
    let mut hidden = before;
    hidden.c_lflag &= !libc::ECHO;
    write!(&terminal, "{question}: ")?;
    unsafe { libc::tcsetattr(handle, libc::TCSAFLUSH, &hidden) };
    let mut line = String::new();
    let read = BufReader::new(&terminal).read_line(&mut line);
    unsafe { libc::tcsetattr(handle, libc::TCSAFLUSH, &before) };
    writeln!(&terminal)?;
    read?;
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

pub fn confirmed(question: &str) -> io::Result<bool> {
    let terminal = terminal().map_err(|_| refuse("Add --yes, because there is no terminal to ask on."))?;
    write!(&terminal, "{question} [y/N]: ")?;
    let mut line = String::new();
    BufReader::new(&terminal).read_line(&mut line)?;
    Ok(matches!(line.trim(), "y" | "Y" | "yes"))
}

pub fn describe(step: &str) -> &'static str {
    match step {
        "database" => "Saving the database",
        "copy" => "Copying settings and app data",
        "seal" => "Finishing the file",
        "check" => "Checking the backup",
        _ => "Preparing the backup",
    }
}

fn wait(backups: &Backups, store: &Store, id: &str) -> io::Result<Backup> {
    let terminal = io::stdout().is_terminal();
    let mut shown = String::new();
    for turn in 1.. {
        if turn % 25 == 0 {
            backups.tidy();
        }
        let backup = store.read(id)?;
        if backup.state != State::Working {
            if terminal {
                print!("\r\x1b[K");
            }
            return if backup.state == State::Ready {
                Ok(backup)
            } else {
                Err(refuse(backup.reason.as_deref().unwrap_or("The backup did not finish.")))
            };
        }
        let mut line = describe(&backup.step).to_owned();
        if let Some(total) = backup.total.filter(|total| terminal && *total > 0) {
            line.push_str(&format!(" {}%", (backup.done * 100 / total).min(100)));
        }
        if line != shown {
            if terminal {
                print!("\r{line}\x1b[K");
                io::stdout().flush()?;
            } else {
                println!("{line}");
            }
            shown = line;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    unreachable!()
}

pub fn run(command: &str, arguments: &[String], config: &Config) -> io::Result<i32> {
    crate::cli::require_root()?;
    let root = config.installed()?;
    let docker = Docker::context(&config.context);
    let program = std::env::current_exe()?;
    let backups = Backups::new(
        root,
        config.state.clone(),
        Docker::at(docker.socket()),
        Box::new(Systemd),
        program,
    );
    let store = Store::new(root);
    let mut words = Vec::new();
    let (mut media, mut local, mut yes, mut output) = (false, false, false, None);
    let mut rest = arguments.iter();
    while let Some(word) = rest.next() {
        match word.as_str() {
            "--media" => media = true,
            "--local" => local = true,
            "--yes" => yes = true,
            "--output" => output = rest.next().map(PathBuf::from),
            word if word.starts_with("--") => {
                return Err(refuse(format!("Unexpected argument: {word}. Run orbis help.")));
            }
            word => words.push(word),
        }
    }
    match command {
        "backups" => {
            for backup in store.list().iter().filter(|backup| backup.state == State::Ready) {
                println!(
                    "{}  {}  {:>8}  {}",
                    backup.id,
                    date(backup.created),
                    megabytes(backup.size),
                    backup.label.as_deref().unwrap_or_default()
                );
            }
            Ok(0)
        }
        "backup" => make(&backups, &store, media, local, output.as_deref()),
        _ => restore(&backups, &store, &docker, words.first(), yes),
    }
}

fn make(backups: &Backups, store: &Store, media: bool, local: bool, output: Option<&Path>) -> io::Result<i32> {
    let output = output.map(|output| {
        if output.is_dir() {
            output.join(format!(
                "orbis-{}.orbis",
                date(crate::backup::now()).replace([' ', ':'], "-")
            ))
        } else {
            output.to_owned()
        }
    });
    if let Some(output) = output.as_ref().filter(|output| output.exists()) {
        return Err(refuse(format!("{} already exists.", output.display())));
    }
    let chosen = if local {
        None
    } else {
        let chosen = password("Choose a password for this backup")?;
        if chosen.chars().count() < 8 {
            return Err(refuse("The password needs at least 8 characters."));
        }
        if std::env::var_os("ORBIS_BACKUP_PASSWORD").is_none() && password("Type it again")? != chosen {
            return Err(refuse("The passwords are not the same."));
        }
        Some(chosen)
    };
    let backup = backups.make(&Order {
        owner: 1,
        password: chosen.as_deref(),
        media,
        label: Some("Made in the terminal".to_owned()),
    })?;
    let backup = wait(backups, store, &backup.id)?;
    let mut path = store.of(&backup.id).join(FILE);
    if let Some(to) = output {
        copy_out(&path, &to).map_err(|error| {
            refuse(format!(
                "{error}\nThe backup itself is fine. It is in {}.",
                path.display()
            ))
        })?;
        let _ = backups.remove(&backup.id);
        path = to;
    }
    for note in &backup.notes {
        println!("{note}");
    }
    println!("The backup is ready, {}.\n{}", megabytes(backup.size), path.display());
    Ok(0)
}

fn copy_out(from: &Path, to: &Path) -> io::Result<()> {
    let mut old =
        File::open(from).map_err(|error| io::Error::new(error.kind(), format!("{}: {error}", from.display())))?;
    let mut new = File::options().write(true).create_new(true).mode(0o600).open(to)?;
    let result = io::copy(&mut old, &mut new).and_then(|_| new.sync_all());
    if result.is_err() {
        let _ = fs::remove_file(to);
    }
    result
}

fn restore(backups: &Backups, store: &Store, docker: &Docker, named: Option<&&str>, yes: bool) -> io::Result<i32> {
    let named = named.ok_or_else(|| refuse("Name a backup file, or one from orbis backups."))?;
    let known = store.read(named).ok();
    let backup = backups.receive(1, known.as_ref().map(|backup| backup.id.as_str()))?;
    let path = store.of(&backup.id).join(FILE);
    let checked = (|| {
        if known.is_none() {
            copy_out(Path::new(named), &path)?;
        }
        let secret = if Lock::read(&mut File::open(&path)?)?.needs_password() {
            Some(password("Password of this backup")?)
        } else {
            None
        };
        backups.check(&backup.id, secret.as_deref())?;
        wait(backups, store, &backup.id)
    })();
    let backup = match checked {
        Ok(backup) => backup,
        Err(error) => {
            let _ = fs::remove_dir_all(store.of(&backup.id));
            return Err(error);
        }
    };
    let id = backup.id.clone();
    let result = put_back(backup, backups, docker, yes);
    let _ = backups.remove(&id);
    result
}

fn put_back(backup: Backup, backups: &Backups, docker: &Docker, yes: bool) -> io::Result<i32> {
    let review = backup.review.unwrap_or_default();
    let summary = &review["summary"];
    println!(
        "Backup from {} with Orbis {}, {} apps, {}.",
        date(summary["created"].as_u64().unwrap_or_default()),
        crate::releases::label(summary["orbis"].as_str().unwrap_or("unknown")),
        summary["apps"].as_array().map_or(0, Vec::len),
        megabytes(review["bytes"].as_u64().unwrap_or_default())
    );
    if !yes && !confirmed("Replace everything in Orbis on this server with it?")? {
        return Ok(1);
    }
    let started = backups.restore(&backup.id, review["seal"].text())?;
    let change: Change = follow(&Place::default(), docker, &Systemd, started["id"].text())?;
    if change.state == change::State::Complete {
        println!("Orbis runs with the restored data. Its apps start in the background.");
        return Ok(0);
    }
    explain("The backup was not restored.", &change, true);
    Ok(1)
}
