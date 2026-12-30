//! What the dashboard may ask of the server itself.

mod ai_programs;
pub mod ai_usage;
pub mod assistant;
mod assistant_gate;
mod assistant_sign_in;
mod battery;
mod claim;
pub mod counters;
mod dbus;
pub mod disk_use;
mod doors;
pub mod drives;
mod hardware;
mod listeners;
mod nearby;
mod neighbours;
mod nvme;
pub mod orbis_power;
pub mod packages;
mod parts;
pub mod processes;
pub mod restart;
pub mod sample;
pub mod sensors;
pub mod ssh;
pub mod tailscale;
mod updates;

use std::io;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::backup::{Backups, Order};
use crate::config::Config;
use crate::docker::Docker;
use crate::http::{Request, Response, refuse};
use crate::json::Json;
use crate::network::{self, Network};
use crate::place::Place;
use crate::relocate::Desk;
use crate::systemd::Systemd;
use ai_usage::AiUsage;
use assistant::Assistant;
use counters::Counters;
use drives::Drives;
use nearby::Nearby;
pub(crate) use nearby::on_lan;
use packages::Packages;
use processes::Processes;
use restart::Restart;
use sensors::Sensors;
use tailscale::Tailscale;
use updates::Updates;

const BODY: usize = 1 << 20;

pub struct Host {
    claim: claim::Claim,
    windows: Arc<crate::passage::windows::Windows>,
    assistant: Assistant,
    ai_usage: AiUsage,
    counters: Arc<Counters>,
    processes: Arc<Processes>,
    sensors: Arc<Sensors>,
    drives: Arc<Drives>,
    disk_use: Arc<disk_use::DiskUse>,
    nearby: Nearby,
    packages: Arc<Packages>,
    restart: Arc<Restart>,
    tailscale: Arc<Tailscale>,
    updates: Updates,
    backups: Option<Backups>,
    app_data: Option<Desk>,
    config: Config,
}

fn decoded(text: &str) -> String {
    String::from_utf8(crate::files::unescape(text, b'%', 2, 16)).unwrap_or_default()
}

/// Says what actually went wrong, because a vague message helps nobody.
fn reason(error: &io::Error) -> String {
    match error.kind() {
        io::ErrorKind::TimedOut => "The server took too long to answer.".to_owned(),
        // What the system itself says needs an introduction. Orbis's own words do not.
        _ if error.raw_os_error().is_some() => format!("The server could not do this: {error}"),
        _ => error.to_string(),
    }
}

fn answered(good: u16, result: io::Result<Value>) -> Response {
    match result {
        Ok(value) => Response::json(good, &value),
        Err(error) => Response::json(409, &json!({ "error": reason(&error) })),
    }
}

impl Host {
    pub fn new(config: Config, program: PathBuf) -> Arc<Self> {
        assistant::command::cleanup(&config.state);
        let state = &config.state.join("state");
        // Only servers that had an earlier Orbis have it already.
        let _ = crate::files::directory(state, 0o700);
        let backups = config.root.as_deref().map(|root| {
            let docker = Docker::context(&config.context);
            Backups::new(root, config.state.clone(), docker, Box::new(Systemd), program.clone()).with_reader()
        });
        let restart = Restart::new(state, Box::new(Systemd));
        let app_data = config.root.as_deref().map(|root| {
            let docker = Docker::context(&config.context);
            Desk::new(root, config.state.clone(), docker, Box::new(Systemd), program.clone())
        });
        Arc::new(Self {
            claim: claim::Claim::default(),
            windows: crate::passage::windows::Windows::new(&config),
            assistant: Assistant::new(&config, &program),
            ai_usage: AiUsage::new(program.clone()),
            counters: Counters::new("/proc", "/sys"),
            processes: Processes::new("/proc"),
            sensors: Sensors::new("/sys"),
            drives: Drives::new(state),
            disk_use: disk_use::DiskUse::new(&config.state),
            nearby: Nearby::new(state),
            updates: Updates::new(&config, program.clone(), Box::new(Systemd)),
            packages: Arc::new(Packages::new(state, program, Box::new(Systemd), Arc::clone(&restart))),
            restart,
            backups,
            app_data,
            tailscale: Tailscale::new(&config, Box::new(Systemd)),
            config,
        })
    }

