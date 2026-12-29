use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::Command;

use super::keeper::Pace;
use super::repository::{Kind, Repository, Snapshot, id};
use super::tree::{self, Before, Node, Restorer, Root, Saver};
use crate::fake::{Fault, Folder, faulty};
use crate::files;
use crate::package::hex;

const SECRET: &str = "a recovery key";

fn noise(size: usize, seed: u64) -> Vec<u8> {
    let mut state = seed * 2 + 88_172_645_463_325_252_u64;
    std::iter::repeat_with(|| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state as u8
    })
    .take(size)
    .collect()
}

fn attribute(path: &Path, name: &str, value: &[u8]) {
    let path = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
    let name = std::ffi::CString::new(name).unwrap();
    let done = unsafe { libc::lsetxattr(path.as_ptr(), name.as_ptr(), value.as_ptr().cast(), value.len(), 0) };
    assert_eq!(done, 0, "{}", io::Error::last_os_error());
}

/// A little of everything that apps keep.
fn app(at: &Path) {
    fs::create_dir_all(at.join("deep/er")).unwrap();
    fs::write(at.join("large"), noise(5 << 20, 1)).unwrap();
    fs::write(at.join("text"), "words ".repeat(300_000)).unwrap();
    fs::write(at.join("empty"), "").unwrap();
    fs::write(at.join("deep/er/quote \" \\ \n tab"), "x").unwrap();
    let odd: std::ffi::OsString = std::os::unix::ffi::OsStringExt::from_vec(b"not \xff text".to_vec());
    fs::write(at.join(&odd), "y").unwrap();
    symlink(&odd, at.join("link")).unwrap();
    symlink("/nowhere", at.join("deep/broken")).unwrap();
    fs::hard_link(at.join("large"), at.join("deep/the same")).unwrap();
    let hole = File::create(at.join("hole")).unwrap();
    hole.set_len(40 << 20).unwrap();
    std::os::unix::fs::FileExt::write_all_at(&hole, b"end", (40 << 20) - 3).unwrap();
    fs::set_permissions(at.join("text"), fs::Permissions::from_mode(0o6751)).unwrap();
    fs::set_permissions(at.join("deep"), fs::Permissions::from_mode(0o1770)).unwrap();
    attribute(&at.join("text"), "user.orbis", b"\0 value");
    let old = std::time::UNIX_EPOCH + std::time::Duration::new(1_000_000_000, 123_456_789);
    File::open(at.join("empty")).unwrap().set_modified(old).unwrap();
    std::os::unix::net::UnixListener::bind(at.join("socket")).unwrap();
}

/// Everything about every file, except for sockets.
fn seen(at: &Path) -> BTreeMap<PathBuf, String> {
    fn walk(top: &Path, at: &Path, seen: &mut BTreeMap<PathBuf, String>) {
        for item in files::items(at) {
            let (path, info) = (item.path(), item.path().symlink_metadata().unwrap());
            let kind = info.file_type();
            let contents = match () {
                () if kind.is_file() => hex(<sha2::Sha256 as sha2::Digest>::digest(fs::read(&path).unwrap())),
                () if kind.is_symlink() => format!("{:?}", fs::read_link(&path).unwrap()),
                () if kind.is_dir() => String::new(),
                () => continue,
            };
            let time = (info.mtime(), info.mtime_nsec());
            let text = format!("{:o} {} {time:?} {contents}", info.mode(), info.uid());
            seen.insert(path.strip_prefix(top).unwrap().to_owned(), text);
            if kind.is_dir() {
                walk(top, &path, seen);
            }
        }
    }
    let mut found = BTreeMap::new();
    walk(at, at, &mut found);
    found
}

fn save(repository: &mut Repository, from: &Path, before: Option<Before>) -> io::Result<Before> {
    Saver::new(repository, &|_| false, &mut |_| Ok(())).save(&[("data", Root::Path(from))], before, true)
}

fn keep(repository: &mut Repository, before: Before) -> io::Result<String> {
    repository.keep(&Snapshot {
        time: super::moment::write(before.since, 0),
        tree: hex(before.tree),
        paths: vec!["/data".to_owned()],
        hostname: "orbis".to_owned(),
        username: "orbis".to_owned(),
        tags: vec!["app:photos".to_owned()],
        ..Snapshot::default()
    })
}

fn data(repository: &Repository, tree: &super::Id) -> Node {
    tree::find(repository, tree, Path::new("data")).unwrap().unwrap()
}

