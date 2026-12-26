//! Whole moves of the app data, on the same played server as in [`crate::whole`]. The script that shows the disk is the
//! real one. The power goes at every single place, and then the server starts again with or without the new disk.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

use crate::change::{self, Change, State, Turn};
use crate::disk::{self, Disk};
use crate::fake::{Fault, below, faulty};
use crate::files;
use crate::json::Json;
use crate::partial::{MARKER, marker};
use crate::power::{CORE, DATABASE, PROXY};
use crate::relocate::Mover;
use crate::systemd::Units;
use crate::units::DISK;
use crate::whole::Server;

pub fn mover(server: &Server) -> Mover<'_> {
    *server.units.disk.lock().unwrap() = Some(server.place.state.clone());
    Mover {
        place: &server.place,
        docker: &server.docker,
        units: &server.units,
        root: server.root.clone(),
        patience: Duration::from_millis(300),
    }
}

/// A disk of its own, as far as a test can have one.
pub fn drive(server: &Server, name: &str) -> PathBuf {
    let drive = server.folder.join("mnt").join(name);
    fs::create_dir_all(&drive).unwrap();
    drive
}

fn relocate(server: &Server, base: &Path) -> io::Result<()> {
    let extra = json!({ "kind": "move", "root": server.root, "base": base });
    let turn = Turn::take(&server.place.state, Duration::from_secs(1))?.unwrap();
    drop(turn.begin(Change::new("a", None, "1.0.0", extra))?);
    mover(server).run("a")
}

fn home(server: &Server) -> PathBuf {
    server.root.join("app-data")
}

fn picture(server: &Server) -> String {
    server.read("app-data/store/photos/picture")
}

/// Every file with its rights and contents.
fn tree(path: &Path, seen: &mut BTreeMap<PathBuf, String>) {
    let Ok(info) = fs::symlink_metadata(path) else { return };
    let content = if info.is_symlink() {
        format!("{:?}", fs::read_link(path).unwrap())
    } else if info.is_dir() {
        files::items(path).for_each(|item| tree(&item.path(), seen));
        String::new()
    } else {
        String::from_utf8_lossy(&fs::read(path).unwrap()).into_owned()
    };
    seen.insert(path.to_owned(), format!("{:o} {content}", info.permissions().mode()));
}

type Sight = (BTreeMap<PathBuf, String>, Value);

/// Everything that counts, without what apps wrote as they started.
fn see(server: &Server) -> Sight {
    let (files, containers, units) = server.see();
    let mut seen = files;
    tree(&server.folder.join("mnt"), &mut seen);
    tree(&server.place.state.join(disk::SCRIPT), &mut seen);
    seen.retain(|path, _| !path.ends_with("photos/log"));
    (seen, json!([containers, units]))
}

fn same(before: &Sight, now: &Sight, told: &str) {
    let lost = Vec::from_iter(before.0.iter().filter(|(path, text)| now.0.get(*path) != Some(*text)));
    let added = Vec::from_iter(now.0.iter().filter(|(path, text)| before.0.get(*path) != Some(*text)));
    assert!(
        lost.is_empty() && added.is_empty(),
        "{told}\nlost {lost:?}\nadded {added:?}"
    );
    assert_eq!(now.1, before.1, "{told}");
}

/// Whenever the app starts, it writes a line, wherever its data is. Returns how many it wrote.
fn write_at_start(server: &Server) -> Arc<AtomicUsize> {
    let count = Arc::new(AtomicUsize::new(0));
    let (photos, own) = (server.fake.id("photos").unwrap(), count.clone());
    let folder = home(server).join("store/photos");
    *server.fake.hook.lock().unwrap() = Some(Box::new(move |call| {
        if call == format!("start {photos}") && write_line(&folder) {
            own.fetch_add(1, Ordering::SeqCst);
        }
    }));
    count
}

fn write_line(folder: &Path) -> bool {
    let file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(folder.join("log"));
    file.is_ok_and(|mut file| file.write_all(b"line\n").is_ok())
}

