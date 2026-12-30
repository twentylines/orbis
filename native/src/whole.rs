//! Whole updates and restores on a server that Docker and systemd are only played for. The power goes, or something
//! fails, at every single place. Afterwards everything is as it was, or everything is new.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

use crate::backup::{Backups, Order, Store, Worker};
use crate::change::{self, Change, State, Turn};
use crate::docker::Docker;
use crate::fake::{Fake, FakeUnits, Fault, Folder, cuts, faulty, release};
use crate::files;
use crate::fresh::Wanted;
use crate::history::browse::Spot;
use crate::install::{Installer, describe_change, rescue};
use crate::json::Json;
use crate::network::{Network, Order as NetworkOrder};
use crate::package::{Package, Trust, unpack};
use crate::place::Place;
use crate::power::{CORE, DATABASE, PROXY};
use crate::restore::{Restorer, Source};
use crate::seal::Key;
use crate::systemd::Units;

/// An installation with one app that runs, one that is stopped, and a container of somebody else.
pub struct Server {
    pub place: Place,
    pub root: PathBuf,
    pub fake: Fake,
    pub docker: Docker,
    pub units: FakeUnits,
    pub port: u16,
    pub folder: Folder,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.fake.close();
    }
}

/// Everything that counts: files, containers and services.
type Sight = (
    BTreeMap<PathBuf, String>,
    BTreeMap<String, (String, bool)>,
    BTreeSet<String>,
);

fn walk(path: &Path, seen: &mut BTreeMap<PathBuf, String>) {
    let Ok(info) = fs::symlink_metadata(path) else { return };
    let text = path.to_string_lossy();
    if text.contains("power.json") || text.ends_with("backups/history") {
        // The first only tells open browsers why the dashboard stops. The second has tests of its own.
        return;
    }
    let content = if info.is_symlink() {
        format!("{:?}", fs::read_link(path).unwrap())
    } else if info.is_dir() {
        files::items(path).for_each(|item| walk(&item.path(), seen));
        String::new()
    } else {
        String::from_utf8_lossy(&fs::read(path).unwrap()).into_owned()
    };
    seen.insert(path.to_owned(), format!("{:o} {content}", info.mode()));
}

impl Server {
    pub fn new(name: &str) -> Self {
        let folder = Folder::new(name);
        let (place, root) = (Place::under(&folder), folder.join("srv/orbis"));
        place.create().unwrap();
        for path in [
            &place.units,
            &place.configuration.join("orbis"),
            &place.configuration.join("sysusers.d"),
            &place.configuration.join("tmpfiles.d"),
        ] {
            fs::create_dir_all(path).unwrap();
        }
        fs::create_dir_all(place.command.parent().unwrap()).unwrap();
        fs::write(&place.command, "old command").unwrap();
        fs::write(place.units.join("orbis-host.service"), "old unit").unwrap();
        let fake = Fake::whole(&folder);
        for name in ["core", "database", "proxy"] {
            for version in 0..2 {
                let mut images = fake.images.lock().unwrap();
                images.insert(format!("{name}:{version}"), format!("sha256:{name}{version}"));
            }
        }
        let server = Self {
            port: fake.web(),
            docker: fake.docker(),
            units: FakeUnits::default(),
            place,
            root,
            fake,
            folder,
        };
        for (path, text) in [
            (".env", "TIPI_VERSION='v4.12.0'\nMINE=1\n"),
            ("VERSION", "v4.12.0\n"),
            ("data/postgres/PG_VERSION", "17\n"),
            ("state/settings.json", r#"{"port":1}"#),
            ("apps/store/photos/config.json", "{}"),
            ("apps/store/notes/config.json", "{}"),
            ("repos/one/config.json", "{}"),
            ("user-config/store/photos/app.env", "x"),
            ("traefik/traefik.yml", "x"),
            ("media/film", "x"),
            ("app-data/shared", "x"),
        ] {
            server.write(path, text);
        }
        server.fill("before");
        let own = |name: &str| {
            json!({
                "com.docker.compose.project": "runtipi",
                "com.docker.compose.service": name,
                "com.docker.compose.project.working_dir": server.root,
            })
        };
        let app = |name: &str| json!({ "runtipi.managed": "true", "runtipi.appurn": format!("{name}:store") });
        let data = |path: &str, inside: &str| format!("{}:{inside}", server.root.join(path).display());
        let ports = json!({ "80/tcp": [{ "HostIp": "127.0.0.1", "HostPort": server.port.to_string() }] });
        for (name, image, labels, binds, ports) in [
            (
                DATABASE,
                "database:0",
                own(DATABASE),
                vec![data("data/postgres", "/var/lib/postgresql/data")],
                Value::Null,
            ),
            (
                CORE,
                "core:0",
                own(CORE),
                vec![data("state", "/data/state"), data("app-data", "/app-data")],
                Value::Null,
            ),
            (PROXY, "proxy:0", own(PROXY), vec![], ports),
            (
                "photos",
                "photos:1",
                app("photos"),
                vec![data("app-data/store/photos", "/data"), "album:/album".into()],
                Value::Null,
            ),
            (
                "notes",
                "notes:1",
                app("notes"),
                vec![data("app-data/store/notes", "/data")],
                Value::Null,
            ),
            (
                "stranger",
                "stranger:1",
                json!({}),
                vec!["/srv/other:/data".into()],
                Value::Null,
            ),
        ] {
            let host = json!({ "Binds": binds, "PortBindings": ports });
            let id = server
                .fake
                .add(name, &json!({ "Image": image, "Labels": labels, "HostConfig": host }));
            if name != "notes" {
                server.fake.running.lock().unwrap().push(id);
            }
        }
        server
            .units
            .active
            .lock()
            .unwrap()
            .insert("orbis-host.service".to_owned());
        server.inventory(json!([["photos", "store", "running"], ["notes", "store", "stopped"]]));
        server
    }

    fn bind_cache(&self, path: &Path) {
        let photos = self.fake.id("photos").unwrap();
        self.fake.details.lock().unwrap().get_mut(&photos).unwrap()["Mounts"]
            .as_array_mut()
            .unwrap()
            .push(json!({"Type":"bind","RW":true,"Source":path}));
    }

    fn inventory(&self, rows: Value) {
        let path = self.root.join("data/postgres/.orbis-apps.json");
        *self.fake.hook.lock().unwrap() = Some(Box::new(move |call| {
            if call.starts_with("psql ") && call.contains("FROM public.app") {
                assert!(call.contains("-o /var/lib/postgresql/data/.orbis-apps.json"));
                fs::write(&path, rows.to_string()).unwrap();
            }
        }));
    }

    fn on_call(&self, action: impl Fn(&str) + Send + 'static) {
        let mut hook = self.fake.hook.lock().unwrap();
        let before = hook.take().unwrap();
        *hook = Some(Box::new(move |call| {
            before(call);
            action(call);
        }));
    }

    pub fn write(&self, path: &str, text: &str) {
        let path = self.root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    pub fn read(&self, path: &str) -> String {
        fs::read_to_string(self.root.join(path)).unwrap_or_default()
    }

    /// Data that says when it was written.
    fn fill(&self, when: &str) {
        for path in [
            "data/postgres/table",
            "state/marker",
            "app-data/store/photos/picture",
            "app-data/store/notes/note",
        ] {
            self.write(path, when);
        }
        let album = self.fake.volume("album");
        fs::write(Path::new(album["Mountpoint"].as_str().unwrap()).join("page"), when).unwrap();
    }

    fn album(&self) -> String {
        fs::read_to_string(self.folder.join("volumes/album/_data/page")).unwrap_or_default()
    }

    pub fn see(&self) -> Sight {
        let mut seen = BTreeMap::new();
        let Place {
            units,
            settings,
            command,
            configuration,
            ..
        } = &self.place;
        for path in [
            &self.root,
            units,
            settings,
            command,
            configuration,
            &self.place.current(),
            &self.folder.join("volumes"),
            &self.folder.join("mnt"),
        ] {
            walk(path, &mut seen);
        }
        let running = self.fake.running.lock().unwrap().clone();
        let details = self.fake.details.lock().unwrap();
        let containers = details
            .iter()
            .map(|(id, one)| (id.clone(), (one["Name"].to_string(), running.contains(id))));
        (seen, containers.collect(), self.units.active.lock().unwrap().clone())
    }

    pub fn package(&self) -> Package {
        let (data, keys) = release(&self.folder, "9.9.9", "new");
        unpack(&data[..], &self.place.releases(), &keys, Trust::Official).unwrap()
    }

    pub fn install(&self, package: &Package) -> io::Result<()> {
        self.install_to(package, Some(self.root.clone()))
    }

    pub fn install_to(&self, package: &Package, root: Option<PathBuf>) -> io::Result<()> {
        let turn = Turn::take(&self.place.state, Duration::from_secs(1))?.unwrap();
        let mut record = turn.begin(describe_change(&self.place, package, "a"))?;
        let installer = Installer {
            place: &self.place,
            docker: &self.docker,
            units: &self.units,
            package,
            patience: Duration::from_millis(300),
        };
        let wanted = Wanted {
            address: "127.0.0.1".into(),
            http: Some(self.port),
            https: Some(1),
        };
        installer.install(&mut record, root, &wanted)
    }

    pub fn backups(&self) -> Backups {
        let units = Box::new(self.units.clone());
        Backups::new(
            &self.root,
            self.place.state.clone(),
            self.fake.docker(),
            units,
            "/x".into(),
        )
    }

    pub fn worker(&self) -> Worker<'_> {
        Worker {
            root: self.root.clone(),
            state: self.place.state.clone(),
            docker: &self.docker,
        }
    }

    pub fn order() -> Order<'static> {
        Order {
            owner: 1,
            password: None,
            media: true,
            label: None,
        }
    }

    fn try_backup(&self) -> Result<(), String> {
        let backups = self.backups();
        let id = backups.make(&Server::order()).unwrap().id;
        let made = self.worker().run("make", &id).map_err(|error| error.to_string());
        self.units.active.lock().unwrap().remove(&crate::backup::unit(&id));
        let kept = Store::new(&self.root).read(&id).unwrap();
        assert_eq!(made.is_ok(), kept.state == crate::backup::State::Ready);
        made
    }

    /// A finished backup of what is here now, and its key.
    pub fn back_up(&self) -> (String, Key) {
        let backups = self.backups();
        let id = backups.make(&Self::order()).unwrap().id;
        let both = fs::read(self.place.state.join("keys").join(&id)).unwrap();
        self.worker().run("make", &id).unwrap();
        self.units.active.lock().unwrap().remove(&crate::backup::unit(&id));
        (id, crate::seal::Lock::split(&both).unwrap().1)
    }

    pub fn restore(&self, id: &str, key: &Key) -> io::Result<()> {
        let backup = Store::new(&self.root).read(id)?;
        self.put(id, None, &Source::File(&backup, key))
    }

    /// Puts something back, from a backup or from the history.
    fn put(&self, id: &str, app: Option<&str>, source: &Source) -> io::Result<()> {
        self.attempt("a", id, app, source)
    }

    fn attempt(&self, attempt: &str, id: &str, app: Option<&str>, source: &Source) -> io::Result<()> {
        let mut extra = json!({ "kind": "restore", "backup": id, "root": self.root, "history": matches!(source,Source::Moment(_) | Source::WithoutSafety(_)) });
        if let Some(app) = app {
            extra["app"] = app.into();
        }
        let turn = Turn::take(&self.place.state, Duration::from_secs(1))?.unwrap();
        drop(turn.begin(Change::new(attempt, None, "1.0.0", extra))?);
        self.restorer().run(source)
    }

    fn restore_item(&self, spot: &Spot) -> io::Result<()> {
        let extra = json!({"kind":"restore","backup":spot.moment,"root":self.root,"app":spot.app,"path":spot.path,"history":true});
        let turn = Turn::take(&self.place.state, Duration::from_secs(1))?.unwrap();
        drop(turn.begin(Change::new("a", None, "1.0.0", extra))?);
        self.restorer().run(&Source::Moment(&spot.moment))
    }

    fn restorer(&self) -> Restorer<'_> {
        Restorer {
            place: &self.place,
            docker: &self.docker,
            units: &self.units,
            root: self.root.clone(),
            patience: Duration::from_millis(300),
        }
    }

    pub fn rescue(&self) -> io::Result<Option<String>> {
        rescue(&self.place, &self.docker, &self.units, "The server went down.")
    }

    /// Whether this container is there under its name, runs, and came from this image.
    fn has(&self, name: &str, image: &str) -> bool {
        let id = self.fake.id(name).unwrap_or_default();
        let details = self.fake.details.lock().unwrap();
        self.fake.running.lock().unwrap().contains(&id)
            && details.get(&id).is_some_and(|one| one["Config"]["Image"] == image)
    }

    fn assert_no_leftovers(&self, sight: &Sight) {
        let left = |path: &&PathBuf| {
            let name = path.file_name().unwrap().to_string_lossy();
            name.starts_with(".orbis-") || name.contains("-before-")
        };
        assert_eq!(sight.0.keys().find(left), None);
        assert!(
            !sight
                .1
                .values()
                .any(|(name, _)| name.contains("before") || name.contains("old-"))
        );
        assert!(!self.place.state.join("changes").exists());
        assert!(self.has("stranger", "stranger:1"));
    }

    fn assert_updated(&self) {
        let sight = self.see();
        self.assert_no_leftovers(&sight);
        for (name, image) in [
            (DATABASE, "database:1"),
            (CORE, "core:1"),
            (PROXY, "proxy:1"),
            ("photos", "photos:1"),
        ] {
            assert!(self.has(name, image), "{name}");
        }
        assert_eq!(sight.1.len(), 6);
        // What was saved but never had an effect, like the port in settings.json, does not get one now.
        assert_eq!(
            self.read(".env"),
            format!(
                "TIPI_VERSION='v4.13.0'\nMINE=1\nNGINX_PORT='{}'\nNGINX_PORT_SSL='443'\nORBIS_LISTEN_IP='127.0.0.1'\n\
                 RUNTIPI_FORWARD_AUTH_URL='http://runtipi:3000/api/auth/traefik'\n",
                self.port
            )
        );
        assert_eq!(self.read("data/postgres/table"), "before");
        assert_eq!(self.read("app-data/store/photos/picture"), "before");
        assert!(
            fs::read_link(&self.place.command)
                .unwrap()
                .ends_with("current/bin/orbis")
        );
        assert!(self.place.current().join("bin/orbis").exists());
        assert!(self.units.runs("orbis-guard.socket"));
    }

    fn assert_restored(&self) {
        let sight = self.see();
        self.assert_no_leftovers(&sight);
        for (name, image) in [(DATABASE, "database:0"), (CORE, "core:0"), (PROXY, "proxy:0")] {
            assert!(self.has(name, image), "{name}");
        }
        assert_eq!(sight.1.len(), 4, "the old apps are gone");
        for path in [
            "state/marker",
            "app-data/store/photos/picture",
            "app-data/store/notes/note",
        ] {
            assert_eq!(self.read(path), "before", "{path}");
        }
        assert_eq!(self.album(), "before");
        assert!(!self.root.join("data/postgres/table").exists());
        assert_eq!(self.read("app-data/store/later/file"), "after");
        let apps: Value = serde_json::from_str(&self.read("state/restored-apps.json")).unwrap();
        assert_eq!(apps, json!({ "ready": true, "apps": ["photos:store"] }));
        assert!(self.root.join("state/accounts-replaced").exists());
        assert_eq!(
            self.read("state/settings.json"),
            r#"{"port":2}"#,
            "what describes this server stays"
        );
    }
}