fn restore(repository: &Repository, node: &Node, to: &Path) -> Vec<String> {
    let mut progress = |_| Ok(());
    let mut restorer = Restorer::new(repository, &mut progress);
    restorer.place(node, to).unwrap();
    restorer.problems
}

#[test]
fn everything_comes_back_as_it_was() {
    let root = Folder::new("history");
    let (from, to, at) = (root.join("app"), root.join("back"), root.join("history"));
    app(&from);
    let mut repository = Repository::create(&at, SECRET).unwrap();
    repository.claim().unwrap();
    let first = save(&mut repository, &from, None).unwrap();
    let name = keep(&mut repository, first).unwrap();
    let stored = repository.stored;
    assert!((5 << 20..8 << 20).contains(&stored), "{stored}");

    // The same again needs almost nothing.
    let again = save(&mut repository, &from, Some(first)).unwrap();
    assert_eq!(again.tree, first.tree);
    assert_eq!(repository.stored, stored);
    drop(repository);
    assert_eq!(files::items(at.join("locks")).count(), 0);

    let repository = Repository::open(&at, SECRET).unwrap();
    let (snapshots, damaged) = repository.snapshots().unwrap();
    assert!(damaged.is_empty());
    assert_eq!(snapshots[&name].tag("app:"), Some("photos"));
    assert_eq!(repository.check(0, 1).unwrap(), Vec::<String>::new());
    let node = data(&repository, &id(&snapshots[&name].tree).unwrap());
    assert!(restore(&repository, &node, &to).is_empty());
    assert_eq!(seen(&to), seen(&from));
    let info = |name: &str| fs::metadata(to.join(name)).unwrap();
    assert_eq!(info("large").ino(), info("deep/the same").ino());
    assert!(
        info("hole").blocks() * 512 < 4 << 20,
        "{} blocks",
        info("hole").blocks()
    );

    let file = tree::find(&repository, &first.tree, Path::new("data/deep/er/quote \" \\ \n tab"));
    let mut text = Vec::new();
    tree::read(&repository, &file.unwrap().unwrap(), &mut text).unwrap();
    assert_eq!(text, b"x");
    assert!(
        tree::find(&repository, &first.tree, Path::new("data/nothing"))
            .unwrap()
            .is_none()
    );
    assert_eq!(
        Repository::open(&at, "wrong").err().unwrap().to_string(),
        super::repository::WRONG
    );
}

#[test]
fn stable_files_skip_chunking_and_a_missing_pack_forces_a_read() {
    let root = Folder::new("reuse");
    let (from, at) = (root.join("app"), root.join("history"));
    fs::create_dir(&from).unwrap();
    fs::write(from.join("a"), "unchanged").unwrap();
    let mut repository = Repository::create(&at, SECRET).unwrap();
    let mut first = save(&mut repository, &from, None).unwrap();
    repository.flush().unwrap();
    first.since += 60;
    let repeat = |repository: &mut Repository| {
        let mut progress = Vec::new();
        let next = Saver::new(repository, &|_| false, &mut |bytes| {
            progress.push(bytes);
            Ok(())
        })
        .save(&[("data", Root::Path(&from))], Some(first), false)
        .unwrap();
        assert_eq!(next.tree, first.tree);
        progress
    };
    assert_eq!(repeat(&mut repository), [9]);
    drop(repository);
    for dir in files::items(at.join("data")) {
        for pack in files::items(dir.path()) {
            fs::remove_file(pack.path()).unwrap();
        }
    }
    let mut repository = Repository::work_on(&at, SECRET).unwrap();
    assert_eq!(repeat(&mut repository), [9, 9]);
}