/// The server starts again: nothing is mounted, the script runs, and then Docker starts what always starts.
fn boot(server: &Server, count: &AtomicUsize) {
    let home = home(server);
    if below(&home).exists() {
        fs::remove_file(&home).unwrap();
        fs::rename(below(&home), &home).unwrap();
    }
    server.units.active.lock().unwrap().remove(DISK);
    if server.place.units.join(DISK).exists() {
        let _ = server.units.manage("restart", &[DISK.to_owned()]);
    }
    let photos = server.fake.id("photos").unwrap();
    server.fake.running.lock().unwrap().retain(|one| *one != photos);
    if write_line(&home.join("store/photos")) {
        count.fetch_add(1, Ordering::SeqCst);
        server.fake.running.lock().unwrap().push(photos);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum After {
    /// Only the program was ended.
    Same,
    Boot,
    /// The new disk is not there when the server starts, and comes back later.
    Without,
}

struct Case {
    name: &'static str,
    prepare: fn(&Server),
    base: fn(&Server) -> PathBuf,
    /// The disk that the data is on afterwards.
    drive: Option<&'static str>,
}

/// Runs a move with a fault at every place it passes, always on a new server. Nothing that an app wrote may be missing.
fn everywhere(case: &Case) {
    let once = |fault: Option<(usize, Fault)>, after: After| {
        let server = Server::new(case.name);
        mover(&server);
        (case.prepare)(&server);
        let count = write_at_start(&server);
        assert!(write_line(&home(&server).join("store/photos")));
        count.fetch_add(1, Ordering::SeqCst);
        let base = (case.base)(&server);
        let before = see(&server);
        let (passed, result) = faulty(fault, || relocate(&server, &base));
        assert!(fault.is_some() || matches!(result, Some(Ok(()))), "{result:?}");
        let told = format!("{} {fault:?} {after:?} {result:?}", case.name);
        let (new, away) = (server.folder.join("mnt/new"), server.folder.join("away"));
        if after == After::Without && new.exists() {
            fs::rename(&new, &away).unwrap();
        }
        if after != After::Same {
            boot(&server, &count);
        }
        server.rescue().unwrap_or_else(|error| panic!("{told}: {error}"));
        assert!(change::read(&server.place.state).unwrap().is_none(), "{told}");
        if away.exists() {
            let _ = fs::remove_dir(&new);
            let missing = disk::missing(&server.place.state).is_some();
            if missing {
                assert!(disk::is_closed(&home(&server)), "{told}");
            }
            fs::rename(&away, &new).unwrap();
        }
        let look = || mover(&server).bring_back(Disk::read(&server.place.state).unwrap().as_ref());
        // The lock is still held by what another test is just starting, and Host tries again as well.
        for _ in 0..100 {
            let finished = look().unwrap_or_else(|error| panic!("{told}: {error}"));
            if finished && disk::missing(&server.place.state).is_none() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        crate::partial::clear(&server.place.state).unwrap();
        let how = change::result(&server.place.state, "a");
        let told = format!("{told} {how:?}");
        let log = server.read("app-data/store/photos/log");
        let shown = Disk::read(&server.place.state)
            .unwrap()
            .map(|disk| (disk.is_shown(), disk.is_near()));
        assert_eq!(
            log.lines().count(),
            count.load(Ordering::SeqCst),
            "{shown:?} {:?} {told}",
            fs::read_dir(home(&server)).unwrap().count()
        );
        match how.as_ref().map(|how| how.state) {
            Some(State::Complete) => moved(&server, case.drive, &before, &told),
            Some(State::Undone) | None => {
                assert!(!matches!(result, Some(Ok(()))), "{told}");
                assert!(how.is_none_or(|how| !how.lost && how.problems.is_empty()), "{told}");
                same(&before, &see(&server), &told);
            }
            _ => panic!("{told}"),
        }
        passed
    };
    let places = once(None, After::Same);
    assert!(places > 40, "{places}");
    let mut runs = Vec::new();
    for at in 0..places {
        runs.push((at, Fault::Fail(1), After::Same));
        for after in [After::Same, After::Boot, After::Without] {
            runs.push((at, Fault::Cut, after));
        }
    }
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                while let Some((at, fault, after)) = runs.get(next.fetch_add(1, Ordering::SeqCst)) {
                    once(Some((*at, *fault)), *after);
                }
            });
        }
    });
}

/// The same containers run on the same paths, and only what they lead to is new.
fn moved(server: &Server, drive: Option<&str>, before: &Sight, told: &str) {
    let now = see(server);
    assert_eq!(now.1[0], before.1[0], "{told}");
    for name in [CORE, DATABASE, PROXY, "photos", "stranger"] {
        assert!(server.fake.runs(name), "{name} {told}");
    }
    assert_eq!(
        (picture(server), server.read("app-data/shared")),
        ("before".into(), "x".into()),
        "{told}"
    );
    let left = |path: &&PathBuf| {
        let name = path.file_name().unwrap().to_string_lossy();
        name.starts_with(".orbis-") && name != MARKER && name != disk::NOTE
    };
    assert_eq!(now.0.keys().find(left), None, "{told}");
    let (home, state) = (home(server), &server.place.state);
    let disk = Disk::read(state).unwrap();
    assert_eq!(disk.is_some(), drive.is_some(), "{told}");
    if let (Some(disk), Some(drive)) = (disk, drive) {
        let folder = server.folder.join("mnt").join(drive).join("app-data");
        assert_eq!(disk.mark.path, folder, "{told}");
        assert!(disk.is_shown() && disk::is_closed(&below(&home)), "{told}");
        assert_eq!(files::real(&home), folder);
    } else {
        assert!(marker(&home).is_none() && !below(&home).exists(), "{told}");
        assert!(!home.is_symlink(), "{told}");
    }
    assert_eq!(server.place.units.join(DISK).exists(), drive.is_some(), "{told}");
    let status = mover(server).status().unwrap();
    assert_eq!(
        (&status["missing"], &status["split"]),
        (&Value::Null, &Value::Null),
        "{told}"
    );
    assert_eq!(status["home"], json!(home));
    assert_eq!(status["move"]["state"], "complete");
    let old = status["old"].as_array().unwrap();
    let last = old.iter().max_by_key(|one| one["since"].as_u64());
    let last = last.unwrap_or_else(|| {
        panic!(
            "{told} {}",
            fs::read_to_string(state.join("old-app-data.json")).unwrap_or_default()
        )
    });
    let kept = Path::new(last["path"].text()).join("store/photos/picture");
    assert_eq!(fs::read_to_string(kept).unwrap(), "before", "{told}");
}

