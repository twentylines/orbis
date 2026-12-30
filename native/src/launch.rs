//! Starting an update so that nothing can leave it unattended.
//!
//! The new version does the work in its own systemd unit. A copy of this program stands beside it in another one, and a
//! third runs at boot if the server went down in between. All three understand the same record.

use std::fs::{self, File};
use std::io::{self, IsTerminal, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::change::{self, Change, LAST, Record, State, Turn, now};
use crate::docker::Docker;
use crate::files;
use crate::hold;
use crate::http::refuse;
use crate::install::{describe_change, rescue};
use crate::package::Package;
use crate::place::Place;
use crate::power::Orbis;
use crate::releases::compare;
use crate::schedules;
use crate::systemd::{Units, run};
use crate::units::{self, Ports};
use crate::update;

/// How long a change may look abandoned before whoever waits for it takes it back.
const UNATTENDED: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });

const ROLLBACK_WAIT: Duration = Duration::from_secs(if cfg!(test) { 5 } else { 60 });
const STILL_RECOVERING: &str = "Orbis is still taking back the last change. Try again in a minute.";

pub const BUSY: &str = "Wait for the current update, restore, network change or move of the app data to finish.";

/// A stable copy of this program, so it survives whatever happens to the installed versions.
pub fn stand_by(place: &Place, units: &dyn Units) -> io::Result<()> {
    place.create()?;
    // By now the package this program came from may have been replaced by the same version.
    let program = fs::read("/proc/self/exe")?;
    let path = place.rescue();
    if fs::read(&path).ok().as_ref() != Some(&program) {
        files::replace(&path, &program, 0o755)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755))?;
    }
    let ports = Ports {
        http: 80,
        https: 443,
        listen: Vec::new(),
    };
    let (name, text) = units::files("", &path.to_string_lossy(), &ports)
        .into_iter()
        .find(|(name, _)| *name == units::RESCUE)
        .ok_or(io::ErrorKind::NotFound)?;
    files::replace(&place.units.join(name), text.as_bytes(), 0o644)?;
    units.enable(&[name.to_owned()])
}

/// Where SELinux is on, only programs with the right label may be started by systemd.
pub fn label(place: &Place) {
    let program = place.program.to_string_lossy();
    let paths = ["releases", "rescue"].map(|name| format!("{program}/{name}"));
    let _ = run("restorecon", &["-R", &paths[0], &paths[1]], Duration::from_secs(60));
}

fn watcher(id: &str) -> String {
    format!("orbis-watch-{id}.service")
}

fn active(units: &dyn Units, unit: &str) -> io::Result<bool> {
    Ok(!unit.is_empty() && units.active(unit)?.iter().any(|one| one == unit))
}

/// Whether the worker of this change still has time to finish it.
pub fn at_work(units: &dyn Units, change: &Change) -> io::Result<bool> {
    Ok(now() <= change.until && active(units, change.worker.as_deref().unwrap_or_default())?)
}

/// Takes back a change nobody works on any more, or whose worker is stuck. The identifier of one that goes on is
/// returned instead.
fn settled(place: &Place, docker: &Docker, units: &dyn Units, reason: &str) -> io::Result<Option<String>> {
    rescue(place, docker, units, reason).or_else(|error| match leave_starts(place, None) {
        Ok(true) => Ok(None),
        _ => Err(error),
    })
}

/// A container that does not start is what starting Orbis or installing it again may be meant to repair, so it does not
/// stand in the way of either. Everything else has to be back first.
fn leave_starts(place: &Place, id: Option<&str>) -> io::Result<bool> {
    let _admission = hold::admit(&place.state, hold::LONGEST)?;
    let turn = Turn::take(&place.state, Duration::from_secs(2))?;
    match turn.map(Turn::record).transpose()?.flatten() {
        Some(mut record) if id.is_none_or(|id| id == record.change.id) && record.change.only_starts() => {
            record.leave_starts().map(|()| true)
        }
        _ => Ok(false),
    }
}