fn same(before: &Sight, now: &Sight, told: &str) {
    let lost = Vec::from_iter(before.0.iter().filter(|(path, text)| now.0.get(*path) != Some(*text)));
    let added = Vec::from_iter(now.0.iter().filter(|(path, text)| before.0.get(*path) != Some(*text)));
    assert!(
        lost.is_empty() && added.is_empty(),
        "{told}\nlost {lost:?}\nadded {added:?}"
    );
    assert_eq!((&now.1, &now.2), (&before.1, &before.2), "{told}");
}

type Work<'a> = Box<dyn Fn() -> io::Result<()> + 'a>;

/// Runs the same thing with a fault at every place it passes, always on a new server.
fn everywhere(name: &str, run: impl Fn(&Server) -> Work<'_> + Sync, new: fn(&Server)) {
    let once = |fault: Option<(usize, Fault)>| {
        let server = Server::new(name);
        let work = run(&server);
        let before = server.see();
        let mut gate = crate::auth::Gate::new(&server.root, &server.place.state);
        let grant = gate.accounts().ok().map(|_| gate.open());
        let (passed, result) = faulty(fault, work);
        if let Some(token) = grant {
            let committed = change::read(&server.place.state)
                .unwrap()
                .or_else(|| change::result(&server.place.state, "a"))
                .is_some_and(|change| change.state == State::Complete);
            assert_eq!(gate.granted(&token), !committed, "{name} {fault:?}");
        }
        server
            .rescue()
            .unwrap_or_else(|error| panic!("{name} {fault:?}: {error}"));
        assert!(change::read(&server.place.state).unwrap().is_none(), "{name} {fault:?}");
        let how = change::result(&server.place.state, "a");
        let told = format!("{name} {fault:?} {result:?} {how:?}");
        if fault.is_none() {
            println!("{told}");
        }
        match how.as_ref().map(|how| how.state) {
            Some(State::Complete) => {
                println!("{name} {fault:?} is new");
                new(&server);
            }
            Some(State::Undone) => {
                let how = how.unwrap();
                assert!(how.notes.is_empty() && how.problems.is_empty() && !how.lost, "{told}");
                assert!(!matches!(result, Some(Ok(()))), "{told}");
                same(&before, &server.see(), &told);
            }
            None => {
                assert!(!matches!(result, Some(Ok(()))), "{told}");
                same(&before, &server.see(), &told);
            }
            _ => panic!("{told}"),
        }
        passed
    };
    let places = once(None);
    assert!(places > 40, "{places}");
    cuts(name, places, &[Fault::Cut, Fault::Fail(1)], |at, &fault| {
        once(Some((at, fault)));
    });
}

fn update(server: &Server) -> Work<'_> {
    let package = server.package();
    Box::new(move || server.install(&package))
}

fn copy_tree(from: &Path, to: &Path) {
    files::directory(to, fs::metadata(from).unwrap().mode() & 0o777).unwrap();
    for item in fs::read_dir(from).unwrap() {
        let item = item.unwrap();
        let target = to.join(item.file_name());
        if item.file_type().unwrap().is_dir() {
            copy_tree(&item.path(), &target);
        } else {
            fs::copy(item.path(), target).unwrap();
        }
    }
}

fn prepared<T: Clone + Sync>(
    make: fn(&Server) -> T,
    run: fn(&Server, T) -> Work<'_>,
) -> impl Fn(&Server) -> Work<'_> + Sync {
    let original = Server::new("original");
    let backup = make(&original);
    move |server| {
        copy_tree(&original.root.join("backups"), &server.root.join("backups"));
        copy_tree(&original.place.state, &server.place.state);
        run(server, backup.clone())
    }
}

fn history(server: &Server) -> String {
    let run = remember(server, |id| server.worker().run("history", id));
    assert_eq!((run.state, run.reason), (crate::backup::State::Ready, None));
    run.id
}

fn after_backup(server: &Server) {
    server.fill("after");
    server.write("app-data/store/later/file", "after");
    server.write("state/settings.json", r#"{"port":2}"#);
}

fn restore(server: &Server, (id, key): (String, Key)) -> Work<'_> {
    after_backup(server);
    Box::new(move || server.restore(&id, &key))
}

const MOVED: &str = "moved";

/// Another port, another domain and another proxy to trust, all at once.
fn network(server: &Server) -> Work<'_> {
    network_at(server, server.fake.web())
}

fn network_at(server: &Server, port: u16) -> Work<'_> {
    crate::place::link(&server.place.current(), &server.package().directory).unwrap();
    fs::create_dir_all(server.root.join("traefik/dynamic")).unwrap();
    server
        .units
        .active
        .lock()
        .unwrap()
        .insert("orbis-sentinel.service".to_owned());
    let network = Network {
        place: &server.place,
        docker: &server.docker,
        units: &server.units,
        root: server.root.clone(),
        patience: Duration::from_millis(300),
    };
    fs::write(server.folder.join(MOVED), port.to_string()).unwrap();
    let changes = json!({ "port": port, "domain": "orbis.family.net", "trustedProxyIps": "10.0.0.1" });
    let order = NetworkOrder {
        before: network.now().unwrap(),
        changes: serde_json::from_value(changes).unwrap(),
        proxy_file: Some("trusted".into()),
    };
    Box::new(move || {
        let turn = Turn::take(&server.place.state, Duration::from_secs(1))?.unwrap();
        let extra = json!({ "kind": "network", "order": order });
        drop(turn.begin(Change::new("a", None, "1.0.0", extra))?);
        network.run("a")
    })
}

#[test]
fn network_settings_change_or_stay_wherever_that_is_cut() {
    fn moved(server: &Server) {
        let sight = server.see();
        server.assert_no_leftovers(&sight);
        let port = fs::read_to_string(server.folder.join(MOVED)).unwrap();
        for (name, image) in [(DATABASE, "database:0"), (CORE, "core:0"), (PROXY, "proxy:0")] {
            assert!(server.has(name, image), "{name}");
        }
        assert_eq!(sight.1.len(), 6);
        let proxy = server.docker.inspect(PROXY).unwrap();
        let bound = json!([{ "HostIp": "127.0.0.1", "HostPort": port }]);
        assert_eq!(proxy["HostConfig"]["PortBindings"]["80/tcp"], bound);
        let settings = server.read(".env");
        for line in [
            format!("NGINX_PORT='{port}'"),
            "DOMAIN='orbis.family.net'".to_owned(),
            "RUNTIPI_TRUSTED_PROXY_IPS='10.0.0.1'".to_owned(),
            "MINE=1".to_owned(),
        ] {
            assert!(settings.contains(&line), "{settings}");
        }
        assert_eq!(server.read("traefik/traefik.yml"), "trusted");
        assert!(
            server
                .read(crate::entrance::ROUTES)
                .contains("Host(`orbis.family.net`)")
        );
        let unit = fs::read_to_string(server.place.units.join("orbis-sentinel.service")).unwrap();
        assert!(
            unit.contains(&format!("ORBIS_HTTP_ADDRESS=127.0.0.1:{port}\n")),
            "{unit}"
        );
        assert_eq!(server.read("state/settings.json"), r#"{"port":1}"#);
    }
    everywhere("network", network, moved);
}

#[test]
fn network_settings_that_do_not_work_go_back_wherever_that_is_cut() {
    fn broken(server: &Server) -> Work<'_> {
        // Nothing answers there.
        network_at(server, 1)
    }
    everywhere("unmoved", broken, |_| panic!("it cannot work"));
}

#[test]
fn an_update_works_or_never_happened_wherever_it_is_cut() {
    everywhere("update", update, Server::assert_updated);
}

#[test]
fn an_update_that_does_not_work_goes_back_wherever_that_is_cut() {
    fn broken(server: &Server) -> Work<'_> {
        server.fake.refuse("core:1", "it does not start");
        update(server)
    }
    everywhere("undo", broken, |_| panic!("it cannot work"));
}

#[test]
fn a_restore_works_or_never_happened_wherever_it_is_cut() {
    everywhere("restore", prepared(Server::back_up, restore), Server::assert_restored);
}

#[test]
fn a_restore_that_does_not_work_goes_back_wherever_that_is_cut() {
    fn broken(server: &Server, backup: (String, Key)) -> Work<'_> {
        let work = restore(server, backup);
        server.fake.refuse("pg_restore", "unexpected end of file");
        work
    }
    everywhere("unrestored", prepared(Server::back_up, broken), |_| {
        panic!("it cannot work")
    });
}

/// The same as `restore`, but from the history.
fn go_back(server: &Server, id: String) -> Work<'_> {
    after_backup(server);
    Box::new(move || server.put(&id, None, &Source::Moment(&id)))
}

#[test]
fn setup_restores_from_another_disk_or_stays_fresh_at_every_cut() {
    let old = Server::new("previous");
    let disk = old.folder.join("external");
    fs::create_dir(&disk).unwrap();
    old.write("state/desktop/1.json", r#"{"serverName":"Home"}"#);
    old.backups().move_history(disk.to_str(), true).unwrap();
    let id = history(&old);
    let key = old.backups().history_key().unwrap()["key"].text().to_owned();
    fn setup<'a>(server: &'a Server, disk: &Path, id: String, key: &str) -> Work<'a> {
        let copy = server.folder.join("external");
        copy_tree(disk, &copy);
        let folder = copy.to_str().unwrap();
        let found = crate::history::recovery::find(Some(folder)).unwrap();
        let (mut session, list) = crate::history::recovery::Session::new(1, found["folders"][0].text(), key).unwrap();
        assert_eq!(list["moments"][0]["serverName"], "Home");
        assert!(list["moments"][0]["bytes"].as_u64().unwrap() > 0);
        assert!(session.select(&id, true).is_err());
        server.inventory(json!([]));
        for app in ["photos", "notes"] {
            server.docker.force_remove(&server.fake.id(app).unwrap()).unwrap();
        }
        for folder in ["apps/store", "app-data/store", "user-config/store"] {
            fs::remove_dir_all(server.root.join(folder)).unwrap();
        }
        server.write("state/marker", "fresh");
        server.write("state/settings.json", r#"{"port":2}"#);
        let source = session.select(&id, false).unwrap();
        let review = server.restorer().inspect(&source.open(&id).unwrap(), None).unwrap();
        assert_eq!(review["apps"].each().count(), 2);
        session.checked = Some(id.clone());
        let source = session.select(&id, true).unwrap();
        assert!(session.select(&id, true).is_err());
        Box::new(move || server.put(&id, None, &Source::External(&id, &source)))
    }
    everywhere(
        "setup",
        |server| setup(server, &disk, id.clone(), &key),
        |server| {
            assert_eq!(server.read("state/marker"), "before");
            assert_eq!(server.read("app-data/store/photos/picture"), "before");
            assert_eq!(server.album(), "before");
            assert!(server.root.join("state/accounts-replaced").exists());
            assert!(!server.place.state.join("history.key").exists());
            assert!(!server.root.join("backups/history-place.json").exists());
            let apps: Value = serde_json::from_str(&server.read("state/restored-apps.json")).unwrap();
            assert_eq!(apps, json!({"ready":true,"apps":["photos:store"]}));
        },
    );
}

#[test]
fn going_back_in_the_history_works_or_never_happened_wherever_it_is_cut() {
    everywhere("back", prepared(history, go_back), Server::assert_restored);
}

#[test]
fn going_back_that_does_not_work_goes_back_itself_wherever_that_is_cut() {
    fn broken(server: &Server, id: String) -> Work<'_> {
        let work = go_back(server, id);
        server.fake.refuse("pg_restore", "unexpected end of file");
        work
    }
    everywhere("unback", prepared(history, broken), |_| panic!("it cannot work"));
}

#[test]
fn going_back_keeps_data_on_other_disks_where_it_is() {
    let server = Server::new("back-spread");
    spread(&server);
    let work = go_back(&server, history(&server));
    for path in SPREAD {
        server.write(path, "after");
    }
    server.write("app-data/store/notes/disk/later", "after");
    server.write("app-data/store/empty/disk/theirs", "after");
    crate::fake::mount(&server.root.join("app-data/store/empty/disk"));
    work().unwrap();
    assert_spread(&server);
}

/// What one app stored, while everything else stays as it is now.
fn spot(moment: &str, app: Option<&str>, path: &str) -> Spot {
    Spot {
        moment: moment.to_owned(),
        app: app.map(str::to_owned),
        path: path.to_owned(),
    }
}

fn put_back(server: &Server, id: String) -> Work<'_> {
    server.fill("after");
    server.write("app-data/store/photos/later", "after");
    Box::new(move || server.put(&id, Some("photos:store"), &Source::Moment(&id)))
}

#[test]
fn one_file_returns_or_is_undone_at_every_cut() {
    fn restore(server: &Server, id: String) -> Work<'_> {
        server.fill("after");
        server.write("app-data/store/photos/later", "mine");
        Box::new(move || server.restore_item(&spot(&id, Some("photos:store"), "data/picture")))
    }
    everywhere("back-one", prepared(history, restore), |server| {
        server.assert_no_leftovers(&server.see());
        let notice = crate::restore::notice(&server.place.state);
        assert_eq!(notice["app"], "photos:store");
        assert_eq!(notice["path"], "data/picture");
        assert_eq!(server.read("app-data/store/photos/picture"), "before");
        assert_eq!(server.read("app-data/store/photos/later"), "mine");
        assert_eq!(server.album(), "after");
        let moments = crate::history::keeper::moments(&server.root, &server.place.state).unwrap();
        let safety = moments.each().find(|moment| moment["why"] == "before").unwrap();
        assert_eq!(notice["safetyMoment"], safety["id"]);
        assert_eq!(
            crate::restore::status(&server.place.state)["safetyMoment"],
            safety["id"]
        );
        let restore = spot(safety["id"].text(), Some("photos:store"), "data/picture");
        let to = server.folder.join("kept");
        crate::history::browse::take(&server.root, &server.place.state, &restore, &to, &mut |_, _| Ok(())).unwrap();
        assert_eq!(fs::read_to_string(&to).unwrap(), "after");
    });
}