fn first(server: &Server) {
    // The data of this app is on a disk of its own already, and stays there.
    let far = drive(server, "far");
    symlink(&far, home(server).join("store/far")).unwrap();
    fs::write(far.join("file"), "far").unwrap();
}

fn on_a_disk(server: &Server) {
    first(server);
    relocate(server, &drive(server, "one")).unwrap();
    let last = server.place.state.join(change::LAST);
    let _ = fs::remove_file(last);
    let _ = fs::remove_dir_all(server.place.state.join("results"));
}

fn new_drive(server: &Server) -> PathBuf {
    drive(server, "new")
}

#[test]
fn a_move_to_a_disk_loses_nothing_wherever_it_is_cut() {
    everywhere(&Case {
        name: "out",
        prepare: first,
        base: new_drive,
        drive: Some("new"),
    });
}

#[test]
fn a_move_to_another_disk_loses_nothing_wherever_it_is_cut() {
    everywhere(&Case {
        name: "on",
        prepare: on_a_disk,
        base: new_drive,
        drive: Some("new"),
    });
}

#[test]
fn a_move_back_loses_nothing_wherever_it_is_cut() {
    everywhere(&Case {
        name: "home",
        prepare: on_a_disk,
        base: |server| server.root.clone(),
        drive: None,
    });
}

#[test]
fn what_apps_write_until_they_stop_is_moved_too() {
    let server = Server::new("late");
    let new = drive(&server, "new");
    let photos = server.fake.id("photos").unwrap();
    let (root, hold) = (server.root.clone(), server.root.join(crate::pause::HOLD));
    let seen = Arc::new(std::sync::Mutex::new(Value::Null));
    let own = seen.clone();
    *server.fake.hook.lock().unwrap() = Some(Box::new(move |call| {
        if call.starts_with(&format!("stop {photos}")) {
            *own.lock().unwrap() = files::load(&hold, 4096).unwrap();
            fs::write(root.join("app-data/store/photos/picture"), "at the last moment").unwrap();
            fs::remove_file(root.join("app-data/shared")).unwrap();
        }
    }));
    relocate(&server, &new).unwrap();
    assert_eq!(picture(&server), "at the last moment");
    assert!(!new.join("app-data/shared").exists());
    assert_eq!(seen.lock().unwrap()["move"], "still");
    let calls = server.fake.took();
    let touched = |name: &str| calls.iter().any(|call| call.contains(&server.fake.id(name).unwrap()));
    assert!(!touched(DATABASE) && !touched(PROXY) && !touched("stranger"));
    assert!(
        !calls
            .iter()
            .any(|call| call.starts_with("create ") || call.starts_with("rename "))
    );
}

#[test]
fn an_app_that_is_not_well_on_the_new_disk_is_named_and_nothing_goes_back() {
    let server = Server::new("ill");
    let (new, fake) = (drive(&server, "new"), server.fake.clone());
    let photos = server.fake.id("photos").unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let own = count.clone();
    let id = photos.clone();
    *server.fake.hook.lock().unwrap() = Some(Box::new(move |call| {
        if call == format!("start {id}") {
            own.fetch_add(1, Ordering::SeqCst);
            fake.refuse(&id, "it cannot lock its database");
        }
    }));
    relocate(&server, &new).unwrap();
    let failed = || mover(&server).status().unwrap()["move"]["failed"].clone();
    assert_eq!(
        failed(),
        json!([{ "app": "photos:store", "reason": "it cannot lock its database" }])
    );
    assert!(Disk::read(&server.place.state).unwrap().unwrap().is_shown());
    assert!(count.load(Ordering::SeqCst) > 0);
    server.fake.running.lock().unwrap().push(photos);
    assert_eq!(failed(), json!([]));
}

const PATIENCE: Duration = Duration::from_secs(5);

/// The locks may still be held by what another test is just starting. Host tries again as well.
fn returned(look: impl Fn() -> bool) {
    assert!(files::wait_for(PATIENCE, 10, look));
}

