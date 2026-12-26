//! Docker and systemd as far as tests without containers need them.

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::docker::Docker;
use crate::http::{Request, Response, refuse};
use crate::json::Json;
use crate::package;
use crate::power::{CORE, PROXY};
use crate::systemd::{HostPower, Units};

/// What happens at one of the places where this thread writes something down or asks Docker for something.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    /// The power goes.
    Cut,
    /// It fails this many times.
    Fail(usize),
}

thread_local! {
    static PLAN: Cell<(usize, Option<(usize, Fault)>)> = const { Cell::new((0, None)) };
}

struct Cut;

/// The end of a run that was cut short. No code after the cut runs, except for what lets go of locks.
pub fn point() -> io::Result<()> {
    let (passed, plan) = PLAN.get();
    PLAN.set((passed + 1, plan));
    match plan {
        Some((at, Fault::Cut)) if passed == at => std::panic::resume_unwind(Box::new(Cut)),
        Some((at, Fault::Fail(times))) if (at..at + times).contains(&passed) => {
            Err(io::Error::other(format!("fault {passed}")))
        }
        _ => Ok(()),
    }
}

/// A cut is no mistake that the program could still do something about.
pub fn uncut(panic: Box<dyn std::any::Any + Send>) -> Box<dyn std::any::Any + Send> {
    if panic.is::<Cut>() {
        std::panic::resume_unwind(panic);
    }
    panic
}

static MOUNTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// From here on this directory counts as a disk of its own.
pub fn mount(path: &Path) {
    crate::files::locked(&MOUNTS).push(path.to_owned());
}

pub fn mounted() -> Vec<PathBuf> {
    crate::files::locked(&MOUNTS).clone()
}

/// A place where something is mounted cannot be moved.
pub fn hold_mounts(paths: &[&Path]) -> io::Result<()> {
    if crate::files::locked(&MOUNTS)
        .iter()
        .any(|mount| paths.contains(&mount.as_path()))
    {
        return Err(io::ErrorKind::ResourceBusy.into());
    }
    Ok(())
}