#[test]
fn item_review_and_exchange_reject_links_mounts_and_other_paths() {
    use std::os::unix::fs::symlink;
    let server = Server::new("back-path");
    server.write("app-data/store/photos/album/one", "old");
    server.write("app-data/store/photos/elsewhere/one", "old");
    let home = server.root.join("app-data/store/photos");
    symlink("/etc", home.join("unsafe")).unwrap();
    symlink("/etc", home.join("elsewhere/link")).unwrap();
    let run = remember(&server, |id| server.worker().run("history", id));
    let wanted = |path| spot(&run.id, Some("photos:store"), path);
    let look = |path| server.restorer().look_item(&wanted(path));
    server.write("app-data/store/photos/album/one", "now");
    server.write("app-data/store/photos/album/later", "mine");
    for wrong in [
        "data",
        "data/../picture",
        "data/./picture",
        "data/unsafe",
        "data/unsafe/shadow",
        "data/elsewhere",
        "data//picture",
        "/data/picture",
        "app/one",
        "volume.unknown/page",
    ] {
        assert!(look(wrong).is_err(), "{wrong}");
    }
    assert_eq!(look("data/album").unwrap()["bytes"], 3);
    let backups = server.backups();
    let seen = backups
        .reviewed(look("data/album").unwrap(), wanted("data/album"))
        .unwrap();
    for path in ["", "data/picture"] {
        assert_eq!(
            backups
                .go_back(wanted(path), seen["reviewId"].text(), false)
                .unwrap_err()
                .to_string(),
            "Check again what would be replaced."
        );
    }
    let outside = server.folder.join("outside");
    fs::rename(home.join("album"), &outside).unwrap();
    symlink(&outside, home.join("album")).unwrap();
    assert!(look("data/album").is_err());
    assert!(server.restore_item(&wanted("data/album/one")).is_err());
    assert_eq!(fs::read_to_string(outside.join("one")).unwrap(), "now");
    fs::remove_file(home.join("album")).unwrap();
    fs::rename(&outside, home.join("album")).unwrap();
    crate::fake::mount(&home.join("album/later"));
    assert!(look("data/album").is_err());
    assert!(server.fake.runs("photos"));
}

#[test]
fn a_folder_or_volume_file_can_be_restored_without_the_rest_of_the_app() {
    for path in ["data/album", "volume.album/page"] {
        let server = Server::new("back-folder");
        server.write("app-data/store/photos/album/one", "old");
        let run = remember(&server, |id| server.worker().run("history", id));
        let item = spot(&run.id, Some("photos:store"), path);
        server.fill("after");
        server.write("app-data/store/photos/album/one", "now");
        server.write("app-data/store/photos/album/later", "mine");
        assert_eq!(server.restorer().look_item(&item).unwrap()["path"], path);
        server.restore_item(&item).unwrap();
        assert!(server.fake.runs("photos"));
        assert_eq!(server.read("app-data/store/photos/picture"), "after");
        let folder = path == "data/album";
        assert_eq!(
            server.read("app-data/store/photos/album/one"),
            if folder { "old" } else { "now" }
        );
        assert_eq!(server.root.join("app-data/store/photos/album/later").exists(), !folder);
        assert_eq!(server.album(), if folder { "after" } else { "before" });
    }
}

#[test]
fn search_is_bounded_and_only_finds_browsable_files() {
    use crate::history::browse;
    let server = Server::new("find-in-moment");
    for path in [
        "app-data/store/photos/one/FindMe",
        "app-data/store/notes/FINDME",
        "media/findme",
        "state/findme",
        "user-config/store/photos/findme",
    ] {
        server.write(path, "test");
    }
    let run = remember(&server, |id| server.worker().run("history", id));
    let find = |limit| {
        browse::search(
            &server.root,
            &server.place.state,
            &json!({"moment":run.id,"name":"FindMe","limit":limit}),
        )
    };
    let found = find(20).unwrap();
    assert_eq!(found["items"].each().count(), 3, "{found}");
    assert!(found["items"].each().any(|item| item["path"] == "data/one/FindMe"));
    assert_eq!(find(1).unwrap()["more"], true);
    assert!(find(101).is_err());
    for app in ["photos:store", "notes:store"] {
        let only = browse::search(
            &server.root,
            &server.place.state,
            &json!({"moment":run.id,"name":"FindMe","limit":1,"app":app}),
        )
        .unwrap();
        assert_eq!(only["items"][0]["app"], app);
        assert_eq!(only["more"], false);
    }
    let moment = crate::history::keeper::Moment::open(&server.root, &server.place.state, &run.id).unwrap();
    assert!(
        browse::matches(&moment, None, "find", 10, std::time::Instant::now())
            .unwrap_err()
            .to_string()
            .contains("too long")
    );
}

#[test]
fn restoring_one_app_protects_disks_inside_its_data_and_volumes() {
    for folder in ["srv/orbis/app-data/store/photos", "volumes/album/_data"] {
        let server = Server::new("back-disk");
        let disk = server.folder.join(folder).join("disk");
        fs::create_dir(&disk).unwrap();
        let restore = put_back(&server, history(&server));
        crate::fake::mount(&disk);
        fs::write(disk.join("only"), "mine").unwrap();
        let error = restore().unwrap_err().to_string();
        assert!(error.contains(disk.to_str().unwrap()), "{error}");
        assert_eq!(fs::read_to_string(disk.join("only")).unwrap(), "mine");
        assert_eq!(server.read("app-data/store/photos/picture"), "after");
        assert_eq!(server.album(), "after");
        assert!(server.fake.runs("photos"));
    }
}

#[test]
fn one_app_goes_back_alone_or_not_at_all_wherever_that_is_cut() {
    everywhere("back-app", prepared(history, put_back), |server| {
        server.assert_no_leftovers(&server.see());
        assert_eq!(server.read("app-data/store/photos/picture"), "before");
        assert!(!server.root.join("app-data/store/photos/later").exists());
        assert_eq!(server.album(), "before");
        for path in ["state/marker", "app-data/store/notes/note"] {
            assert_eq!(server.read(path), "after", "{path}");
        }
        assert!(!server.root.join("state/restored-apps.json").exists());
        assert!(!server.root.join(crate::pause::HOLD).exists());
        let waiting = fs::read_to_string(server.place.state.join("waiting-apps.json"));
        let running = server.fake.running.lock().unwrap().clone();
        // One that did not start waits for Host.
        let photos = server.fake.id("photos").unwrap();
        assert!(
            server.fake.runs("photos") || waiting.as_ref().is_ok_and(|waiting| waiting.contains(&photos)),
            "{running:?} {waiting:?}"
        );
        // What was replaced can be brought back as well.
        let moments = crate::history::keeper::moments(&server.root, &server.place.state).unwrap();
        let kept = moments.each().find(|moment| moment["why"] == "before").unwrap();
        let moment =
            crate::history::keeper::Moment::open(&server.root, &server.place.state, kept["id"].text()).unwrap();
        let to = server.folder.join("look");
        fs::create_dir_all(&to).unwrap();
        moment.unpack_app("photos:store", &to, &mut |_| Ok(())).unwrap();
        assert_eq!(fs::read_to_string(to.join("data/picture")).unwrap(), "after");
        fs::remove_dir_all(&to).unwrap();
    });
}

#[test]
fn what_a_moment_does_not_hold_is_never_replaced() {
    let server = Server::new("back-refused");
    let photos = server.fake.id("photos").unwrap();
    server
        .fake
        .refused
        .lock()
        .unwrap()
        .insert(format!("stop {photos}"), String::new());
    let run = remember(&server, |id| server.worker().run("history", id));
    server.fake.refused.lock().unwrap().clear();
    server.fill("after");
    let before = server.see();
    let refused = |app: Option<&str>, reason: &str| {
        let error = server
            .put(&run.id, app, &Source::Moment(&run.id))
            .unwrap_err()
            .to_string();
        assert!(error.contains(reason), "{error}");
        same(&before, &server.see(), reason);
        let error = server.restorer().look(&run.id, app).unwrap_err().to_string();
        assert!(error.contains(reason), "{error}");
    };
    refused(None, "does not hold the whole server");
    refused(Some("photos:store"), "incomplete");
    assert!(
        server
            .backups()
            .go_back(spot(&run.id, Some("photos:store"), ""), "", false)
            .is_err()
    );
    assert!(
        server
            .backups()
            .go_back(spot("somewhere", None, ""), "", false)
            .is_err()
    );
}

#[test]
fn what_going_back_would_replace_is_told_before() {
    let server = Server::new("back-look");
    let run = remember(&server, |id| server.worker().run("history", id));
    server.fill("after");
    server.write("app-data/store/later/file", "after");
    fs::remove_dir_all(server.root.join("app-data/store/notes")).unwrap();
    let before = server.see();
    let look = |app: Option<&str>| server.restorer().look(&run.id, app).unwrap();
    let whole = look(None);
    let app = |found: &Value, urn: &str| found["apps"].each().find(|app| app["app"] == urn).cloned();
    assert_eq!(whole["gone"], json!(["later:store"]), "{whole}");
    let photos = app(&whole, "photos:store").unwrap();
    assert_eq!((&photos["replaces"], &photos["complete"]), (&json!(true), &json!(true)));
    assert!(app(&whole, "notes:store").is_some());
    assert!(whole["bytes"].as_u64() > photos["bytes"].as_u64());

    let alone = look(Some("photos:store"));
    assert_eq!(alone["apps"], json!([photos]));
    assert_eq!((&alone["gone"], &alone["orbis"]), (&json!([]), &whole["orbis"]));
    let own = crate::history::keeper::Moment::open(&server.root, &server.place.state, &run.id).unwrap();
    let tree = own.tree(Some("photos:store")).unwrap();
    let size = crate::history::tree::size(&own.repository, tree).unwrap();
    assert!(
        size.abs_diff(photos["bytes"].as_u64().unwrap()) < 4096,
        "{size} {photos}"
    );
    same(&before, &server.see(), "looking changes nothing");

    // Nobody goes back without having seen this.
    let backups = server.backups();
    let back = |app, id: &str| {
        backups
            .go_back(spot(&run.id, app, ""), id, false)
            .map_err(|error| error.to_string())
    };
    assert_eq!(back(None, "").unwrap_err(), "Check again what would be replaced.");
    let seen = backups
        .reviewed(alone, spot(&run.id, Some("photos:store"), ""))
        .unwrap();
    assert!(seen["until"].as_u64().unwrap() > crate::backup::now());
    assert_eq!(
        back(None, seen["reviewId"].text()).unwrap_err(),
        "Check again what would be replaced."
    );
    let target = || spot(&run.id, Some("photos:store"), "");
    let risky = backups.reviewed(json!({"withoutSafety":true}), target()).unwrap();
    assert_ne!(risky["reviewId"], seen["reviewId"]);
    assert!(
        back(Some("photos:store"), risky["reviewId"].text())
            .unwrap_err()
            .contains("without a safety moment")
    );
    assert_eq!(crate::restore::status(&server.place.state), Value::Null);
    // Only root can really begin.
    let begun = back(Some("photos:store"), seen["reviewId"].text()).err();
    assert_ne!(begun.as_deref(), Some("Check again what would be replaced."));
    assert!(!begun.unwrap_or_default().contains("without a safety moment"));
}

#[test]
fn a_moment_remembers_what_it_lacks() {
    let server = Server::new("back-notes");
    let elsewhere = server.folder.join("films");
    fs::create_dir_all(&elsewhere).unwrap();
    let link = server.root.join("app-data/store/photos/films");
    std::os::unix::fs::symlink(&elsewhere, &link).unwrap();
    let run = remember(&server, |id| server.worker().run("history", id));
    let notes = |app: Option<&str>| server.restorer().look(&run.id, app).unwrap()["notes"].clone();
    let lacks = json!([format!("Not included: {}, which a link leads to.", elsewhere.display())]);
    assert_eq!(notes(Some("photos:store")), lacks);
    assert_eq!(notes(None), lacks);
    assert_eq!(notes(Some("notes:store")), json!([]));
}

#[test]
fn a_volume_that_others_use_is_not_replaced_for_one_app() {
    let server = Server::new("back-shared");
    let run = remember(&server, |id| server.worker().run("history", id));
    server.fill("after");
    let back = || {
        server
            .put(&run.id, Some("photos:store"), &Source::Moment(&run.id))
            .map_err(|error| error.to_string())
    };
    let photos = server.docker.inspect(&server.fake.id("photos").unwrap()).unwrap();
    let volume = photos["Mounts"].each().find(|mount| mount["Type"] == "volume").unwrap()["Name"].text();
    let other = server.fake.add(
        "stranger",
        &json!({ "HostConfig": { "Binds": [format!("{volume}:/there")] } }),
    );
    let before = server.album();
    assert!(back().unwrap_err().contains("is also used by"));
    assert_eq!(server.album(), before);
    server.docker.remove(&other).unwrap();
    back().unwrap();
    assert_eq!(server.album(), "before");
}

/// Whether nothing at all was asked of Docker that changes something.
fn untouched(server: &Server) {
    assert_eq!(server.fake.took(), Vec::<String>::new());
}

#[test]
fn a_database_that_was_started_meanwhile_is_stopped_before_it_is_copied() {
    let server = Server::new("meanwhile");
    let package = server.package();
    let database = server.fake.id(DATABASE).unwrap();
    server.fake.running.lock().unwrap().retain(|id| *id != database);
    server.fake.refuse("core:1", "it does not start");
    let held = crate::hold::wait(&server.place.state, || ()).unwrap();
    std::thread::scope(|scope| {
        let installing = scope.spawn(|| server.install(&package));
        let looked = || {
            change::read(&server.place.state)
                .unwrap()
                .is_some_and(|change| change.step == "download")
        };
        assert!(files::wait_for(Duration::from_secs(5), 5, looked));
        std::thread::sleep(Duration::from_millis(300));
        assert!(change::read(&server.place.state).unwrap().unwrap().undo.is_empty());
        // Somebody who had the lock first starts Orbis.
        server.docker.start(DATABASE).unwrap();
        server.fake.took();
        drop(held);
        installing.join().unwrap().unwrap_err();
    });
    let calls = server.fake.took();
    assert!(calls.contains(&format!("stop {database}")), "{calls:?}");
    assert!(server.has(DATABASE, "database:0"), "it ran, so it runs again");
}

#[test]
fn a_new_proxy_keeps_less_unless_the_owner_chose_and_a_running_one_stays() {
    let clears_at = |server: &Server| {
        let id = server.fake.id(PROXY).unwrap();
        let details = server.fake.details.lock().unwrap();
        let settings = details[&id]["Config"]["Env"].texts();
        let found: Vec<String> = settings
            .filter(|one| one.starts_with("GOGC="))
            .map(str::to_owned)
            .collect();
        (id.clone(), found)
    };
    let server = Server::new("proxy");
    server.install(&server.package()).unwrap();
    let (first, found) = clears_at(&server);
    assert_eq!(found, ["GOGC=25"]);
    server.install(&server.package()).unwrap();
    assert_eq!(
        clears_at(&server),
        (first.clone(), found),
        "a second update leaves it alone"
    );
    server.fake.details.lock().unwrap().get_mut(&first).unwrap()["Config"]["Env"] = json!([]);
    server.install(&server.package()).unwrap();
    assert_eq!(clears_at(&server), (first, vec![]), "it is not replaced for this alone");

    let server = Server::new("proxy-own");
    let id = server.fake.id(PROXY).unwrap();
    server.fake.details.lock().unwrap().get_mut(&id).unwrap()["Config"]["Env"] = json!(["GOGC=100"]);
    server.install(&server.package()).unwrap();
    assert_eq!(clears_at(&server).1, ["GOGC=100"]);
}