#[test]
fn without_its_disk_no_app_starts_empty_and_everything_returns_with_it() {
    let server = Server::new("away");
    let (new, away) = (drive(&server, "new"), server.folder.join("away"));
    let whole = json!({ "Image": "x", "HostConfig": { "Binds": [format!("{}:/all", server.root.display())] } });
    let files = server.fake.add("files", &whole);
    server.fake.running.lock().unwrap().push(files.clone());
    relocate(&server, &new).unwrap();
    let count = write_at_start(&server);
    let mover = mover(&server);
    let look = || {
        mover
            .bring_back(Disk::read(&server.place.state).unwrap().as_ref())
            .unwrap()
    };
    mover.remember(&mut Default::default()).unwrap();
    server.fake.took();
    look();
    assert!(
        !server.fake.took().iter().any(|call| call.starts_with("st")),
        "nothing to do"
    );

    fs::rename(&new, &away).unwrap();
    boot(&server, &count);
    assert!(!server.fake.runs("photos") && disk::is_closed(&home(&server)));
    assert!(!home(&server).join("store").is_dir());
    // The dashboard was removed, and this container started on the closed folder.
    let core = server.fake.id(CORE).unwrap();
    server.docker.remove(&core).unwrap();
    server.fake.took();
    for _ in 0..2 {
        look();
    }
    assert!(!server.fake.runs("photos"));
    let status = mover.status().unwrap();
    assert_eq!(status["missing"]["path"], json!(new.join("app-data")));
    assert_eq!(status["path"], json!(new.join("app-data")));
    assert!(disk::require(&server.place.state).is_err() && disk::told(&server.place.state).is_some());
    let id = server.backups().make(&Server::order()).unwrap().id;
    server.worker().run("make", &id).unwrap_err();
    server.units.active.lock().unwrap().remove(&crate::backup::unit(&id));

    // An empty disk in its place is not the right one, and neither is a copy of it.
    fs::create_dir_all(new.join("app-data/store/photos")).unwrap();
    look();
    assert!(mover.status().unwrap()["missing"]["replaced"] == false && !server.fake.runs("photos"));
    fs::copy(away.join("app-data").join(MARKER), new.join("app-data").join(MARKER)).unwrap();
    look();
    assert!(mover.status().unwrap()["missing"]["replaced"] == true && !server.fake.runs("photos"));
    fs::remove_dir_all(&new).unwrap();

    fs::rename(&away, &new).unwrap();
    server.fake.took();
    returned(look);
    assert!(server.fake.runs("photos") && !server.fake.runs("notes"));
    assert_eq!(picture(&server), "before");
    let calls = server.fake.took();
    let at = |call: String| calls.iter().position(|one| one.starts_with(&call));
    assert!(at(format!("stop {files}")) < at(format!("start {files}")), "{calls:?}");
    assert!(
        !calls
            .iter()
            .any(|call| call.contains(&server.fake.id("stranger").unwrap()))
    );
    look();
    assert!(
        !server.fake.took().iter().any(|call| call.starts_with("st")),
        "only once"
    );
}

#[test]
fn a_disk_that_is_gone_for_good_can_be_given_up() {
    for (keep, copied) in [(true, false), (false, false), (false, true)] {
        let server = Server::new("lost");
        let (new, away) = (drive(&server, "new"), server.folder.join("away"));
        relocate(&server, &new).unwrap();
        let mover = mover(&server);
        mover.go_on(&json!({"copy": false, "id": "old"})).unwrap_err();
        fs::write(new.join("app-data/store/photos/picture"), "newer").unwrap();
        if !keep {
            let old = mover.status().unwrap()["old"][0]["path"].text().to_owned();
            mover.remove_now(&old).unwrap();
        }
        fs::rename(&new, &away).unwrap();
        boot(&server, &AtomicUsize::new(0));
        if copied {
            let words = ["-a", away.to_str().unwrap(), new.to_str().unwrap()];
            crate::systemd::run("cp", &words, Duration::from_secs(20)).unwrap();
            let shown = mover.status().unwrap();
            let choice = json!({"copy": true, "id": shown["missing"]["copyId"]});
            fs::rename(&new, server.folder.join("first")).unwrap();
            crate::systemd::run("cp", &words, Duration::from_secs(20)).unwrap();
            assert!(mover.go_on(&choice).unwrap_err().to_string().contains("changed"));
            let current = mover.status().unwrap();
            mover
                .go_on(&json!({"copy": true, "id": current["missing"]["copyId"]}))
                .unwrap();
            assert!(disk::missing(&server.place.state).is_none());
            assert_eq!(picture(&server), "newer");
            continue;
        }
        let shown = mover.status().unwrap();
        assert_eq!(shown["missing"]["since"].is_u64(), keep);
        let choice = json!({"copy": false, "id": shown["missing"]["fallbackId"]});
        assert!(
            mover
                .go_on(&json!({"copy": false}))
                .unwrap_err()
                .to_string()
                .contains("Reload")
        );
        if keep {
            let old = Path::new(shown["old"][0]["path"].text());
            let gone = server.folder.join("gone");
            fs::rename(old, &gone).unwrap();
            server.fake.took();
            assert!(mover.go_on(&choice).unwrap_err().to_string().contains("changed"));
            assert!(server.fake.took().is_empty());
            let empty = mover.status().unwrap();
            fs::rename(gone, old).unwrap();
            let stale = json!({"copy": false, "id": empty["missing"]["fallbackId"]});
            assert!(mover.go_on(&stale).unwrap_err().to_string().contains("changed"));
        }
        let status = mover.go_on(&choice).unwrap();
        assert_eq!(
            (&status["missing"], &status["path"]),
            (&Value::Null, &json!(home(&server)))
        );
        assert_eq!(picture(&server), if keep { "before" } else { "" });
        assert!(!home(&server).join(disk::NOTE).exists() && marker(&home(&server)).is_none());
        assert!(!server.place.units.join(DISK).exists());
        // When the disk comes back, it is only an old copy.
        fs::rename(&away, &new).unwrap();
        boot(&server, &AtomicUsize::new(0));
        assert_eq!(picture(&server), if keep { "before" } else { "" });
        assert_eq!(mover.status().unwrap()["old"][0]["path"], json!(new.join("app-data")));
    }
}

