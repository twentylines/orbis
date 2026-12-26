//! Runs against real containers when ORBIS_LAB_DOCKER names a disposable Docker API socket.
//! systemd is always faked, so these tests can never touch services on the machine running them.

use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use orbis::docker::Docker;
use orbis::guard::{Guard, Setup};
use orbis::http;
use orbis::power::{CORE, DATABASE, Orbis, PROXY};
use serde_json::{Value, json};

mod common;
use common::{FakeUnits, podman};

const IMAGE: &str = "docker.io/library/busybox:1.37";
const HTTP: &str = "18080";
const HTTPS: &str = "18443";
const STUBBORN: &str = "trap '' TERM INT; while :; do sleep 1; done";

/// Stands in for orbis-door.socket with the real program behind it.
struct Door {
    root: PathBuf,
    child: Option<Child>,
}

impl Door {
    fn open(&mut self) {
        self.child = Command::new("systemd-socket-activate")
            .args(["-l", HTTP, "-l", HTTPS, "--fdname=http:https"])
            .arg(format!(
                "-EORBIS_GUARD_SOCKET={}",
                self.root.join("guard.sock").display()
            ))
            .arg(format!("-ECREDENTIALS_DIRECTORY={}", self.root.display()))
            .args([env!("CARGO_BIN_EXE_orbis"), "door"])
            .stderr(Stdio::null())
            .spawn()
            .ok();
    }