/// Network settings are quickly chosen again, so changing them never stands in the way of somebody who needs Orbis now.
/// Its old settings come back first, but nobody waits until the proxy is well again.
pub fn end_network_change(place: &Place, docker: &Docker, units: &dyn Units) -> io::Result<()> {
    let mut failures = 0;
    let deadline = Instant::now() + ROLLBACK_WAIT;
    while let Some(change) = change::read(&place.state)?.filter(crate::network::is_network) {
        if Instant::now() >= deadline {
            return Err(refuse(STILL_RECOVERING));
        }
        let ended = if change.only_starts() {
            let mut helpers = Vec::from_iter(change.worker.clone());
            helpers.push(watcher(&change.id));
            let _ = units.end(&helpers);
            for step in &change.undo {
                if let change::Undo::StartContainers { names } = step {
                    names.iter().for_each(|name| drop(docker.revive(name)));
                }
            }
            leave_starts(place, Some(&change.id)).map(drop)
        } else if at_work(units, &change)? {
            match change.state {
                State::Changing => interrupt(place, units, &change.id),
                // What is left to put back takes a moment.
                _ => Ok(()),
            }
        } else if active(units, &watcher(&change.id))? && change.problems.is_empty() {
            Ok(())
        } else {
            failures += 1;
            match failures {
                4 => Err(refuse(format!(
                    "The last change could not be taken back. {}",
                    change.problems.join(". ")
                ))),
                _ => recover(place, units, None).map(drop),
            }
        };
        if let Err(error) = ended {
            failures += 1;
            if failures > 4 {
                return Err(error);
            }
        }
        std::thread::sleep(Duration::from_millis(if failures == 0 { 200 } else { 1000 }));
    }
    Ok(())
}

/// The same for whoever cannot go on during a change.
pub fn finish(place: &Place, docker: &Docker, units: &dyn Units, reason: &str) -> io::Result<()> {
    // Whatever is left of it is taken back below.
    let _ = end_network_change(place, docker, units);
    match settled(place, docker, units, reason)? {
        None => Ok(()),
        Some(_) => {
            let change = change::read(&place.state).ok().flatten();
            let moving = change.is_some_and(|change| crate::relocate::is_move(&change));
            Err(refuse(if moving {
                "The app data is being moved. Orbis starts by itself when that is done."
            } else {
                "Orbis is updating. It starts by itself when the update is done."
            }))
        }
    }
}

/// The power lock for whoever starts Orbis, once nothing is half done.
pub fn quiet(place: &Place, docker: &Docker, units: &dyn Units, waiting: impl Fn()) -> io::Result<File> {
    loop {
        finish(place, docker, units, "The update was stopped.")?;
        let held = hold::wait(&place.state, &waiting)?;
        // A change that begins after this waits for the lock and looks at what runs then.
        if change::read(&place.state)?.is_none() {
            return Ok(held);
        }
    }
}

/// The power lock for whoever shuts Orbis down. Whatever changes it is ended and cannot go on, and nothing else begins
/// in between.
pub fn silence(orbis: &Orbis, waiting: impl FnOnce()) -> Option<File> {
    let state = &orbis.state;
    let _admission = hold::admit(state, hold::SOON).ok();
    orbis.stop_update();
    if let Ok(Some(turn)) = Turn::take(state, Duration::from_secs(2))
        && let Ok(Some(mut record)) = turn.record()
    {
        let _ = record.stop(&format!("Orbis was shut down during the {}.", record.change.kind()));
    }
    hold::insist(state, waiting)
}

/// Starts any change so that somebody is always there to take it back: first the record, then the watcher, then the
/// worker. Nobody can stop it, take it over or start another one in between.
pub fn start(
    place: &Place,
    docker: &Docker,
    units: &dyn Units,
    mut change: Change,
    work: impl FnOnce(&str) -> io::Result<()>,
) -> io::Result<String> {
    let _admission = loop {
        if settled(place, docker, units, "The update stopped unexpectedly.")?.is_some() {
            return Err(refuse(BUSY));
        }
        let admission = hold::admit(&place.state, hold::LONGEST)?;
        if change::read(&place.state)?.is_none() {
            break admission;
        }
    };
    stand_by(place, units)?;
    label(place);
    let turn = Turn::take(&place.state, Duration::from_secs(10))?.ok_or_else(|| refuse(BUSY))?;
    let id = change.id.clone();
    let unit = format!("orbis-update-{id}.service");
    change.worker = Some(unit.clone());
    let mut record = turn.begin(change)?;
    let started = watch_over(place, units, &id)
        .or_else(|_| watch_over(place, units, &id))
        .and_then(|()| {
            if let Err(error) = keep_older(place, &mut record) {
                eprintln!("Automatic updates could not be paused: {error}");
            }
            work(&unit)
        });
    if let Err(error) = started {
        record.undo(docker, units, &format!("systemd could not start this: {error}"))?;
        return Err(error);
    }
    Ok(id)
}