#[test]
fn data_that_is_at_the_usual_place_is_never_covered() {
    let server = Server::new("cover");
    relocate(&server, &drive(&server, "new")).unwrap();
    disk::detach(&server.units, &home(&server)).unwrap();
    disk::remove_closed(&home(&server)).unwrap();
    server.write("app-data/store/photos/picture", "somebody put it here");
    let error = disk::attach(&server.units, &server.place.state)
        .unwrap_err()
        .to_string();
    assert!(error.contains("has data of its own"), "{error}");
    assert_eq!(picture(&server), "somebody put it here");
}

#[test]
fn a_link_at_the_usual_place_is_replaced_and_its_target_stays() {
    let server = Server::new("link");
    let (old, new) = (drive(&server, "old").join("apps"), drive(&server, "new"));
    fs::rename(home(&server), &old).unwrap();
    symlink(&old, home(&server)).unwrap();
    let bind = |path: &Path| json!({ "Image": "x", "HostConfig": { "Binds": [format!("{}:/x", path.display())] } });
    let id = server.fake.add("direct", &bind(&old.join("store")));
    let error = mover(&server).check(new.to_str().unwrap()).unwrap_err().to_string();
    assert!(error.contains("direct names"), "{error}");
    server.fake.details.lock().unwrap().remove(&id);
    relocate(&server, &new).unwrap();
    assert_eq!(files::real(&home(&server)), new.join("app-data"));
    assert_eq!(mover(&server).status().unwrap()["old"][0]["path"], json!(old));
    assert_eq!(fs::read_to_string(old.join("store/photos/picture")).unwrap(), "before");
    assert!(!files::items(&server.root).any(|item| item.file_name().to_string_lossy().contains("before")));
}

#[test]
fn a_folder_that_apps_cannot_use_is_refused_with_the_reason() {
    let server = Server::new("refused");
    let disk = drive(&server, "disk");
    let mover = mover(&server);
    let refused = |folder: &Path, why: &str| {
        let error = mover.check(folder.to_str().unwrap()).unwrap_err().to_string();
        assert!(error.contains(why), "{folder:?}: {error}");
    };
    refused(Path::new("mnt/disk"), "full path");
    refused(&disk.join("../other"), "full path");
    refused(&disk.join("a:b"), "without");
    refused(&server.root, "already in");
    refused(&server.root.join("app-data/store"), "inside the app data");
    refused(&server.root.join("media"), "belongs to the system");
    refused(&server.place.state, "belongs to the system");
    for folder in ["/", "/etc", "/usr/share/apps", "/var/lib/docker"] {
        refused(Path::new(folder), "belongs to the system");
    }
    fs::create_dir_all(disk.join("app-data")).unwrap();
    let checked = mover.check(disk.to_str().unwrap()).unwrap();
    assert_eq!(checked["to"], json!(disk.join("app-data")));
    fs::write(disk.join("app-data/file"), "mine").unwrap();
    refused(&disk, "not empty");
    fs::remove_file(disk.join("app-data/file")).unwrap();
    let table = server.place.configuration.join("fstab");
    fs::write(&table, format!("# x\nUUID=1 {} ext4 defaults 0 2\n", disk.display())).unwrap();
    refused(&disk, "is not mounted right now");
    fs::remove_file(table).unwrap();

    let around = |options: &str| {
        let bind = format!("{}:/all{options}", server.root.display());
        let id = server
            .fake
            .add("files", &json!({ "Image": "x", "HostConfig": { "Binds": [bind] } }));
        server.fake.running.lock().unwrap().push(id.clone());
        id
    };
    let noted = || mover.check(disk.to_str().unwrap()).unwrap()["notes"].to_string();
    assert!(!noted().contains("The container files"));
    for options in ["", ":ro"] {
        let id = around(options);
        assert!(noted().contains("The container files sees the app data as well"));
        server.fake.details.lock().unwrap().remove(&id);
    }
    server.write(".env", &format!("RUNTIPI_APP_DATA_PATH='{}'\n", disk.display()));
    assert_eq!(mover.status().unwrap()["split"], json!(disk.join("app-data")));
    refused(&disk, "Use one folder for both first");
    server.write(".env", "");
    server.units.start(&["orbis-backup-x.service".into()]).unwrap();
    refused(&disk, "current backup");
    server.units.active.lock().unwrap().remove("orbis-backup-x.service");
    mover.check(disk.to_str().unwrap()).unwrap();
    assert_eq!(fs::read_dir(&disk).unwrap().count(), 1, "looking leaves nothing behind");
    assert!(!server.fake.took().iter().any(|call| !call.starts_with("GET")));
}