    fn close(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for Door {
    fn drop(&mut self) {
        self.close();
    }
}

fn called(units: &FakeUnits, text: &str) -> bool {
    units.calls.lock().unwrap().iter().any(|call| call.contains(text))
}

/// Opens and closes the door as systemd would.
fn with_door(door: Door) -> FakeUnits {
    let door = Mutex::new(door);
    let hook = move |call: &str| {
        if call == "start orbis-door.socket" {
            door.lock().unwrap().open();
        } else if call.starts_with("stop orbis-door") {
            door.lock().unwrap().close();
        }
    };
    FakeUnits {
        hook: Some(Arc::new(hook)),
        ..Default::default()
    }
}

struct Lab {
    socket: PathBuf,
    root: PathBuf,
}

impl Lab {
    fn new() -> Option<Self> {
        let socket = common::socket()?;
        let root = std::env::temp_dir().join(format!("orbis-lab-{}", std::process::id()));
        std::fs::create_dir_all(root.join("state/auth")).unwrap();
        let lab = Self { socket, root };
        lab.clear();
        Some(lab)
    }

    fn clear(&self) {
        podman(&["rm", "-f", "-t", "0", CORE, DATABASE, PROXY, "lab-app"]);
    }

    fn service(&self, name: &str, script: &str) {
        self.start(name, &[], &[IMAGE, "sh", "-c", script]);
    }

    fn start(&self, name: &str, options: &[&str], program: &[&str]) {
        let labels = [
            "project=runtipi".to_owned(),
            format!("service={name}"),
            format!("project.working_dir={}", self.root.display()),
        ];
        let labels = labels.map(|label| format!("--label=com.docker.compose.{label}"));
        let mut arguments = vec!["run", "-d", "--name", name];
        arguments.extend(labels.iter().map(String::as_str));
        arguments.extend(options.iter().chain(program));
        assert!(!podman(&arguments).is_empty());
    }

    /// The proxy Orbis ships, with the ports and certificate it has in a real installation.
    fn proxy(&self) {
        let ports = [format!("-p={HTTP}:80"), format!("-p={HTTPS}:443")];
        let settings = format!("-v={}:/etc/traefik:z", self.root.join("traefik").display());
        self.start(
            PROXY,
            &[&ports[0], &ports[1], &settings],
            &[
                "localhost/orbis-lab-traefik:1",
                "--entrypoints.web.address=:80",
                "--providers.file.directory=/etc/traefik/dynamic",
                "--entrypoints.websecure.address=:443",
                "--ping",
                "--ping.entrypoint=web",
            ],
        );
    }

    fn app(&self) {
        let labels = [
            "--label=runtipi.managed=true",
            "--label=com.docker.compose.project=site_lab",
        ];
        let program = [IMAGE, "sleep", "600"];
        let arguments = [&["run", "-d", "--name", "lab-app"][..], &labels, &program].concat();
        assert!(!podman(&arguments).is_empty());
    }

    /// Recovery as systemd would run it. The path is its socket.
    fn guard(&self, units: &FakeUnits) -> PathBuf {
        let socket = self.root.join("guard.sock");
        let _ = std::fs::remove_file(&socket);
        let listener = UnixListener::bind(&socket).unwrap();
        let guard = Guard::new(Setup {
            root: self.root.clone(),
            state: self.root.clone(),
            docker: Docker::at(&self.socket),
            units: Box::new(units.clone()),
            grace: 1,
            certificates: self.root.join("certificates"),
            place: orbis::place::Place {
                state: self.root.clone(),
                ..orbis::place::Place::under(&self.root)
            },
            releases: orbis::releases::Releases::new(None),
            backups: orbis::backup::Backups::new(
                &self.root,
                self.root.clone(),
                Docker::at(&self.socket),
                Box::new(units.clone()),
                "/x".into(),
            ),
        });
        std::thread::spawn(move || guard.run(listener, false));
        socket
    }

    fn all_are(&self, state: &str) -> bool {
        [CORE, DATABASE, PROXY].iter().all(|name| self.state(name) == state)
    }

    fn state(&self, name: &str) -> String {
        podman(&["inspect", "-f", "{{.State.Status}}", name])
    }

    fn started(&self, name: &str) -> String {
        podman(&["inspect", "-f", "{{.State.StartedAt}}", name])
    }
}

impl Drop for Lab {
    fn drop(&mut self) {
        self.clear();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn wait(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while !ready() {
        assert!(Instant::now() < deadline, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn power_works_whatever_is_broken() {
    let Some(lab) = Lab::new() else { return };
    let docker = Docker::at(&lab.socket);
    let host = "orbis-host.service".to_owned();
    let worker = "orbis-upgrade-12345678-1234-4234-8234-123456789abc.service".to_owned();
    for name in [CORE, DATABASE, PROXY] {
        lab.service(name, STUBBORN);
    }
    lab.app();
    let app = lab.started("lab-app");
    std::fs::write(lab.root.join("resume.json"), "{damaged").unwrap();

    let units = FakeUnits {
        active: Arc::new(Mutex::new(vec![host.clone(), worker.clone()])),
        ..Default::default()
    };
    let orbis = |units| Orbis {
        docker: &docker,
        units,
        root: Some(lab.root.clone()),
        state: lab.root.clone(),
        grace: 1,
    };
    let started = Instant::now();
    let outcome = orbis(&units).shut_down(|_| ());
    assert!(
        outcome.complete() && outcome.notes.is_empty(),
        "{:?} {:?}",
        outcome.notes,
        outcome.survivors
    );
    assert!(started.elapsed() < Duration::from_secs(15));
    assert!(lab.all_are("exited"));
    assert!(called(&units, &worker) && called(&units, &host));
    assert_eq!(
        (lab.state("lab-app").as_str(), lab.started("lab-app")),
        ("running", app.clone())
    );

    orbis(&units).start(|_| ()).unwrap();
    assert!(lab.all_are("running"));
    assert!(!lab.root.join("resume.json").exists());

    // Everything down, including systemd: restart still brings the stack back.
    podman(&["kill", CORE, DATABASE, PROXY]);
    let broken = FakeUnits {
        broken: true,
        ..Default::default()
    };
    orbis(&broken).restart(|_| ()).unwrap();
    assert!(lab.all_are("running"));
    let outcome = orbis(&broken).shut_down(|_| ());
    assert!(outcome.complete() && !outcome.notes.is_empty());
    assert_eq!(lab.started("lab-app"), app);

    orbis(&units).start(|_| ()).unwrap();
    only_what_lost_docker_is_restarted(&lab, &orbis(&units));
    assert_eq!(lab.started("lab-app"), app);

    podman(&["rm", "-f", DATABASE]);
    let error = orbis(&units).start(|_| ()).unwrap_err().to_string();
    assert!(error.contains("runtipi-db is missing"), "{error}");
    lab.service(DATABASE, STUBBORN);

    sentinel_works_without_the_dashboard(&lab, app.clone());
    the_usual_address_survives_a_dead_proxy(&lab, app);
}

fn only_what_lost_docker_is_restarted(lab: &Lab, orbis: &Orbis) {
    let socket = lab.root.join("old.sock");
    std::fs::write(&socket, "").unwrap();
    podman(&["rm", "-f", PROXY]);
    let volume = format!("--volume={}:/var/run/docker.sock:ro", socket.display());
    lab.start(
        PROXY,
        &[&volume, "--security-opt=label=disable"],
        &[IMAGE, "sh", "-c", STUBBORN],
    );
    let times = || [CORE, DATABASE, PROXY].map(|name| lab.started(name));
    let before = times();
    orbis.after_boot().unwrap();
    assert_eq!(times(), before);

    std::fs::remove_file(&socket).unwrap();
    std::fs::write(&socket, "").unwrap();
    orbis.after_boot().unwrap();
    let after = times();
    assert_eq!(after[..2], before[..2]);
    assert_ne!(after[2], before[2]);
    orbis.after_boot().unwrap();
    assert_eq!(times(), after);
}

fn sentinel_works_without_the_dashboard(lab: &Lab, app: String) {
    std::fs::write(
        lab.root.join(".env"),
        "RUNTIPI_VERSION=v0.9.15\nJWT_SECRET=fixture-jwt-secret\n",
    )
    .unwrap();
    let mut accounts: Value = serde_json::from_str(include_str!("fixtures/recovery.json")).unwrap();
    accounts["operators"][0]["totp"] = Value::Null;
    std::fs::write(lab.root.join("state/auth/recovery.json"), accounts.to_string()).unwrap();
    let units = FakeUnits::default();
    let socket = lab.guard(&units);
    let call = |method: &str, path: &str, body: Option<Value>| {
        let reply = http::call(
            &socket,
            method,
            path,
            &[],
            body.as_ref(),
            65536,
            Duration::from_secs(20),
        )
        .unwrap();
        (reply.status, reply.json().unwrap_or(Value::Null))
    };

    let (status, body) = call("GET", "/status", None);
    assert_eq!(
        (status, &body["job"], &body["currentTag"]),
        (200, &Value::Null, &Value::Null)
    );
    assert!(body["coreState"].is_string());
    for action in [
        "restart-orbis",
        "stop-orbis",
        "restart",
        "shutdown",
        "uninstall",
        "suspend",
        "interrupt",
        "recover",
    ] {
        assert_eq!(
            call("POST", "/control", Some(json!({ "action": action, "force": true }))).0,
            401
        );
    }
    assert_eq!(call("POST", "/unlock", Some(json!({ "password": "wrong" }))).0, 400);
    let (status, body) = call("POST", "/unlock", Some(json!({ "password": "fixture password" })));
    assert_eq!(status, 200);
    let token = body["recoveryToken"].as_str().unwrap().to_owned();
    let press = |action: &str, confirmation: Option<&str>| {
        let body = json!({ "action": action, "recoveryToken": token, "confirmation": confirmation, "force": true });
        call("POST", "/control", Some(body)).0
    };
    let (status, body) = call("POST", "/status", Some(json!({ "recoveryToken": token })));
    // The machine that runs this may have an Orbis of its own.
    let installed = format!("v{}", orbis::cli::installed(&lab.root));
    assert_eq!((status, &body["currentTag"]), (200, &json!(installed)));
    assert_eq!(press("format-disk", None), 400);
    assert_eq!(press("stop-orbis", None), 400, "needs the confirmation");

    assert_eq!(press("restart-orbis", None), 202);
    wait("the stack to return", || lab.all_are("running"));
    assert_eq!(call("POST", "/door", None).1["open"], false, "the proxy is running");

    assert_eq!(press("stop-orbis", Some("SHUT DOWN ORBIS")), 202);
    wait("the stack to stop", || lab.all_are("exited"));
    let command = orbis::hold::wait(&lab.root, || ()).unwrap();
    assert_eq!(call("POST", "/door", None).1["open"], false, "a command is working");
    drop(command);
    let door = call("POST", "/door", None).1;
    assert_eq!(door, json!({ "open": true }), "a deliberate stop is not repaired");
    assert!(called(&units, "start orbis-door.socket"));

    let notice = || std::fs::read_to_string(lab.root.join("state/power.json")).unwrap();
    assert!(notice().contains("stop-orbis"));

    assert_eq!(press("shutdown", None), 202);
    wait("the power request", || called(&units, "power ShutDown"));
    assert!(notice().contains("shutdown"));
    assert_eq!(call("POST", "/lock", Some(json!({ "recoveryToken": token }))).0, 204);
    assert_eq!(press("restart-orbis", None), 401);
    assert_eq!(lab.started("lab-app"), app, "the app was never touched");
}

fn curl(arguments: &[&str]) -> (u16, String) {
    let output = Command::new("curl")
        .args(["-sk", "--compressed", "-m", "8", "-w", "\n%{http_code}"])
        .args(arguments)
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stdout).into_owned();
    let (body, code) = text.rsplit_once('\n').unwrap_or_default();
    (code.parse().unwrap_or(0), body.to_owned())
}

fn the_usual_address_survives_a_dead_proxy(lab: &Lab, app: String) {
    let _ = std::fs::remove_file(lab.root.join("resume.json"));
    podman(&["rm", "-f", "-t", "0", PROXY]);
    std::fs::create_dir_all(lab.root.join("traefik/dynamic")).unwrap();
    let environment = lab.root.join(".env");
    let settings = std::fs::read_to_string(&environment).unwrap();
    std::fs::write(&environment, format!("{settings}\nLOCAL_DOMAIN=orbis.lan\n")).unwrap();
    lab.proxy();
    podman(&["start", DATABASE]);
    let tls = lab.root.join("traefik/tls");
    std::fs::create_dir_all(&tls).unwrap();
    let made = Command::new("openssl")
        .args([
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-days",
            "2",
        ])
        .args([
            "-subj",
            "/CN=orbis.lan",
            "-keyout",
            tls.join("key.pem").to_str().unwrap(),
        ])
        .args(["-out", tls.join("cert.pem").to_str().unwrap()])
        .output()
        .unwrap();
    assert!(made.status.success());

    let units = with_door(Door {
        root: lab.root.clone(),
        child: None,
    });
    let socket = lab.guard(&units);
    let sentinel = Command::new(env!("CARGO_BIN_EXE_orbis"))
        .arg("sentinel")
        .env("ORBIS_GUARD_SOCKET", &socket)
        .env("ORBIS_SENTINEL_SOCKET", lab.root.join("api.sock"))
        .env("ORBIS_HTTP_ADDRESS", format!("127.0.0.1:{HTTP}"))
        .spawn();
    let sentinel = Process(sentinel.unwrap());
    let address = format!("http://127.0.0.1:{HTTP}/");
    let ping = format!("{address}ping");
    wait("the proxy", || curl(&[&ping]).1 == "OK");
    let page = format!("{address}recovery/");
    let name = format!("orbis.lan:{HTTPS}:127.0.0.1");
    let secure_page = format!("https://orbis.lan:{HTTPS}/recovery/");
    wait("Sentinel behind the proxy", || curl(&[&page]).1.contains("Sentinel"));
    assert_eq!(lab.state(CORE), "exited", "the dashboard is not needed for this");
    assert!(curl(&["--resolve", &name, &secure_page]).1.contains("Sentinel"));
    assert_eq!(
        curl(&["-H", "Host: orbis.lan", &address]).0,
        302,
        "a real address moves to HTTPS"
    );
    assert!(
        !curl(&[&format!("{address}sentinel/api/v1/status")])
            .1
            .contains("components"),
        "stays local"
    );

    let crash = Instant::now();
    podman(&["kill", PROXY]);
    wait("the proxy to be repaired", || curl(&[&ping]).1 == "OK");
    println!("proxy repaired {} ms after a crash", crash.elapsed().as_millis());
    std::thread::sleep(Duration::from_secs(4));
    assert!(!called(&units, "orbis-door"), "one crash needs no recovery page");
    assert!(
        curl(&[&page]).1.contains("Sentinel"),
        "and Sentinel moved to the new proxy"
    );

    let crash = Instant::now();
    podman(&["kill", PROXY]);
    wait("Sentinel to answer", || curl(&[&address]).1.contains("Sentinel"));
    println!(
        "Sentinel took over {} ms after a second crash",
        crash.elapsed().as_millis()
    );
    assert_eq!(curl(&["-L", &address]).1.matches("Sentinel").count(), 1);
    let secure = format!("https://127.0.0.1:{HTTPS}");
    assert!(
        curl(&["-L", &secure]).1.contains("Sentinel"),
        "HTTPS uses the proxy certificate"
    );

    let retry = http::call(
        &socket,
        "POST",
        "/door",
        &[],
        Some(&json!({})),
        65536,
        Duration::from_secs(30),
    )
    .unwrap();
    assert_eq!(retry.json().unwrap(), json!({ "open": false, "repaired": true }));
    wait("the proxy to return on its own", || curl(&[&ping]).1 == "OK");

    std::thread::sleep(Duration::from_secs(4));
    let hang = Instant::now();
    podman(&["kill", "--signal", "STOP", PROXY]);
    wait("Sentinel to replace a frozen proxy", || {
        curl(&["-m", "1", &address]).1.contains("Sentinel")
    });
    println!(
        "Sentinel took over {} ms after the proxy froze",
        hang.elapsed().as_millis()
    );

    let post = |path: &str, body: &str| {
        curl(&[
            "-H",
            "Content-Type: application/json",
            "-d",
            body,
            &format!("{secure}/recovery/api/{path}"),
        ])
    };
    let (status, body) = post("unlock", r#"{"password":"fixture password"}"#);
    assert_eq!(status, 200, "{body}");
    let token = serde_json::from_str::<Value>(&body).unwrap()["recoveryToken"]
        .as_str()
        .unwrap()
        .to_owned();
    let pressed = Instant::now();
    assert_eq!(
        post(
            "control",
            &json!({ "action": "restart-orbis", "recoveryToken": token }).to_string()
        )
        .0,
        202
    );
    wait("the proxy to return", || curl(&[&ping]).1 == "OK");
    println!(
        "Orbis answered {} ms after pressing Restart",
        pressed.elapsed().as_millis()
    );
    assert_eq!(lab.state(CORE), "running");
    assert_eq!(lab.started("lab-app"), app);
    let memory = std::fs::read_to_string(format!("/proc/{}/status", sentinel.0.id())).unwrap();
    println!(
        "Sentinel {}",
        memory.lines().find(|line| line.starts_with("RssAnon")).unwrap()
    );
}

#[test]
fn history_restores_a_containers_bind_and_volume() {
    use orbis::backup::Worker;
    use orbis::change::{Change, Turn};
    use orbis::history::keeper;
    use orbis::place::Place;
    use orbis::restore::{Restorer, Source};
    use std::fs;

    let Some(socket) = common::socket() else { return };
    let name = format!("history-lab-{}", std::process::id());
    let root = std::env::temp_dir().join(&name);
    let data = root.join("app-data/lab/example");
    let place = Place::under(&root);
    fs::create_dir_all(root.join("state")).unwrap();
    fs::create_dir_all(&place.state).unwrap();
    fs::create_dir_all(&data).unwrap();
    let container = podman(&[
        "run",
        "-d",
        "--name",
        &name,
        "--label=runtipi.managed=true",
        "--label=runtipi.appurn=example:lab",
        "-v",
        &format!("{}:/data", data.display()),
        "-v",
        &format!("{name}:/storage"),
        IMAGE,
        "sh",
        "-c",
        "trap 'exit 0' TERM; while :; do sleep 1; done",
    ]);
    assert!(!container.is_empty());
    let result = std::panic::catch_unwind(|| {
        let docker = Docker::at(&socket);
        let worker = Worker {
            root: root.clone(),
            state: place.state.clone(),
            docker: &docker,
        };
        let write = |value: &str| {
            let cmd = format!("echo {value} >/data/a && echo {value} >/storage/b && echo ok");
            assert_eq!(podman(&["exec", &container, "sh", "-c", &cmd]), "ok");
        };
        write("then");
        let app = "example:lab";
        let known = keeper::read_app(&worker, app, "then").unwrap();
        docker.halt(&container, 2).unwrap();
        keeper::keep_app(&worker, app, "then", known).unwrap();
        docker.start(&container).unwrap();
        write("now");
        let extra = json!({"kind":"restore", "backup":"then", "root":root, "app":app});
        let turn = Turn::take(&place.state, Duration::from_secs(1)).unwrap().unwrap();
        drop(turn.begin(Change::new("now", None, "1.0.0", extra)).unwrap());
        let restorer = Restorer {
            place: &place,
            docker: &docker,
            units: &FakeUnits::default(),
            root: root.clone(),
            patience: Duration::from_secs(5),
        };
        restorer.run(&Source::Moment("then")).unwrap();
        assert_eq!(
            podman(&["exec", &container, "cat", "/data/a", "/storage/b"]),
            "then\nthen"
        );
        let saved = keeper::Moment::open(&root, &place.state, "now").unwrap();
        let to = root.join("before");
        fs::create_dir(&to).unwrap();
        saved.unpack_app(app, &to, &mut |_| Ok(())).unwrap();
        for file in ["data/a".to_owned(), format!("volume.{name}/b")] {
            assert_eq!(fs::read_to_string(to.join(file)).unwrap(), "now\n");
        }
    });
    podman(&["rm", "-f", "-t", "0", &container]);
    podman(&["volume", "rm", &name]);
    fs::remove_dir_all(root).unwrap();
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}