#[test]
fn only_what_changed_is_read_again() {
    let root = Folder::new("history");
    let (from, at) = (root.join("app"), root.join("history"));
    fs::create_dir(&from).unwrap();
    for name in ["same", "changed", "gone"] {
        fs::write(from.join(name), name).unwrap();
    }
    let mut repository = Repository::create(&at, SECRET).unwrap();
    let mut first = save(&mut repository, &from, None).unwrap();
    // As if all of this had been a while ago.
    first.since += 60;
    fs::remove_file(from.join("gone")).unwrap();
    fs::write(from.join("new"), "new").unwrap();
    // A file that would be noticed only by reading it.
    let old = fs::metadata(from.join("same")).unwrap().modified().unwrap();
    let before = tree::list(&repository, &data(&repository, &first.tree).subtree().unwrap()).unwrap();
    fs::write(from.join("changed"), "CHANGED").unwrap();
    File::open(from.join("changed")).unwrap().set_modified(old).unwrap();
    let second = save(&mut repository, &from, Some(first)).unwrap();
    let after = tree::list(&repository, &data(&repository, &second.tree).subtree().unwrap()).unwrap();
    let names: Vec<_> = after.iter().map(|node| node.name().unwrap()).collect();
    assert_eq!(names, ["changed", "new", "same"]);
    assert_ne!(after[0], before[0]);
    assert_eq!(after[2], before[2]);
    let mut text = Vec::new();
    tree::read(&repository, &after[0], &mut text).unwrap();
    assert_eq!(text, b"CHANGED");
}

#[test]
fn an_unreadable_file_is_named_and_costs_nothing_else() {
    let root = Folder::new("history");
    let (from, at) = (root.join("app"), root.join("history"));
    fs::create_dir(&from).unwrap();
    fs::write(from.join("good"), "good").unwrap();
    fs::write(from.join("locked"), "locked").unwrap();
    fs::set_permissions(from.join("locked"), fs::Permissions::from_mode(0o0)).unwrap();
    if File::open(from.join("locked")).is_ok() {
        return;
    }
    let mut repository = Repository::create(&at, SECRET).unwrap();
    let (skip, mut progress) = (|_: &Path| false, |_| Ok(()));
    let mut saver = Saver::new(&mut repository, &skip, &mut progress);
    let saved = saver.save(&[("data", Root::Path(&from))], None, true).unwrap();
    assert_eq!(saver.unread, 1);
    assert!(
        saver.problems[0].contains("locked: Permission denied"),
        "{:?}",
        saver.problems
    );
    let nodes = tree::list(&repository, &data(&repository, &saved.tree).subtree().unwrap()).unwrap();
    assert_eq!(nodes.len(), 1);
}

#[test]
fn damage_is_found() {
    let root = Folder::new("history");
    let (from, at) = (root.join("app"), root.join("history"));
    fs::create_dir(&from).unwrap();
    fs::write(from.join("file"), noise(1 << 20, 3)).unwrap();
    let mut repository = Repository::create(&at, SECRET).unwrap();
    let saved = save(&mut repository, &from, None).unwrap();
    let name = keep(&mut repository, saved).unwrap();
    let packs: Vec<PathBuf> = files::items(at.join("data"))
        .flat_map(|item| files::items(item.path()).map(|item| item.path()).collect::<Vec<_>>())
        .collect();
    let large = packs
        .iter()
        .max_by_key(|path| fs::metadata(path).unwrap().len())
        .unwrap();
    let mut bytes = fs::read(large).unwrap();
    bytes[1000] ^= 1;
    fs::write(large, &bytes).unwrap();
    assert_eq!(
        repository.check(0, 1).unwrap(),
        [large.file_name().unwrap().to_str().unwrap()]
    );
    let file = tree::find(&repository, &saved.tree, Path::new("data/file"))
        .unwrap()
        .unwrap();
    assert!(tree::read(&repository, &file, &mut io::sink()).is_err());
    fs::remove_file(large).unwrap();
    assert_eq!(repository.check(usize::MAX, 7).unwrap().len(), 1);
    fs::write(at.join("snapshots").join(&name), "nonsense").unwrap();
    assert_eq!(repository.snapshots().unwrap().1, [name]);
}

#[test]
fn a_cut_at_any_moment_leaves_a_history_that_works() {
    let source = Folder::new("history");
    fs::write(source.join("one"), noise(700_000, 5)).unwrap();
    let mut cuts = 0;
    for at in 0.. {
        let root = Folder::new("history");
        let place = root.join("history");
        let run = || -> io::Result<()> {
            let mut repository = match Repository::exists(&place) {
                true => Repository::open(&place, SECRET)?,
                false => Repository::create(&place, SECRET)?,
            };
            repository.claim()?;
            let saved = save(&mut repository, &source, None)?;
            keep(&mut repository, saved)?;
            Ok(())
        };
        let fault = if at % 2 == 0 { Fault::Cut } else { Fault::Fail(1) };
        let finished = matches!(faulty(Some((at / 2, fault)), run).1, Some(Ok(())));
        if Repository::exists(&place) {
            let repository = Repository::open(&place, SECRET).unwrap();
            let (snapshots, damaged) = repository.snapshots().unwrap();
            assert!(damaged.is_empty());
            for snapshot in snapshots.values() {
                assert_eq!(repository.check(0, 1).unwrap().len(), 0);
                let node = data(&repository, &id(&snapshot.tree).unwrap());
                restore(&repository, &node, &root.join("back"));
                assert_eq!(seen(&root.join("back")), seen(&source));
            }
        }
        run().unwrap();
        let repository = Repository::open(&place, SECRET).unwrap();
        assert!(repository.check(0, 1).unwrap().is_empty());
        assert!(!repository.snapshots().unwrap().0.is_empty());
        if finished {
            break;
        }
        cuts += 1;
    }
    assert!(cuts > 30, "{cuts}");
}