#[test]
fn a_move_can_be_stopped_and_only_that_one() {
    let server = Server::new("stopped");
    let (disk, before) = (drive(&server, "disk"), see(&server));
    let send = |unit: &str, _: &str| server.units.detach(unit, &[]);
    let mover = mover(&server);
    let status = mover.begin(disk.to_str().unwrap(), send).unwrap();
    let id = status["move"]["id"].text();
    assert_eq!(status["move"]["state"], "changing");
    let job = crate::launch::job(&server.place.state, &server.units, 600);
    assert!(job.is_none(), "it is no update");
    assert!(server.backups().make(&Server::order()).is_err(), "no backup meanwhile");
    assert!(mover.cancel("other").is_err());
    mover.cancel(id).unwrap();
    crate::install::watch(&server.place, &server.docker, &server.units, id).unwrap();
    let status = mover.status().unwrap();
    assert_eq!(status["move"]["state"], "undone");
    assert_eq!(status["move"]["reason"], "The move of the app data was stopped.");
    server.units.active.lock().unwrap().retain(|unit| !unit.contains(id));
    let mut now = see(&server);
    now.0
        .retain(|path, _| before.0.contains_key(path) || !path.starts_with(&server.place.units));
    same(&before, &now, "stopped");
}

#[test]
fn apps_run_again_when_the_system_disk_is_full() {
    let server = Server::new("full");
    let (new, state) = (drive(&server, "new"), server.place.state.clone());
    let before = see(&server);
    let (locked, core) = (state.clone(), server.fake.id(CORE).unwrap());
    *server.fake.hook.lock().unwrap() = Some(Box::new(move |call| {
        if call.starts_with(&format!("stop {core}")) {
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o500)).unwrap();
        }
    }));
    let error = relocate(&server, &new).unwrap_err().to_string();
    assert!(error.contains("Not everything is back yet"), "{error}");
    assert!(server.fake.runs("photos") && server.fake.runs(CORE));
    *server.fake.hook.lock().unwrap() = None;
    fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
    server.rescue().unwrap();
    crate::partial::clear(&state).unwrap();
    same(&before, &see(&server), "full");
}

#[test]
fn an_old_copy_overlapping_the_backup_history_stays() {
    for inside in [true, false] {
        let server = Server::new("old-history");
        let disk = drive(&server, "new");
        let backups = server.backups();
        let old = if inside {
            backups.move_history(disk.to_str(), true).unwrap();
            disk.join("orbis-history/app-data")
        } else {
            disk.join("app-data")
        };
        relocate(&server, old.parent().unwrap()).unwrap();
        relocate(&server, &server.root).unwrap();
        if !inside {
            backups.move_history(old.join("store").to_str(), true).unwrap();
        }
        let mover = mover(&server);
        let path = old.to_str().unwrap();
        let error = mover.remove(path, |_| Ok(())).unwrap_err();
        assert!(error.to_string().contains("backup history"), "{error}");
        assert!(mover.remove_now(path).is_err());
        assert!(old.join("store/photos/picture").exists());
        assert_eq!(backups.history()["place"]["state"], "ready");
        assert!(server.fake.runs("photos"));
    }
}