/// Runs this with a fault at one place, counted from the start. Returns how many places it passed, and nothing else if
/// it was cut short.
pub fn faulty<T>(fault: Option<(usize, Fault)>, work: impl FnOnce() -> T) -> (usize, Option<T>) {
    PLAN.set((0, fault));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
    let (passed, _) = PLAN.replace((0, None));
    match result {
        Ok(result) => (passed, Some(result)),
        Err(panic) if panic.is::<Cut>() => (passed, None),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

pub fn cuts<T: Sync>(name: &str, places: usize, cases: &[T], run: impl Fn(usize, &T) + Sync) {
    let next = AtomicUsize::new(0);
    let mut args = std::env::args();
    let threads = args
        .find(|arg| arg == "--test-threads" || arg.starts_with("--test-threads="))
        .and_then(|arg| arg.split_once('=').map(|(_, n)| n.to_owned()).or_else(|| args.next()))
        .or_else(|| std::env::var("RUST_TEST_THREADS").ok())
        .and_then(|n| n.parse::<usize>().ok())
        .unwrap_or_else(|| std::thread::available_parallelism().map_or(1, usize::from));
    let count = places * cases.len();
    let worker = || loop {
        let index = next.fetch_add(1, Ordering::Relaxed);
        if index >= count {
            return;
        }
        run(index / cases.len(), &cases[index % cases.len()]);
    };
    std::thread::scope(|scope| {
        for _ in 1..threads.min(4).min(count) {
            scope.spawn(worker);
        }
        worker();
    });
    println!("{name}: {places} steps, {count} fault runs");
}

/// A socket that knows which containers run and notes what is asked of it.
#[derive(Clone)]
pub struct Fake {
    socket: PathBuf,
    pub running: Arc<Mutex<Vec<String>>>,
    pub calls: Arc<Mutex<Vec<String>>>,
    /// Details of a container beyond whether it runs. Only containers with details are listed.
    pub details: Arc<Mutex<BTreeMap<String, Value>>>,
    /// Names of images and what they stand for.
    pub images: Arc<Mutex<BTreeMap<String, String>>>,
    /// Why a container does not start or cannot be removed, or a program in it fails.
    pub refused: Arc<Mutex<BTreeMap<String, String>>>,
    /// What programs in containers say, by a part of the command.
    pub answers: Arc<Mutex<BTreeMap<String, String>>>,
    /// Nobody can say what runs.
    pub broken: Arc<AtomicBool>,
    pub volumes: Arc<Mutex<BTreeMap<String, Value>>>,
    /// Whether Sentinel answers at the address of [`Fake::web`].
    pub sentinel: Arc<AtomicBool>,
    /// Only containers with details exist. Otherwise every name stands for one.
    whole: bool,
    made: Arc<AtomicUsize>,
    closed: Arc<AtomicBool>,
    ports: Arc<Mutex<Vec<u16>>>,
    /// Told about every call before it counts.
    pub hook: Arc<Mutex<Option<Hook>>>,
}

type Hook = Box<dyn Fn(&str) + Send>;

impl Fake {
    pub fn new(root: &Path, running: &[&str]) -> Self {
        Self::start(root, running, false)
    }

    /// A Docker that starts empty.
    pub fn whole(root: &Path) -> Self {
        Self::start(root, &[], true)
    }

    fn start(root: &Path, running: &[&str], whole: bool) -> Self {
        let fake = Self {
            socket: root.join("docker.sock"),
            running: Arc::new(Mutex::new(running.iter().map(|name| (*name).to_owned()).collect())),
            calls: Arc::default(),
            details: Arc::default(),
            images: Arc::default(),
            refused: Arc::default(),
            answers: Arc::default(),
            broken: Arc::default(),
            volumes: Arc::default(),
            sentinel: Arc::new(AtomicBool::new(true)),
            whole,
            made: Arc::default(),
            closed: Arc::default(),
            ports: Arc::default(),
            hook: Arc::default(),
        };
        let listener = std::os::unix::net::UnixListener::bind(&fake.socket).unwrap();
        let own = fake.clone();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                if own.closed.load(Ordering::SeqCst) {
                    return;
                }
                let deadline = Instant::now() + Duration::from_secs(5);
                let Ok(request) = Request::read(&mut stream, 1 << 20, deadline) else {
                    continue;
                };
                let _ = own.answer(&request).write(&mut stream, false, deadline);
            }
        });
        fake
    }

    /// Ends what answers here, or a test with many servers would keep all of them.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let _ = std::os::unix::net::UnixStream::connect(&self.socket);
        for port in self.ports.lock().unwrap().drain(..) {
            let _ = std::net::TcpStream::connect(("127.0.0.1", port));
        }
    }

    pub fn docker(&self) -> Docker {
        Docker::at(&self.socket)
    }

    pub fn refuse(&self, name: &str, reason: &str) {
        self.refused.lock().unwrap().insert(name.to_owned(), reason.to_owned());
    }

    pub fn took(&self) -> Vec<String> {
        std::mem::take(&mut *self.calls.lock().unwrap())
    }

    /// Creates a container as Docker would, and says how it is called from then on.
    pub fn add(&self, name: &str, body: &Value) -> String {
        let id = format!("{:064x}", self.made.fetch_add(1, Ordering::SeqCst) + 1);
        let binds = body["HostConfig"]["Binds"].each().filter_map(Value::as_str);
        let mounts = binds.map(|bind| {
            let parts: Vec<&str> = bind.split(':').collect();
            let (writable, volume) = (parts.get(2) != Some(&"ro"), !parts[0].starts_with('/'));
            let source = if volume {
                self.volume(parts[0])["Mountpoint"].take()
            } else {
                json!(parts[0])
            };
            let kind = if volume { "volume" } else { "bind" };
            json!({ "Type": kind, "Name": parts[0], "Source": source, "Destination": parts[1], "RW": writable })
        });
        let image = self.images.lock().unwrap().get(body["Image"].text()).cloned();
        let details = json!({
            "Id": id, "Name": format!("/{name}"), "Image": image, "Config": body, "HostConfig": body["HostConfig"],
            "Mounts": mounts.collect::<Vec<_>>(),
        });
        self.details.lock().unwrap().insert(id.clone(), details);
        id
    }

    pub fn volume(&self, name: &str) -> Value {
        let path = self.socket.with_file_name("volumes").join(name).join("_data");
        fs::create_dir_all(&path).unwrap();
        let made = json!({ "Name": name, "Driver": "local", "Mountpoint": path, "Labels": {} });
        self.volumes
            .lock()
            .unwrap()
            .entry(name.to_owned())
            .or_insert(made)
            .clone()
    }

    /// The identifier behind a name, as long as there is such a container.
    pub fn id(&self, name: &str) -> Option<String> {
        let details = self.details.lock().unwrap();
        let named = |one: &Value| one["Name"].text().trim_start_matches('/') == name;
        let known = details.iter().find(|(id, one)| *id == name || named(one));
        known
            .map(|(id, _)| id.clone())
            .or_else(|| (!self.whole).then(|| name.to_owned()))
    }

    pub fn runs(&self, name: &str) -> bool {
        self.id(name)
            .is_some_and(|id| self.running.lock().unwrap().contains(&id))
    }

    /// The usual address of this installation. It answers as long as the containers behind it run.
    pub fn web(&self) -> u16 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        self.ports.lock().unwrap().push(port);
        let own = self.clone();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                if own.closed.load(Ordering::SeqCst) {
                    return;
                }
                let deadline = Instant::now() + Duration::from_secs(5);
                let Ok(request) = Request::read(&mut stream, 0, deadline) else {
                    continue;
                };
                let works = match request.path.as_str() {
                    "/api/health" => own.runs(CORE),
                    _ => own.sentinel.load(Ordering::SeqCst),
                };
                let code = if works && own.runs(PROXY) { 200 } else { 503 };
                let console = if request.path == "/recovery/" {
                    "X-Orbis-Console: 1\r\n"
                } else {
                    ""
                };
                let _ = write!(stream, "HTTP/1.1 {code} x\r\n{console}Content-Length: 0\r\n\r\n");
            }
        });
        port
    }

    fn said(&self) -> Response {
        let calls = self.calls.lock().unwrap();
        let answers = self.answers.lock().unwrap();
        let known = calls.last().and_then(|call| {
            let mut fitting = answers.iter().filter(|(part, _)| call.contains(*part));
            fitting.next().map(|(_, text)| text.clone())
        });
        Response::new(200, "text/plain", known.unwrap_or_default())
    }

    /// PostgreSQL's own tools, as far as they leave files.
    fn run_program(&self, id: &str, words: &[&str]) {
        let target = words.iter().position(|word| *word == "-f").map(|at| words[at + 1]);
        if let (Some(&"pg_dump"), Some(target)) = (words.first(), target) {
            let details = self.details.lock().unwrap();
            for mount in details.get(id).into_iter().flat_map(|one| one["Mounts"].each()) {
                if let Ok(rest) = Path::new(target).strip_prefix(mount["Destination"].text()) {
                    fs::write(Path::new(mount["Source"].text()).join(rest), "dump").unwrap();
                }
            }
        }
    }

    fn answer(&self, request: &Request) -> Response {
        let ok = |value: &Value| Response::json(200, value);
        let missing = |what: &str| Response::json(404, &json!({ "message": format!("No such {what}") }));
        let refused = |name: &str| self.refused.lock().unwrap().get(name).cloned();
        let body = request.json().unwrap_or_default();
        let path = request.path.trim_start_matches('/');
        let (kind, path) = path.split_once('/').unwrap_or((path, ""));
        match (kind, path) {
            ("version", _) => return ok(&json!({ "ApiVersion": "1.47" })),
            ("networks" | "info", _) => return ok(&json!({})),
            ("images", "json") => return ok(&json!([])),
            ("images", image) => {
                return match self.images.lock().unwrap().get(image.trim_end_matches("/json")) {
                    Some(id) => ok(&json!({ "Id": id })),
                    None => missing("image"),
                };
            }
            ("volumes", "") => return ok(&json!({ "Volumes": Vec::from_iter(self.volumes.lock().unwrap().values()) })),
            ("volumes", "create") => {
                self.volume(body["Name"].text());
                let mut volumes = self.volumes.lock().unwrap();
                let made = volumes.get_mut(body["Name"].text()).unwrap();
                made["Labels"] = body["Labels"].clone();
                return ok(made);
            }
            ("volumes", name) => {
                return self
                    .volumes
                    .lock()
                    .unwrap()
                    .get(name)
                    .map_or_else(|| missing("volume"), ok);
            }
            ("exec", program) => {
                let (program, verb) = program.split_once('/').unwrap_or_default();
                let failure = refused(program);
                return ok(&match verb {
                    "json" => json!({ "ExitCode": i32::from(failure.is_some()) }),
                    _ if failure.is_none() => return self.said(),
                    _ => json!(failure),
                });
            }
            ("containers", "json") => {
                let (running, details) = (self.running.lock().unwrap(), self.details.lock().unwrap());
                let all = details.iter().map(|(id, value)| {
                    let state = if running.contains(id) { "running" } else { "exited" };
                    let name = value["Name"].as_str().map_or(format!("/{id}"), str::to_owned);
                    let bound = value["HostConfig"]["PortBindings"].as_object().into_iter().flatten();
                    let ports = bound.flat_map(|(_, all)| all.each()).map(
                        |one| json!({ "IP": one["HostIp"], "PublicPort": one["HostPort"].text().parse::<u16>().ok(), "Type": "tcp" }),
                    );
                    let ports = Vec::from_iter(ports.filter(|_| running.contains(id)));
                    json!({ "Id": id, "Names": [name], "State": state, "Labels": value["Config"]["Labels"], "Ports": ports })
                });
                return ok(&all.collect());
            }
            _ => {}
        }
        let (name, verb) = path.split_once('/').unwrap_or((path, "remove"));
        let wanted = request.query.strip_prefix("name=").unwrap_or_default();
        let taken = || Response::json(409, &json!({ "message": format!("{wanted} is taken") }));
        if name == "create" {
            self.calls.lock().unwrap().push(format!("create {wanted}"));
            return match self.id(wanted) {
                Some(_) => taken(),
                None => Response::json(201, &json!({ "Id": self.add(wanted, &body) })),
            };
        }
        let words: Vec<&str> = body["Cmd"].each().filter_map(Value::as_str).collect();
        if verb != "json" {
            let call = if verb == "exec" {
                words.join(" ")
            } else {
                format!("{verb} {name}")
            };
            if let Some(hook) = &*self.hook.lock().unwrap() {
                hook(&call);
            }
            self.calls.lock().unwrap().push(call);
        }
        let Some(id) = self.id(name) else {
            return missing("container");
        };
        let details = self
            .details
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .unwrap_or_else(|| json!({}));
        let image = details["Config"]["Image"].text();
        let by_image = || refused(image).filter(|_| verb == "start");
        let reason = refused(name).or_else(|| refused(&id)).or_else(by_image);
        match (verb, reason) {
            ("json", _) if self.broken.load(Ordering::SeqCst) => {
                return Response::json(500, &json!({ "message": "stuck" }));
            }
            ("json", _) => {
                let running = self.running.lock().unwrap().contains(&id);
                let mut value = details;
                let error = value["Failure"].take();
                value["State"] = json!({
                    "Running": running, "StartedAt": "x", "Error": error, "Health": { "Status": "healthy" },
                });
                return ok(&value);
            }
            ("exec", _) => {
                self.run_program(&id, &words);
                return ok(&json!({ "Id": words[0] }));
            }
            ("start" | "remove" | "rename", Some(reason)) => {
                return Response::json(500, &json!({ "message": reason }));
            }
            ("stop" | "kill", _) if refused(&format!("stop {id}")).is_some() => {
                return Response::json(500, &json!({ "message": "stuck" }));
            }
            ("start" | "restart", _) => {
                let mut running = self.running.lock().unwrap();
                running.retain(|one| *one != id);
                running.push(id);
            }
            ("rename", _) if self.whole && self.id(wanted).is_some() => return taken(),
            ("rename", _) => {
                if let Some(one) = self.details.lock().unwrap().get_mut(&id) {
                    one["Name"] = json!(format!("/{wanted}"));
                }
            }
            _ => {
                self.running.lock().unwrap().retain(|one| *one != id);
                if verb == "remove" {
                    self.details.lock().unwrap().remove(&id);
                }
            }
        }
        Response::empty(204)
    }
}