#[test]
fn a_container_that_was_replaced_meanwhile_is_not_copied_over() {
    let server = Server::new("replaced");
    let package = server.package();
    let held = crate::hold::wait(&server.place.state, || ()).unwrap();
    std::thread::scope(|scope| {
        let installing = scope.spawn(|| server.install(&package));
        std::thread::sleep(Duration::from_millis(500));
        let id = server.fake.id(DATABASE).unwrap();
        let old = server.fake.details.lock().unwrap().remove(&id).unwrap();
        server.fake.add(DATABASE, &old["Config"]);
        drop(held);
        let error = installing.join().unwrap().unwrap_err().to_string();
        assert!(error.contains("was replaced during the update"), "{error}");
    });
    assert!(server.has(CORE, "core:0"));
}

#[test]
fn the_name_of_somebody_else_stops_an_update_before_anything_changes() {
    for name in [DATABASE, CORE, PROXY] {
        let server = Server::new("collision");
        let package = server.package();
        let id = server.fake.id(name).unwrap();
        server.fake.details.lock().unwrap().remove(&id);
        let stranger = server.fake.add(name, &json!({ "Image": "mine:1" }));
        server.fake.running.lock().unwrap().push(stranger.clone());
        let before = server.see();
        let error = server.install(&package).unwrap_err().to_string();
        assert!(error.contains(&format!("already called {name}")), "{error}");
        untouched(&server);
        same(&before, &server.see(), name);
        assert!(server.fake.runs(&stranger));
    }
}

#[test]
fn only_the_link_itself_is_removed() {
    use std::os::unix::fs::symlink;
    let server = Server::new("links");
    let wake = server.place.command.with_file_name("orbis-wake");
    symlink(&server.place.command, &wake).unwrap();
    let elsewhere = server.folder.join("srv/photos");
    fs::create_dir_all(&elsewhere).unwrap();
    fs::write(elsewhere.join("one"), "mine").unwrap();
    let old = server.place.state.with_file_name("orbis-pairing");
    symlink(&elsewhere, &old).unwrap();
    // Data of this installation that an old name leads to.
    let inside = server.place.state.with_file_name("orbis-ota");
    fs::rename(server.root.join("media"), &inside).unwrap();
    symlink(&inside, server.root.join("media")).unwrap();
    server.install(&server.package()).unwrap();
    assert!(
        server.place.command.metadata().unwrap().is_file(),
        "the program is there"
    );
    assert!(fs::symlink_metadata(&wake).is_err() && fs::symlink_metadata(&old).is_err());
    assert_eq!(fs::read_to_string(elsewhere.join("one")).unwrap(), "mine");
}

#[test]
fn a_version_without_sentinel_is_not_kept() {
    let server = Server::new("sentinel");
    let package = server.package();
    let before = server.see();
    let gone = server.fake.sentinel.clone();
    *server.fake.hook.lock().unwrap() = Some(Box::new(move |call| {
        if call.starts_with("rename") {
            gone.store(false, Ordering::SeqCst);
        }
    }));
    let error = server.install(&package).unwrap_err().to_string();
    assert!(error.contains("Sentinel does not answer"), "{error}");
    same(&before, &server.see(), "sentinel");

    // It is still away, which is no reason to stay on the old version.
    server.install(&package).unwrap();
    let told = change::result(&server.place.state, "a").unwrap().notes;
    assert!(
        told.len() == 1 && told[0].contains("Sentinel does not answer"),
        "{told:?}"
    );
    server.assert_updated();
}

#[test]
fn a_list_of_apps_that_cannot_be_read_is_kept() {
    let server = Server::new("unread");
    let notes = server.fake.id("notes").unwrap();
    let old = server.place.state.with_file_name("orbis-cli");
    let list = old.join("resume.json");
    fs::create_dir_all(&list).unwrap();
    let package = server.package();
    server.install(&package).unwrap();
    let told = change::result(&server.place.state, "a").unwrap().notes;
    assert!(told.len() == 1 && told[0].contains("started by hand"), "{told:?}");
    assert!(list.exists(), "the next installation tries again");
    fs::remove_dir(&list).unwrap();
    fs::write(&list, json!({ "apps": [notes] }).to_string()).unwrap();
    server.install(&package).unwrap();
    assert!(!old.exists() && server.fake.runs("notes"));

    let waiting = server.place.state.join(crate::power::WAITING_APPS);
    fs::create_dir(&waiting).unwrap();
    assert!(crate::power::add_waiting_apps(&server.place.state, &[notes]).is_err());
    assert!(waiting.is_dir());
}

#[test]
fn data_behind_a_link_is_changed_and_written_where_it_really_is() {
    let server = Server::new("behind");
    let disk = server.folder.join("mnt/apps");
    fs::create_dir_all(disk.parent().unwrap()).unwrap();
    fs::rename(server.root.join("app-data"), &disk).unwrap();
    std::os::unix::fs::symlink(&disk, server.root.join("app-data")).unwrap();
    let work = restore(&server, server.back_up());
    server.fake.refuse("pg_restore", "damaged");
    work().unwrap_err();
    assert_eq!(server.read("app-data/store/photos/picture"), "after");
    server.fake.refused.lock().unwrap().clear();
    work().unwrap();
    server.assert_restored();
    assert!(server.root.join("app-data").is_symlink() && disk.join("store/photos/picture").is_file());
    assert!(
        change::result(&server.place.state, "a")
            .unwrap()
            .written
            .contains(&disk)
    );
    let (steps, _) = faulty(None, || change::flush(&server.root.join("app-data")).unwrap());
    assert_eq!(steps, 2, "the disk of the link and the one it leads to");
}

/// Media, a store, an app and a volume of films, each on a disk of its own, some behind a link.
fn spread(server: &Server) {
    let mnt = server.folder.join("mnt");
    fs::create_dir_all(&mnt).unwrap();
    server.write("app-data/far/maps/tile", "before");
    server.write("app-data/far/near/tile", "before");
    for (path, name) in [
        ("media", "media"),
        ("app-data/store/photos", "photos"),
        ("app-data/far/near", "near"),
        ("app-data/far", "far"),
    ] {
        fs::rename(server.root.join(path), mnt.join(name)).unwrap();
        std::os::unix::fs::symlink(mnt.join(name), server.root.join(path)).unwrap();
    }
    server.write("app-data/store/notes/disk/page", "before");
    server.write("media/films/one", "before");
    crate::fake::mount(&server.root.join("app-data/store/notes/disk"));
    crate::fake::mount(&mnt.join("media/films"));
    crate::fake::mount(&mnt.join("far"));
}

fn before_spread(server: &Server) {
    spread(server);
    crate::fake::mount(&server.root.join("state"));
    server.write(
        "state/auth/recovery.json",
        r#"{"version":1,"operators":[{"id":2,"password":"backup"}]}"#,
    );
}

fn spread_backup(server: &Server) -> (String, Key) {
    before_spread(server);
    server.back_up()
}

fn restore_spread(server: &Server, backup: (String, Key)) -> Work<'_> {
    before_spread(server);
    let work = restore(server, backup);
    server.write(
        "state/auth/recovery.json",
        include_str!("../tests/fixtures/recovery.json"),
    );
    for path in SPREAD {
        server.write(path, "after");
    }
    server.write("app-data/store/notes/disk/later", "after");
    server.write("app-data/store/empty/disk/theirs", "after");
    crate::fake::mount(&server.root.join("app-data/store/empty/disk"));
    work
}

const SPREAD: [&str; 6] = [
    "media/film",
    "media/films/one",
    "app-data/store/photos/picture",
    "app-data/store/notes/disk/page",
    "app-data/far/maps/tile",
    "app-data/far/near/tile",
];

fn assert_spread(server: &Server) {
    server.assert_restored();
    for path in SPREAD {
        let expected = if path == "media/film" { "x" } else { "before" };
        assert_eq!(server.read(path), expected, "{path}");
    }
    let mnt = server.folder.join("mnt");
    for (path, name) in [
        ("media", "media"),
        ("app-data/store/photos", "photos"),
        ("app-data/far", "far"),
        ("app-data/far/near", "near"),
    ] {
        assert_eq!(fs::read_link(server.root.join(path)).unwrap(), mnt.join(name), "{path}");
    }
    assert!(!server.root.join("app-data/store/notes/disk/later").exists());
    assert_eq!(
        server.read("app-data/store/empty/disk/theirs"),
        "after",
        "not in the backup"
    );
}

#[test]
fn data_on_other_disks_is_restored_where_it_is_wherever_that_is_cut() {
    everywhere("spread", prepared(spread_backup, restore_spread), assert_spread);
}

#[test]
fn data_on_other_disks_goes_back_wherever_that_is_cut() {
    fn broken(server: &Server, backup: (String, Key)) -> Work<'_> {
        let work = restore_spread(server, backup);
        server.fake.refuse("pg_restore", "unexpected end of file");
        work
    }
    everywhere("unspread", prepared(spread_backup, broken), |_| {
        panic!("it cannot work")
    });
}

/// The same backup as an earlier version made it: a link instead of what it leads to.
fn with_link(server: &Server, id: &str, key: &Key, part: &str, target: &Path) -> Key {
    repack(server, id, key, part, Some(target))
}

/// The same backup, made while this was not there.
fn without(server: &Server, id: &str, key: &Key, part: &str) -> Key {
    repack(server, id, key, part, None)
}

fn repack(server: &Server, id: &str, key: &Key, part: &str, target: Option<&Path>) -> Key {
    let path = Store::new(&server.root).of(id).join(crate::backup::FILE);
    let mut contents = crate::backup::Contents::open(fs::File::open(&path).unwrap(), key).unwrap();
    let lock = crate::seal::Lock::new(false).unwrap();
    let key = lock.key(None).unwrap();
    let mut packer = crate::archive::Packer::new(crate::seal::Sealer::new(Vec::new(), lock, &key).unwrap());
    while let Some(mut entry) = contents.advance().unwrap() {
        if entry.path == Path::new(crate::backup::SUMMARY) {
            let text = serde_json::to_vec(contents.summary.as_ref().unwrap()).unwrap();
            entry.size = text.len() as u64;
            packer.add(&entry, &text[..]).unwrap();
        } else if let Some(target) = target.filter(|_| entry.path == Path::new(part)) {
            entry.kind = crate::archive::Kind::Link;
            entry.target = target.to_owned();
            packer.add(&entry, io::empty()).unwrap();
        } else if !entry.path.starts_with(part) {
            packer.add(&entry, &mut contents.unpacker).unwrap();
        }
    }
    fs::write(path, packer.finish().unwrap().finish().unwrap()).unwrap();
    key
}