#[test]
fn an_old_copy_goes_only_when_nothing_uses_it_and_only_the_right_one() {
    let server = Server::new("leftover");
    let new = drive(&server, "new");
    relocate(&server, &new).unwrap();
    let mover = mover(&server);
    let old = PathBuf::from(mover.status().unwrap()["old"][0]["path"].text());
    assert!(old.starts_with(&server.root) && old != home(&server));
    let ask = |path: &Path| mover.remove(path.to_str().unwrap(), |unit| server.units.detach(unit, &[]));
    for wrong in [
        new.join("app-data"),
        home(&server),
        server.root.clone(),
        old.join("store"),
    ] {
        assert!(ask(&wrong).is_err() && mover.remove_now(wrong.to_str().unwrap()).is_err());
    }
    let bind = format!("{}:/data", old.join("store").display());
    let id = server
        .fake
        .add("reader", &json!({ "Image": "x", "HostConfig": { "Binds": [bind] } }));
    assert!(
        ask(&old)
            .unwrap_err()
            .to_string()
            .contains("The container reader still uses")
    );
    mover.remove_now(old.to_str().unwrap()).unwrap_err();
    assert!(mover.status().unwrap()["old"][0]["reason"].text().contains("reader"));
    server.fake.details.lock().unwrap().remove(&id);

    // Another folder by that name, as another disk would show it there.
    let away = server.folder.join("away");
    fs::rename(&old, &away).unwrap();
    fs::create_dir(&old).unwrap();
    fs::write(old.join("mine"), "x").unwrap();
    assert!(mover.remove_now(old.to_str().unwrap()).is_err() && old.join("mine").exists());
    assert_eq!(mover.status().unwrap()["old"], json!([]));
    fs::remove_dir_all(&old).unwrap();
    fs::rename(&away, &old).unwrap();

    let status = ask(&old).unwrap();
    assert_eq!(
        (&status["old"][0]["removing"], &status["old"][0]["reason"]),
        (&json!(true), &Value::Null)
    );
    let error = mover.check(server.root.to_str().unwrap()).unwrap_err().to_string();
    assert!(error.contains("old copy of the app data is removed"), "{error}");
    mover.remove_now(old.to_str().unwrap()).unwrap();
    assert!(!old.exists() && mover.status().unwrap()["old"] == json!([]));
    assert_eq!(picture(&server), "before");
}

#[test]
fn power_actions_do_not_wait_for_a_move() {
    let server = Server::new("way");
    let (disk, before) = (drive(&server, "disk"), see(&server));
    let make_way = |limit, cut| crate::launch::make_way(&server.place, &server.units, Duration::from_secs(limit), cut);
    make_way(20, true).unwrap();
    let send = |unit: &str, _: &str| server.units.detach(unit, &[]);
    mover(&server).begin(disk.to_str().unwrap(), send).unwrap();
    let root = Some(server.root.clone());
    let orbis = crate::power::Orbis::new(&server.docker, &server.units, root, &server.place.state, 1);
    let id = orbis.moving().unwrap();
    // Nobody does the work, as with a disk that does not answer. The power action goes on all the same.
    let began = std::time::Instant::now();
    let error = make_way(1, false).unwrap_err().to_string();
    assert!(error.contains("Suspend Orbis after that"), "{error}");
    assert!(
        server
            .units
            .active
            .lock()
            .unwrap()
            .iter()
            .any(|unit| unit.contains(&id))
    );
    let error = make_way(1, true).unwrap_err().to_string();
    assert!(error.contains("at the next start"), "{error}");
    assert!(began.elapsed() < Duration::from_secs(8));
    assert!(
        !server
            .units
            .active
            .lock()
            .unwrap()
            .iter()
            .any(|unit| unit.contains(&id))
    );
    assert!(orbis.moving().is_some());
    server.rescue().unwrap();
    let look = || {
        let mut now = see(&server);
        // Taking a change back also puts the recovery service there.
        now.0
            .retain(|path, _| before.0.contains_key(path) || !path.starts_with(&server.place.units));
        now
    };
    same(&before, &look(), "late");
    let send = |unit: &str, _: &str| server.units.detach(unit, &[]);
    mover(&server).begin(disk.to_str().unwrap(), send).unwrap();
    let id = orbis.moving().filter(|other| *other != id).unwrap();
    assert!(orbis.proxy_workers().unwrap().is_empty() && orbis.update_workers().unwrap().len() == 2);
    assert!(orbis.can_suspend().is_err());
    std::thread::scope(|scope| {
        scope.spawn(|| crate::install::watch(&server.place, &server.docker, &server.units, &id).unwrap());
        make_way(20, true).unwrap();
    });
    assert!(orbis.moving().is_none());
    server.units.active.lock().unwrap().retain(|unit| !unit.contains(&id));
    orbis.can_suspend().unwrap();
    orbis.suspend(|_| ()).unwrap();
    assert!(!server.fake.runs(CORE) && server.fake.runs("photos"));
    orbis.start(|_| ()).unwrap();
    let mut now = look();
    now.1.clone_from(&before.1);
    same(&before, &now, "way");
}

