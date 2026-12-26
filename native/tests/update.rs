//! Installs over real containers when ORBIS_LAB_DOCKER names a disposable Docker API socket. systemd is faked.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use orbis::change::{Change, LAST, State, Turn, read};
use orbis::docker::Docker;
use orbis::fresh::Wanted;
use orbis::install::{Installer, describe_change, rescue};
use orbis::package::{Package, Trust, pack, unpack};
use orbis::place::Place;
use orbis::power::{CORE, DATABASE, PROXY};
use serde_json::json;

mod common;
use common::{FakeUnits, podman};

const PORT: u16 = 18080;

fn image(name: &str, lines: &str) {
    let directory = std::env::temp_dir().join(format!("orbis-image-{}", std::process::id()));
    fs::create_dir_all(&directory).unwrap();
    fs::write(
        directory.join("Containerfile"),
        format!("FROM docker.io/library/busybox:1.37\n{lines}\n"),
    )
    .unwrap();
    let made = podman(&["build", "-q", "-t", name, directory.to_str().unwrap()]);
    assert!(!made.is_empty(), "{name}");
    fs::remove_dir_all(directory).unwrap();
}

/// Somebody else's container.
fn bystander(verb: &[&str], name: &str) -> String {
    let program = ["--name", name, "docker.io/library/busybox:1.37", "sleep", "1000"];
    podman(&[verb, &program].concat())
}

struct Lab {
    base: PathBuf,
    place: Place,
    root: PathBuf,
    docker: Docker,
}