#[test]
fn a_backup_that_only_knows_a_link_deletes_nothing_behind_it() {
    let server = Server::new("known");
    spread(&server);
    let (id, key) = server.back_up();
    let mnt = server.folder.join("mnt");
    server.write("media/film", "after");
    server.write("app-data/store/photos/picture", "after");
    server.write("state/settings.json", r#"{"port":2}"#);
    let key = with_link(&server, &id, &key, "data/media", &mnt.join("media"));
    let key = with_link(&server, &id, &key, "app-data/store/photos", &mnt.join("photos"));
    server.restore(&id, &key).unwrap();
    assert_eq!(server.read("media/film"), "after");
    assert_eq!(server.read("app-data/store/photos/picture"), "after");
    assert_eq!(server.read("app-data/store/notes/note"), "before");

    let live = server.see();
    let key = with_link(&server, &id, &key, "data/state", &server.root.join("state"));
    let error = server.restore(&id, &key).unwrap_err().to_string();
    assert!(error.contains("only holds a link"), "{error}");
    server.rescue().unwrap();
    assert_eq!(
        server.see().0.get(&server.root.join("state")),
        live.0.get(&server.root.join("state"))
    );
    assert_eq!(server.read("state/settings.json"), r#"{"port":2}"#);
}

#[test]
fn a_link_only_backup_cannot_replace_a_real_app_or_store() {
    for part in [
        "app-data/store/photos",
        "app-data/store",
        "app-data/store/photos/picture",
    ] {
        let server = Server::new("only-link");
        let (id, key) = server.back_up();
        let key = with_link(&server, &id, &key, part, &server.root.join(part));
        server.write("app-data/store/photos/picture", "only copy");
        let before = server.see();
        let error = server.restore(&id, &key).unwrap_err().to_string();
        assert!(error.contains("does not hold the data"), "{error}");
        server.rescue().unwrap();
        same(&before, &server.see(), part);
    }
}

#[test]
fn empty_mounts_cannot_replace_live_files_even_in_older_backups() {
    for (part, file) in [("app-data/store/notes/disk", "page"), ("data/media/films", "one")] {
        let server = Server::new("empty");
        spread(&server);
        let (id, key) = server.back_up();
        let key = without(&server, &id, &key, &format!("{part}/{file}"));
        server.fill("after");
        let before = server.see();
        let error = server.restore(&id, &key).unwrap_err().to_string();
        assert!(error.contains("does not hold the data"), "{error}");
        server.rescue().unwrap();
        same(&before, &server.see(), part);
        let page = server.root.join(part.strip_prefix("data/").unwrap_or(part)).join(file);
        fs::remove_file(page).unwrap();
        server.restore(&id, &key).unwrap();
    }
}

#[test]
fn an_empty_draft_cannot_erase_an_app_installed_later() {
    let server = Server::new("draft");
    fs::create_dir_all(server.root.join("app-data/_user/later")).unwrap();
    let (id, key) = server.back_up();
    server.write("app-data/_user/later/file", "only copy");
    server.restore(&id, &key).unwrap();
    assert_eq!(server.read("app-data/_user/later/file"), "only copy");
}

#[test]
fn an_empty_bind_and_volume_are_valid_restore_targets_but_a_missing_volume_is_not() {
    let server = Server::new("empty-volume");
    let cache = server.root.join("app-data/store/photos/cache");
    fs::create_dir(&cache).unwrap();
    server.bind_cache(&cache);
    let page = server.folder.join("volumes/album/_data/page");
    fs::remove_file(&page).unwrap();
    let (id, key) = server.back_up();
    server.fill("after");
    fs::write(cache.join("later"), "x").unwrap();
    server.restore(&id, &key).unwrap();
    assert!(cache.is_dir() && !cache.join("later").exists());
    assert!(page.parent().unwrap().is_dir() && !page.exists());
    fs::write(&page, "only copy").unwrap();
    let key = without(&server, &id, &key, "volumes/album");
    let before = server.see();
    let error = server.restore(&id, &key).unwrap_err().to_string();
    assert!(error.contains("does not hold the data of album"), "{error}");
    server.rescue().unwrap();
    same(&before, &server.see(), "missing volume");
}

#[test]
fn a_disk_filled_while_stopping_is_checked_before_replacement() {
    let server = Server::new("late-disk");
    let path = server.root.join("app-data/store/photos/library");
    fs::create_dir(&path).unwrap();
    crate::fake::mount(&path);
    let photos = server.fake.id("photos").unwrap();
    let (id, key) = server.back_up();
    server.fill("after");
    server.on_call(move |call| {
        if call == format!("stop {photos}") {
            fs::write(path.join("book"), "only copy").unwrap();
        }
    });
    let error = server.restore(&id, &key).unwrap_err().to_string();
    assert!(error.contains("photos/library"), "{error}");
    server.rescue().unwrap();
    assert_eq!(server.read("app-data/store/photos/library/book"), "only copy");
    assert_eq!(server.read("state/marker"), "after");
    assert!(server.fake.runs("photos") && server.fake.runs(CORE));
}

#[test]
fn a_backup_says_what_it_leaves_behind_a_link() {
    let server = Server::new("outside");
    let films = server.folder.join("mnt/films");
    fs::create_dir_all(&films).unwrap();
    std::os::unix::fs::symlink(&films, server.root.join("app-data/store/photos/films")).unwrap();
    std::os::unix::fs::symlink("picture", server.root.join("app-data/store/photos/inside")).unwrap();
    let remote = json!({ "device": ":/films", "type": "nfs" });
    server.fake.volume("album");
    server.fake.volumes.lock().unwrap().get_mut("album").unwrap()["Options"] = remote;
    let (id, _) = server.back_up();
    let notes = Store::new(&server.root).read(&id).unwrap().notes;
    let expected = [
        "Not included: the storage album of photos:store.".to_owned(),
        format!("Not included: {}, which a link leads to.", films.display()),
    ];
    assert_eq!(notes, expected);
}

/// The history of a server, read the way a restore would.
fn kept(server: &Server, app: Option<&str>) -> (Value, crate::history::Repository, crate::history::Id) {
    use crate::history::{Repository, keeper, repository};
    let moments = keeper::moments(&server.root, &server.place.state).unwrap();
    let last = Store::new(&server.root).last_run().unwrap().id;
    let moment = moments.each().find(|moment| moment["id"] == last.as_str()).unwrap();
    let part = moment["parts"].each().find(|part| part["app"].as_str() == app);
    let name = part.unwrap()["id"].text().to_owned();
    let secret = keeper::secret(&server.place.state).unwrap().unwrap();
    let repository = Repository::open(&keeper::place(&server.root).unwrap(), &secret).unwrap();
    let tree = repository::id(&repository.snapshots().unwrap().0[&name].tree).unwrap();
    (moments, repository, tree)
}

pub fn remember(server: &Server, work: impl FnOnce(&str) -> io::Result<()>) -> crate::backup::Backup {
    let id = server.backups().remember(1, "hand").unwrap().id;
    let _ = work(&id);
    server.units.active.lock().unwrap().remove(&crate::backup::unit(&id));
    Store::new(&server.root).read(&id).unwrap()
}

#[test]
fn the_history_keeps_every_app_and_only_grows_by_what_changed() {
    let server = Server::new("history");
    let run = |id: &str| server.worker().run("history", id);
    let running = || BTreeSet::from_iter(server.fake.running.lock().unwrap().clone());
    let before = running();
    let first = remember(&server, run);
    assert_eq!(
        (first.state, first.reason.as_deref()),
        (crate::backup::State::Ready, None)
    );
    let moments = server.backups().history()["moments"].clone();
    assert!(
        moments[0]["parts"]
            .each()
            .any(|part| part["app"] == "photos:store" && part["bytes"].as_u64().unwrap() > 0)
    );
    let text = |app: Option<&str>, path: &str| {
        let (_, repository, tree) = kept(&server, app);
        let node = crate::history::tree::find(&repository, &tree, Path::new(path)).unwrap()?;
        let mut text = Vec::new();
        crate::history::tree::read(&repository, &node, &mut text).unwrap();
        String::from_utf8(text).ok()
    };
    for (app, path, expected) in [
        (Some("photos:store"), "data/picture", Some("before")),
        (Some("photos:store"), "app/config.json", Some("{}")),
        (Some("photos:store"), "config/app.env", Some("x")),
        (Some("notes:store"), "data/note", Some("before")),
        (None, "database.dump", Some("dump")),
        (None, "state/marker", Some("before")),
        (None, "media/film", Some("x")),
        (None, "app-data/shared", Some("x")),
        (None, "app-data/store/photos/picture", None),
        (None, "state/app-hold.json", None),
    ] {
        assert_eq!(text(app, path).as_deref(), expected, "{app:?} {path}");
    }
    assert!(
        text(Some("photos:store"), crate::backup::SUMMARY)
            .unwrap()
            .contains("photos:store")
    );
    assert_eq!(running(), before);

    server.write("app-data/store/photos/picture", "after");
    let second = remember(&server, run);
    assert_eq!(text(Some("photos:store"), "data/picture").as_deref(), Some("after"));
    assert!(
        second.size > 0 && second.size < first.size,
        "{} {}",
        second.size,
        first.size
    );
    let (moments, repository, _) = kept(&server, None);
    assert_eq!(moments.each().count(), 2);
    assert!(
        moments
            .each()
            .all(|moment| moment["whole"] == true && moment["parts"].each().count() == 3)
    );
    let added = BTreeSet::from_iter(moments.each().map(|moment| moment["added"].as_u64()));
    assert_eq!(added, BTreeSet::from([Some(second.size), Some(first.size)]));
    assert!(repository.check(0, 1).unwrap().is_empty());
    let list = server.backups().list();
    assert_eq!(list["backups"].each().count(), 0, "a run is no backup file");
    assert_eq!(server.backups().history()["run"]["id"], second.id.as_str());
    assert!(
        Store::new(&server.root).read(&first.id).is_err(),
        "only the last run is remembered"
    );
}

#[test]
fn the_first_run_counts_the_data_of_an_app_once() {
    let server = Server::new("history-total");
    let photos = server.root.join("app-data/store/photos");
    std::fs::create_dir_all(&photos).unwrap();
    std::fs::write(photos.join("large.bin"), vec![7; 6 << 20]).unwrap();
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (root, totals) = (server.root.clone(), seen.clone());
    server.on_call(move |_| {
        let run = Store::new(&root).last_run();
        totals.lock().unwrap().extend(run.and_then(|run| run.total));
    });
    let done = remember(&server, |id| server.worker().run("history", id)).done;
    let most = seen.lock().unwrap().iter().copied().max().unwrap();
    assert!((6 << 20..9 << 20).contains(&most), "{most} for {done}");
}

#[test]
fn a_run_says_which_app_it_saves() {
    let server = Server::new("history-app");
    let seen = Arc::new(std::sync::Mutex::new(BTreeSet::new()));
    let (root, named) = (server.root.clone(), seen.clone());
    server.on_call(move |call| {
        if call.contains("stop") {
            named
                .lock()
                .unwrap()
                .extend(Store::new(&root).last_run().and_then(|run| run.app));
        }
    });
    let run = remember(&server, |id| server.worker().run("history", id));
    assert!(seen.lock().unwrap().contains("photos:store"), "{seen:?}");
    assert_eq!((run.app, run.total), (None, Some(run.done)));
}

#[test]
fn the_history_grows_on_time_and_forgets_what_nobody_wants() {
    use crate::history::{keeper, schedule::Schedule};
    let server = Server::new("history-time");
    let (backups, store) = (server.backups(), Store::new(&server.root));
    backups.on_time();
    assert!(store.last_run().is_none(), "nobody asked for it");
    let chosen = backups.schedule(&json!({ "every": "day", "hour": 3 })).unwrap();
    assert!(chosen["next"].as_u64().unwrap() > crate::backup::now());
    assert!(backups.schedule(&json!({ "every": "day", "hour": 24 })).is_err());
    assert!(backups.schedule(&json!({ "every": "hour" })).is_err());
    backups.on_time();
    assert!(store.last_run().is_none(), "it was chosen after that time");

    let missed = Schedule {
        since: 0,
        ..Schedule::read(&server.root)
    };
    missed.save(&server.root).unwrap();
    backups.on_time();
    let run = store.last_run().unwrap();
    assert_eq!(run.label.as_deref(), Some("schedule"));
    server.worker().run("history", &run.id).unwrap();
    backups.on_time();
    assert_eq!(store.last_run().unwrap().id, run.id, "once is enough");
    let run = store.last_run().unwrap();
    assert_eq!(
        (run.state, run.notes.len()),
        (crate::backup::State::Ready, 0),
        "{:?}",
        run.notes
    );

    // Its unit still cleans up. Nobody waits for that.
    assert!(server.units.busy(crate::backup::UNITS));
    let by_hand = backups.remember(1, "hand").unwrap();
    server.worker().run("history", &by_hand.id).unwrap();
    assert_eq!(backups.history()["moments"].each().count(), 2);
    let left = backups.forget(&run.id).unwrap();
    assert_eq!(left["problem"], Value::Null);
    assert_eq!(
        Vec::from_iter(left["moments"].each().map(|one| one["id"].text())),
        [&by_hand.id]
    );
    assert!(keeper::tidy(&server.root, &server.place.state).unwrap().is_empty());
    let key = backups.history_key().unwrap()["key"].text().to_owned();
    assert_eq!(key.len(), 34);

    // Somebody who wrote it down can tell its end.
    assert_eq!(backups.history()["keySaved"], false);
    assert!(backups.history_key_saved("").is_err() && backups.history_key_saved(&key).is_err());
    let end = key[30..].to_lowercase();
    assert_eq!(
        backups.history_key_saved(&format!(" {end} ")).unwrap()["keySaved"],
        true
    );

    // Without its key it does not look empty, and whoever has the key gets everything back.
    let file = server.place.state.join("history.key");
    fs::remove_file(&file).unwrap();
    let locked = server.backups().history();
    assert_eq!((&locked["locked"], locked["moments"].each().count()), (&json!(true), 0));
    assert!(server.backups().unlock_history("ABCD-EFGH").is_err() && !file.exists());
    let opened = server
        .backups()
        .unlock_history(&format!(" {} ", key.to_lowercase()))
        .unwrap();
    assert_eq!(
        (&opened["locked"], opened["moments"].each().count()),
        (&json!(false), 1)
    );
    assert_eq!(opened["keySaved"], true);
    assert!(server.backups().begin_new_history().is_err(), "it can be opened");
    fs::remove_file(&file).unwrap();
    let disk = server.folder.join("usb");
    fs::create_dir(&disk).unwrap();
    backups.move_history(disk.to_str(), true).unwrap();
    let external = backups.history_key().unwrap();
    backups.move_history(None, true).unwrap();
    assert_eq!(server.backups().history()["locked"], true);
    let new = server.backups().begin_new_history().unwrap();
    assert_eq!((&new["locked"], new["moments"].each().count()), (&json!(false), 0));
    assert_eq!(backups.history_key().unwrap(), external);
    let aside = files::items(server.root.join("backups"))
        .find(|item| item.file_name().to_string_lossy().starts_with("history-locked-"));
    assert!(crate::history::Repository::open(&aside.unwrap().path(), &key).is_ok());
    let run = remember(&server, |id| server.worker().run("history", id));
    assert_eq!(run.state, crate::backup::State::Ready, "{:?}", run.reason);
    assert_eq!(backups.history_key().unwrap(), external);
    assert_eq!(backups.move_history(disk.to_str(), true).unwrap()["locked"], false);
}

#[test]
fn single_files_come_out_of_the_history_and_secrets_do_not() {
    use crate::history::browse::{self, Spot};
    let server = Server::new("history-files");
    server.write("app-data/store/photos/deep/er/one", "first");
    let run = remember(&server, |id| server.worker().run("history", id));
    let spot = |app: Option<&str>, path: &str| Spot {
        moment: run.id.clone(),
        app: app.map(str::to_owned),
        path: path.to_owned(),
    };
    let photos = Some("photos:store");
    let names = |app, path| {
        browse::list(&server.root, &server.place.state, &spot(app, path)).map(|found| {
            assert_eq!(found["more"], false);
            Vec::from_iter(
                found["items"]
                    .each()
                    .map(|item| format!("{} {}", item["kind"].text(), item["name"].text())),
            )
        })
    };
    let places = names(photos, "").unwrap();
    assert!(places.contains(&"folder data".to_owned()), "{places:?}");
    assert!(
        !places
            .iter()
            .any(|place| place.contains("config") || place.contains("backup.json")),
        "{places:?}"
    );
    assert_eq!(names(photos, "data/deep").unwrap(), ["folder er"]);
    assert_eq!(names(photos, "data/deep/er").unwrap(), ["file one"]);
    for (app, path) in [
        (None, "env"),
        (None, "state/settings.json"),
        (None, "database.dump"),
        (photos, "config"),
        (photos, "/data"),
        (photos, "data/../backup.json"),
        (photos, "data/nothing"),
        (Some("unknown:store"), "data"),
    ] {
        assert!(names(app, path).is_err(), "{app:?} {path}");
    }
    assert!(names(None, "").unwrap().iter().all(|place| place == "folder media"));

    let backups = server.backups();
    let take = |spot: &Spot| {
        let id = backups.take_out(1, spot).unwrap().id;
        let _ = server.worker().run("take", &id);
        server.units.active.lock().unwrap().clear();
        backups.taken(&id).unwrap()
    };
    let file = |id: &str| fs::read(Store::new(&server.root).of(id).join(crate::backup::FILE)).unwrap();
    let one = take(&spot(photos, "data/deep/er/one"));
    assert_eq!((one.label.as_deref(), one.size), (Some("one"), 5));
    assert_eq!(file(&one.id), b"first");
    let all = take(&spot(photos, "data"));
    assert_eq!(all.label.as_deref(), Some("photos.tar"));
    let mut unpacker = crate::archive::Unpacker::new(io::Cursor::new(file(&all.id)));
    let mut paths = Vec::new();
    while let Some(entry) = unpacker.advance().unwrap() {
        paths.push(entry.path);
    }
    assert!(
        paths.contains(&"photos/deep/er/one".into()) && paths.contains(&"photos/picture".into()),
        "{paths:?}"
    );
    let refused = take(&spot(None, "env"));
    assert_eq!(refused.state, crate::backup::State::Failed);
    assert!(backups.taken(&run.id).is_err());
    assert_eq!(backups.list()["backups"].each().count(), 0);
}

#[test]
fn a_moment_shows_how_the_desktop_of_a_person_was_arranged() {
    use crate::history::browse::{Desk, desk};
    let server = Server::new("history-desk");
    server.write("state/desktop/7.json", r#"{"serverName":"Then"}"#);
    server.write("state/widgets/places/7.json", "broken");
    server.write("state/wallpapers/7.image.web", "Man");
    let run = remember(&server, |id| server.worker().run("history", id));
    server.write("state/desktop/7.json", r#"{"serverName":"Now"}"#);
    let ask = |user, picture: Option<&str>| {
        let wanted = Desk {
            moment: run.id.clone(),
            user,
            picture: picture.map(str::to_owned),
        };
        desk(&server.root, &server.place.state, &wanted).unwrap()
    };
    let then = json!({"desktop": {"serverName": "Then"}, "extras": null, "widgets": null});
    let man = "20fe1bd201cd900bdbffeaec0b42e40b51cbf6b37ae5fbeaddd83aab9a221837";
    assert_eq!(ask(7, None), then);
    assert_eq!(ask(7, Some(man)), json!({"picture": "TWFu"}));
    assert_eq!(ask(8, None)["desktop"], Value::Null);
    assert_eq!(ask(8, Some(man))["picture"], Value::Null);
}

/// Moves the data of photos away as soon as a history run got here.
fn without_photos(server: &Server, when: &str) -> crate::backup::Backup {
    let (folder, away) = (server.root.join("app-data/store/photos"), server.folder.join("away"));
    let (from, to, when) = (folder.clone(), away.clone(), when.to_owned());
    let armed = Arc::new(AtomicBool::new(true));
    let on = armed.clone();
    server.on_call(move |call| {
        if call == when && from.exists() && on.swap(false, Ordering::SeqCst) {
            fs::rename(&from, &to).unwrap();
            fs::create_dir_all(from.join("cache")).unwrap();
        }
    });
    let run = remember(server, |id| server.worker().run("history", id));
    armed.store(false, Ordering::SeqCst);
    if away.exists() {
        fs::remove_dir_all(&folder).unwrap();
        fs::rename(&away, &folder).unwrap();
    }
    run
}

#[test]
fn a_missing_disk_never_looks_like_an_empty_app() {
    let server = Server::new("history-away");
    let backups = server.backups();
    let run = |id: &str| server.worker().run("history", id);
    let good = remember(&server, run);
    let (photos, folder) = (
        server.fake.id("photos").unwrap(),
        server.root.join("app-data/store/photos"),
    );

    // It was gone before.
    let away = server.folder.join("away");
    fs::rename(&folder, &away).unwrap();
    fs::create_dir_all(folder.join("cache")).unwrap();
    let refused = remember(&server, run);
    assert_eq!(refused.state, crate::backup::State::Failed);
    assert!(refused.reason.unwrap().starts_with("The data of photos is not in"));
    assert_eq!(backups.history()["moments"].each().count(), 2);

    // What was lost for good comes back, although a new moment would be refused.
    server
        .put(&good.id, Some("photos:store"), &Source::Moment(&good.id))
        .unwrap();
    assert_eq!(server.read("app-data/store/photos/picture"), "before");
    fs::remove_dir_all(&away).unwrap();
    let moments = backups.history();
    let kept = moments["moments"]
        .each()
        .find(|moment| moment["why"] == "before")
        .unwrap();
    // The empty state from before that must not delete anything either.
    let error = server
        .put(
            kept["id"].text(),
            Some("photos:store"),
            &Source::Moment(kept["id"].text()),
        )
        .unwrap_err()
        .to_string();
    assert!(error.contains("does not hold the data of photos:store"), "{error}");
    assert_eq!(server.read("app-data/store/photos/picture"), "before");
    assert!(server.fake.runs("photos"));

    // It goes away in the middle.
    let run = without_photos(&server, &format!("start {photos}"));
    assert_eq!(run.state, crate::backup::State::Failed, "{:?}", run.notes);
    let moments = backups.history();
    let part = moments["moments"]
        .each()
        .find(|moment| moment["id"] == run.id.as_str())
        .unwrap();
    assert_eq!(part["whole"], false);
    assert!(!part["parts"].each().any(|part| part["app"] == "photos:store"));
    let whole = moments["moments"]
        .each()
        .find(|moment| moment["id"] == good.id.as_str())
        .unwrap();
    assert_eq!(whole["whole"], true);
}

#[test]
fn the_history_is_never_part_of_its_own_backup() {
    let server = Server::new("history-inside");
    let backups = server.backups();
    let volume = server.folder.join("volumes/album/_data");
    assert!(backups.move_history(volume.to_str(), true).is_err());
    let media = server.folder.join("films");
    fs::rename(server.root.join("media"), &media).unwrap();
    std::os::unix::fs::symlink(&media, server.root.join("media")).unwrap();
    assert!(backups.move_history(media.to_str(), true).is_err());

    let disk = server.folder.join("disk");
    fs::create_dir(&disk).unwrap();
    backups.move_history(disk.to_str(), true).unwrap();
    for base in ["app-data", "app-data/store", "app-data/store/photos"] {
        let folder = server.root.join(base);
        fs::rename(disk.join("orbis-history"), folder.join("orbis-history")).unwrap();
        crate::change::remove(&disk).unwrap();
        std::os::unix::fs::symlink(&folder, &disk).unwrap();
        let run = remember(&server, |id| server.worker().run("history", id));
        let moment = crate::history::keeper::Moment::open(&server.root, &server.place.state, &run.id).unwrap();
        let to = server.folder.join("look");
        let data = to.join("app-data");
        fs::create_dir_all(&data).unwrap();
        moment.unpack(&to, &data, &mut |_| Ok(())).unwrap();
        assert!(data.join("store/photos/picture").exists());
        assert!(!to.join(base).join("orbis-history").exists(), "{base}");
        fs::remove_dir_all(to).unwrap();
    }
    let (id, key) = server.back_up();
    let file = Store::new(&server.root).of(&id).join(crate::backup::FILE);
    let mut backup = crate::backup::Contents::open(fs::File::open(file).unwrap(), &key).unwrap();
    while let Some(entry) = backup.advance().unwrap() {
        assert!(!entry.path.starts_with("app-data/store/photos/orbis-history"));
    }
}

#[test]
fn history_reports_success_only_after_cleanup_releases_the_repository() {
    use crate::history::keeper;
    let server = Server::new("history-release");
    history(&server);
    let directory = fs::File::open(keeper::place(&server.root).unwrap()).unwrap();
    directory.try_lock_shared().unwrap();
    let run = server.backups().remember(1, "hand").unwrap();
    let store = Store::new(&server.root);
    std::thread::scope(|scope| {
        let work = scope.spawn(|| server.worker().run("history", &run.id));
        assert!(files::wait_for(Duration::from_secs(5), 1, || keeper::tidying(
            &server.place.state
        )
        .is_some()));
        assert_eq!(store.read(&run.id).unwrap().state, crate::backup::State::Working);
        directory.unlock().unwrap();
        work.join().unwrap().unwrap();
    });
    assert_eq!(store.read(&run.id).unwrap().state, crate::backup::State::Ready);
    directory.try_lock().unwrap();
}

#[test]
fn history_status_during_cleanup_keeps_the_moments_and_reports_outside_locks() {
    let server = Server::new("history-tidying");
    let run = remember(&server, |id| server.worker().run("history", id));
    let backups = server.backups();
    let state = &server.place.state;
    let preview = state.join("history-cleanup.json");
    files::save(&preview, &crate::history::keeper::moments(&server.root, state).unwrap()).unwrap();
    let cleanup = fs::File::open(preview).unwrap();
    cleanup.try_lock().unwrap();
    let outside = fs::File::open(crate::history::keeper::place(&server.root).unwrap()).unwrap();
    outside.try_lock().unwrap();
    let status = backups.history();
    assert!(status["zone"]["offsetMinutes"].is_i64());
    assert!(status["problem"].is_null());
    assert_eq!(status["moments"][0]["id"], run.id);
    drop(cleanup);
    assert!(backups.history()["problem"].text().contains("Another program"));
}

#[test]
fn creating_private_history_directories_on_the_system_disk_needs_consent() {
    let server = Server::new("history-create");
    let backups = server.backups();
    let disk = server.folder.join("usb");
    fs::create_dir(&disk).unwrap();
    let wanted = disk.join("new/deeper");
    let reason = backups.move_history(disk.to_str(), false).unwrap_err();
    assert!(reason.to_string().contains("same disk"), "{reason}");
    assert!(!disk.join("orbis-history").exists());
    assert!(backups.move_history(wanted.to_str(), false).is_err());
    assert!(!disk.join("new").exists());
    for inside in [server.root.clone(), server.folder.join("volumes/album/_data")] {
        crate::fake::mount(&inside);
        let wrong = inside.join("new/deeper");
        assert!(backups.move_history(wrong.to_str(), true).is_err());
        assert!(!inside.join("new").exists());
    }
    backups.move_history(wanted.to_str(), true).unwrap();
    for name in ["new", "new/deeper", "new/deeper/orbis-history"] {
        assert_eq!(fs::metadata(disk.join(name)).unwrap().mode() & 0o777, 0o700);
    }
}

#[test]
fn a_failed_history_run_belongs_to_the_folder_it_used() {
    let server = Server::new("history-failure-place");
    let backups = server.backups();
    let disk = server.folder.join("usb");
    backups.move_history(disk.to_str(), true).unwrap();
    let away = server.folder.join("away");
    fs::rename(&disk, &away).unwrap();
    let failed = remember(&server, |id| server.worker().run("history", id));
    assert_eq!(failed.state, crate::backup::State::Failed);
    assert_eq!(backups.history()["run"]["id"], failed.id);
    assert!(backups.move_history(None, false).unwrap()["run"].is_null());
    assert!(server.backups().history()["run"].is_null());
    fs::rename(&away, &disk).unwrap();
    assert_eq!(
        backups.move_history(disk.to_str(), false).unwrap()["run"]["id"],
        failed.id
    );
}

#[test]
fn the_history_can_live_on_another_disk() {
    let server = Server::new("history-place");
    let run = |id: &str| server.worker().run("history", id);
    let backups = server.backups();
    let disk = server.folder.join("usb");
    fs::create_dir_all(&disk).unwrap();
    let chosen = disk.to_str().unwrap();
    let count = || backups.history()["moments"].each().count();
    let first = remember(&server, run);
    assert_eq!((first.state, count()), (crate::backup::State::Ready, 1));
    for wrong in ["usb", "/bad/../path", server.root.join("media").to_str().unwrap()] {
        assert!(backups.move_history(Some(wrong), true).is_err(), "{wrong}");
    }
    assert_eq!(count(), 1);

    let state = || backups.history()["place"]["state"].text().to_owned();
    assert_eq!(state(), "ready");
    let moved = backups.move_history(Some(chosen), true).unwrap();
    assert_eq!(moved["place"]["folder"], chosen);
    assert_eq!(moved["place"]["state"], "ready");
    assert_eq!(count(), 0);
    let second = remember(&server, run);
    assert_eq!((second.state, second.reason), (crate::backup::State::Ready, None));
    assert_eq!(count(), 1);

    // Only the empty folder below the disk is left.
    let away = server.folder.join("away");
    fs::rename(&disk, &away).unwrap();
    fs::create_dir_all(&disk).unwrap();
    assert!(backups.move_history(Some(chosen), true).is_err());
    assert!(
        backups
            .before_update()
            .unwrap_err()
            .to_string()
            .contains("Connect the disk")
    );
    let refused = remember(&server, run);
    assert_eq!(refused.state, crate::backup::State::Failed);
    assert!(refused.reason.unwrap().starts_with("The history is not in"));
    let told = backups.history();
    assert!(told["problem"].text().starts_with("The history is not in"), "{told}");
    assert_eq!(told["locked"], false);
    assert_eq!(told["place"]["state"], "away");
    assert_eq!(
        fs::read_dir(&disk).unwrap().count(),
        0,
        "no second history begins there"
    );
    // Another disk with a history of its own, even one that the same key opens.
    let key = backups.history_key().unwrap()["key"].text().to_owned();
    crate::history::Repository::create(&disk.join("orbis-history"), &key).unwrap();
    let refused = remember(&server, run);
    assert!(refused.reason.unwrap().contains("holds another history"));
    assert_eq!((state(), count()), ("wrong".to_owned(), 0));
    assert_eq!(backups.history()["locked"], false);
    fs::remove_dir_all(&disk).unwrap();
    fs::rename(&away, &disk).unwrap();
    assert_eq!((state(), count()), ("ready".to_owned(), 1));
    server.fill("after");
    server
        .put(&second.id, Some("photos:store"), &Source::Moment(&second.id))
        .unwrap();
    assert_eq!(server.read("app-data/store/photos/picture"), "before");

    // Back next to Orbis is the history from before, and the other one waits.
    backups.move_history(None, true).unwrap();
    assert_eq!(backups.history()["moments"][0]["id"], first.id.as_str());
    assert!(
        backups.move_history(Some(chosen), false).unwrap()["moments"]
            .each()
            .count()
            >= 1
    );

    // Another server only takes it over with the key.
    let other = Server::new("history-place-other");
    let theirs = other.backups();
    let found = theirs.move_history(Some(chosen), true).unwrap();
    assert_eq!(found["locked"], true, "{found}");
    assert_eq!(theirs.unlock_history(&key).unwrap()["locked"], false);
    let third = Server::new("history-place-third");
    remember(&third, |id| third.worker().run("history", id));
    let error = third
        .backups()
        .move_history(Some(chosen), true)
        .unwrap_err()
        .to_string();
    assert!(error.contains("another server"), "{error}");
}

#[test]
fn a_disk_inside_an_app_that_went_away_stops_the_history() {
    let server = Server::new("history-inner");
    let run = |id: &str| server.worker().run("history", id);
    let library = server.root.join("app-data/store/photos/library");
    server.write("app-data/store/photos/library/film", "film");
    let known = json!(["store/photos/library"]);
    remember(&server, run);
    let mounts = server.root.join("backups/history-mounts.json");
    assert_eq!(fs::read_to_string(&mounts).unwrap(), "[]");
    crate::files::save(&mounts, &known).unwrap();

    // The folder below the disk is all that is left.
    fs::remove_file(library.join("film")).unwrap();
    let refused = remember(&server, run);
    assert_eq!(refused.state, crate::backup::State::Failed);
    assert!(
        refused
            .reason
            .unwrap()
            .contains("is not mounted and the folder is empty")
    );
    assert!(server.fake.runs("photos"));
    let kept: Value = serde_json::from_str(&fs::read_to_string(&mounts).unwrap()).unwrap();
    assert_eq!(kept, known);

    // With files in it, it is a plain folder now.
    server.write("app-data/store/photos/library/film", "film");
    let run = remember(&server, run);
    assert_eq!(run.state, crate::backup::State::Ready, "{:?}", run.reason);
    assert!(
        run.notes.iter().any(|note| note.contains("is not mounted")),
        "{:?}",
        run.notes
    );
}

#[test]
fn an_app_that_does_not_stop_costs_the_others_nothing() {
    let server = Server::new("history");
    let photos = server.fake.id("photos").unwrap();
    let stuck = format!("stop {photos}");
    server.fake.refused.lock().unwrap().insert(stuck, String::new());
    let run = remember(&server, |id| server.worker().run("history", id));
    assert_eq!(run.state, crate::backup::State::Failed, "{:?}", run.reason);
    let noted = run
        .notes
        .iter()
        .any(|note| note.starts_with("Not included: photos:store"));
    assert!(noted, "{:?}", run.notes);
    assert!(server.fake.running.lock().unwrap().contains(&photos));
    let (moments, ..) = kept(&server, Some("notes:store"));
    let photos = moments[0]["parts"]
        .each()
        .find(|part| part["app"] == "photos:store")
        .unwrap();
    assert_eq!(photos["complete"], false);
    let files = crate::history::browse::Spot {
        moment: run.id.clone(),
        app: Some("photos:store".to_owned()),
        path: "data".to_owned(),
    };
    let files = crate::history::browse::list(&server.root, &server.place.state, &files).unwrap();
    assert!(files.to_string().contains("picture"));
    assert_eq!(
        (moments[0]["parts"].each().count(), &moments[0]["whole"]),
        (3, &json!(false))
    );
}

#[test]
fn a_history_run_can_be_cut_anywhere() {
    let places = {
        let server = Server::new("history");
        let mut places = 0;
        remember(&server, |id| {
            places = faulty(None, || server.worker().run("history", id)).0;
            Ok(())
        });
        places
    };
    assert!(places > 40, "{places}");
    cuts("history", places, &[Fault::Cut, Fault::Fail(1)], |at, &fault| {
        let server = Server::new("history");
        let see = || {
            let mut seen = server.see();
            let own = server.root.join("backups");
            // The next one that writes the same file removes these.
            seen.0
                .retain(|path, _| !path.starts_with(&own) && path.extension().is_none_or(|end| end != "tmp"));
            seen
        };
        let before = see();
        remember(&server, |id| {
            faulty(Some((at, fault)), || server.worker().run("history", id));
            Ok(())
        });
        server.backups().tidy();
        same(&before, &see(), &format!("{fault:?} at {at}"));
        let again = remember(&server, |id| server.worker().run("history", id));
        assert_eq!(
            (again.state, again.reason),
            (crate::backup::State::Ready, None),
            "{fault:?} at {at}"
        );
        let (_, repository, _) = kept(&server, Some("photos:store"));
        assert!(repository.check(0, 1).unwrap().is_empty());
    });
}

/// A record that was cut right after this state was written down.
fn cut_after(server: &Server, state: State, kind: Value, retired: &str) {
    let mut change = Change::new("a", None, "2.0.0", kind);
    change.state = state;
    change.retired = vec![server.fake.id(retired).unwrap()];
    drop(
        Turn::take(&server.place.state, Duration::from_secs(5))
            .unwrap()
            .unwrap()
            .begin(change)
            .unwrap(),
    );
}

#[test]
fn what_was_taken_back_is_never_cleaned_up_like_a_success() {
    let server = Server::new("terminal");
    let restore = json!({ "kind": "restore", "root": server.root, "apps": ["photos:store"] });
    for (kind, container) in [(json!({}), CORE), (restore.clone(), "photos")] {
        cut_after(&server, State::Undone, kind.clone(), container);
        let before = server.see();
        assert!(server.rescue().unwrap().is_none());
        same(&before, &server.see(), container);
        assert_eq!(change::result(&server.place.state, "a").unwrap().state, State::Undone);
    }
    cut_after(&server, State::Complete, restore, "photos");
    server.rescue().unwrap();
    assert!(server.fake.id("photos").is_none(), "only a success retires anything");
}

#[test]
fn an_app_that_does_not_start_again_waits_for_host_and_orbis_for_the_next_start() {
    let server = Server::new("waits");
    let work = restore(&server, server.back_up());
    let photos = server.fake.id("photos").unwrap();
    server.fake.refuse("pg_restore", "damaged");
    server.fake.refuse(&photos, "port is taken");
    server.fake.refuse(PROXY, "port is taken");
    work().unwrap_err();
    let change = change::read(&server.place.state).unwrap().unwrap();
    assert!(
        change.only_starts() && change.problems[0].contains("The proxy did not start"),
        "{change:?}"
    );
    assert!(server.fake.runs(CORE), "everything else is back");
    let waiting: Vec<String> = files::load(&server.place.state.join(crate::power::WAITING_APPS), 4096).unwrap();
    assert_eq!(waiting, [photos]);
    server.fake.refused.lock().unwrap().clear();
    server.rescue().unwrap();
    assert!(server.fake.runs(PROXY) && change::read(&server.place.state).unwrap().is_none());
    assert!(crate::power::start_waiting_apps(
        &server.docker,
        &server.units,
        &server.place.state
    ));
    assert!(server.fake.runs("photos"));
}

#[test]
fn host_starts_what_a_backup_could_not_for_as_long_as_it_takes() {
    let server = Server::new("later");
    let backups = server.backups();
    std::thread::spawn({
        let backups = server.backups();
        move || backups.keep()
    });
    std::thread::sleep(Duration::from_millis(100));
    let photos = server.fake.id("photos").unwrap();
    server.fake.refuse(&photos, "Docker is busy");
    let id = backups.make(&Server::order()).unwrap().id;
    server.worker().run("make", &id).unwrap();
    server.units.active.lock().unwrap().remove(&crate::backup::unit(&id));
    std::thread::sleep(Duration::from_millis(200));
    assert!(!server.fake.runs("photos"));
    server.fake.refused.lock().unwrap().clear();
    assert!(files::wait_for(Duration::from_secs(5), 20, || server
        .fake
        .runs("photos")));
}

#[test]
fn only_database_installations_need_data() {
    let server = Server::new("drafts");
    server.inventory(json!([["draft", "_user", "missing"], ["notes", "store", "installing"]]));
    server.write("apps/_user/draft/config.json", "{}");
    server.write("apps/old/metadata/icon", "x");
    fs::remove_dir_all(server.root.join("app-data/store")).unwrap();
    server.docker.halt(&server.fake.id("photos").unwrap(), 1).unwrap();
    let (id, key) = server.back_up();
    let store = Store::new(&server.root);
    let notes = store.read(&id).unwrap().notes;
    for name in ["draft:_user", "apps/old/metadata", "notes:store", "photos:store"] {
        assert!(notes.iter().any(|note| note.contains(name)), "{notes:?}");
    }
    let file = fs::File::open(store.of(&id).join(crate::backup::FILE)).unwrap();
    let mut contents = crate::backup::Contents::open(file, &key).unwrap();
    let mut album = false;
    while let Some(entry) = contents.advance().unwrap() {
        album |= entry.path == Path::new("volumes/album/page");
    }
    assert!(album && contents.summary.unwrap().apps.is_empty());
}

#[test]
fn an_unreadable_inventory_keeps_a_recovery_file_and_the_last_good_backup() {
    let server = Server::new("inventory");
    let (id, _) = server.back_up();
    let store = Store::new(&server.root);
    let mut good = store.read(&id).unwrap();
    good.expires = Some(1);
    store.save(&mut good).unwrap();
    server.fake.refuse("psql", "not available");
    let reason = server.try_backup().unwrap_err();
    assert!(
        reason.contains("not available") && reason.contains("recovery file"),
        "{reason}"
    );
    let bad = store.list().into_iter().find(|item| item.id != id).unwrap();
    assert!(store.of(&bad.id).join(crate::backup::FILE).is_file());
    server.backups().check(&bad.id, None).unwrap();
    server.worker().run("check", &bad.id).unwrap_err();
    server.units.active.lock().unwrap().clear();
    server.backups().tidy();
    assert_eq!(store.read(&id).unwrap().state, crate::backup::State::Ready);
    assert_eq!(store.read(&bad.id).unwrap().state, crate::backup::State::Failed);
    server.fake.refused.lock().unwrap().clear();
    server.inventory(json!({"broken": true}));
    assert!(server.try_backup().unwrap_err().contains("recovery file"));
    server.inventory(json!([]));
    server.try_backup().unwrap();
}

#[test]
fn a_backup_without_the_data_of_an_app_is_not_made() {
    let server = Server::new("without");
    let (data, away) = (server.root.join("app-data"), server.folder.join("away"));
    let make = || server.try_backup();
    server.write("apps/store/left/config.json", "{}");
    make().unwrap();

    // The disk is not mounted, and Docker made the folders of the apps anew.
    fs::rename(&data, &away).unwrap();
    fs::create_dir_all(data.join("store/photos/cache")).unwrap();
    let error = make().unwrap_err();
    assert!(error.contains("The data of notes, photos is not in"), "{error}");
    assert!(server.fake.runs("photos") && !server.fake.runs("notes"));

    // Only one app is on a disk of its own, and stopped apps have no containers.
    fs::remove_dir_all(&data).unwrap();
    fs::rename(&away, &data).unwrap();
    server.docker.remove(&server.fake.id("notes").unwrap()).unwrap();
    fs::rename(data.join("store/notes"), &away).unwrap();
    fs::remove_dir_all(server.root.join("apps/store/notes")).unwrap();
    assert!(make().unwrap_err().contains("notes"));
    std::os::unix::fs::symlink(server.folder.join("nowhere"), data.join("store/notes")).unwrap();
    assert!(make().unwrap_err().contains("notes"));
    fs::remove_file(data.join("store/notes")).unwrap();
    fs::rename(&away, data.join("store/notes")).unwrap();
    make().unwrap();
}

#[test]
fn a_nested_disk_is_required_even_with_app_env_and_without_containers() {
    let server = Server::new("nested");
    server.docker.remove(&server.fake.id("notes").unwrap()).unwrap();
    server.write("app-data/store/notes/app.env", "settings");
    let home = server.root.join("app-data/store/notes");
    let elsewhere = server.folder.join("mnt");
    fs::rename(&home, &elsewhere).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &home).unwrap();
    server.write("app-data/store/notes/disk/page", "x");
    crate::fake::mount(&elsewhere.join("disk"));
    let (id, _) = server.back_up();
    let store = Store::new(&server.root);
    let mut good = store.read(&id).unwrap();
    good.expires = Some(1);
    store.save(&mut good).unwrap();
    fs::remove_file(&home).unwrap();
    server.write("app-data/store/notes/app.env", "settings");
    fs::create_dir(home.join("disk")).unwrap();
    let error = server.try_backup().unwrap_err();
    assert!(error.contains("notes/disk"), "{error}");
    server.backups().tidy();
    assert!(store.of(&id).exists());
    assert!(
        error.contains("not mounted") && error.contains("Reconnect the disk"),
        "{error}"
    );
    fs::write(home.join("disk/new"), "new data").unwrap();
    let (new, _) = server.back_up();
    let notes = store.read(&new).unwrap().notes;
    assert!(
        notes
            .iter()
            .any(|note| note.contains("notes/disk") && note.contains("not mounted")),
        "{notes:?}"
    );
    fs::remove_dir_all(home.join("disk")).unwrap();
    server.try_backup().unwrap();
}

#[test]
fn a_share_can_be_remounted_or_retired() {
    let server = Server::new("remount");
    let disk = server.root.join("app-data/store/notes/disk");
    server.write("app-data/store/notes/disk/original", "x");
    crate::fake::mount(&disk);
    server.back_up();
    fs::rename(&disk, server.folder.join("away")).unwrap();
    fs::create_dir(&disk).unwrap();
    let (id, _) = server.back_up();
    assert!(Store::new(&server.root).read(&id).unwrap().notes.is_empty());
    server.inventory(json!([["photos", "store", "running"]]));
    server.try_backup().unwrap();
}

#[test]
fn an_ordinary_bind_can_empty_between_backups_or_during_one() {
    let server = Server::new("binds");
    let cache = server.root.join("app-data/store/photos/cache");
    fs::create_dir(&cache).unwrap();
    server.bind_cache(&cache);
    let file = cache.join("download");
    fs::write(&file, "x").unwrap();
    server.back_up();
    fs::remove_file(&file).unwrap();
    let (id, _) = server.back_up();
    let store = Store::new(&server.root);
    assert!(store.read(&id).unwrap().notes.is_empty());
    fs::write(&file, "x").unwrap();
    server.on_call(move |call| {
        if call.starts_with("pg_dump ") {
            fs::remove_dir_all(&cache).unwrap();
        }
    });
    let (id, _) = server.back_up();
    assert!(store.read(&id).unwrap().notes.is_empty());
}

#[test]
fn only_mounted_data_present_at_copy_time_has_to_be_in_the_archive() {
    let server = Server::new("changing");
    let disk = server.root.join("app-data/store/notes/disk");
    server.write("app-data/store/notes/disk/page", "x");
    crate::fake::mount(&disk);
    let page = disk.join("page");
    server.on_call(move |call| {
        if call.starts_with("pg_dump ") {
            fs::remove_file(&page).unwrap();
        }
    });
    server.try_backup().unwrap();
    server.inventory(json!([["notes", "store", "stopped"]]));
    server.write("app-data/store/notes/disk/.orbis-skipped", "x");
    std::os::unix::fs::symlink("../note", disk.join("link")).unwrap();
    let error = server.try_backup().unwrap_err();
    assert!(error.contains("notes/disk"), "{error}");
}

#[test]
fn a_disk_that_goes_away_during_a_backup_spoils_it() {
    let server = Server::new("vanish");
    let data = server.root.join("app-data");
    let photos = server.fake.id("photos").unwrap();
    server.on_call(move |call| {
        if call == format!("start {photos}") {
            fs::remove_dir_all(data.join("store")).unwrap();
        }
    });
    let id = server.backups().make(&Server::order()).unwrap().id;
    let error = server.worker().run("make", &id).unwrap_err().to_string();
    assert!(error.contains("The data of"), "{error}");
}

#[test]
fn a_backup_that_lacks_the_data_of_an_app_deletes_none() {
    let server = Server::new("lacks");
    let (id, key) = server.back_up();
    let key = without(&server, &id, &key, "app-data/store/photos");
    let before = server.see();
    let error = server.restore(&id, &key).unwrap_err().to_string();
    assert!(error.contains("does not hold the data of photos:store"), "{error}");
    server.rescue().unwrap();
    assert_eq!(server.see().0, before.0);
    // Where nothing can be lost, it is as good as any other.
    fs::remove_dir_all(server.root.join("app-data/store/photos")).unwrap();
    server.restore(&id, &key).unwrap();
}

#[test]
fn only_one_backup_is_admitted_and_none_during_a_change() {
    let server = Server::new("admission");
    let started = std::sync::Barrier::new(4);
    let admitted = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                let backups = server.backups();
                started.wait();
                match backups.make(&Server::order()) {
                    Ok(_) => admitted.fetch_add(1, Ordering::SeqCst),
                    Err(error) => {
                        assert!(error.to_string().contains("current backup"), "{error}");
                        0
                    }
                };
            });
        }
    });
    assert_eq!(admitted.load(Ordering::SeqCst), 1);
    assert_eq!(server.units.active(crate::backup::UNITS).unwrap().len(), 1);
    let backups = server.backups();
    let store = Store::new(&server.root);
    let id = store.list()[0].id.clone();
    backups.cancel(&id).unwrap();
    assert!(
        server.worker().run("make", &id).is_err(),
        "what is left of it does not begin"
    );

    // Whoever changes something decides first, and backups look again after waiting for that.
    let admission = crate::hold::admit(&server.place.state, Duration::from_secs(5)).unwrap();
    std::thread::scope(|scope| {
        let making = scope.spawn(|| backups.make(&Server::order()));
        std::thread::sleep(Duration::from_millis(200));
        assert!(!making.is_finished());
        cut_after(&server, State::Changing, json!({}), CORE);
        drop(admission);
        let error = making.join().unwrap().unwrap_err().to_string();
        assert!(error.contains("update or restore"), "{error}");
    });
    assert!(!server.units.busy(crate::backup::UNITS));
}