/// Three states of an app, of which only the last is still wanted.
fn grown(root: &Path) -> (PathBuf, PathBuf) {
    let (from, at) = (root.join("app"), root.join("history"));
    fs::create_dir(&from).unwrap();
    fs::write(from.join("same"), noise(600_000, 1)).unwrap();
    let mut repository = Repository::create(&at, SECRET).unwrap();
    for state in 2..5 {
        fs::write(from.join("changing"), noise(900_000, state)).unwrap();
        let saved = save(&mut repository, &from, None).unwrap();
        keep(&mut repository, saved).unwrap();
    }
    let latest = fs::read(from.join("changing")).unwrap();
    for (name, snapshot) in repository.snapshots().unwrap().0 {
        let file = tree::find(&repository, &id(&snapshot.tree).unwrap(), Path::new("data/changing"));
        let mut text = Vec::new();
        tree::read(&repository, &file.unwrap().unwrap(), &mut text).unwrap();
        if text != latest {
            repository.forget([&name]).unwrap();
        }
    }
    (from, at)
}

/// Makes every pack as old as this, so that nothing has to wait.
fn age(at: &Path) {
    let then = std::time::SystemTime::now() - std::time::Duration::from_secs(48 * 3600);
    for item in files::items(at.join("data")) {
        for pack in files::items(item.path()) {
            File::open(pack.path()).unwrap().set_modified(then).unwrap();
        }
    }
}

fn whole(at: &Path, from: &Path, to: &Path) {
    let repository = Repository::open(at, SECRET).unwrap();
    assert!(repository.check(0, 1).unwrap().is_empty());
    let (snapshots, damaged) = repository.snapshots().unwrap();
    assert_eq!((snapshots.len(), damaged.len()), (1, 0));
    let tree = id(&snapshots.values().next().unwrap().tree).unwrap();
    restore(&repository, &data(&repository, &tree), to);
    assert_eq!(seen(to), seen(from));
    fs::remove_dir_all(to).unwrap();
}

#[test]
fn cleaning_up_frees_only_what_nobody_needs_and_only_later() {
    let root = Folder::new("history");
    let (from, at) = grown(&root);
    age(&at);
    let size = || crate::install::size(&at.join("data"));
    let before = size();
    let clean = || Repository::open(&at, SECRET).unwrap().clean().unwrap();
    assert_eq!(clean(), 0, "nothing is deleted at once");
    assert!(size() >= before);
    whole(&at, &from, &root.join("back"));
    assert_eq!(clean(), 0);
    age(&at);
    assert!(clean() > 1_500_000);
    assert!(size() < 1_700_000, "{}", size());
    whole(&at, &from, &root.join("back"));
    if let Some(program) = std::env::var_os("ORBIS_RESTIC") {
        let check = Command::new(program)
            .args(["--no-cache", "check", "--read-data", "-r"])
            .arg(&at)
            .env("RESTIC_PASSWORD", SECRET)
            .output()
            .unwrap();
        assert!(check.status.success(), "{}", String::from_utf8_lossy(&check.stderr));
    }

    // Whatever is unclear costs nothing.
    let index = files::items(at.join("index")).next().unwrap().path();
    fs::write(at.join("snapshots").join("0".repeat(64)), "nonsense").unwrap();
    let before = size();
    age(&at);
    assert!(Repository::open(&at, SECRET).unwrap().clean().is_err());
    fs::remove_file(at.join("snapshots").join("0".repeat(64))).unwrap();
    fs::rename(&index, root.join("aside")).unwrap();
    assert!(Repository::open(&at, SECRET).unwrap().clean().is_err());
    assert_eq!(size(), before);
}