/// Nothing may bring the newer release back by itself. This belongs to the change, so one that fails leaves them on, and
/// the older release does not have to know about it. Failing at this is no reason not to go back.
fn keep_older(place: &Place, record: &mut Record) -> io::Result<()> {
    let change = &record.change;
    let order = change.from.as_ref().and_then(|from| compare(&change.to, from));
    let root = files::setting(&place.settings, "ORBIS_ROOT");
    let (Some(std::cmp::Ordering::Less), Some(root)) = (order, root) else {
        return Ok(());
    };
    for path in schedules::files(Path::new(&root)) {
        record.keep(&path)?;
    }
    schedules::pause(Path::new(&root))
}

pub fn launch(
    place: &Place,
    docker: &Docker,
    units: &dyn Units,
    package: &Package,
    id: &str,
    extra: &[String],
) -> io::Result<String> {
    let (program, directory) = (package.program()?, package.directory.to_string_lossy());
    let words = [
        &*program.to_string_lossy(),
        "install",
        "--package",
        &*directory,
        "--id",
        id,
    ];
    let mut words = words.map(str::to_owned).to_vec();
    words.extend_from_slice(extra);
    start(place, docker, units, describe_change(place, package, id), |unit| {
        units.detach(unit, &words)
    })
}

/// Puts deleted parts back from the installed version. The data is not theirs, so it is still there.
pub fn mend(place: &Place, docker: &Docker, units: &dyn Units) -> io::Result<String> {
    let package = Package::open(&place.current())
        .and_then(Package::verified)
        .map_err(|error| refuse(format!("Install Orbis again to put its missing parts back. {error}")))?;
    launch(place, docker, units, &package, &crate::guard::identifier(), &[])
}

/// Starts the program that takes a change back as soon as its worker is gone or too slow.
fn watch_over(place: &Place, units: &dyn Units, id: &str) -> io::Result<()> {
    let words = [&*place.rescue().to_string_lossy(), "rescue", "--watch", id].map(str::to_owned);
    units.stand(&watcher(id), &words)
}

/// Takes an abandoned change back in a unit of its own, and says which. With `reviewed` only that one: somebody decided
/// about it a while ago, and by now there can be another.
pub fn recover(place: &Place, units: &dyn Units, reviewed: Option<&str>) -> io::Result<Option<String>> {
    let _admission = hold::admit(&place.state, hold::SOON)?;
    let Some(change) = change::read(&place.state)? else {
        return Ok(None);
    };
    if reviewed.is_some_and(|id| id != change.id) {
        return Err(refuse(format!(
            "This is over. Another {} is there now, and nothing was done to it.",
            change.kind()
        )));
    }
    if at_work(units, &change)? {
        return Err(refuse("Orbis is still working on this. Stop it first."));
    }
    if !active(units, &watcher(&change.id))? {
        watch_over(place, units, &change.id)?;
    }
    Ok(Some(change.id))
}

/// How long a power action gives a move of the app data to end in good order.
pub const WAY: Duration = Duration::from_secs(20);

/// Whoever wants to restart, suspend or shut down does not wait for a move of the app data, which can take hours. It is
/// stopped, and either everything runs as before or the new folder is in use. What takes longer than `limit` is cut and
/// goes on at the next start. Only suspending passes `cut: false`, because apps that the move stopped would stay down.
pub fn make_way(place: &Place, units: &dyn Units, limit: Duration, cut: bool) -> io::Result<()> {
    let moving = || Ok::<_, io::Error>(change::read(&place.state)?.filter(crate::relocate::is_move));
    let Some(change) = moving()? else { return Ok(()) };
    let deadline = Instant::now() + limit;
    // Not politely, because a disk that does not answer would hold it.
    let _ = units.kill(&Vec::from_iter(change.worker.clone()));
    let mut result = interrupt(place, units, &change.id);
    while result.is_ok()
        && let Some(change) = moving()?
    {
        if Instant::now() > deadline {
            if !cut {
                return Err(refuse(
                    "The move of the app data is still being stopped. Suspend Orbis after that.",
                ));
            }
            let _ = units.kill(&[watcher(&change.id), change.worker.unwrap_or_default()]);
            return Err(refuse("The move of the app data goes on at the next start."));
        }
        if at_work(units, &change)? || active(units, &watcher(&change.id))? {
            std::thread::sleep(Duration::from_millis(300));
        } else {
            result = recover(place, units, None).map(drop);
        }
    }
    result
}