#[test]
fn every_app_is_copied_on_its_own_whether_it_has_containers_or_not() {
    let server = Server::new("stages");
    server.write("apps/store/gone/config.json", "{}");
    server.write("app-data/store/left/file", "x");
    let made = json!({ "com.docker.compose.project": "gone_store" });

    server.fake.volume("gone_data");
    server.fake.volumes.lock().unwrap().get_mut("gone_data").unwrap()["Labels"] = made;
    let page = server.folder.join("volumes/gone_data/_data/page");
    fs::write(page, "kept").unwrap();
    let (notes, photos) = (server.fake.id("notes").unwrap(), server.fake.id("photos").unwrap());
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    server.on_call({
        let (seen, running) = (seen.clone(), server.fake.running.clone());
        let (hold, notes, photos) = (server.root.join(crate::pause::HOLD), notes.clone(), photos.clone());
        move |call: &str| {
            if call.starts_with("pg_dump") {
                // Its owner starts it while the backup is still busy with something else.
                running.lock().unwrap().push(notes.clone());
            }
            if call.starts_with("pg_dump") || call == format!("stop {notes}") || call == format!("stop {photos}") {
                let hold: Value = files::load(&hold, 1 << 20).unwrap();
                seen.lock()
                    .unwrap()
                    .push((hold["all"].clone(), hold["app"].clone(), hold["waiting"].clone()));
            }
        }
    });
    let (id, key) = server.back_up();
    let waits = |names: &[&str]| json!(names);
    assert_eq!(
        *seen.lock().unwrap(),
        [
            (json!(true), Value::Null, json!([])),
            (
                json!(false),
                json!("notes:store"),
                waits(&["notes:store", "photos:store"])
            ),
            (json!(false), json!("photos:store"), waits(&["photos:store"])),
        ],
        "each one is looked at again when its turn comes"
    );
    assert!(server.fake.runs("notes") && server.fake.runs("photos"));
    assert!(!server.root.join(crate::pause::HOLD).exists());

    let file = fs::File::open(Store::new(&server.root).of(&id).join(crate::backup::FILE)).unwrap();
    let mut contents = crate::backup::Contents::open(file, &key).unwrap();
    let mut names = Vec::new();
    while let Some(entry) = contents.advance().unwrap() {
        names.push(entry.path.display().to_string());
    }
    for name in [
        "app-data/shared",
        "app-data/store/left/file",
        "app-data/store/notes/note",
        "volumes/gone_data/page",
        "volumes/album/page",
        "data/media/film",
    ] {
        assert_eq!(
            names.iter().filter(|one| *one == name).count(),
            1,
            "{name} in {names:?}"
        );
    }
    let apps = contents.summary.unwrap().apps;
    let apps = Vec::from_iter(apps.iter().map(|app| (app.urn.as_str(), app.running)));
    assert_eq!(apps, [("notes:store", false), ("photos:store", true)]);
}

