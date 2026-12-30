//! The half of Sentinel that has power. It has no network access, checks the operator itself and runs one of a
//! fixed set of actions. systemd starts it on demand and it leaves when nobody needs it.

mod held;
mod history;
mod maintenance;

use std::io;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::auth::{Gate, LIFETIME, Refusal};
use crate::backup::Backups;
use crate::docker::Docker;
use crate::entrance;
use crate::hold;
use crate::http::{Request, Response, refuse};
use crate::launch;
use crate::passkey::Answer;
use crate::place::Place;
use crate::power::{self, Orbis};
use crate::releases::Releases;
use crate::systemd::{HostPower, Units};

pub const SOCKET: &str = "/run/orbis-guard/guard.sock";
/// Set by Sentinel, so guesses are counted per visitor.
pub const FROM: &str = "x-orbis-from";
const IDLE: Duration = Duration::from_secs(120);
/// How long a Docker that hangs may keep somebody from seeing the rest.
const PATIENCE: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 4 });

pub struct Setup {
    pub root: PathBuf,
    pub state: PathBuf,
    pub docker: Docker,
    pub units: Box<dyn Units>,
    pub grace: u64,
    /// Where the door finds its certificates.
    pub certificates: PathBuf,
    pub place: Place,
    pub releases: Releases,
    pub backups: Backups,
}

pub struct Guard {
    setup: Setup,
    gate: Mutex<Gate>,
    working: Mutex<()>,
    /// What this process works on. How it went is on the disk.
    task: Mutex<Option<maintenance::Task>>,
    repairs: Mutex<Vec<Instant>>,
    /// Since when a command kept the door closed, and when that was last seen.
    kept: Waiting,
    /// The same for a Docker that does not answer.
    lost: Waiting,
}

#[derive(Default)]
struct Waiting(Mutex<Option<(Instant, Instant)>>);

impl Waiting {
    /// Whether this was seen for that long without a break.
    fn over(&self, limit: Duration) -> bool {
        let mut seen = crate::files::locked(&self.0);
        let now = Instant::now();
        let since = seen
            .filter(|(_, last)| now.duration_since(*last) < Duration::from_secs(90))
            .map_or(now, |(since, _)| since);
        *seen = Some((since, now));
        now.duration_since(since) >= limit
    }
}

type Work = Box<dyn FnOnce(&Guard) + Send>;

pub fn problem(status: u16, message: &str) -> Response {
    Response::json(status, &json!({ "message": message }))
}

fn refusal(reason: &Refusal) -> Response {
    match reason {
        Refusal::Password => problem(400, "AUTH_ERROR_INVALID_PASSWORD"),
        Refusal::Code => problem(400, "AUTH_ERROR_TOTP_INVALID_CODE"),
        Refusal::TooMany(wait) => problem(
            429,
            &format!("Too many wrong tries. Wait {}.", crate::auth::waiting(*wait)),
        ),
        Refusal::Unavailable => problem(503, "Sentinel could not check your password."),
    }
}

pub fn identifier() -> String {
    let mut bytes = crate::auth::random::<16>().unwrap_or_default();
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let text = crate::package::hex(bytes);
    [0..8, 8..12, 12..16, 16..20, 20..32].map(|part| &text[part]).join("-")
}

pub fn is_identifier(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
        })
}

/// Whether Orbis may be started for a job that somebody looked at a while ago. Whoever asks without one means what is
/// there now.
fn still_wanted(orbis: &Orbis, reviewed: Option<&str>) -> io::Result<()> {
    let Some(id) = reviewed else { return Ok(()) };
    let job = launch::job(&orbis.state, orbis.units, u64::MAX).unwrap_or_default();
    let failed = ["failed", "rolled-back"].iter().any(|state| job["state"] == *state);
    if job["id"] != id || !failed {
        return Err(refuse(
            "This is over. Something else happened since, and nothing was done.",
        ));
    }
    match orbis.intent() {
        "off" => Err(refuse("Orbis was shut down on purpose. Start it if you want it back.")),
        "suspended" => Err(refuse("Orbis is suspended. Open it to wake it.")),
        _ => Ok(()),
    }
}