#[test]
fn what_is_damaged_is_added_again() {
    let root = Folder::new("history");
    let (from, at) = (root.join("app"), root.join("history"));
    app(&from);
    let again = |known: Option<Before>| {
        let mut repository = Repository::work_on(&at, SECRET).unwrap();
        let saved = save(&mut repository, &from, known).unwrap();
        keep(&mut repository, saved).unwrap();
        saved
    };
    drop(Repository::create(&at, SECRET).unwrap());
    let known = again(None);
    let packs = || {
        let below = files::items(at.join("data")).flat_map(|item| files::items(item.path()));
        let mut packs = Vec::from_iter(below.map(|pack| (pack.metadata().unwrap().len(), pack.path())));
        packs.sort();
        packs
    };
    // The disk changes something in the middle of a pack.
    let (size, pack) = packs().pop().unwrap();
    let mut text = fs::read(&pack).unwrap();
    text[size as usize / 2] ^= 1;
    fs::write(&pack, text).unwrap();
    let mut repository = Repository::work_on(&at, SECRET).unwrap();
    let damaged = repository.check(0, 1).unwrap();
    assert_eq!(damaged.len(), 1);
    repository.set_aside(&damaged).unwrap();
    drop(repository);
    assert!(!pack.exists());
    let known = again(Some(known));
    let whole = |known: Before| {
        let repository = Repository::open(&at, SECRET).unwrap();
        restore(&repository, &data(&repository, &known.tree), &root.join("back"));
        assert_eq!(seen(&root.join("back")), seen(&from));
        fs::remove_dir_all(root.join("back")).unwrap();
    };
    whole(known);
    // Everything that was damaged is there again, so cleaning up works as before.
    let mut repository = Repository::work_on(&at, SECRET).unwrap();
    repository.clean().unwrap();
    assert!(repository.check(0, 1).unwrap().is_empty());
    drop(repository);

    // And one that is gone altogether.
    fs::remove_file(packs().pop().unwrap().1).unwrap();
    whole(again(Some(known)));
}

#[test]
fn cleaning_up_can_be_cut_anywhere() {
    let source = Folder::new("history");
    let (from, at) = grown(&source);
    age(&at);
    for number in 0.. {
        let root = Folder::new("history");
        let place = root.join("history");
        crate::change::copy(&at, &place).unwrap();
        let fault = if number % 2 == 0 { Fault::Cut } else { Fault::Fail(1) };
        let run = || Repository::open(&place, SECRET)?.clean();
        let finished = matches!(faulty(Some((number / 2, fault)), run).1, Some(Ok(_)));
        whole(&place, &from, &root.join("back"));
        age(&place);
        run().unwrap();
        whole(&place, &from, &root.join("back"));
        if finished {
            assert!(number > 20, "{number}");
            break;
        }
    }
}

/// The promise that nobody needs Orbis to get their files back. Runs where `ORBIS_RESTIC` names the program.
#[test]
fn restic_understands_the_history() {
    let Some(program) = std::env::var_os("ORBIS_RESTIC") else {
        return;
    };
    let root = Folder::new("history");
    let (from, at) = (root.join("app"), root.join("history"));
    app(&from);
    let mut repository = Repository::create(&at, SECRET).unwrap();
    let saved = save(&mut repository, &from, None).unwrap();
    keep(&mut repository, saved).unwrap();
    repository.add_key("another key").unwrap();
    drop(repository);
    let restic = |secret: &str, words: &[&str]| {
        let output = Command::new(&program)
            .args(["--no-cache", "-r"])
            .arg(&at)
            .args(words)
            .env("RESTIC_PASSWORD", secret)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&output.stdout).into_owned();
        assert!(
            output.status.success(),
            "{words:?}: {text}{}",
            String::from_utf8_lossy(&output.stderr)
        );
        text
    };
    restic(SECRET, &["check", "--read-data"]);
    restic(
        "another key",
        &[
            "restore",
            "latest",
            "--sparse",
            "--target",
            root.join("theirs").to_str().unwrap(),
        ],
    );
    assert_eq!(seen(&root.join("theirs/data")), seen(&from));

    // And the other way round, also after restic cleaned up.
    fs::write(from.join("added"), noise(3 << 20, 9)).unwrap();
    restic(SECRET, &["backup", "--tag", "theirs", from.to_str().unwrap()]);
    restic(
        SECRET,
        &["forget", "--tag", "app:photos", "--keep-last", "1", "--prune"],
    );
    let mut repository = Repository::open(&at, SECRET).unwrap();
    repository.claim().unwrap();
    assert!(repository.check(0, 1).unwrap().is_empty());
    let (snapshots, _) = repository.snapshots().unwrap();
    let theirs = snapshots.values().find(|snapshot| snapshot.tags == ["theirs"]).unwrap();
    let node = tree::find(&repository, &id(&theirs.tree).unwrap(), from.strip_prefix("/").unwrap());
    restore(&repository, &node.unwrap().unwrap(), &root.join("back"));
    assert_eq!(seen(&root.join("back")), seen(&from));
    assert!(repository.has(Kind::Tree, &id(&theirs.tree).unwrap()));
}