#[test]
fn a_backup_only_says_that_its_database_opens_after_it_did() {
    let server = Server::new("proved");
    let (id, _) = server.back_up();
    let backups = server.backups();
    let check = || {
        backups.check(&id, None).unwrap();
        let result = server.worker().run("check", &id);
        server.units.active.lock().unwrap().clear();
        (result, Store::new(&server.root).read(&id).unwrap())
    };
    let (result, backup) = check();
    result.unwrap();
    assert_eq!(backup.review.unwrap()["database"], "restored");
    server.fake.refuse("pg_restore", "damaged");
    let (result, backup) = check();
    assert!(result.is_err() && backup.review.is_none());
}

#[test]
fn apps_are_handed_over_for_certain_or_the_restore_is_not_over() {
    let server = Server::new("release");
    let list = server.root.join("state/restored-apps.json");
    cut_after(
        &server,
        State::Complete,
        json!({ "kind": "restore", "root": server.root, "apps": ["photos:store"] }),
        "photos",
    );
    let turn = Turn::take(&server.place.state, Duration::from_secs(5))
        .unwrap()
        .unwrap();
    let mut record = turn.record().unwrap().unwrap();
    server.fake.details.lock().unwrap().remove(&record.change.retired[0]);
    // A damaged list is written again from the record.
    fs::write(&list, "{\"ready\":fal").unwrap();
    let mut over = false;
    for at in 0.. {
        // From there on, nothing works for longer than anybody tries.
        let (_, result) = faulty(Some((at, Fault::Fail(500))), || {
            crate::restore::finish(&server.docker, &mut record)
        });
        let pending = change::read(&server.place.state).unwrap();
        if pending.is_none() {
            println!("finish: {} repeated failures", at + 1);
            over = true;
            break;
        }
        assert!(result.unwrap().is_err());
        assert_eq!(
            (pending.unwrap().state, record.change.state),
            (State::Complete, State::Complete)
        );
    }
    assert!(over);
    let apps: Value = serde_json::from_slice(&fs::read(&list).unwrap()).unwrap();
    assert_eq!(apps, json!({ "ready": true, "apps": ["photos:store"] }));
}