impl Drop for Lab {
    fn drop(&mut self) {
        clear();
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn clear() {
    for name in podman(&[
        "ps",
        "-aq",
        "--filter",
        "name=^(runtipi|lab-app|orbis-sentinel-console)",
    ])
    .lines()
    {
        podman(&["rm", "-f", "-t", "0", name]);
    }
    podman(&[
        "network",
        "rm",
        "-f",
        "runtipi_tipi_main_network",
        "runtipi_tipi_core_network",
    ]);
}

fn package(base: &Path, version: &str, core: &str) -> Package {
    package_with(base, version, core, "web:1")
}

fn package_with(base: &Path, version: &str, core: &str, proxy: &str) -> Package {
    let directory = base.join("packages").join(version);
    fs::create_dir_all(directory.join("bin")).unwrap();
    fs::copy(env!("CARGO_BIN_EXE_orbis"), directory.join("bin/orbis")).unwrap();
    let image = |name: &str| json!({ "reference": format!("localhost/orbis-lab-{name}") });
    let manifest = json!({
        "version": version,
        "entry": { "x86_64": "bin/orbis", "aarch64": "bin/orbis" },
        "product": {
            "commit": "0".repeat(40), "runtipi": "v4.13.0",
            "images": { "core": image(core), "database": image("db:2"), "proxy": image(proxy) },
        },
    });
    fs::write(directory.join("manifest.json"), manifest.to_string()).unwrap();
    let mut file = Vec::new();
    pack(&directory, None, &mut file).unwrap();
    unpack(&file[..], &Place::under(base).releases(), &[], Trust::Anyone).unwrap()
}

impl Lab {
    fn new() -> Option<Self> {
        let socket = common::socket()?;
        let base = std::env::temp_dir().join(format!("orbis-update-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let lab = Self::at(base, socket);
        fs::create_dir_all(&lab.place.units).unwrap();
        clear();
        let sleep = "trap 'exit 0' TERM; sleep 1000 & wait";
        image(
            "localhost/orbis-lab-db:1",
            &format!("ENV PG_MAJOR=17\nCMD touch /var/lib/postgresql/data/db1; {sleep}"),
        );
        image(
            "localhost/orbis-lab-db:2",
            &format!(
                "ENV PG_MAJOR=17\nRUN echo '#!/bin/sh' > /bin/pg_isready && chmod 755 /bin/pg_isready\nCMD touch /var/lib/postgresql/data/db2; {sleep}"
            ),
        );
        image(
            "localhost/orbis-lab-core:1",
            &format!("ENV MODE=one\nCMD touch /data/state/core1; {sleep}"),
        );
        image(
            "localhost/orbis-lab-core:2",
            &format!(
                "ENV MODE=two\nRUN echo '#!/bin/sh' > /bin/curl && chmod 755 /bin/curl\nCMD touch /data/state/core2; {sleep}"
            ),
        );
        image("localhost/orbis-lab-core:bad", "CMD touch /data/state/broken && exit 1");
        // The second one leads to the dashboard, but not to Sentinel.
        for (number, console) in [(1, "X-Orbis-Console: 1"), (2, "X-Nothing: 1")] {
            let answer = format!(
                "read method path rest; while read -r line && [ ${{#line}} -gt 1 ]; do :; done; echo HTTP/1.1 200 OK; [ $path != /recovery/ ] || echo {console}; echo; echo ok"
            );
            image(
                &format!("localhost/orbis-lab-web:{number}"),
                &format!(
                    "RUN echo '#!/bin/sh' > /answer && echo '{answer}' >> /answer && chmod 755 /answer\n\
                     CMD trap 'exit 0' TERM; nc -ll -p 80 -e /answer & wait"
                ),
            );
        }
        Some(lab)
    }

    fn at(base: PathBuf, socket: PathBuf) -> Self {
        Self {
            root: base.join("home/me/runtipi"),
            docker: Docker::at(&socket),
            place: Place::under(&base),
            base,
        }
    }

    /// An installation as Beta 1 left it, with a setting of the owner's own.
    fn old(&self) {
        for name in ["data/postgres", "state", "traefik"] {
            fs::create_dir_all(self.root.join(name)).unwrap();
        }
        fs::write(self.root.join("data/postgres/PG_VERSION"), "17\n").unwrap();
        fs::write(self.root.join(".env"), "TIPI_VERSION='v4.12.0'\nMINE=1\n").unwrap();
        fs::write(self.root.join("docker-compose.yml"), "mine").unwrap();
        podman(&["network", "create", "runtipi_tipi_main_network"]);
        let bind = |from: &str, to: &str| format!("-v={}:{to}", self.root.join(from).display());
        let port = format!("-p={PORT}:80");
        for (name, image, extra) in [
            (
                DATABASE,
                "db:1",
                vec![bind("data/postgres", "/var/lib/postgresql/data")],
            ),
            (CORE, "core:1", vec![bind("state", "/data/state"), "-e=MINE=yes".into()]),
            (PROXY, "web:1", vec![port]),
        ] {
            let directory = format!("com.docker.compose.project.working_dir={}", self.root.display());
            let service = format!("com.docker.compose.service={name}");
            let image = format!("localhost/orbis-lab-{image}");
            let mut arguments = vec!["run", "-d", "--name", name, "--network", "runtipi_tipi_main_network"];
            arguments.extend([
                "--label",
                "com.docker.compose.project=runtipi",
                "--label",
                &directory,
                "--label",
                &service,
            ]);
            arguments.extend(extra.iter().map(String::as_str));
            arguments.push(&image);
            assert!(!podman(&arguments).is_empty(), "{name}");
        }
        bystander(
            &[
                "run",
                "-d",
                "--network",
                "runtipi_tipi_main_network",
                "--label",
                "runtipi.managed=true",
                "--label",
                "runtipi.appurn=lab:store",
            ],
            "lab-app",
        );
        fs::create_dir_all(self.place.command.parent().unwrap()).unwrap();
        fs::write(&self.place.command, "old command").unwrap();
        fs::write(self.place.units.join("orbis-sentinel.service"), "old unit").unwrap();
        for _ in 0..50 {
            if self.root.join("state/core1").exists() && self.root.join("data/postgres/db1").exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("the old version did not start");
    }

    fn install(&self, units: &FakeUnits, package: &Package, id: &str) -> io::Result<()> {
        self.install_to(None, units, package, id)
    }

    fn install_to(&self, root: Option<PathBuf>, units: &FakeUnits, package: &Package, id: &str) -> io::Result<()> {
        self.place.create()?;
        let installer = Installer {
            place: &self.place,
            docker: &self.docker,
            units,
            package,
            patience: Duration::from_secs(6),
        };
        let turn = Turn::take(&self.place.state, Duration::from_secs(5))?.expect("nobody else works");
        let mut record = turn.begin(describe_change(&self.place, package, id))?;
        let wanted = Wanted {
            address: "127.0.0.1".into(),
            http: Some(PORT),
            https: Some(18443),
        };
        installer.install(&mut record, root, &wanted)
    }

    fn last(&self) -> Change {
        assert!(read(&self.place.state).unwrap().is_none(), "the change is settled");
        serde_json::from_slice(&fs::read(self.place.state.join(LAST)).unwrap()).unwrap()
    }

    fn ids(&self) -> Vec<String> {
        [DATABASE, CORE, PROXY, "lab-app"]
            .iter()
            .map(|&name| {
                let format = if name == "lab-app" {
                    "{{.Id}} {{.State.Status}} {{.State.StartedAt}}"
                } else {
                    "{{.Id}} {{.State.Status}}"
                };
                podman(&["inspect", "-f", format, name])
            })
            .collect()
    }

    fn assert_old(&self, before: &[String]) {
        assert_eq!(self.ids(), before, "the same containers run again");
        for name in ["data/postgres/db2", "state/core2", "state/broken", "orbis-compose.yml"] {
            assert!(!self.root.join(name).exists(), "{name}");
        }
        assert!(fs::read_to_string(self.root.join(".env")).unwrap().contains("v4.12.0"));
        assert_eq!(fs::read_to_string(&self.place.command).unwrap(), "old command");
        assert_eq!(
            fs::read_to_string(self.place.units.join("orbis-sentinel.service")).unwrap(),
            "old unit"
        );
        assert!(!self.place.units.join("orbis-guard.service").exists());
        assert!(
            fs::read_dir(self.root.join("data")).unwrap().count() == 1,
            "no copies are left"
        );
        assert_eq!(podman(&["ps", "-aq", "--filter", "name=-before-"]), "");
        let last = self.last();
        assert_eq!((last.state, last.notes.len()), (State::Undone, 0), "{:?}", last.notes);
    }
}

#[test]
fn an_installer_that_dies() {
    let Some(base) = std::env::var_os("ORBIS_LAB_BASE").map(PathBuf::from) else {
        return;
    };
    let lab = std::mem::ManuallyDrop::new(Lab::at(base, std::env::var_os("ORBIS_LAB_DOCKER").unwrap().into()));
    let at = std::env::var("ORBIS_LAB_CRASH").unwrap();
    let units = FakeUnits {
        // As a power cut would.
        hook: Some(Arc::new({
            let at = at.clone();
            move |call: &str| {
                if call.contains(&at) {
                    std::process::abort();
                }
            }
        })),
        ..Default::default()
    };
    units.active.lock().unwrap().push("orbis-host.service".to_owned());
    let good = Package::open(Path::new(&std::env::var_os("ORBIS_LAB_RELEASE").unwrap())).unwrap();
    if at == "replaced" {
        let docker = Docker::at(std::env::var_os("ORBIS_LAB_DOCKER").unwrap());
        std::thread::spawn(move || {
            while docker.inspect(&format!("{CORE}-before-cut")).is_err() || docker.inspect(CORE).is_err() {
                std::thread::sleep(Duration::from_millis(5));
            }
            std::process::abort();
        });
    }
    let _ = lab.install(&units, &good, "cut");
}

#[test]
fn installs_over_anything_and_always_ends_with_a_working_version() {
    let Some(lab) = Lab::new() else { return };
    lab.old();
    let before = lab.ids();
    let host = "orbis-host.service".to_owned();
    let units = FakeUnits::default();
    units.active.lock().unwrap().push(host.clone());

    let error = lab
        .install(&units, &package(&lab.base, "9.0.0", "core:bad"), "bad")
        .unwrap_err()
        .to_string();
    assert!(error.contains("Orbis started but"), "{error}");
    lab.assert_old(&before);
    assert_eq!(lab.last().reason.as_deref(), Some(error.as_str()));
    assert!(units.active.lock().unwrap().contains(&host));

    let good = package(&lab.base, "9.0.1", "core:2");
    for at in ["sysusers", "enable", "start orbis-guard.socket", "replaced"] {
        let ended = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "an_installer_that_dies", "--nocapture"])
            .envs([
                ("ORBIS_LAB_BASE", lab.base.as_os_str()),
                ("ORBIS_LAB_CRASH", at.as_ref()),
            ])
            .env("ORBIS_LAB_RELEASE", &good.directory)
            .output()
            .unwrap();
        assert_eq!(
            std::os::unix::process::ExitStatusExt::signal(&ended.status),
            Some(libc::SIGABRT),
            "{at}: {ended:?}"
        );
        rescue(&lab.place, &lab.docker, &units, "The power went out.").unwrap();
        println!("went back after dying at {at}");
        lab.assert_old(&before);
    }

    // Beta 1 was shut down with an app, and somebody else uses names that look like ours.
    let stopped = bystander(&["create"], "lab-app-stopped");
    let list = lab.place.state.with_file_name("orbis-cli");
    fs::create_dir_all(&list).unwrap();
    fs::write(
        list.join("resume.json"),
        json!({ "units": [], "apps": [stopped], "docker": ["x"] }).to_string(),
    )
    .unwrap();
    for name in ["runtipi-before-test", "runtipi-queue", "orbis-retained-mine"] {
        bystander(&["run", "-d"], name);
    }
    let forgotten = [
        ("orbis-retained-one-responder", "io.orbis.restore.role=responder"),
        ("orbis-controller-probe-two", "io.orbis.controller-probe=two"),
        (
            "orbis-proxy-original-three",
            "com.docker.compose.service=runtipi-reverse-proxy",
        ),
    ];
    for (name, label) in forgotten {
        bystander(&["create", "--label", label], name);
    }
    lab.install(&units, &good, "good").unwrap();
    assert_eq!(lab.last().state, State::Complete);
    let state = |name: &str| podman(&["inspect", "-f", "{{.State.Status}}", name]);
    for (name, _) in forgotten {
        assert_eq!(
            podman(&["ps", "-aq", "--filter", &format!("name={name}")]),
            "",
            "{name}"
        );
    }
    for name in [
        "runtipi-before-test",
        "runtipi-queue",
        "orbis-retained-mine",
        "lab-app-stopped",
    ] {
        assert_eq!(state(name), "running", "{name}");
        podman(&["rm", "-f", "-t", "0", name]);
    }
    assert!(!list.exists() && !lab.place.state.join("waiting-apps.json").exists());
    let after = lab.ids();
    assert_ne!(after[..2], before[..2]);
    assert_eq!(after[2..], before[2..], "the proxy and apps were never touched");
    for name in ["data/postgres/db1", "data/postgres/db2", "state/core1", "state/core2"] {
        assert!(lab.root.join(name).exists(), "{name}");
    }
    let environment = podman(&["exec", CORE, "env"]);
    for line in ["MINE=yes", "MODE=two", "ORBIS_VERSION=v9.0.1", "TIPI_VERSION=v4.13.0"] {
        assert!(environment.lines().any(|one| one == line), "{line} in {environment}");
    }
    let settings = fs::read_to_string(lab.root.join(".env")).unwrap();
    assert_eq!(
        settings,
        "TIPI_VERSION='v4.13.0'\nMINE=1\nNGINX_PORT='18080'\nNGINX_PORT_SSL='443'\nORBIS_LISTEN_IP='0.0.0.0'\n\
         RUNTIPI_FORWARD_AUTH_URL='http://runtipi:3000/api/auth/traefik'\n"
    );
    assert_eq!(podman(&["ps", "-aq", "--filter", "name=-before-"]), "");
    assert_eq!(fs::read_dir(lab.root.join("data")).unwrap().count(), 1);

    // The database stays the same container here, so it runs until its data goes back.
    lab.install(&units, &package(&lab.base, "9.0.3", "core:bad"), "bad-again")
        .unwrap_err();
    assert_eq!(lab.ids(), after, "the same containers run again");
    assert!(!lab.root.join("state/broken").exists());
    assert_eq!(lab.last().notes, Vec::<String>::new());

    // The same version again repairs a missing service and leaves the rest of the data alone.
    podman(&["rm", "-f", "-t", "0", CORE]);
    lab.install(&units, &good, "again").unwrap();
    assert_eq!(lab.ids()[3], before[3], "reinstalling never restarted the app");
    assert!(podman(&["exec", CORE, "env"]).contains("ORBIS_VERSION=v9.0.1"));

    clear();
    fs::remove_dir_all(&lab.root).unwrap();
    fs::remove_file(&lab.place.settings).unwrap();
    let server = lab.place.program.join("server");
    let inside = lab.place.releases().join("data");
    let error = lab
        .install_to(Some(inside.clone()), &units, &good, "inside")
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("Choose another directory") && !inside.exists(),
        "{error}"
    );
    let stranger = bystander(&["create"], DATABASE);
    let bad = package(&lab.base, "9.0.2", "core:bad");
    let error = lab.install(&units, &bad, "taken").unwrap_err().to_string();
    assert!(error.contains("already called runtipi-db"), "{error}");
    assert_eq!(podman(&["inspect", "-f", "{{.Id}}", DATABASE]), stranger);
    podman(&["rm", DATABASE]);
    lab.install(&units, &bad, "new-bad").unwrap_err();
    let alone = package_with(&lab.base, "9.0.4", "core:2", "web:2");
    let error = lab.install(&units, &alone, "alone").unwrap_err().to_string();
    assert!(error.contains("Sentinel does not answer"), "{error}");
    assert!(!server.exists() && podman(&["ps", "-aq", "--filter", "name=runtipi"]).is_empty());
    lab.install(&units, &good, "new").unwrap();
    assert!(server.join("data/postgres/db2").exists() && server.join("state/core2").exists());
    let secret = fs::read_to_string(server.join(".env")).unwrap();
    let secret = secret
        .lines()
        .find(|line| line.starts_with("POSTGRES_PASSWORD="))
        .unwrap()
        .replace('\'', "");
    assert!(podman(&["exec", DATABASE, "env"]).contains(&secret) && podman(&["exec", CORE, "env"]).contains(&secret));

    // Sentinel was away before too, and the page of Beta 1 answers in its place.
    podman(&["rm", "-f", "-t", "0", PROXY]);
    let port = format!("-p={PORT}:80");
    let mut words = vec!["run", "-d", "--name", PROXY, "--network", "runtipi_tipi_main_network"];
    let labels = ["project=runtipi", "service=runtipi-reverse-proxy"].map(|one| format!("com.docker.compose.{one}"));
    words.extend(labels.iter().flat_map(|label| ["--label", label]));
    words.extend([port.as_str(), "localhost/orbis-lab-web:2"]);
    let old = podman(&words);
    let page = "orbis-sentinel-console";
    bystander(&["run", "-d", "--label", "io.orbis.sentinel.console=1"], page);
    let proxy = || podman(&["inspect", "-f", "{{.Id}} {{.State.Status}}", PROXY]);
    let bad = package_with(&lab.base, "9.0.5", "core:bad", "web:2");
    lab.install(&units, &bad, "away-bad").unwrap_err();
    assert_eq!((proxy(), state(page)), (format!("{old} running"), "running".into()));
    assert_eq!(lab.last().notes, Vec::<String>::new());
    lab.install(&units, &alone, "away").unwrap();
    let last = lab.last();
    assert_eq!((last.state, last.notes.len()), (State::Complete, 1), "{:?}", last.notes);
    assert!(last.notes[0].contains("Sentinel does not answer"), "{:?}", last.notes);
    assert_eq!(proxy(), format!("{old} running"));
    assert_eq!(podman(&["ps", "-aq", "--filter", &format!("name={page}")]), "");
}