/// Notes what is asked of systemd. Units run until they are stopped.
#[derive(Clone, Default)]
pub struct FakeUnits {
    pub active: Arc<Mutex<BTreeSet<String>>>,
    pub calls: Arc<Mutex<Vec<String>>>,
    /// Beginnings of units that systemd does not start.
    pub refused: Arc<Mutex<Vec<&'static str>>>,
    /// Units can be started and stopped, but not changed.
    pub fixed: bool,
    /// Where the script is that shows the app data from another disk.
    pub disk: Arc<Mutex<Option<PathBuf>>>,
}

/// What a disk that is shown at this place hides. Here a link stands for the mount.
pub fn below(place: &Path) -> PathBuf {
    place.with_extension("below")
}

/// Tools that only root can use, as far as the script needs them.
const TOOLS: [(&str, &str); 4] = [
    ("mount", "mv \"$3\" \"$3.below\" && ln -s \"$2\" \"$3\""),
    ("umount", "rm \"$1\" && mv \"$1.below\" \"$1\""),
    ("chattr", ""),
    (
        "findmnt",
        "case \"$2\" in -M) [ -e \"$3.below\" ];; -o) exec /usr/bin/findmnt \"$@\";; esac",
    ),
];

impl FakeUnits {
    pub fn runs(&self, unit: &str) -> bool {
        self.active.lock().unwrap().contains(unit)
    }