#[test]
fn backups_from_before_and_after_a_move_can_be_made_and_restored() {
    let server = Server::new("kept");
    let new = drive(&server, "new");
    let earlier = server.back_up();
    relocate(&server, &new).unwrap();
    let later = server.back_up();
    let store = crate::backup::Store::new(&server.root);
    let notes = |id: &str| store.read(id).unwrap().notes;
    assert_eq!(notes(&earlier.0), notes(&later.0));
    for (id, key) in [earlier, later] {
        fs::write(home(&server).join("store/photos/picture"), "after").unwrap();
        server.restore(&id, &key).unwrap();
        assert_eq!(picture(&server), "before");
        let file = new.join("app-data/store/photos/picture");
        assert_eq!(fs::read_to_string(file).unwrap(), "before");
        let disk = Disk::read(&server.place.state).unwrap().unwrap();
        assert!(disk.is_shown() && disk::is_closed(&below(&home(&server))));
        assert_eq!(mover(&server).status().unwrap()["missing"], Value::Null);
    }
}

#[test]
fn a_returning_disk_waits_for_changes_and_only_retries_unfinished_apps() {
    let server = Server::new("returned");
    let (new, away) = (drive(&server, "new"), server.folder.join("away"));
    relocate(&server, &new).unwrap();
    let state = &server.place.state;
    let mover = mover(&server);
    let disk = Disk::read(state).unwrap();
    let look = || mover.bring_back(disk.as_ref());
    mover.remember(&mut Default::default()).unwrap();
    fs::rename(&new, &away).unwrap();
    boot(&server, &AtomicUsize::new(0));
    assert!(!look().unwrap());
    fs::rename(&away, &new).unwrap();
    let turn = Turn::take(state, Duration::ZERO).unwrap().unwrap();
    let mut record = turn
        .begin(Change::new("moving", None, "1", json!({"kind":"move"})))
        .unwrap();
    assert!(!look().unwrap());
    assert!(disk::is_closed(&home(&server)));
    record.complete(&[]).unwrap();
    record.settle().unwrap();
    drop(record);
    server
        .units
        .active
        .lock()
        .unwrap()
        .insert("orbis-backup-test.service".into());
    assert!(!look().unwrap());
    assert!(disk::is_closed(&home(&server)));
    server.units.active.lock().unwrap().clear();
    let photos = server.fake.id("photos").unwrap();
    server
        .fake
        .refused
        .lock()
        .unwrap()
        .insert(photos.clone(), "busy".into());
    assert!(files::wait_for(PATIENCE, 10, || look().is_err()));
    assert!(disk.as_ref().unwrap().is_shown());
    assert!(!server.fake.runs("photos") && !server.fake.runs("notes"));
    server.fake.refused.lock().unwrap().clear();
    server.fake.took();
    returned(|| look().unwrap());
    assert!(server.fake.runs("photos") && !server.fake.runs("notes"));
    assert_eq!(server.fake.took(), [format!("start {photos}")]);
}

#[test]
fn an_app_stopped_after_the_move_stays_off_when_the_disk_returns() {
    let server = Server::new("off");
    let (new, away) = (drive(&server, "new"), server.folder.join("away"));
    relocate(&server, &new).unwrap();
    let mover = mover(&server);
    server.units.active.lock().unwrap().insert("docker.service".into());
    let photos = server.fake.id("photos").unwrap();
    server.docker.stop(&photos, 1).unwrap();
    mover.remember(&mut Default::default()).unwrap();
    fs::rename(&new, &away).unwrap();
    boot(&server, &AtomicUsize::new(0));
    let disk = Disk::read(&server.place.state).unwrap();
    assert!(!mover.bring_back(disk.as_ref()).unwrap());
    fs::rename(&away, &new).unwrap();
    server.fake.took();
    returned(|| mover.bring_back(disk.as_ref()).unwrap());
    assert!(!server.fake.runs(&photos));
    assert!(!server.fake.took().iter().any(|call| call.contains(&photos)));
}

#[test]
fn recovery_can_be_cut_before_or_after_each_container_operation() {
    let once = |fault| {
        let server = Server::new("return-cut");
        let (new, away) = (drive(&server, "new"), server.folder.join("away"));
        relocate(&server, &new).unwrap();
        let mover = mover(&server);
        let disk = Disk::read(&server.place.state).unwrap();
        let look = || mover.bring_back(disk.as_ref());
        fs::rename(&new, &away).unwrap();
        boot(&server, &AtomicUsize::new(0));
        assert!(!look().unwrap());
        fs::rename(&away, &new).unwrap();
        let finish = || files::wait_for(Duration::from_secs(2), 10, || look().unwrap());
        let (passed, result) = faulty(fault, finish);
        assert_eq!(result, fault.is_none().then_some(true), "{fault:?}");
        assert!(finish(), "{fault:?}");
        assert!(disk.as_ref().unwrap().is_shown());
        assert!(server.fake.runs(CORE) && server.fake.runs("photos") && !server.fake.runs("notes"));
        assert_eq!(picture(&server), "before");
        server.fake.took();
        returned(|| look().unwrap());
        assert!(server.fake.took().is_empty());
        passed
    };
    for at in 0..once(None) {
        once(Some((at, Fault::Cut)));
    }
}