#[test]
fn a_damaged_pack_cannot_be_reused_just_because_the_source_is_unchanged() {
    let root = Folder::new("history-cached");
    let (from, at) = (root.join("app"), root.join("history"));
    fs::create_dir(&from).unwrap();
    fs::write(from.join("same"), noise(10_000, 7)).unwrap();
    let mut repo = Repository::create(&at, SECRET).unwrap();
    let mut first = save(&mut repo, &from, None).unwrap();
    keep(&mut repo, first).unwrap();
    drop(repo);
    let pack = files::items(at.join("data"))
        .flat_map(|item| files::items(item.path()))
        .max_by_key(|pack| pack.metadata().unwrap().len())
        .unwrap()
        .path();
    let mut bytes = fs::read(&pack).unwrap();
    bytes[0] ^= 1;
    fs::write(&pack, bytes).unwrap();
    File::open(&pack)
        .unwrap()
        .set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(1))
        .unwrap();
    first.since += 60;
    let mut repo = Repository::work_on(&at, SECRET).unwrap();
    let saved = save(&mut repo, &from, Some(first)).unwrap();
    keep(&mut repo, saved).unwrap();
    restore(&repo, &data(&repo, &saved.tree), &root.join("back"));
    assert_eq!(seen(&root.join("back")), seen(&from));
}

#[test]
fn a_file_lost_during_the_final_pass_makes_the_copy_incomplete() {
    let root = Folder::new("history-vanished");
    let from = root.join("app");
    fs::create_dir(&from).unwrap();
    fs::write(from.join("file"), "important").unwrap();
    let mut repo = Repository::create(&root.join("history"), SECRET).unwrap();
    let vanish = |path: &Path| {
        fs::remove_file(path).unwrap();
        false
    };
    let mut progress = |_| Ok(());
    let mut saver = Saver::new(&mut repo, &vanish, &mut progress);
    saver.save(&[("data", Root::Path(&from))], None, false).unwrap();
    assert_eq!(saver.unread, 1);
}

#[test]
fn the_number_follows_the_time_of_every_stage() {
    let whole = |pace: Pace| {
        (0..3)
            .map(|stage| [0.0, 0.5, 1.0].map(|part| pace.percent(stage, part)))
            .collect::<Vec<_>>()
    };
    for pace in [Pace::FIRST, Pace::USUAL, Pace([0, 0, 0]), Pace([1, 90_000, 1])] {
        let shown = whole(pace).concat();
        assert!(shown.is_sorted(), "{shown:?}");
        assert_eq!((shown[0], shown[8]), (1, 99));
        assert!(shown[2] > shown[0] && shown[8] > shown[6], "{shown:?}");
    }
    // Everything is read already, and stopping the apps is still ahead.
    assert!(Pace::USUAL.percent(0, 1.0) < 40);
    assert_eq!(Pace::USUAL.percent(2, 7.0), 99);
}

#[test]
fn a_run_expects_what_the_last_one_took() {
    let folder = Folder::new("history-pace");
    let root: &Path = &folder;
    fs::create_dir_all(root.join("backups")).unwrap();
    assert_eq!(Pace::of(root, false), Pace::USUAL);
    files::save(&root.join("backups/history-pace.json"), &Pace([10, 20, 70])).unwrap();
    assert_eq!(Pace::of(root, false), Pace([10, 20, 70]));
    assert_eq!(Pace::of(root, true), Pace::FIRST);
    fs::write(root.join("backups/history-pace.json"), "[1,").unwrap();
    assert_eq!(Pace::of(root, false), Pace::USUAL);
}