    pub fn took(&self) -> Vec<String> {
        std::mem::take(&mut *self.calls.lock().unwrap())
    }

    /// Runs the real script that shows the app data from another disk, or lets go of it.
    fn show(&self, units: &[String], action: &str) -> io::Result<()> {
        let state = self.disk.lock().unwrap().clone();
        let Some(state) = state.filter(|_| units.iter().any(|unit| unit == crate::units::DISK)) else {
            return Ok(());
        };
        let tools = state.with_file_name("tools");
        if !tools.exists() {
            fs::create_dir_all(&tools).unwrap();
            for (name, text) in TOOLS {
                fs::write(tools.join(name), format!("#!/bin/sh\n{text}\n")).unwrap();
                fs::set_permissions(tools.join(name), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            }
        }
        let path = format!("{}:{}", tools.display(), std::env::var("PATH").unwrap());
        let script = state.join(crate::disk::SCRIPT);
        let output = std::process::Command::new("/bin/sh")
            .arg(script)
            .arg(action)
            .env("PATH", path)
            .output()?;
        if output.status.success() {
            return Ok(());
        }
        Err(refuse(String::from_utf8_lossy(&output.stderr).trim().to_owned()))
    }

    fn note(&self, verb: &str, units: &[String]) -> io::Result<()> {
        self.calls.lock().unwrap().push(format!("{verb} {}", units.join(" ")));
        Ok(())
    }
}

impl Units for FakeUnits {
    fn active(&self, pattern: &str) -> io::Result<Vec<String>> {
        let (start, end) = pattern.split_once('*').unwrap_or((pattern, ""));
        let active = self.active.lock().unwrap();
        let fits = |unit: &&String| unit.starts_with(start) && unit.ends_with(end);
        Ok(active.iter().filter(fits).cloned().collect())
    }
    fn stop(&self, units: &[String]) -> io::Result<()> {
        self.active.lock().unwrap().retain(|unit| !units.contains(unit));
        self.show(units, "stop")?;
        self.note("stop", units)
    }
    fn kill(&self, units: &[String]) -> io::Result<()> {
        self.stop(units)
    }
    fn start(&self, units: &[String]) -> io::Result<()> {
        self.active.lock().unwrap().extend(units.iter().cloned());
        self.note("start", units)
    }
    fn detach(&self, unit: &str, _: &[String]) -> io::Result<()> {
        if self.refused.lock().unwrap().iter().any(|start| unit.starts_with(start)) {
            self.note("refuse", &[unit.to_owned()])?;
            return Err(refuse("systemd is full"));
        }
        self.start(&[unit.to_owned()])
    }
    fn manage(&self, verb: &str, units: &[String]) -> io::Result<()> {
        if self.fixed {
            return Err(refuse("systemd is broken"));
        }
        if verb == "restart" {
            self.show(units, "stop")?;
            self.show(units, "start")?;
            self.active.lock().unwrap().extend(units.iter().cloned());
        }
        self.note(verb, units)
    }
    fn power(&self, _: HostPower) -> io::Error {
        refuse("fake")
    }
}

/// An empty place on the disk, gone again at the end.
pub struct Folder(PathBuf);

impl Folder {
    pub fn new(name: &str) -> Self {
        static MADE: AtomicUsize = AtomicUsize::new(0);
        let number = MADE.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!("orbis-{name}-{}-{number}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}

impl std::ops::Deref for Folder {
    type Target = PathBuf;
    fn deref(&self) -> &PathBuf {
        &self.0
    }
}

impl<T: ?Sized> AsRef<T> for Folder
where
    PathBuf: AsRef<T>,
{
    fn as_ref(&self) -> &T {
        self.0.as_ref()
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        crate::files::locked(&MOUNTS).retain(|path| !path.starts_with(&self.0));
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A release that needs one image, and the key that signed it.
pub fn release(root: &Path, version: &str, commit: &str) -> (Vec<u8>, Vec<Vec<u8>>) {
    let key = ring::signature::Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new()).unwrap();
    let source = Folder(root.join("source"));
    fs::create_dir_all(source.join("bin")).unwrap();
    fs::write(source.join("bin/orbis"), "program").unwrap();
    let manifest = json!({
        "version": version,
        "entry": { std::env::consts::ARCH: "bin/orbis" },
        "product": {
            "commit": commit,
            "runtipi": "v4.13.0",
            "images": {
                "core": { "reference": "core:1" },
                "database": { "reference": "database:1" },
                "proxy": { "reference": "proxy:1" },
            },
        },
    });
    fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
    let mut data = Vec::new();
    package::pack(&source, Some(key.as_ref()), &mut data).unwrap();
    let public = package::unhex(&package::public_key(key.as_ref()).unwrap()).unwrap();
    (data, vec![public])
}

/// A web server with these files, for as long as the test runs.
pub fn serve(files: &[(&str, &[u8])]) -> String {
    let files: BTreeMap<String, Vec<u8>> = files
        .iter()
        .map(|(path, data)| ((*path).to_owned(), data.to_vec()))
        .collect();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let deadline = Instant::now() + Duration::from_secs(5);
            let Ok(request) = Request::read(&mut stream, 0, deadline) else {
                continue;
            };
            let (code, data) = files.get(&request.path).map_or((404, &[][..]), |data| (200, data));
            let head = format!("HTTP/1.1 {code} x\r\nContent-Length: {}\r\n\r\n", data.len());
            // The other side may only want the start.
            let _ = stream.write_all(&[head.as_bytes(), data].concat());
        }
    });
    address
}