    fn status(&self) -> Value {
        let docker = Docker::context(&self.config.context);
        let mut status = crate::status::describe(
            &docker,
            &Systemd,
            self.config.root.clone(),
            &self.config.state,
            u64::MAX,
        );
        let mut capabilities = packages::capabilities();
        capabilities.extend(["release-channels.v1", "history.v1", "history.desk.v1"]);
        status["capabilities"] = capabilities.into();
        status["restoreNotice"] = crate::restore::notice(&self.config.state);
        status["automaticPackages"] = packages::automatic();
        status
    }

    fn respond(&self, request: &Request) -> Response {
        if request.method == "POST"
            && matches!(
                request.path.as_str(),
                "/v1/backups"
                    | "/v1/backups/restore"
                    | "/v1/history"
                    | "/v1/history/restore"
                    | "/v1/history/back"
                    | "/v1/history/back-item"
                    | "/v1/orbis/power"
                    | "/v1/restart/apply"
                    | "/v1/packages/apply"
                    | "/v1/download"
                    | "/v1/apply"
                    | "/v1/update-backup/apply"
                    | "/v1/recover"
            )
        {
            self.disk_use.stop();
            if let Some(backups) = &self.backups {
                backups.stop_reading();
            }
        }
        let answer = |value: Value| answered(200, Ok(value));
        let body = request.json().unwrap_or_default();
        let field = |name: &str| body[name].text();
        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/v1/app-windows") => answered(200, self.windows.open(&body)),
            ("GET", "/v1/listeners") => answered(200, listeners::read(&Docker::context(&self.config.context))),
            ("GET", "/v1/status") => answer(self.status()),
            ("GET", "/v1/telemetry") => answer(self.counters.read()),
            ("GET", "/v1/hardware") => answer(hardware::read()),
            ("POST", "/v1/disk-use") => answered(200, self.disk_use.read(&body)),
            ("GET", "/v1/processes") => answer(self.processes.read()),
            ("GET", "/v1/sensors") => answer(self.sensors.read()),
            ("GET", "/v1/ai-usage") => answered(200, self.ai_usage.read()),
            ("GET", "/v2/assistant/disks") => answered(200, crate::disk::overview()),
            ("GET", "/v1/drives") => {
                let drives = self.drives.read();
                if drives["toolsMissing"] == true {
                    self.packages.fetch_drive_tools();
                }
                answer(drives)
            }
            ("GET", "/v1/orbis/power") => answer(orbis_power::status(&self.config)),
            ("POST", "/v1/orbis/power") if field("action") == "reboot" => {
                answered(202, self.restart.apply(field("planId")))
            }
            ("POST", "/v1/orbis/power") => answered(
                202,
                self.restart
                    .before(|| orbis_power::queue(&self.config, field("action"))),
            ),
            ("POST", "/v1/drives/test") => answered(202, self.drives.test(field("id"), field("kind"))),
            ("POST", "/v1/drives/tools/plan") => answered(200, self.packages.review_smart()),
            ("POST", "/v1/drives/tools/apply") => {
                answered(202, self.packages.apply(field("planId"), Some("smart-tools")))
            }
            ("GET", "/v1/discovery/status") => answer(self.nearby.status()),
            ("GET", "/v1/discovery/interfaces") => answered(200, Nearby::interfaces()),
            ("POST", "/v1/discovery/scan") => answered(200, self.nearby.search(field("interface"))),
            ("POST", "/v1/discovery/configure" | "/v1/discovery/configure-address") => {
                answered(200, self.nearby.configure(&body))
            }
            ("POST", "/v1/discovery/policy") => {
                answered(200, self.nearby.choose(body["enabled"] == true, &body["configuration"]))
            }
            ("POST", "/v1/discovery/suspend") => answer(self.nearby.stop()),
            ("GET", "/v1/setup-code") => answered(200, self.claim.read()),
            ("POST", "/v1/setup-code") => answered(200, self.claim.check(field("code"))),
            ("GET", "/v1/neighbours") => answer(neighbours::read()),
            ("GET", "/v1/ssh") => answer(ssh::read()),
            ("POST", "/v1/ssh") => answered(200, ssh::choose(&self.config.state, &body["enabled"])),
            ("GET", "/v1/tailscale/status") => answer(self.tailscale.status()),
            ("GET", "/v1/tailscale/setup") => answer(self.tailscale.progress()),
            ("POST", "/v1/tailscale/setup") => answered(202, self.tailscale.set_up()),
            ("POST", "/v1/network") => answered(202, self.change_network(body)),
            ("GET", "/v1/network") => match request.query.strip_prefix("id=") {
                Some(id) => answered(200, network::status(&self.config.state, id)),
                None => answered(200, self.network(|network| Ok(json!(network.now()?)))),
            },
            ("POST", "/v1/tailscale/apps") => answered(200, self.tailscale.open(&body)),
            ("GET", "/v1/tailscale/containers") => answered(200, self.tailscale.containers()),
            ("GET", "/v1/tailscale/peers") => answered(200, Tailscale::peers()),
            ("GET", "/v1/packages") => answer(self.packages.inventory()),
            ("GET", "/v1/packages/job") => answered(200, self.packages.status()),
            ("GET", "/v1/packages/changelog") => {
                let name = request.query.strip_prefix("name=").unwrap_or_default();
                answered(200, self.packages.changelog(&decoded(name)))
            }
            ("POST", "/v1/packages/setup") => answered(202, self.packages.set_up()),
            ("POST", "/v1/packages/refresh") => answered(202, self.packages.refresh()),
            ("POST", "/v1/packages/plan") => answered(200, self.packages.review(&body)),
            ("POST", "/v1/packages/apply") => answered(202, self.packages.apply(field("planId"), None)),
            ("POST", "/v1/channel") => answered(200, self.updates.choose(&body)),
            ("POST", "/v1/plan") => answered(200, self.updates.review(field("tag"), body["returnToStable"] == true)),
            ("POST", "/v1/download") => answered(200, self.updates.download(field("planId"))),
            ("POST", path @ ("/v1/apply" | "/v1/update-backup/apply")) => {
                let backups = (path == "/v1/update-backup/apply")
                    .then(|| self.known_backups())
                    .transpose();
                match backups
                    .map_err(updates::ApplyError::Backup)
                    .and_then(|backups| self.updates.apply(field("planId"), backups))
                {
                    Ok(value) => Response::json(202, &value),
                    Err(updates::ApplyError::Backup(error)) => Response::json(422, &json!({ "error": reason(&error) })),
                    Err(updates::ApplyError::Update(error)) => answered(202, Err(error)),
                }
            }
            ("POST", "/v1/update-backup/cancel") => answered(
                202,
                self.known_backups().and_then(|backups| {
                    let id = field("jobId");
                    if !backups.cancel_update(id)? {
                        return Err(packages::refuse("This update is no longer backing up."));
                    }
                    Ok(json!({ "jobId": id, "state": "cancelled" }))
                }),
            ),
            ("POST", "/v1/recover") => answered(202, self.updates.recover(field("jobId"))),
            ("GET", "/v1/assistant") => answer(self.assistant.programs()),
            ("POST", "/v1/assistant/identify") => answered(200, self.assistant.identify(&body)),
            ("POST", "/v1/assistant/steer") => answered(200, self.assistant.steer(&body)),
            ("POST", "/v1/assistant/code") => answered(200, self.assistant.code(&body)),
            ("POST", "/v1/assistant/reset") => answered(200, self.assistant.reset()),
            ("POST", "/v1/assistant/clear") => answer(self.assistant.clear()),
            ("GET", "/v1/restart") => answer(self.restart.status()),
            ("POST", "/v1/restart/plan") => answered(200, self.restart.review()),
            ("POST", "/v1/restart/apply") => answered(202, self.restart.apply(field("planId"))),
            (method, path) if path.starts_with("/v1/backups") => {
                let good = if method == "GET" { 200 } else { 202 };
                answered(good, self.backup(method, path, &body))
            }
            (method, path) if path.starts_with("/v1/app-data") => {
                let unknown =
                    || packages::refuse("Orbis does not know where its data is. Run the Orbis install command.");
                let desk = self.app_data.as_ref().ok_or_else(unknown);
                answered(200, desk.and_then(|desk| desk.answer(method, path, &body)))
            }
            (method, path) if path.starts_with("/v1/history") => answered(200, self.history(method, path, &body)),
            _ => Response::json(404, &json!({ "error": "This server cannot do that." })),
        }
    }

    fn known_backups(&self) -> io::Result<&Backups> {
        let unknown = || packages::refuse("Orbis does not know where its data is. Run the Orbis install command.");
        self.backups.as_ref().ok_or_else(unknown)
    }

    fn change_network(&self, order: Value) -> io::Result<Value> {
        let order = serde_json::from_value(order).map_err(|_| refuse("These network settings are not complete."))?;
        let program = std::env::current_exe()?;
        self.network(|network| {
            let (id, tailnet) = network.start(&order, &program)?;
            Ok(json!({ "id": id, "tailnet": tailnet }))
        })
    }

    fn network(&self, work: impl FnOnce(&Network) -> io::Result<Value>) -> io::Result<Value> {
        let docker = Docker::context(&self.config.context);
        let place = Place {
            state: self.config.state.clone(),
            ..Place::default()
        };
        work(&Network {
            place: &place,
            docker: &docker,
            units: &Systemd,
            root: self.config.installed()?.to_owned(),
            patience: Duration::ZERO,
        })
    }

    fn backup(&self, method: &str, path: &str, body: &Value) -> io::Result<Value> {
        let backups = self.known_backups()?;
        let id = body["id"].text();
        let owner = body["owner"].as_u64().unwrap_or_default();
        let password = body["password"].as_str();
        let told = |backup: crate::backup::Backup| json!(backup);
        match (method, path) {
            ("GET", "/v1/backups") => Ok(backups.list()),
            ("POST", "/v1/backups") => backups
                .make(&Order {
                    owner,
                    password,
                    media: body["media"] == true,
                    label: body["label"].as_str().map(str::to_owned),
                })
                .map(told),
            ("POST", "/v1/backups/keep") => backups.keep_for(
                body["hours"].as_u64().unwrap_or_default(),
                body["revision"].as_u64().unwrap_or_default(),
            ),
            ("POST", "/v1/backups/receive") => backups.receive(owner, body["from"].as_str()).map(told),
            ("POST", "/v1/backups/received") => backups.received(id).map(told),
            ("POST", "/v1/backups/check") => backups.check(id, password).map(told),
            ("POST", "/v1/backups/inspect") => backups.inspect_file(id, body["seal"].text()),
            ("POST", "/v1/backups/restore") => backups.restore(id, body["seal"].text()),
            ("POST", "/v1/backups/restore/cancel") => backups.cancel_restore(id),
            ("POST", "/v1/backups/cancel") => backups.cancel(id).map(told),
            ("POST", "/v1/backups/remove") => backups.remove(id).map(|()| json!({ "removed": true })),
            _ => Err(packages::refuse("This server cannot do that.")),
        }
    }

    fn history(&self, method: &str, path: &str, body: &Value) -> io::Result<Value> {
        let backups = self.known_backups()?;
        let (id, owner) = (body["id"].text(), body["owner"].as_u64().unwrap_or_default());
        let spot =
            || serde_json::from_value(body.clone()).map_err(|_| packages::refuse("Choose something from the history."));
        match (method, path) {
            ("GET", "/v1/history") => Ok(backups.history()),
            ("GET", "/v1/history/run") => Ok(backups.last_run()),
            ("POST", "/v1/history") => backups.remember(owner, "hand").map(|run| json!(run)),
            ("POST", "/v1/history/schedule") => backups.schedule(body),
            ("POST", "/v1/history/find") => crate::history::recovery::find(body["folder"].as_str()),
            ("POST", "/v1/history/open") => backups.open_history(owner, body["folder"].text(), body["key"].text()),
            ("POST", "/v1/history/inspect" | "/v1/history/restore") => {
                backups.recover_history(owner, body["history"].text(), id, path.ends_with("/restore"))
            }
            ("POST", "/v1/history/search") => backups.search(body),
            ("POST", "/v1/history/check" | "/v1/history/back" | "/v1/history/check-item" | "/v1/history/back-item") => {
                let spot: crate::history::browse::Spot = spot()?;
                if path.ends_with("-item") || body.get("path").is_some() {
                    spot.item()?;
                }
                if path.starts_with("/v1/history/check") {
                    backups.look_at(spot)
                } else {
                    backups.go_back(spot, body["reviewId"].text(), body["acceptWithoutSafety"] == true)
                }
            }
            ("POST", "/v1/history/forget") => backups.forget(id),
            ("POST", "/v1/history/key") => backups.history_key(),
            ("POST", "/v1/history/key/saved") => backups.history_key_saved(body["end"].text()),
            ("POST", "/v1/history/unlock") => backups.unlock_history(body["key"].text()),
            ("POST", "/v1/history/place") => {
                backups.move_history(body["folder"].as_str(), body["acceptSameDisk"] == true)
            }
            ("POST", "/v1/history/new") => backups.begin_new_history(),
            ("POST", "/v1/history/browse") => backups.browse(&spot()?),
            ("POST", "/v1/history/desk") => backups.desk(
                &serde_json::from_value(body.clone())
                    .map_err(|_| packages::refuse("Choose something from the history."))?,
            ),
            ("POST", "/v1/history/take") => backups.take_out(owner, &spot()?).map(|taken| json!(taken)),
            ("POST", "/v1/history/taken") => backups.taken(id).map(|taken| json!(taken)),
            _ => Err(packages::refuse("This server cannot do that.")),
        }
    }

    fn serve(&self, mut stream: UnixStream) {
        let limit = || Instant::now() + Duration::from_secs(10);
        let response = match Request::read_with_limit(
            &mut stream,
            |path| if path == "/v1/assistant/answer" { 12 << 20 } else { BODY },
            limit(),
        ) {
            Ok(request) if (request.method.as_str(), request.path.as_str()) == ("POST", "/v2/assistant/files") => {
                match assistant::live_files::serve(&self.config, &request.json().unwrap_or_default(), &mut stream) {
                    Ok(()) => return,
                    Err(error) => answered(200, Err(error)),
                }
            }
            Ok(request) if (request.method.as_str(), request.path.as_str()) == ("POST", "/v2/assistant/command") => {
                answered(
                    200,
                    assistant::command::run(&self.config, &request.json().unwrap_or_default(), &stream),
                )
            }
            Ok(request) if (request.method.as_str(), request.path.as_str()) == ("POST", "/v1/assistant/answer") => {
                match self.assistant.answer(&request.json().unwrap_or_default(), &mut stream) {
                    Ok(()) => return,
                    Err(error) => answered(200, Err(error)),
                }
            }
            Ok(request) if (request.method.as_str(), request.path.as_str()) == ("POST", "/v1/assistant/check") => {
                answered(
                    200,
                    self.assistant.signed_in(&request.json().unwrap_or_default(), &stream),
                )
            }
            Ok(request) if (request.method.as_str(), request.path.as_str()) == ("POST", "/v1/assistant/models") => {
                answered(200, self.assistant.models(&request.json().unwrap_or_default(), &stream))
            }
            Ok(request) if (request.method.as_str(), request.path.as_str()) == ("POST", "/v1/assistant/limits") => {
                answered(200, self.assistant.limits(&request.json().unwrap_or_default(), &stream))
            }
            Ok(request) if (request.method.as_str(), request.path.as_str()) == ("POST", "/v1/assistant/manage") => {
                answered(200, self.assistant.manage(&request.json().unwrap_or_default(), &stream))
            }
            Ok(request) if (request.method.as_str(), request.path.as_str()) == ("POST", "/v1/assistant/login") => {
                match self.assistant.login(&request.json().unwrap_or_default(), &mut stream) {
                    Ok(()) => return,
                    Err(e) => answered(200, Err(e)),
                }
            }
            Ok(request) => self.respond(&request),
            Err(_) => Response::json(400, &json!({ "error": "The request is not complete." })),
        };
        let _ = response.write(&mut stream, false, limit());
    }

    pub fn run(self: &Arc<Self>, listener: &UnixListener) -> io::Result<()> {
        let own = Arc::clone(self);
        // Apps stopped by a backup that was cut short have to come back without anyone asking.
        std::thread::Builder::new().spawn(move || {
            if let Some(backups) = &own.backups {
                backups.keep();
            }
        })?;
        let own = Arc::clone(self);
        std::thread::Builder::new().spawn(move || {
            if let Some(app_data) = &own.app_data {
                app_data.keep();
            }
        })?;
        let usage = self.disk_use.clone();
        std::thread::Builder::new().spawn(move || usage.keep())?;
        let tailscale = Arc::clone(&self.tailscale);
        std::thread::Builder::new()
            .stack_size(256 << 10)
            .spawn(move || tailscale.keep())?;
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    let host = Arc::clone(self);
                    std::thread::Builder::new()
                        .stack_size(512 << 10)
                        .spawn(move || host.serve(stream))?;
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::Interrupted | io::ErrorKind::ConnectionAborted
                    ) => {}
                Err(error) => return Err(error),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http;

    #[test]
    fn answers_on_its_socket() {
        let root = crate::fake::Folder::new("host");
        std::fs::create_dir_all(root.join("state")).unwrap();
        let own = root.join("host.sock");
        let config = Config {
            root: None,
            context: "default".to_owned(),
            state: root.clone(),
            releases: None,
            denied: false,
        };
        let host = Host::new(config, "/bin/true".into());
        let listener = UnixListener::bind(&own).unwrap();
        std::thread::spawn(move || host.run(&listener));
        let ask = |method: &str, path: &str, body: Option<&Value>| {
            http::call(&own, method, path, &[], body, BODY, Duration::from_secs(5)).unwrap()
        };
        let reply = ask("GET", "/v1/telemetry", None);
        assert_eq!((reply.status, &reply.json().unwrap()["available"]), (200, &json!(true)));
        for action in ["install", "suspend", "restart", "shutdown", "poweroff"] {
            let reply = ask("POST", "/v1/orbis/power", Some(&json!({ "action": action })));
            assert_eq!(reply.status, 409);
            let error = reply.json().unwrap();
            assert!(error["error"].text().contains(if action == "install" {
                "Unknown"
            } else {
                "not installed"
            }));
        }
        let refused = ask("POST", "/v1/drives/test", Some(&json!({ "id": 5 })));
        assert_eq!(
            (refused.status, refused.json().unwrap()["error"].is_string()),
            (409, true)
        );
        assert_eq!(
            ask("POST", "/v1/restart/apply", Some(&json!({ "planId": "x" }))).status,
            409
        );
        assert_eq!(ask("GET", "/v1/packages/job", None).json().unwrap()["job"], Value::Null);
        assert_eq!(
            ask("GET", "/v1/setup-code", None).json().unwrap(),
            json!({ "needed": false })
        );
        assert_eq!(ask("GET", "/v1/unknown", None).status, 404);
        assert_eq!(decoded("libstdc%2B%2B6%3Aamd64%"), "libstdc++6:amd64%");
    }

    /// The tests of Core read the same file, so neither side can change what they say to each other alone.
    #[test]
    fn the_assistant_speaks_as_core_expects() {
        if unsafe { libc::geteuid() } < 1000 {
            return;
        }
        let root = crate::fake::Folder::new("host-assistant");
        std::fs::create_dir_all(root.join("state")).unwrap();
        let (assistant, home) = assistant::tests::person(&root);
        let program = home.join(".local/share/claude/versions/2.1.9");
        std::fs::create_dir_all(program.parent().unwrap()).unwrap();
        let locks = assistant::tests::can_lock();
        if locks {
            assistant::tests::build(&root, &program);
        } else {
            std::fs::write(&program, b"\x7fELF").unwrap();
            std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        }
        std::os::unix::fs::symlink(&program, home.join(".local/bin/claude")).unwrap();
        let hash = <sha2::Sha256 as sha2::Digest>::digest(std::fs::read(&program).unwrap());
        let said = include_str!("../../tests/fixtures/assistant.json")
            .replace(&"a".repeat(64), &crate::package::hex(hash))
            .replace("/home/anna", home.to_str().unwrap());
        let said: Value = serde_json::from_str(&said).unwrap();

        let config = Config {
            root: None,
            context: "default".to_owned(),
            state: root.clone(),
            releases: None,
            denied: false,
        };
        let mut host = Host::new(config, "/bin/true".into());
        Arc::get_mut(&mut host).unwrap().assistant = assistant;
        let own = root.join("host.sock");
        let listener = UnixListener::bind(&own).unwrap();
        std::thread::spawn(move || host.run(&listener));
        let ask = |path: &str| {
            let body = said[path].get("body");
            let method = if body.is_some() { "POST" } else { "GET" };
            http::call(&own, method, path, &[], body, BODY, Duration::from_secs(20)).unwrap()
        };
        let exact = |path: &str| {
            let reply = ask(path);
            assert_eq!(
                (reply.status, reply.json().unwrap()),
                (200, said[path]["answer"].clone()),
                "{path}"
            );
        };
        exact("/v1/assistant");
        exact("/v1/assistant/identify");
        let answer = "/v1/assistant/answer";
        if locks {
            exact("/v1/assistant/check");
            let reply = ask(answer);
            let text = String::from_utf8(reply.body).unwrap();
            let lines: Vec<Value> = text.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
            assert_eq!((reply.status, json!(lines)), (200, said[answer]["lines"].clone()));
        }
        exact("/v1/assistant/clear");
        std::fs::remove_file(&program).unwrap();
        std::fs::write(&program, b"\x7fELF other").unwrap();
        std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let reply = ask(answer);
        assert_eq!(
            (reply.status, reply.json().unwrap()),
            (409, said[answer]["refused"].clone())
        );
    }
}