/// Waits until an abandoned change is taken back. Whoever asks may be replaced by that, so it never happens here.
pub fn recovered(place: &Place, units: &dyn Units, reviewed: Option<&str>) -> io::Result<()> {
    let Some(id) = recover(place, units, reviewed)? else {
        return Ok(());
    };
    let deadline = Instant::now() + ROLLBACK_WAIT;
    while let Some(change) = change::read(&place.state)? {
        if Instant::now() >= deadline {
            return Err(io::Error::new(io::ErrorKind::TimedOut, STILL_RECOVERING));
        }
        if change.id != id {
            return Err(refuse("The change to Orbis has moved on. Choose again."));
        }
        if stranded(units, &change)
            && let Some(change) = change::read(&place.state)?
            && !leave_starts(place, Some(&id))?
        {
            return Err(io::Error::other(format!(
                "The last change could not be taken back. {}",
                change.problems.join(". ")
            )));
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    Ok(())
}

/// Stops one update and nothing else. What it changed is taken back.
pub fn interrupt(place: &Place, units: &dyn Units, id: &str) -> io::Result<()> {
    let admission = hold::admit(&place.state, hold::SOON)?;
    let change = change::read(&place.state)?.filter(|change| change.id == id);
    let Some(change) = change else {
        let units_of_it = [
            format!("orbis-update-fetch-{id}.service"),
            format!("orbis-upgrade-{id}.service"),
        ];
        for unit in units_of_it {
            if active(units, &unit)? {
                return units.end(&[unit]);
            }
        }
        return Err(refuse("This update is over."));
    };
    if crate::restore::is_restore(&change) {
        return Err(refuse("Cancel this restore from Memory Lane."));
    }
    match change.state {
        State::Changing if stopped(place, units, &change, &format!("The {} was stopped.", change.kind()))? => {}
        State::Changing => return Err(refuse("This update is over.")),
        State::Undoing if at_work(units, &change)? => return Ok(()),
        State::Undoing => {}
        State::Complete | State::Undone => return Err(refuse("This update is over.")),
    }
    drop(admission);
    recover(place, units, Some(id)).map(drop)
}

/// Whether the work on it ended before it was done. Only under admission. Whoever settles it takes it back.
pub fn stopped(place: &Place, units: &dyn Units, change: &Change, reason: &str) -> io::Result<bool> {
    let _ = units.end(&Vec::from_iter(change.worker.clone()));
    let turn = match Turn::take(&place.state, Duration::from_secs(2))? {
        Some(turn) => turn,
        None => Turn::insist(&place.state)?,
    };
    let Some(mut record) = turn.record()?.filter(|record| !record.change.over()) else {
        return Ok(false);
    };
    // Should anything of the worker be left, it finds this and does not begin.
    record.stop(reason).map(|()| true)
}

pub fn last(state: &Path) -> Option<Change> {
    files::load(&state.join(LAST), 4 << 20)
}

/// The update as the recovery page and the dashboard know it. A finished one is shown for the given time.
pub fn job(state: &Path, units: &dyn Units, recent: u64) -> Option<Value> {
    let change = match change::read(state) {
        Ok(Some(change)) => Some(change),
        _ => last(state).filter(|change| change.until.saturating_add(recent) > now()),
    }
    .filter(|change| {
        !crate::restore::is_restore(change) && !crate::network::is_network(change) && !crate::relocate::is_move(change)
    });
    let download = crate::update::job(state).filter(|job| {
        job.install
            && job.state != update::State::Ready
            && (job.state == update::State::Downloading || job.changed.saturating_add(recent) > now())
    });
    match (change, download) {
        // Whatever happened last counts.
        (Some(change), Some(download)) if download.started < change.until => Some(told(&change, units)),
        (_, Some(download)) => {
            let failed = download.state == update::State::Failed;
            if let Some(id) = download.backup {
                return Some(json!({
                    "id": download.id,
                    "state": if failed { "failed" } else { "running" },
                    "phase": if download.cancelled { "backup-cancelled" } else if failed { "backup-failed" } else { "backing-up" },
                    "backupId": id,
                    "backupPercent": download.percent,
                    "targetTag": download.tag,
                    "startedAt": download.started,
                    "finishedAt": failed.then_some(download.changed),
                    "message": download.reason.unwrap_or_else(|| "Backing up apps and settings in Memory Lane.".to_owned()),
                    "backupPolicy": "automatic",
                }));
            }
            Some(json!({
                "id": download.id,
                "state": if failed { "failed" } else { "running" },
                "phase": if failed { "aborted" } else { "downloading" },
                "targetTag": download.tag,
                "startedAt": download.started,
                "finishedAt": failed.then_some(download.changed),
                "message": download.reason,
                "backupPolicy": "automatic",
                "download": (!failed).then(|| download.progress()),
            }))
        }
        (Some(change), None) => Some(told(&change, units)),
        (None, None) => None,
    }
}

/// Nobody finishes it and nobody takes it back.
fn stranded(units: &dyn Units, change: &Change) -> bool {
    let works = |unit: &str| active(units, unit).unwrap_or(true);
    !works(change.worker.as_deref().unwrap_or_default()) && !works(&watcher(&change.id))
}

fn told(change: &Change, units: &dyn Units) -> Value {
    let phase = match change.step.as_str() {
        "prepare" => "preparing",
        "download" => "downloading",
        "stop" => "stopping",
        "save" => "snapshotting",
        "replace" => "installing",
        "start" => "starting",
        _ => "verifying",
    };
    let early = matches!(change.step.as_str(), "prepare" | "download");
    let (state, phase) = match change.state {
        State::Changing | State::Undoing if stranded(units, change) => ("interrupted", phase),
        State::Changing => ("running", phase),
        State::Undoing => ("recovering", "recovering"),
        State::Complete => ("complete", "complete"),
        // Nothing had been stopped yet.
        State::Undone if early => ("failed", "aborted"),
        State::Undone => ("rolled-back", "rolled-back"),
    };
    let over = change.over();
    json!({
        "id": change.id,
        "state": state,
        "phase": phase,
        "targetTag": format!("v{}", change.to),
        "from": change.from.as_ref().map(|from| format!("v{from}")),
        "startedAt": change.extra.get("started"),
        "finishedAt": over.then_some(change.until),
        "percent": change.percent,
        "message": change.problems.first().or(change.reason.as_ref()),
        "backupPolicy": "automatic",
    })
}

pub fn describe(step: &str) -> &'static str {
    match step {
        "prepare" => "Checking this server",
        "download" => "Downloading Orbis",
        "open" => "Opening the backup",
        "stop" => "Stopping Orbis",
        "save" => "Saving your data",
        "replace" => "Installing Orbis",
        "start" => "Starting Orbis",
        "check" => "Making sure everything works",
        _ => "Updating Orbis",
    }
}

/// Shows a change until it is over. Leaving does not stop it.
pub fn follow(place: &Place, docker: &Docker, units: &dyn Units, id: &str) -> io::Result<Change> {
    let terminal = io::stdout().is_terminal();
    let mut shown = String::new();
    let mut inline = false;
    let mut unattended: Option<Instant> = None;
    loop {
        if let Some(change) = change::result(&place.state, id) {
            if inline {
                println!();
            }
            return Ok(change);
        }
        let change = change::read(&place.state)
            .ok()
            .flatten()
            .filter(|change| change.id == id);
        if change.as_ref().is_none_or(|change| stranded(units, change)) {
            let since = *unattended.get_or_insert_with(Instant::now);
            if since.elapsed() > UNATTENDED {
                if inline {
                    println!();
                }
                let Some(change) = change else {
                    return Err(refuse(
                        "This change to Orbis ended without a result. Look for problems with: orbis doctor",
                    ));
                };
                if Orbis::new(docker, units, None, &place.state, 0).stopped_on_purpose() {
                    return Err(refuse(
                        "Orbis was shut down. Going back to what you had is finished when you start it with: orbis",
                    ));
                }
                rescue(place, docker, units, "It stopped unexpectedly.")
                    .map_err(|error| refuse(format!("{error}\nTry again with: orbis")))?;
                return change::result(&place.state, id).ok_or_else(|| refuse(change.step));
            }
        } else {
            unattended = None;
        }
        if let Some(change) = change {
            let mut line = if change.state == State::Undoing {
                "Going back to what you had".to_owned()
            } else if crate::restore::is_restore(&change) && change.step == "replace" {
                "Putting the backup in place".to_owned()
            } else if crate::network::is_network(&change) && change.step == "replace" {
                "Changing the network settings".to_owned()
            } else {
                describe(&change.step).to_owned()
            };
            let percent = change.percent.filter(|_| terminal && change.state == State::Changing);
            let same = shown.starts_with(&line);
            if let Some(percent) = percent {
                line.push_str(&format!(" {percent}%"));
            }
            if line != shown {
                if inline && same {
                    print!("\r{line}\x1b[K");
                } else {
                    print!("{}{line}", if shown.is_empty() { "" } else { "\n" });
                }
                let _ = io::stdout().flush();
                inline = true;
                shown = line;
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// Says why a change did not happen, and what is left of it.
pub fn explain(what: &str, change: &Change, existed: bool) {
    println!(
        "{what} {}",
        change.reason.as_deref().unwrap_or("The reason is unknown.")
    );
    if existed && change.notes.is_empty() {
        println!("Everything is back as it was.");
    }
    for note in &change.notes {
        println!("Needs attention: {note}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::change::result;
    use crate::fake::{FakeUnits, Folder};

    struct Lab {
        place: Place,
        docker: Docker,
        units: FakeUnits,
        _root: Folder,
    }

    impl Lab {
        fn new(name: &str) -> Self {
            let root = Folder::new(name);
            let place = Place::under(&root);
            fs::create_dir_all(&place.units).unwrap();
            place.create().unwrap();
            Self {
                place,
                docker: Docker::at("/nonexistent"),
                units: FakeUnits::default(),
                _root: root,
            }
        }

        fn start(&self, id: &str, kind: &str) -> io::Result<String> {
            let change = Change::new(id, Some("1.0.0".into()), "2.0.0", json!({ "kind": kind }));
            let work = |unit: &str| self.units.detach(unit, &[]);
            start(&self.place, &self.docker, &self.units, change, work)
        }

        fn dies(&self, id: &str) {
            for unit in [format!("orbis-update-{id}.service"), watcher(id)] {
                self.units.active.lock().unwrap().remove(&unit);
            }
        }

        fn state(&self) -> Value {
            job(&self.place.state, &self.units, 600).unwrap()["state"].clone()
        }

        fn reason(&self, id: &str) -> String {
            let change = result(&self.place.state, id).unwrap();
            assert_eq!(change.state, State::Undone);
            change.reason.unwrap()
        }

        fn is_free(&self) -> bool {
            change::read(&self.place.state).unwrap().is_none()
        }
    }

    #[test]
    fn a_restore_points_to_memory_lane() {
        let lab = Lab::new("restore-cancel");
        lab.start("a", "restore").unwrap();
        assert!(
            interrupt(&lab.place, &lab.units, "a")
                .unwrap_err()
                .to_string()
                .contains("Memory Lane")
        );
    }

    #[test]
    fn nothing_works_without_somebody_beside_it() {
        let lab = Lab::new("launch");
        lab.units.refused.lock().unwrap().push("orbis-watch-");
        assert!(lab.start("a", "update").is_err());
        assert!(!lab.units.took().iter().any(|call| call.contains("orbis-update-")));
        assert!(lab.is_free() && lab.reason("a").contains("systemd is full"));
        *lab.units.refused.lock().unwrap() = vec!["orbis-update-"];
        assert!(lab.start("b", "update").is_err());
        assert!(lab.is_free() && lab.reason("b").contains("systemd is full"));

        lab.units.refused.lock().unwrap().clear();
        lab.units.took();
        assert_eq!(lab.start("c", "update").unwrap(), "c");
        let calls = lab.units.took();
        assert!(calls.ends_with(&[
            "start orbis-watch-c.service".into(),
            "start orbis-update-c.service".into()
        ]));
        assert_eq!(lab.state(), "running");
        let error = lab.start("d", "restore").unwrap_err().to_string();
        assert_eq!(error, BUSY, "nobody else starts one, or is told that it was theirs");
        lab.dies("c");
        assert_eq!(lab.state(), "interrupted");
        assert_eq!(lab.start("d", "update").unwrap(), "d");
        assert!(lab.reason("c").contains("unexpectedly"));
    }

    #[test]
    fn a_program_whose_package_was_just_replaced_still_stands_by() {
        const COPY: &str = "ORBIS_TEST_COPY";
        let program = std::env::current_exe().unwrap();
        if std::env::var_os(COPY).is_some() {
            fs::remove_file(program).unwrap();
            let lab = Lab::new("replaced");
            stand_by(&lab.place, &lab.units).unwrap();
            assert!(lab.place.rescue().is_file());
            return;
        }
        let root = Folder::new("copy");
        let copy = root.join("orbis");
        fs::copy(program, &copy).unwrap();
        let name = "launch::tests::a_program_whose_package_was_just_replaced_still_stands_by";
        // Another test that starts a program right now can hold the new file open for writing.
        let result = files::retry(Duration::from_secs(5), 20, || {
            std::process::Command::new(&copy)
                .args(["--exact", name])
                .env(COPY, "1")
                .output()
        });
        assert!(result.unwrap().status.success() && !copy.exists());
    }

    #[test]
    fn a_worker_that_is_late_blocks_nobody() {
        let lab = Lab::new("late");
        lab.start("a", "update").unwrap();
        assert!(
            finish(&lab.place, &lab.docker, &lab.units, "late").is_err(),
            "it still has time"
        );
        let mut change = change::read(&lab.place.state).unwrap().unwrap();
        change.until = 1;
        files::save(&lab.place.state.join(change::FILE), &change).unwrap();
        finish(&lab.place, &lab.docker, &lab.units, "late").unwrap();
        assert!(lab.is_free() && !lab.units.runs("orbis-update-a.service"));
        assert_eq!(lab.reason("a"), "late");
        finish(&lab.place, &lab.docker, &lab.units, "late").unwrap();
    }

    #[test]
    fn a_network_change_gives_way_to_whoever_starts_orbis() {
        let lab = Lab::new("gives-way");
        lab.start("a", "network").unwrap();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                assert!(files::wait_for(Duration::from_secs(5), 5, || !lab
                    .units
                    .runs("orbis-update-a.service")));
                crate::install::watch(&lab.place, &lab.docker, &lab.units, "a").unwrap();
            });
            drop(quiet(&lab.place, &lab.docker, &lab.units, || {}).unwrap());
        });
        assert!(lab.is_free());
        assert_eq!(lab.reason("a"), "The change of the network settings was stopped.");
        lab.start("b", "update").unwrap();
        assert!(
            quiet(&lab.place, &lab.docker, &lab.units, || {}).is_err(),
            "an update goes on"
        );
        end_network_change(&lab.place, &lab.docker, &lab.units).unwrap();
        assert!(lab.units.runs("orbis-update-b.service"));
    }

    #[test]
    fn nobody_waits_for_a_proxy_that_starts_slowly_after_a_network_change() {
        let mut lab = Lab::new("slow-proxy");
        let sockets = Folder::new("slow");
        let fake = crate::fake::Fake::new(&sockets, &[]);
        fake.add("proxy", &json!({}));
        lab.docker = fake.docker();
        lab.start("a", "network").unwrap();
        let mut change = change::read(&lab.place.state).unwrap().unwrap();
        change.state = State::Undoing;
        change.undo = vec![change::Undo::StartContainers {
            names: vec!["proxy".into()],
        }];
        files::save(&lab.place.state.join(change::FILE), &change).unwrap();
        let start = std::time::Instant::now();
        end_network_change(&lab.place, &lab.docker, &lab.units).unwrap();
        assert!(start.elapsed() < Duration::from_secs(5) && lab.is_free() && fake.runs("proxy"));
        assert!(!lab.units.runs("orbis-update-a.service") && !lab.units.runs(&watcher("a")));
    }

    #[test]
    fn stopping_an_update_ends_that_one_and_takes_it_back() {
        let lab = Lab::new("interrupt");
        let stop = |id: &str| interrupt(&lab.place, &lab.units, id);
        lab.start("a", "restore").unwrap();
        assert!(stop("a").unwrap_err().to_string().contains("restore"));
        lab.dies("a");
        lab.start("b", "update").unwrap();
        lab.units.start(&["orbis-update-fetch-c.service".into()]).unwrap();
        assert!(stop("a").is_err(), "an old confirmation stops nothing");
        assert!(recover(&lab.place, &lab.units, None).is_err(), "it still works");
        assert!(lab.units.runs("orbis-update-b.service"));
        stop("b").unwrap();
        assert!(!lab.units.runs("orbis-update-b.service") && lab.units.runs("orbis-update-fetch-c.service"));
        assert!(lab.units.runs(&watcher("b")), "whoever takes it back stays");
        lab.dies("b");
        assert!(recover(&lab.place, &lab.units, Some("a")).is_err() && !lab.units.runs(&watcher("b")));
        assert_eq!(recover(&lab.place, &lab.units, None).unwrap().as_deref(), Some("b"));
        assert!(lab.units.runs(&watcher("b")));
        crate::install::watch(&lab.place, &lab.docker, &lab.units, "b").unwrap();
        assert_eq!(lab.reason("b"), "The update was stopped.");
        assert!(
            recover(&lab.place, &lab.units, Some("b")).unwrap().is_none(),
            "nothing is left"
        );
        assert!(stop("b").is_err());
        stop("c").unwrap();
        assert!(!lab.units.runs("orbis-update-fetch-c.service"));
    }

    #[test]
    fn a_stop_that_meets_a_start_waits_for_it_and_then_counts() {
        let lab = Lab::new("dispatch");
        std::thread::scope(|scope| {
            let change = Change::new("a", None, "2.0.0", json!({}));
            let mut stopping = None;
            let work = |unit: &str| {
                assert!(lab.units.runs(&watcher("a")), "somebody stands beside it already");
                stopping = Some(scope.spawn(|| interrupt(&lab.place, &lab.units, "a")));
                std::thread::sleep(Duration::from_millis(200));
                assert!(
                    !stopping.as_ref().unwrap().is_finished(),
                    "nobody finds a worker missing here"
                );
                lab.units.detach(unit, &[])
            };
            start(&lab.place, &lab.docker, &lab.units, change, work).unwrap();
            stopping.unwrap().join().unwrap().unwrap();
        });
        assert!(!lab.units.runs("orbis-update-a.service"));
        // Even a worker that systemd started a moment later finds out before it does anything.
        let error = change::Record::claim(&lab.place.state, "a").err().unwrap();
        assert!(error.to_string().contains("no longer wanted"));
        rescue(&lab.place, &lab.docker, &lab.units, "x").unwrap();
        assert_eq!(lab.reason("a"), "The update was stopped.");
    }

    #[test]
    fn whoever_takes_back_a_change_never_meets_the_next_one() {
        let lab = Lab::new("successor");
        lab.start("a", "update").unwrap();
        lab.dies("a");
        // Its worker is gone, but something of it still has the record.
        let turn = Turn::take(&lab.place.state, Duration::from_secs(5)).unwrap().unwrap();
        std::thread::scope(|scope| {
            let rescuing = scope.spawn(|| rescue(&lab.place, &lab.docker, &lab.units, "late"));
            std::thread::sleep(Duration::from_millis(400));
            let mut record = turn.record().unwrap().unwrap();
            record.undo(&lab.docker, &lab.units, "It undid itself.").unwrap();
            drop(record);
            let mut next = Change::new("b", None, "3.0.0", json!({}));
            next.until = 1;
            let turn = Turn::take(&lab.place.state, Duration::from_secs(1)).unwrap().unwrap();
            let held = turn.begin(next).unwrap();
            assert!(rescuing.join().unwrap().unwrap().is_none());
            assert_eq!(held.change.state, State::Changing);
            assert_eq!(change::read(&lab.place.state).unwrap().unwrap().state, State::Changing);
        });
        assert_eq!(lab.reason("a"), "It undid itself.");
    }

    #[test]
    fn a_refused_start_replaces_nothing_the_running_change_needs() {
        let kinds = ["update", "network", "move"];
        for owner in kinds {
            let lab = Lab::new("refused");
            lab.start("a", owner).unwrap();
            fs::write(lab.place.rescue(), "the one that watches").unwrap();
            for contender in kinds {
                assert_eq!(lab.start("b", contender).unwrap_err().to_string(), BUSY);
                assert_eq!(change::read(&lab.place.state).unwrap().unwrap().id, "a");
                assert!(lab.units.runs("orbis-update-a.service"));
                assert_eq!(fs::read_to_string(lab.place.rescue()).unwrap(), "the one that watches");
            }
        }
    }

    #[test]
    fn orbis_does_not_start_into_a_change_that_began_while_it_waited() {
        let lab = Lab::new("quiet");
        let held = hold::wait(&lab.place.state, || ()).unwrap();
        std::thread::scope(|scope| {
            let starting = scope.spawn(|| quiet(&lab.place, &lab.docker, &lab.units, || ()).map(drop));
            std::thread::sleep(Duration::from_millis(300));
            lab.start("a", "update").unwrap();
            drop(held);
            let error = starting.join().unwrap().unwrap_err().to_string();
            assert!(error.contains("is updating"), "{error}");
        });
        // Shutting down is different: it ends the change, and nothing of it goes on.
        let orbis = Orbis::new(&lab.docker, &lab.units, None, &lab.place.state, 1);
        assert!(silence(&orbis, || ()).is_some());
        assert!(!lab.units.runs("orbis-update-a.service"));
        assert!(change::Record::claim(&lab.place.state, "a").is_err());
        lab.start("b", "update").unwrap();
        assert_eq!(lab.reason("a"), "Orbis was shut down during the update.");
    }

    #[test]
    fn everybody_reads_the_result_they_wait_for() {
        let lab = Lab::new("follow");
        let follow = |id: &str| follow(&lab.place, &lab.docker, &lab.units, id);
        for id in ["a", "b"] {
            lab.start(id, "update").unwrap();
            lab.dies(id);
            finish(&lab.place, &lab.docker, &lab.units, "over").unwrap();
        }
        assert_eq!(follow("a").unwrap().id, "a");
        lab.start("c", "update").unwrap();
        lab.dies("c");
        assert_eq!(follow("c").unwrap().state, State::Undone, "nobody else takes it back");
        assert!(follow("d").is_err(), "it does not wait forever");
    }
}