impl Guard {
    pub fn new(setup: Setup) -> Self {
        let gate = Mutex::new(Gate::new(&setup.root, &setup.place.state));
        Self {
            setup,
            gate,
            working: Mutex::new(()),
            task: Mutex::default(),
            repairs: Mutex::default(),
            kept: Waiting::default(),
            lost: Waiting::default(),
        }
    }

    fn orbis(&self) -> Orbis<'_> {
        let setup = &self.setup;
        Orbis::new(
            &setup.docker,
            &*setup.units,
            Some(setup.root.clone()),
            &setup.state,
            setup.grace,
        )
    }

    fn gate(&self) -> std::sync::MutexGuard<'_, Gate> {
        crate::files::locked(&self.gate)
    }

    /// Prefer Host's richer answer, but never depend on it.
    fn status(&self) -> Value {
        let setup = &self.setup;
        crate::status::describe(
            &setup.docker.within(PATIENCE),
            &*setup.units,
            Some(setup.root.clone()),
            &setup.state,
            600,
        )
    }

    /// What the update page has always shown before sign-in. Versions and server details need an unlock.
    fn public_status(&self) -> Value {
        let mut value = self.status();
        let job = value["job"].take();
        let keep = |value: &Value, keys: &[&str]| -> Value {
            let entries = keys
                .iter()
                .filter_map(|key| Some((key.to_string(), value.get(*key)?.clone())));
            Value::Object(entries.collect())
        };
        let mut shown = keep(
            &value,
            &["available", "coreState", "coreHealth", "standalone", "suspended"],
        );
        shown["job"] = if job.is_object() {
            keep(
                &job,
                &[
                    "id",
                    "state",
                    "targetTag",
                    "phase",
                    "download",
                    "backupPercent",
                    "component",
                    "issue",
                ],
            )
        } else {
            Value::Null
        };
        shown
    }

    fn respond(&self, request: &Request) -> (Response, Option<Work>) {
        let done = |response| (response, None);
        match (request.method.as_str(), request.path.as_str()) {
            ("GET", "/status") => return done(Response::json(200, &self.public_status())),
            ("GET", "/unlock") => {
                return done(match self.gate().requires_code() {
                    Ok(required) => Response::json(200, &json!({ "requiresTotp": required })),
                    Err(_) => problem(503, "Sign in to Orbis once to set up Sentinel."),
                });
            }
            ("POST", "/wake") => {
                let asleep = self.orbis().suspended();
                let work: Work = Box::new(|guard| {
                    guard.bring_back(
                        None,
                        |orbis| if orbis.suspended() { orbis.start(|_| ()) } else { Ok(()) },
                    )
                });
                let state = if asleep { "waking" } else { "awake" };
                return (Response::json(202, &json!({ "state": state })), asleep.then_some(work));
            }
            ("POST", "/door") => {
                let hung = request.json().is_ok_and(|body| body["hung"] == true);
                return done(self.door(hung));
            }
            ("POST", "/unlock" | "/session" | "/lock" | "/control" | "/status") => {}
            _ => return done(problem(404, "Not found")),
        }
        let Ok(Value::Object(body)) = request.json() else {
            return done(problem(400, "Send one request."));
        };
        let text = |key: &str| body.get(key).and_then(Value::as_str);
        if request.path == "/unlock" {
            if let Some(host) = text("passkeyFor") {
                return done(match self.gate().challenge(host) {
                    Ok(challenge) => Response::json(200, &json!({ "challenge": challenge })),
                    Err(_) => problem(503, "Sign in to Orbis once to set up Sentinel."),
                });
            }
            let from = request.header(FROM).unwrap_or_default();
            let result = if let Some(answer) = body.get("passkey") {
                let Some(answer) = Answer::read(answer) else {
                    return done(problem(400, "AUTH_ERROR_INVALID_PASSKEY"));
                };
                self.gate().unlock_with_passkey(from, &answer, text("totpCode"))
            } else {
                let Some(password) = text("password").filter(|value| !value.is_empty() && value.len() <= 1024) else {
                    return done(problem(400, "Enter your Orbis password."));
                };
                self.gate().unlock(from, password, text("totpCode"))
            };
            return done(match result {
                Ok(token) => Response::json(
                    200,
                    &json!({ "recoveryToken": token, "lifetime": LIFETIME.as_millis() as u64 }),
                ),
                Err(Refusal::Password) if body.contains_key("passkey") => problem(400, "AUTH_ERROR_INVALID_PASSKEY"),
                Err(error) => refusal(&error),
            });
        }
        if let Some(task) = body.get("taskId").filter(|_| request.path == "/status") {
            return done(self.task(task));
        }
        let token = text("recoveryToken").unwrap_or_default();
        if !self.gate().granted(token) {
            return done(problem(401, "Unlock Sentinel again."));
        }
        match request.path.as_str() {
            "/session" => done(Response::empty(204)),
            "/status" => {
                let mut value = self.status();
                value["sentinelVersion"] = json!(crate::sentinel::VERSION);
                done(Response::json(200, &value))
            }
            "/lock" => {
                self.gate().revoke(token);
                done(Response::empty(204))
            }
            _ => {
                let from = request.header(FROM).unwrap_or_default();
                if let Some(answer) = self.history(from, &body) {
                    return done(answer);
                }
                self.maintain(from, &body).unwrap_or_else(|| self.control(&body))
            }
        }
    }

    fn control(&self, body: &serde_json::Map<String, Value>) -> (Response, Option<Work>) {
        let text = |key: &str| body.get(key).and_then(Value::as_str);
        let action = text("action").unwrap_or_default();
        let force = body.get("force") == Some(&Value::Bool(true));
        let job = identifier();
        let accept = |state: &str, job: &str| Response::json(202, &json!({ "jobId": job, "state": state }));
        let confirmed = |phrase: &str| text("confirmation") == Some(phrase);
        match action {
            "restart" | "shutdown" => {
                if !force && power::packages_active(&*self.setup.units, Path::new("/")) {
                    return (problem(423, "This server is installing system updates."), None);
                }
                let power = if action == "restart" {
                    HostPower::Restart
                } else {
                    HostPower::ShutDown
                };
                let work: Work = Box::new(move |guard| {
                    if matches!(power, HostPower::ShutDown) {
                        guard.orbis().announce("shutdown");
                    }
                    eprintln!("{}", guard.setup.units.power(power));
                });
                (accept("restarting", &job), Some(work))
            }
            "stop-orbis" if confirmed("SHUT DOWN ORBIS") => {
                let work: Work = Box::new(|guard| {
                    let orbis = guard.orbis();
                    // Apps that it stopped have to run again first.
                    guard.make_way(true);
                    // Its worker would otherwise be waited for.
                    orbis.stop_update();
                    let _working = crate::files::locked(&guard.working);
                    let _held = launch::silence(&orbis, || ());
                    let outcome = orbis.shut_down(|_| ());
                    outcome.notes.iter().for_each(|note| eprintln!("{note}"));
                });
                (accept("accepted", &job), Some(work))
            }
            "restart-orbis" => {
                if let Some(busy) = self.updating(true) {
                    return (busy, None);
                }
                let work: Work = Box::new(|guard| {
                    guard.make_way(true);
                    guard.bring_back(None, |orbis| orbis.restart(|_| ()));
                });
                (accept("accepted", &job), Some(work))
            }
            "interrupt" if confirmed("STOP UPDATE") => {
                let Some(id) = text("jobId").filter(|id| is_identifier(id)) else {
                    return (problem(400, "Choose the update to stop."), None);
                };
                let stop = self.setup.backups.cancel_update(id).and_then(|stopped| {
                    if stopped {
                        Ok(())
                    } else {
                        launch::interrupt(&self.setup.place, &*self.setup.units, id)
                    }
                });
                match stop {
                    Ok(()) => (accept("accepted", id), None),
                    Err(error) => (problem(409, &error.to_string()), None),
                }
            }
            "recover" => {
                let reviewed = body.get("jobId").map(|id| id.as_str().filter(|id| is_identifier(id)));
                let reviewed = match reviewed {
                    Some(None) => return (problem(400, "Choose the update to recover."), None),
                    reviewed => reviewed.flatten().map(str::to_owned),
                };
                let refused = |error: io::Error| {
                    let orbis = self.orbis();
                    let job = launch::job(&orbis.state, orbis.units, u64::MAX);
                    let told = json!({ "message": error.to_string(), "job": job, "power": orbis.intent() });
                    (Response::json(409, &told), None)
                };
                let change = crate::change::read(&self.setup.place.state).ok().flatten();
                let recovered = match change {
                    // It is ended below.
                    Some(change) if crate::network::is_network(&change) => Ok(None),
                    _ => launch::recover(&self.setup.place, &*self.setup.units, reviewed.as_deref()),
                };
                match recovered {
                    Ok(Some(id)) => (accept("recovering", &id), None),
                    // Nothing is left to take back, so what is there only has to run.
                    Ok(None) => {
                        if let Err(error) = still_wanted(&self.orbis(), reviewed.as_deref()) {
                            return refused(error);
                        }
                        let answer = accept("starting", reviewed.as_deref().unwrap_or(&job));
                        let work: Work = Box::new(|guard| guard.bring_back(reviewed, |orbis| orbis.start(|_| ())));
                        (answer, Some(work))
                    }
                    Err(error) => refused(error),
                }
            }
            "suspend" if self.orbis().moving().is_some() => {
                let work: Work = Box::new(|guard| {
                    if !guard.make_way(false) {
                        return;
                    }
                    guard.exclusive(|orbis| {
                        if let Err(error) = orbis.suspend(|_| ()) {
                            eprintln!("Orbis was not suspended: {error}");
                        }
                    });
                });
                (accept("accepted", &job), Some(work))
            }
            "suspend" => {
                let mut outcome = launch::end_network_change(&self.setup.place, &self.setup.docker, &*self.setup.units)
                    .and_then(|()| self.orbis().can_suspend());
                if outcome.is_ok() {
                    self.exclusive(|orbis| outcome = orbis.suspend(|_| ()));
                }
                match outcome {
                    Ok(()) => (accept("accepted", &job), None),
                    Err(error) => (problem(409, &error.to_string()), None),
                }
            }
            "reset-look" => {
                let account = self.gate().account(text("recoveryToken").unwrap_or_default());
                match account.map(|account| crate::look::reset(&self.setup.root, account)) {
                    Some(Ok(())) => (accept("accepted", &job), None),
                    Some(Err(error)) => (problem(500, &error.to_string()), None),
                    None => (problem(401, "Unlock Sentinel again."), None),
                }
            }
            _ => (problem(400, "Confirm one recovery action."), None),
        }
    }

    /// Power actions win over a move of the app data.
    fn make_way(&self, cut: bool) -> bool {
        let result = launch::make_way(&self.setup.place, &*self.setup.units, launch::WAY, cut);
        if let Err(error) = &result {
            eprintln!("{error}");
        }
        result.is_ok()
    }

    /// One action at a time. A second press waits for the first instead of being lost.
    fn exclusive(&self, work: impl FnOnce(&Orbis)) {
        let _working = crate::files::locked(&self.working);
        let _held = hold::insist(&self.setup.state, || ());
        work(&self.orbis());
    }

    /// With `reviewed`, only if that job is still the last one when it begins, and without touching any other.
    fn bring_back(&self, reviewed: Option<String>, work: impl FnOnce(&Orbis) -> io::Result<()>) {
        let setup = &self.setup;
        let mut work = Some(work);
        let mut result = Ok(());
        while result.is_ok() && work.is_some() {
            result = launch::end_network_change(&setup.place, &setup.docker, &*setup.units);
            // Data that is only half back must not be started on.
            if result.is_ok() && reviewed.is_none() {
                result = launch::recovered(&setup.place, &*setup.units, None);
            }
            if result.is_ok() {
                self.exclusive(|orbis| {
                    result = match crate::change::read(&setup.place.state) {
                        Ok(Some(_)) if reviewed.is_some() => Err(refuse("Another change to Orbis began.")),
                        // It began just now and is dealt with first.
                        Ok(Some(_)) => Ok(()),
                        Ok(None) => still_wanted(orbis, reviewed.as_deref())
                            .and_then(|()| work.take().map_or(Ok(()), |work| work(orbis))),
                        Err(error) => Err(error),
                    }
                });
            }
        }
        if result.is_err() && work.is_none() && self.orbis().incomplete() {
            result = launch::mend(&setup.place, &setup.docker, &*setup.units).map(drop);
        }
        if let Err(error) = result {
            eprintln!("Orbis did not start: {error}");
        }
    }

    /// Opens Sentinel's own way in once the proxy is really gone. Needs no sign-in: it only shows the unlock page.
    fn door(&self, hung: bool) -> Response {
        let closed = || Response::json(200, &json!({ "open": false }));
        let Ok(_working) = self.working.try_lock() else {
            return closed();
        };
        // A command at the terminal takes the proxy down on purpose. A move of the app data never touches it.
        let moving = self.orbis().moving().is_some();
        let _held = match hold::attempt(&self.setup.state, Duration::ZERO) {
            Ok(None) if !moving && !self.kept.over(hold::LONGEST) => return closed(),
            held => held,
        };
        let orbis = self.orbis();
        // Docker may only be starting, and then the proxy comes with it.
        let down = orbis
            .proxy_down()
            .unwrap_or_else(|_| self.lost.over(Duration::from_secs(20)));
        // An update or start replaces the proxy on purpose and needs its ports free.
        if !orbis.proxy_workers().is_ok_and(|workers| workers.is_empty()) || !(hung || down) {
            return closed();
        }
        let proxies: Vec<_> = orbis
            .stack()
            .unwrap_or_default()
            .into_iter()
            .filter(|item| item.is(power::PROXY))
            .collect();
        let first = {
            let mut repairs = crate::files::locked(&self.repairs);
            repairs.retain(|at| at.elapsed() < Duration::from_secs(120));
            repairs.push(Instant::now());
            repairs.len() == 1
        };
        let retry = orbis.units.busy("orbis-door.*");
        if (first || retry) && !orbis.stopped_on_purpose() {
            if retry {
                let _ = orbis.units.stop(&power::DOOR.map(str::to_owned));
            }
            if proxies
                .iter()
                .any(|proxy| self.repaired(&proxy.id, hung || proxy.state == "paused"))
            {
                return Response::json(200, &json!({ "open": false, "repaired": true }));
            }
        }
        if !hung {
            // Somebody may only be restarting it.
            std::thread::sleep(Duration::from_secs(1));
            if orbis.proxy_down().is_ok_and(|down| !down) {
                return closed();
            }
        }
        for proxy in &proxies {
            let _ = orbis.docker.stop(&proxy.id, 5);
        }
        let certificates = crate::tls::collect(&self.setup.root).to_string();
        if let Err(error) = crate::files::replace(&self.setup.certificates, certificates.as_bytes(), 0o600) {
            eprintln!("Sentinel has no certificates to use: {error}");
        }
        let open = orbis.units.start(&[power::DOOR[0].to_owned()]).is_ok();
        if !open {
            // A proxy that came back in between has its ports. That is no fault to report.
            let _ = orbis.units.manage("reset-failed", &power::DOOR.map(str::to_owned));
        }
        Response::json(200, &json!({ "open": open }))
    }

    fn entrance(&self) -> io::Result<std::net::TcpListener> {
        self.orbis().show_suspended();
        let stack = self.orbis().stack()?;
        let proxy = stack.iter().find(|item| item.is(power::PROXY));
        let id = &proxy.ok_or(io::ErrorKind::NotFound)?.id;
        let proxy = self.setup.docker.inspect(id)?;
        let process = proxy["State"]["Pid"].as_i64().unwrap_or(0);
        if process <= 1 {
            return Err(refuse("The proxy is not running"));
        }
        let listener = entrance::open(process)?;
        entrance::write_routes(&proxy, &self.setup.root)?;
        Ok(listener)
    }

    /// Most proxy failures end with one clean start, which is better than any recovery page.
    fn repaired(&self, id: &str, hung: bool) -> bool {
        let running = || {
            self.setup
                .docker
                .inspect(id)
                .is_ok_and(|value| value["State"]["Running"] == true)
        };
        let docker = &self.setup.docker;
        let started = if hung { docker.restart(id, 5) } else { docker.start(id) };
        started.is_ok()
            && (0..6).all(|_| {
                std::thread::sleep(Duration::from_millis(500));
                running()
            })
    }

    fn serve(&self, mut stream: UnixStream) {
        let deadline = Instant::now() + Duration::from_secs(5);
        let Ok(request) = Request::read(&mut stream, 8192, deadline) else {
            let _ = problem(400, "Bad request").write(&mut stream, false, deadline);
            return;
        };
        if request.method == "POST" && request.path == "/entrance" {
            let _ = match self.entrance() {
                Ok(listener) => entrance::send(&stream, &listener),
                Err(error) => problem(409, &error.to_string()).write(&mut stream, false, deadline),
            };
            return;
        }
        let (response, work) = self.respond(&request);
        let _ = response.write(&mut stream, false, Instant::now() + Duration::from_secs(5));
        drop(stream);
        if let Some(work) = work {
            // Let the browser receive the receipt before its connection disappears.
            std::thread::sleep(Duration::from_millis(500));
            work(self);
        }
    }

    pub fn run(&self, listener: UnixListener, exit_when_idle: bool) -> io::Result<()> {
        listener.set_nonblocking(true)?;
        let interrupted = self.interrupted_task();
        let active = std::sync::atomic::AtomicUsize::new(1);
        let mut quiet = Instant::now();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                interrupted.iter().for_each(|action| self.pick_up(action));
                active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            });
            loop {
                match listener.accept() {
                    Ok((stream, _)) => {
                        quiet = Instant::now();
                        stream.set_nonblocking(false)?;
                        active.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let active = &active;
                        scope.spawn(move || {
                            self.serve(stream);
                            active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                        });
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        let mut poll = libc::pollfd {
                            fd: std::os::fd::AsRawFd::as_raw_fd(&listener),
                            events: libc::POLLIN,
                            revents: 0,
                        };
                        unsafe { libc::poll(&mut poll, 1, 15_000) };
                        if active.load(std::sync::atomic::Ordering::SeqCst) > 0 {
                            quiet = Instant::now();
                        }
                        if exit_when_idle && poll.revents == 0 && quiet.elapsed() >= IDLE && self.gate().idle() {
                            return Ok(());
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    Err(error) => return Err(error),
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::{FakeUnits, Folder};
    use crate::json::Json;
    use std::fs;

    #[test]
    fn makes_valid_identifiers() {
        let id = identifier();
        assert!(power::is_update_worker(&format!("orbis-upgrade-{id}.service")));
        assert_eq!((&id[14..15], id.len()), ("4", 36));
        assert_ne!(id, identifier());
    }

    #[test]
    fn a_move_of_the_app_data_never_keeps_sentinel_from_anything() {
        for (action, confirmation, core_runs) in [
            ("suspend", "", false),
            ("restart-orbis", "", true),
            ("stop-orbis", "SHUT DOWN ORBIS", false),
        ] {
            let server = crate::whole::Server::new("sentinel");
            let disk = crate::moving::drive(&server, "disk");
            let guard = Guard::new(Setup {
                backups: server.backups(),
                releases: Releases::new(None),
                root: server.root.clone(),
                state: server.place.state.clone(),
                docker: server.fake.docker(),
                units: Box::new(server.units.clone()),
                grace: 1,
                certificates: server.folder.join("certificates"),
                place: Place::under(&server.folder),
            });
            let send = |unit: &str, _: &str| server.units.detach(unit, &[]);
            let status = crate::moving::mover(&server)
                .begin(disk.to_str().unwrap(), send)
                .unwrap();
            let id = status["move"]["id"].text().to_owned();

            // The proxy dies while the move has the power lock, and does not start again.
            let held = hold::attempt(&server.place.state, Duration::ZERO).unwrap().unwrap();
            let proxy = server.fake.id(power::PROXY).unwrap();
            server.fake.running.lock().unwrap().retain(|one| *one != proxy);
            server.fake.refuse(&proxy, "it is broken");
            let told: Value = serde_json::from_slice(&guard.door(false).body).unwrap();
            assert_eq!(told, json!({ "open": true }));
            assert!(server.units.runs(power::DOOR[0]));
            server.fake.refused.lock().unwrap().clear();
            drop(held);

            let body = json!({ "action": action, "confirmation": confirmation });
            let (response, work) = guard.control(body.as_object().unwrap());
            assert_eq!(response.status, 202, "{action}");
            std::thread::scope(|scope| {
                let (place, units, docker) = (&server.place, &server.units, &server.docker);
                scope.spawn(|| {
                    crate::install::watch(place, docker, units, &id).unwrap();
                    units.active.lock().unwrap().retain(|unit| !unit.contains(&id));
                });
                work.unwrap()(&guard);
            });
            assert!(guard.orbis().moving().is_none(), "{action}");
            assert_eq!(server.fake.runs(power::CORE), core_runs, "{action}");
            assert!(server.fake.runs("photos"), "{action}");
        }
    }

    #[test]
    fn recovery_answers_for_the_update_that_is_there() {
        let root = Folder::new("guard");
        let place = Place::under(&root);
        fs::create_dir_all(&place.units).unwrap();
        place.create().unwrap();
        let units = FakeUnits::default();
        let guard = Guard::new(Setup {
            root: root.to_path_buf(),
            state: place.state.clone(),
            docker: Docker::at("/nonexistent"),
            units: Box::new(units.clone()),
            grace: 1,
            certificates: root.join("certificates"),
            place: Place::under(&root),
            releases: Releases::new(None),
            backups: Backups::new(
                &root,
                place.state.clone(),
                Docker::at("/nonexistent"),
                Box::new(units.clone()),
                "/x".into(),
            ),
        });
        let id = identifier();
        let ask = |action: &str, id: Value| {
            let mut body = json!({ "action": action, "jobId": id, "confirmation": "STOP UPDATE" });
            if id == "none" {
                body.as_object_mut().unwrap().remove("jobId");
            }
            let (response, work) = guard.control(body.as_object().unwrap());
            let told: Value = serde_json::from_slice(&response.body).unwrap();
            (response.status, told, work)
        };
        let press = |action: &str, id: &str| {
            let (status, _, work) = ask(action, json!(id));
            (status, work.is_some())
        };
        assert_eq!(press("interrupt", &id), (409, false), "nothing runs");
        assert_eq!(press("recover", &id), (409, false), "nobody can have seen that one");
        assert_eq!(press("recover", "none"), (202, true), "Orbis only has to start");
        for id in [Value::Null, json!(""), json!(5), json!("x")] {
            assert_eq!(ask("recover", id).0, 400, "never the same as no choice");
        }
        let change = crate::change::Change::new(&id, None, "2.0.0", json!({}));
        let docker = Docker::at("/nonexistent");
        launch::start(&place, &docker, &units, change, |unit| units.detach(unit, &[])).unwrap();
        for action in ["restart-orbis", "recover"] {
            assert_eq!(press(action, &id), (409, false), "{action} waits for a healthy update");
        }
        assert_eq!(press("interrupt", &identifier()), (409, false), "another update");
        assert_eq!(press("interrupt", "x"), (400, false));
        assert!(units.runs(&format!("orbis-update-{id}.service")));
        assert_eq!(press("interrupt", &id), (202, false));
        assert!(!units.runs(&format!("orbis-update-{id}.service")) && units.runs(&format!("orbis-watch-{id}.service")));
        let (status, told, work) = ask("recover", json!(identifier()));
        assert!(status == 409 && work.is_none() && told["message"].text().contains("Another update"));
        assert_eq!((&told["job"]["id"], &told["power"]), (&json!(id), &json!("on")));
        let (status, told, work) = ask("recover", json!(id));
        assert!(status == 202 && work.is_none(), "its watcher takes it back");
        assert_eq!(told, json!({ "jobId": id, "state": "recovering" }));
        assert_eq!(press("restart-orbis", &id), (202, true));
        let held = hold::attempt(&place.state, Duration::from_secs(5)).unwrap();
        assert!(held.is_some());
        assert_eq!(
            press("suspend", &id),
            (409, false),
            "an update that works is not ended for it"
        );
        drop(held);

        units.active.lock().unwrap().clear();
        units.took();
        let started = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                guard.bring_back(None, |_| {
                    started.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                })
            });
            let watcher = format!("orbis-watch-{id}.service");
            while !units.runs(&watcher) {
                std::thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(
                units.took(),
                [format!("start {watcher}")],
                "Guard itself takes nothing back"
            );
            assert!(!started.load(std::sync::atomic::Ordering::SeqCst));
            crate::install::watch(&place, &docker, &units, &id).unwrap();
        });
        assert!(started.load(std::sync::atomic::Ordering::SeqCst));

        // It is over now, and whoever still looks at it can only start Orbis.
        let (status, told, work) = ask("recover", json!(id));
        assert_eq!((status, told), (202, json!({ "jobId": id, "state": "starting" })));
        let started = std::cell::Cell::new(false);
        let begin = |id: &str| {
            started.set(false);
            guard.bring_back(Some(id.to_owned()), |_| {
                started.set(true);
                Ok(())
            });
            started.get()
        };
        assert!(begin(&id));
        // Whatever happens between the answer and its work counts too.
        for (text, power) in [("{}", "off"), (r#"{"suspended":true}"#, "suspended")] {
            fs::write(place.state.join("resume.json"), text).unwrap();
            assert!(!begin(&id), "{power} is what somebody wanted");
            let (status, told, work) = ask("recover", json!(id));
            assert!(status == 409 && work.is_none());
            assert_eq!((&told["power"], &told["job"]["id"]), (&json!(power), &json!(id)));
            assert_eq!(
                press("recover", "none"),
                (202, true),
                "whoever is there now can always start it"
            );
        }
        fs::remove_file(place.state.join("resume.json")).unwrap();
        let next = identifier();
        let change = crate::change::Change::new(&next, None, "3.0.0", json!({}));
        launch::start(&place, &docker, &units, change, |unit| units.detach(unit, &[])).unwrap();
        assert!(!begin(&id), "another update began");
        work.unwrap()(&guard);
        assert!(
            units.runs(&format!("orbis-update-{next}.service")),
            "and nothing happens to it"
        );
        assert_eq!(
            crate::change::read(&place.state).unwrap().unwrap().state,
            crate::change::State::Changing
        );
        launch::interrupt(&place, &units, &next).unwrap();
        crate::install::watch(&place, &docker, &units, &next).unwrap();
        assert!(!begin(&id) && begin(&next), "only the last one counts");
        let last = place.state.join(crate::change::LAST);
        let mut change = launch::last(&place.state).unwrap();
        change.state = crate::change::State::Complete;
        crate::files::save(&last, &change).unwrap();
        assert!(!begin(&next), "it worked, so there is nothing to recover");
        assert_eq!(press("recover", &next), (409, false));

        let themes = root.join("state/themes");
        for folder in [themes.join("accounts"), root.join("state/auth")] {
            fs::create_dir_all(folder).unwrap();
        }
        let choices = ["sign-in.json", "accounts/1.json", "accounts/2.json"].map(|name| themes.join(name));
        choices.iter().for_each(|path| fs::write(path, "{}").unwrap());
        let left = || choices.each_ref().map(|path| path.exists());
        let mut accounts: Value = serde_json::from_str(include_str!("../tests/fixtures/recovery.json")).unwrap();
        accounts["operators"][0]["totp"] = Value::Null;
        fs::write(root.join("state/auth/recovery.json"), accounts.to_string()).unwrap();
        assert_eq!(press("reset-look", "none"), (401, false));
        assert_eq!(left(), [true; 3]);
        let token = guard.gate().unlock("a", "fixture password", None).unwrap();
        let body = json!({ "action": "reset-look", "recoveryToken": token });
        let (response, work) = guard.control(body.as_object().unwrap());
        assert!(response.status == 202 && work.is_none(), "it is done before the answer");
        assert_eq!(left(), [false, false, true], "without the dashboard or Docker");

        for action in ["restart-orbis", "recover"] {
            let moving = identifier();
            let change = crate::change::Change::new(&moving, None, "3.0.0", json!({ "kind": "network" }));
            launch::start(&place, &docker, &units, change, |unit| units.detach(unit, &[])).unwrap();
            assert_eq!(press(action, "none"), (202, true), "{action} does not wait for it");
            let worker = format!("orbis-update-{moving}.service");
            assert!(units.runs(&worker));
            std::thread::scope(|scope| {
                let pressed = scope.spawn(|| {
                    let mut done = false;
                    guard.bring_back(None, |_| {
                        done = crate::change::read(&place.state).unwrap().is_none();
                        Ok(())
                    });
                    done
                });
                assert!(crate::files::wait_for(Duration::from_secs(5), 5, || !units.runs(&worker)));
                crate::install::watch(&place, &docker, &units, &moving).unwrap();
                assert!(pressed.join().unwrap(), "the old settings are back before it begins");
            });
        }
    }
}