#[test]
fn setup_opens_only_the_chosen_history_until_the_disk_changes() {
    use crate::history::recovery::{Session, find};
    let old = Server::new("setup-disk");
    let disk = old.folder.join("connected");
    fs::create_dir(&disk).unwrap();
    let folder = disk.to_str().unwrap();
    assert!(find(Some(folder)).is_err());
    assert!(!disk.join("orbis-history").exists());
    old.backups().move_history(Some(folder), true).unwrap();
    let run = remember(&old, |id| old.worker().run("history", id));
    let key = old.backups().history_key().unwrap()["key"].text().to_owned();
    assert!(Session::new(1, folder, "wrong").is_err());
    crate::fake::mount(&disk);
    let found = find(None).unwrap();
    assert!(
        found["folders"]
            .each()
            .any(|entry| entry == &json!(disk.join("orbis-history")))
    );
    let (mut session, _) = Session::new(1, folder, &key).unwrap();
    let selected = session.select(&run.id, false).unwrap();
    let fresh = Server::new("setup-fresh");
    let host = fresh.backups();
    let opened = host.open_history(1, folder, &key).unwrap();
    let token = opened["history"].text();
    assert!(host.recover_history(2, token, &run.id, false).is_err());
    assert!(host.recover_history(1, token, &run.id, true).is_err());
    assert!(!fresh.place.state.join("history.key").exists());
    assert!(!fresh.root.join("backups/history-place.json").exists());
    fs::rename(disk.join("orbis-history"), disk.join("away")).unwrap();
    assert!(selected.open(&run.id).is_err());
    crate::history::Repository::create(&disk.join("orbis-history"), &key).unwrap();
    assert!(selected.open(&run.id).is_err());
}

#[test]
fn a_removed_apps_old_volume_is_left_alone() {
    let server = Server::new("back-orphan");
    let run = remember(&server, |id| server.worker().run("history", id));
    server.fill("after");
    server
        .fake
        .details
        .lock()
        .unwrap()
        .retain(|_, d| d["Name"].text().trim_start_matches('/') != "photos");
    let result = server.put(&run.id, Some("photos:store"), &Source::Moment(&run.id));
    assert!(result.is_err());
    assert_eq!(server.album(), "after");
}

#[test]
fn a_whole_restore_keeps_what_it_replaces() {
    let server = Server::new("whole-before");
    go_back(&server, history(&server))().unwrap();
    let notice = crate::restore::notice(&server.place.state);
    assert_eq!(notice["state"], "complete");
    assert!(notice["app"].is_null());
    assert!(notice["at"].as_u64().unwrap() > 0);
    assert!(notice["moment"].is_string());
    fs::remove_file(server.place.state.join(change::LAST)).unwrap();
    assert_eq!(crate::restore::notice(&server.place.state), notice);
    let moments = server.backups().history()["moments"].clone();
    let saved = moments.each().find(|m| m["why"] == "before").unwrap();
    assert_eq!(saved["whole"], true);
    let before = crate::history::keeper::Moment::open(&server.root, &server.place.state, saved["id"].text()).unwrap();
    let to = server.folder.join("later");
    fs::create_dir(&to).unwrap();
    before.unpack_app("later:store", &to, &mut |_| Ok(())).unwrap();
    assert_eq!(fs::read_to_string(to.join("data/file")).unwrap(), "after");
}

#[test]
fn one_missing_app_does_not_block_its_neighbours() {
    let server = Server::new("history-missing");
    fs::remove_dir_all(server.root.join("app-data/store/notes")).unwrap();
    let run = remember(&server, |id| server.worker().run("history", id));
    assert!(run.reason.as_ref().unwrap().contains("notes"));
    let (moments, ..) = kept(&server, Some("photos:store"));
    assert_eq!(moments[0]["whole"], false);
}

#[test]
fn an_incomplete_app_is_available_for_download_only() {
    use std::os::unix::fs::PermissionsExt;
    let server = Server::new("history-incomplete");
    let path = server.root.join("app-data/store/photos/private");
    fs::write(&path, "unreadable").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o0)).unwrap();
    if fs::File::open(&path).is_ok() {
        return;
    }
    let run = remember(&server, |id| server.worker().run("history", id));
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let (moments, ..) = kept(&server, Some("photos:store"));
    assert_eq!(moments[0]["whole"], false);
    assert!(server.restorer().look(&run.id, Some("photos:store")).is_err());
    assert!(server.restorer().look(&run.id, Some("notes:store")).is_ok());
}

#[test]
fn cached_history_notices_a_lost_key() {
    let server = Server::new("lost-key");
    remember(&server, |id| server.worker().run("history", id));
    let backups = server.backups();
    let snapshots = server.root.join("backups/history/snapshots");
    fs::File::open(snapshots)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH)
        .unwrap();
    assert_eq!(backups.history()["moments"].each().count(), 1);
    fs::remove_file(server.place.state.join("history.key")).unwrap();
    assert_eq!(backups.history()["locked"], true);
    assert!(
        backups
            .before_update()
            .unwrap_err()
            .to_string()
            .contains("recovery key")
    );
}

#[test]
fn another_disk_appears_in_the_middle_of_saving() {
    let server = Server::new("history-swapped");
    let photos = server.fake.id("photos").unwrap();
    let from = server.root.join("app-data/store/photos");
    let away = server.folder.join("away");
    server.on_call(move |call| {
        if call == format!("stop {photos}") && !away.exists() {
            fs::rename(&from, &away).unwrap();
            fs::create_dir(&from).unwrap();
            fs::write(from.join("wrong"), "not this disk").unwrap();
        }
    });
    let run = remember(&server, |id| server.worker().run("history", id));
    assert_eq!(run.state, crate::backup::State::Failed);
    let (moments, ..) = kept(&server, Some("notes:store"));
    assert_eq!(moments[0]["whole"], false);
    assert!(!moments[0]["parts"].each().any(|p| p["app"] == "photos:store"));
}

#[test]
fn a_newer_app_or_server_is_not_silently_treated_as_the_old_one() {
    let server = Server::new("history-version");
    server.write(".env", "RUNTIPI_VERSION='v1.2.0'\n");
    let run = remember(&server, |id| server.worker().run("history", id));
    let photos = server.fake.id("photos").unwrap();
    server.fake.details.lock().unwrap().get_mut(&photos).unwrap()["Config"]["Image"] = "photos:2".into();
    server.write(".env", "RUNTIPI_VERSION='v1.3.0'\n");
    let look = server.restorer().look(&run.id, Some("photos:store")).unwrap();
    assert_eq!(look["installed"], "1.3.0", "{look}");
    assert!(look["notes"].each().any(|note| note.text().contains("photos:store")));
    assert!(server.restorer().look(&run.id, None).is_ok());
    server.write(".env", "RUNTIPI_VERSION='v1.1.0'\n");
    assert!(server.restorer().look(&run.id, None).is_err());
    assert!(server.restorer().look(&run.id, Some("photos:store")).is_err());
}

#[test]
fn continuing_without_space_requires_a_warning_in_the_review() {
    let server = Server::new("history-room");
    let run = remember(&server, |id| server.worker().run("history", id));
    server.fill("after");
    let review = server.restorer().review(&run.id, None, 1 << 60).unwrap();
    assert_eq!(review["withoutSafety"], true);
    assert!(
        review["notes"]
            .each()
            .any(|note| note.text().contains("not enough space"))
    );
    let backups = server.backups();
    let target = || spot(&run.id, None, "");
    let first = backups.reviewed(review, target()).unwrap();
    let second = backups
        .reviewed(server.restorer().look(&run.id, None).unwrap(), target())
        .unwrap();
    assert_ne!(first["reviewId"], second["reviewId"]);
    let denied = backups.go_back(target(), first["reviewId"].text(), false).unwrap_err();
    assert!(denied.to_string().contains("without a safety moment"));
    assert_eq!(crate::restore::status(&server.place.state), Value::Null);
    server.put(&run.id, None, &Source::WithoutSafety(&run.id)).unwrap();
    assert_eq!(server.album(), "before");
    assert_eq!(server.backups().history()["moments"].each().count(), 2);
}

fn failed_safety(server: &Server, problem: &str, id: &str) {
    after_backup(server);
    match problem {
        "notes" => fs::remove_dir_all(server.root.join("app-data/store/notes")).unwrap(),
        "dump unavailable" => server.fake.refuse("pg_dump", problem),
        "cannot start" => {
            server.docker.stop(DATABASE, 1).unwrap();
            server.fake.refuse(DATABASE, problem);
            let refused = server.fake.refused.clone();
            let old = server.root.join("data/postgres/table");
            server.on_call(move |call| {
                if call == format!("start {DATABASE}") && !old.exists() {
                    refused.lock().unwrap().remove(DATABASE);
                }
            });
        }
        _ => {
            let drafts = server.root.join("backups/history/unfinished");
            fs::remove_dir(&drafts).unwrap();
            fs::write(drafts, "unwritable").unwrap();
        }
    }
    let before = server.see();
    let reason = server
        .attempt("first", id, None, &Source::Moment(id))
        .unwrap_err()
        .to_string();
    assert!(reason.contains(problem), "{reason}");
    let notice = crate::restore::notice(&server.place.state);
    assert_eq!(notice["state"], "undone");
    assert_eq!(notice["reason"], reason);
    same(&before, &server.see(), &reason);
    let review = server.restorer().look(id, None).unwrap();
    assert_eq!(review["withoutSafety"], true, "{review}");
    assert!(
        review["notes"].each().any(|note| note.text().contains(&reason)),
        "{review}"
    );
}

#[test]
fn a_failed_safety_copy_allows_a_reviewed_second_try() {
    for problem in ["notes", "dump unavailable", "cannot start", "File exists"] {
        let server = Server::new("history-retry");
        let id = history(&server);
        failed_safety(&server, problem, &id);
        server.put(&id, None, &Source::WithoutSafety(&id)).unwrap();
        server.assert_restored();
        assert_ne!(server.restorer().look(&id, None).unwrap()["withoutSafety"], true);
        if problem != "File exists" {
            let kept = server.backups().history()["moments"].clone();
            let safety = kept.each().find(|m| m["why"] == "before" && m["id"] == "a").unwrap();
            assert_eq!(safety["whole"], false);
            assert!(
                safety["parts"]
                    .each()
                    .any(|p| p["app"] == "photos:store" && p["complete"] == true)
            );
        }
    }
}

#[test]
fn a_reviewed_retry_can_be_cut_anywhere() {
    fn retry(server: &Server, id: String) -> Work<'_> {
        failed_safety(server, "dump unavailable", &id);
        Box::new(move || server.put(&id, None, &Source::WithoutSafety(&id)))
    }
    everywhere("retry", prepared(history, retry), Server::assert_restored);
}
