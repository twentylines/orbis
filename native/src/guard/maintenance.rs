//! What Sentinel does to the installation itself: removing the dashboard, installing another version and resetting it.
//! None of it needs the dashboard, and whatever keeps the lock too long is ended.

use std::io;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::held::{UPDATING, told as doing_told};
use super::{Guard, Work, identifier, problem};
use crate::auth::Binding;
use crate::files;
use crate::hold;
use crate::http::{Response, refuse};
use crate::launch;
use crate::power::{DATABASE, Orbis};
use crate::reset::{Accounts, Database, Reset};
use crate::restore::is_restore;
use crate::update::{Order, Updater};
use crate::versions::Versions;

/// Sentinel gives up on an answer after 65 seconds.
const LOOK: Duration = Duration::from_secs(25);
const TASK: &str = "sentinel-task.json";
const MISTAKE: &str = "Sentinel stopped this because of a mistake in Orbis.";
const INTERRUPTED: &str = "Sentinel was interrupted before this was finished.";

/// Work that takes longer than one answer. Its identifier is only known to whoever asked for it, so it can still say
/// how it went once the accounts are gone. Only what is on the disk counts as done.
#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Task {
    id: String,
    action: String,
    state: Progress,
    step: String,
    reason: Option<String>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Progress {
    Working,
    Done,
    Failed,
}

pub(super) type Body = Map<String, Value>;

impl Guard {
    fn stored_task(&self) -> Option<Task> {
        files::load(&self.setup.state.join(TASK), 1 << 16)
    }

    fn store_task(&self, task: &Task) -> io::Result<()> {
        files::save(&self.setup.state.join(TASK), task)
    }

    pub(super) fn task(&self, id: &Value) -> Response {
        let own = files::locked(&self.task).clone();
        match own.or_else(|| self.stored_task()).filter(|task| *id == *task.id) {
            Some(task) => Response::json(200, &json!(task)),
            None => problem(404, "Nobody knows any more how this went. Check the system status."),
        }
    }

    fn step(&self, step: &str) {
        if let Some(task) = &mut *files::locked(&self.task) {
            step.clone_into(&mut task.step);
        }
    }

    /// Answers at once, and does the work after that. Only one at a time, because each changes the whole installation.
    fn begin(
        &self,
        action: &'static str,
        work: impl FnOnce(&Guard, &str) -> io::Result<()> + Send + 'static,
    ) -> (Response, Option<Work>) {
        let id = identifier();
        let mut own = files::locked(&self.task);
        if let Some(task) = own.as_ref().filter(|task| task.state == Progress::Working) {
            let doing = if task.action == "reset" {
                "resetting Orbis"
            } else {
                "removing the dashboard"
            };
            return (problem(409, &format!("Sentinel is still {doing}.")), None);
        }
        let task = Task {
            id: id.clone(),
            action: action.to_owned(),
            state: Progress::Working,
            step: String::new(),
            reason: None,
        };
        if let Err(error) = self.store_task(&task) {
            return (problem(409, &format!("Nothing was changed. {error}")), None);
        }
        *own = Some(task);
        let answer = Response::json(202, &json!({ "jobId": id, "state": "accepted" }));
        let work: Work = Box::new(move |guard| {
            let all = std::panic::AssertUnwindSafe(|| work(guard, &id));
            let result = std::panic::catch_unwind(all).unwrap_or_else(|panic| {
                #[cfg(test)]
                let panic = crate::fake::uncut(panic);
                drop(panic);
                guard.start_again(action);
                Err(refuse(MISTAKE))
            });
            guard.finish_task(result);
        });
        (answer, Some(work))
    }

    fn finish_task(&self, result: io::Result<()>) {
        let mut own = files::locked(&self.task);
        let Some(task) = &mut *own else { return };
        let reason = result.err().map(|error| error.to_string());
        if let Some(reason) = &reason {
            eprintln!("{}: {reason}", task.action);
        }
        task.state = if reason.is_none() {
            Progress::Done
        } else {
            Progress::Failed
        };
        task.reason = reason;
        match files::retry(Duration::from_secs(2), 500, || self.store_task(task)) {
            Ok(()) => *own = None,
            Err(error) => {
                task.state = Progress::Failed;
                task.reason.get_or_insert_with(|| {
                    format!("How this went could not be saved. Check the system status. {error}")
                });
            }
        }
    }

    /// Whatever stopped halfway, Orbis runs again unless somebody wants it to be off or removed it.
    fn start_again(&self, action: &str) {
        self.step("starting");
        let orbis = self.orbis();
        if orbis.intent() == "on" && (action == "reset" || !orbis.incomplete()) {
            self.bring_back(None, |orbis| orbis.start(|_| ()));
        }
    }

    /// Work of a process that was ended or lost its power. Nobody can begin anything until this one took it over.
    pub(super) fn interrupted_task(&self) -> Option<String> {
        let task = self.stored_task().filter(|task| task.state == Progress::Working)?;
        let action = task.action.clone();
        *files::locked(&self.task) = Some(task);
        Some(action)
    }

    /// It is over, and whoever waits for it is told so.
    pub(super) fn pick_up(&self, action: &str) {
        let orbis = self.orbis();
        let reset = Reset {
            orbis: &orbis,
            root: &self.setup.root,
        };
        let rest = if action != "reset" {
            "Try again."
        } else if reset.pending().is_some() {
            "Orbis finishes it when it starts."
        } else {
            "Check the system status, then try again."
        };
        self.start_again(action);
        self.finish_task(Err(refuse(format!("{INTERRUPTED} {rest}"))));
    }

    /// An update that works is not ended without being asked. One that is stuck is no reason to wait.
    pub(super) fn updating(&self, restart: bool) -> Option<Response> {
        let setup = &self.setup;
        let change = crate::change::read(&setup.place.state).ok().flatten()?;
        if restart && (crate::network::is_network(&change) || crate::relocate::is_move(&change)) {
            return None;
        }
        launch::at_work(&*setup.units, &change).unwrap_or(false).then(|| {
            let message = if is_restore(&change) {
                "A backup is being restored. Orbis starts by itself afterwards."
            } else {
                UPDATING
            };
            problem(409, message)
        })
    }

    fn versions(&self) -> Versions<'_> {
        let setup = &self.setup;
        Versions {
            place: &setup.place,
            docker: &setup.docker,
            releases: &setup.releases,
            root: &setup.root,
        }
    }

    pub(super) fn maintain(&self, from: &str, body: &Body) -> Option<(Response, Option<Work>)> {
        let text = |key: &str| body.get(key).and_then(Value::as_str);
        let confirmed = |phrase: &str| text("confirmation") == Some(phrase);
        let told = |result: io::Result<Value>| match result {
            Ok(value) => (Response::json(200, &value), None),
            Err(error) => (problem(409, &error.to_string()), None),
        };
        let shown = body.get("stops").and_then(Value::as_array).into_iter().flatten();
        let shown: Vec<String> = shown.filter_map(Value::as_str).map(str::to_owned).collect();
        Some(match text("action")? {
            "versions" => told(Ok(self.versions().list())),
            "review-version" => told(self.versions().review(text("tag")?)),
            "install-version" => match (self.updating(false), text("tag"), text("identity")) {
                (Some(busy), ..) => (busy, None),
                (None, Some(tag), Some(identity)) => match self.install(tag, identity) {
                    Ok(id) => {
                        let answer = json!({ "jobId": id, "state": "accepted" });
                        (Response::json(202, &answer), None)
                    }
                    Err(error) => told(Err(error)),
                },
                _ => return None,
            },
            "review-uninstall" => told(self.review_uninstall()),
            "uninstall" if confirmed("UNINSTALL ORBIS") => match self.decided(from, body, false) {
                Ok(decided) => self.begin("uninstall", move |guard, _| guard.uninstall(&shown, &decided)),
                Err(refused) => (refused, None),
            },
            "review-reset" => told(self.review_reset()),
            "reset" => {
                let accounts = Accounts::parse(text("accounts")?)?;
                let lost = body.get("databaseLost")?.as_bool()?;
                let phrase = match accounts {
                    Accounts::Keep => "RESET ORBIS",
                    Accounts::Remove => "REMOVE ACCOUNTS",
                };
                if !confirmed(phrase) {
                    return None;
                }
                match self.decided(from, body, accounts == Accounts::Remove) {
                    Ok(decided) => self.begin("reset", move |guard, id| {
                        guard.reset(id, accounts, lost, &shown, &decided)
                    }),
                    Err(refused) => (refused, None),
                }
            }
            _ => return None,
        })
    }

    /// Starts Docker if it does not run. One that hangs is left alone, because every app would stop with it.
    fn docker_answers(&self) -> io::Result<()> {
        let setup = &self.setup;
        if setup.docker.list().is_ok() {
            return Ok(());
        }
        let _ = setup.units.start(&["docker.service".to_owned()]);
        let limit = Duration::from_secs(if cfg!(test) { 1 } else { 20 });
        files::retry(limit, 500, || setup.docker.list())
            .map(drop)
            .map_err(|error| {
                refuse(format!(
                    "Nothing was changed, because Docker does not work. Restart the server and try again. {error}"
                ))
            })
    }

    fn install(&self, tag: &str, identity: &str) -> io::Result<String> {
        self.versions().allowed(tag)?;
        let setup = &self.setup;
        // Whoever is stuck here is ended now, not after minutes.
        drop(hold::admit(&setup.place.state, hold::SOON)?);
        let updater = Updater {
            place: &setup.place,
            docker: &setup.docker,
            units: &*setup.units,
            releases: &setup.releases,
        };
        let id = identifier();
        let order = Order {
            id: &id,
            tag,
            identity: Some(identity),
            install: true,
            extra: &[],
        };
        updater.send(&std::env::current_exe()?, &order, false)?;
        Ok(id)
    }

    fn review_uninstall(&self) -> io::Result<Value> {
        let change = crate::change::read(&self.setup.place.state)?;
        let (stops, notes) = doing_told(&self.doing(change.as_ref())?);
        Ok(json!({ "stops": stops, "notes": notes, "password": self.needs_password() }))
    }

    fn uninstall(&self, shown: &[String], decided: &Binding) -> io::Result<()> {
        self.docker_answers()?;
        let mut held = self.hold(shown, "Orbis was uninstalled during the restore.", true)?;
        self.still_decided(decided)?;
        held.remove_dashboard(&self.orbis())
            .map_err(|error| refuse(format!("The dashboard could not be removed. {error}")))
    }

    /// Only looks. Nobody has decided anything yet, so nobody is waited for or ended, and what could not be seen without
    /// that is looked at after the decision.
    fn review_reset(&self) -> io::Result<Value> {
        let orbis = self.orbis();
        let reset = Reset {
            orbis: &orbis,
            root: &self.setup.root,
        };
        let change = crate::change::read(&self.setup.place.state)?;
        let doing = self.doing(change.as_ref())?;
        let mut database = None;
        // A database that is being replaced says nothing about the one that comes back.
        if change.is_none() {
            database = reset.look(LOOK, false).ok().flatten();
            // Nobody works on anything, so a sleeping one can be woken for this.
            if database.is_none()
                && doing.is_empty()
                && let Ok(_working) = self.working.try_lock()
                && let Some(_held) = hold::attempt(&self.setup.state, Duration::ZERO)?
            {
                database = reset.look(LOOK, true).ok().flatten();
                if orbis.intent() != "on" {
                    let _ = self.setup.docker.stop(DATABASE, 30);
                }
            }
        }
        let lost = matches!(database, Some(Database::Lost(_)));
        let erasing = reset.erasing().is_some();
        let (stops, mut notes) = doing_told(&doing);
        if erasing && lost {
            notes.push(
                "Erasing all apps was already confirmed, but without the database Orbis cannot go on with it. They stay.",
            );
        } else if erasing {
            notes.push(
                "Erasing all apps and their data was already confirmed. Orbis goes on with it when it starts, and removes the accounts after that.",
            );
        }
        if database.is_none() {
            notes.push(
                "The database is checked after you confirm. If it cannot be opened, nothing is changed and you can choose again.",
            );
        }
        Ok(json!({
            "databaseLost": lost,
            "reason": match &database { Some(Database::Lost(reason)) => Some(reason), _ => None },
            "keep": reset.refusal(Accounts::Keep, database.as_ref()),
            "stops": stops,
            "notes": notes,
            "password": self.needs_password(),
        }))
    }

    fn reset(&self, id: &str, accounts: Accounts, lost: bool, shown: &[String], decided: &Binding) -> io::Result<()> {
        let setup = &self.setup;
        self.docker_answers()?;
        let incomplete = {
            let _held = self.hold(shown, "Orbis was reset during the restore.", false)?;
            self.change_accounts(&self.orbis(), id, accounts, lost, decided)?
        };
        if incomplete {
            let not = |error: io::Error| refuse(format!("The reset is done, but Orbis does not start. {error}"));
            launch::mend(&setup.place, &setup.docker, &*setup.units).map_err(not)?;
        }
        Ok(())
    }

    /// Returns whether a part of Orbis is missing and has to be put back.
    fn change_accounts(
        &self,
        orbis: &Orbis,
        id: &str,
        accounts: Accounts,
        lost: bool,
        decided: &Binding,
    ) -> io::Result<bool> {
        let reset = Reset {
            orbis,
            root: &self.setup.root,
        };
        let certain = || {
            self.still_decided(decided)?;
            if accounts == Accounts::Remove {
                self.gate().keep_accounts()?;
            }
            Ok(())
        };
        let result = reset.run(id, accounts, lost, certain, |step| self.step(step));
        if result.is_ok() {
            self.step("starting");
        }
        let incomplete = orbis.incomplete();
        let started = if incomplete || (result.is_err() && !reset.initialized()) {
            Ok(())
        } else {
            orbis.start(|_| ())
        };
        match (result, started) {
            (Ok(gone), Ok(())) => {
                if gone && !incomplete {
                    self.gate().end_accounts(decided).map_err(|error| {
                        refuse(format!(
                            "The reset is done, but the old accounts still open Sentinel until Orbis starts again. {error}"
                        ))
                    })?;
                }
                Ok(incomplete)
            }
            (Ok(_), Err(error)) => Err(refuse(format!(
                "The reset is done, but Orbis does not start. {error} Install another version with Switch version."
            ))),
            (Err(error), _) if reset.pending().is_some() => Err(refuse(format!(
                "The reset is not finished. {error} Start it again, or restart Orbis to let the dashboard finish it."
            ))),
            (Err(error), _) => Err(error),
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::change::{Change, Turn};
    use crate::docker::Docker;
    use crate::fake::{Fault, faulty, release, serve};
    use crate::json::Json;
    use crate::package::{Trust, unpack};
    use crate::place::{Place, link};
    use crate::power::{CORE, PROXY};
    use crate::releases::{Channel, Releases, choose};
    use crate::systemd::Units;
    use crate::whole::Server;
    use std::fs;
    use std::process::{Child, Command, Stdio};

    const NOWHERE: &str = "http://127.0.0.1:9";
    const JOURNAL: &str = "state/orbis-reset/active.json";
    const NOBODY: &str = r#"{"version":1,"operators":[]}"#;

    fn guard(server: &Server, docker: Docker, releases: Releases) -> Guard {
        Guard::new(super::super::Setup {
            root: server.root.clone(),
            state: server.place.state.clone(),
            docker,
            units: Box::new(server.units.clone()),
            grace: 1,
            certificates: server.folder.join("certificates"),
            place: Place::under(&server.folder),
            releases,
            backups: server.backups(),
        })
    }

    pub fn usual(server: &Server) -> Guard {
        guard(server, server.fake.docker(), Releases::new(Some(NOWHERE.into())))
    }

    fn post(guard: &Guard, path: &str, body: Value) -> (u16, Value) {
        use std::io::Write;
        let (mut here, mut there) = std::os::unix::net::UnixStream::pair().unwrap();
        let body = body.to_string();
        write!(
            there,
            "POST /{path} HTTP/1.1\r\nHost: test\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let request = crate::http::Request::read(&mut here, 8192, std::time::Instant::now() + LOOK).unwrap();
        let response = guard.respond(&request).0;
        (
            response.status,
            serde_json::from_slice(&response.body).unwrap_or_default(),
        )
    }

    /// Asks as somebody who unlocked Sentinel.
    fn ask(guard: &Guard, mut body: Value) -> (u16, Value, Option<Work>) {
        if body["recoveryToken"].is_null() {
            body["recoveryToken"] = json!(guard.gate().open());
        }
        let (response, work) = guard.maintain("", body.as_object().unwrap()).unwrap();
        (response.status, serde_json::from_slice(&response.body).unwrap(), work)
    }

    /// Does what was asked and says how it went.
    fn done(guard: &Guard, body: Value) -> (String, String) {
        let (status, told, work) = ask(guard, body);
        assert_eq!((status, &told["state"]), (202, &json!("accepted")), "{told}");
        work.unwrap()(guard);
        went(guard, &told["jobId"])
    }

    fn went(guard: &Guard, id: &Value) -> (String, String) {
        let task: Value = serde_json::from_slice(&guard.task(id).body).unwrap();
        (task["state"].text().to_owned(), task["reason"].text().to_owned())
    }

    /// Somebody who confirms this with the password.
    fn decide(guard: &Guard) -> Binding {
        let body = json!({ "password": "fixture password", "totpCode": crate::auth::tests::code() });
        let decided = guard.decided("", body.as_object().unwrap(), true);
        decided.unwrap_or_else(|refused| panic!("{}", String::from_utf8_lossy(&refused.body)))
    }

    fn uninstall() -> Value {
        json!({ "action": "uninstall", "confirmation": "UNINSTALL ORBIS" })
    }

    fn reset(accounts: &str, lost: bool) -> Value {
        let phrase = if accounts == "keep" {
            "RESET ORBIS"
        } else {
            "REMOVE ACCOUNTS"
        };
        json!({ "action": "reset", "accounts": accounts, "confirmation": phrase, "databaseLost": lost,
            "password": "fixture password" })
    }

    /// Somebody who never lets go of a lock.
    fn stuck(server: &Server, lock: &str) -> Child {
        let path = server.place.state.join(lock);
        let program = ["--no-fork".as_ref(), path.as_os_str(), "sleep".as_ref(), "60".as_ref()];
        let child = Command::new("flock")
            .args(program)
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let taken = || {
            files::lock_file(&path)
                .and_then(|file| files::try_lock(&file))
                .is_ok_and(|free| !free)
        };
        assert!(files::wait_for(Duration::from_secs(5), 10, taken));
        child
    }

    /// Choices of two accounts, and what belongs to nobody or to an app.
    fn live_in(server: &Server) {
        for (path, text) in [
            ("state/desktop/1.json", "{}"),
            ("state/desktop/2.json", "{}"),
            ("state/theme-packs/2/pack.json", "{}"),
            ("state/themes/accounts/9.json", "{}"),
            ("state/themes/packs/a.orbis", "x"),
            ("state/widgets/places/1.json", "{}"),
            ("state/widgets/own/clock.json", "{}"),
            ("state/wallpapers/1.image", "x"),
            ("state/wallpapers/1.image.saved", "x"),
            ("state/desktop/shared.json", "{}"),
            ("state/agent-keys.json", "{}"),
            ("state/auth/passkeys.json", r#"{"users":{"2":{},"9":{}}}"#),
            (
                "state/auth/recovery.json",
                include_str!("../../tests/fixtures/recovery.json"),
            ),
            (
                "state/cluster.json",
                r#"{"id":"here","role":"member","invite":{"a":1},"admin":{"id":"there"},"peers":[{"id":"there"}],"nonces":[["a",1]]}"#,
            ),
            (
                "state/cluster-sync/settings.json",
                r#"{"revision":3,"receiving":{"revision":1,"userId":2},"plans":[1],"receipts":{"a":1}}"#,
            ),
            (
                "state/settings.json",
                r#"{"port":1,"guestDashboard":true,"themeBase":"dark"}"#,
            ),
            ("cache/cache.sqlite", "sessions"),
        ] {
            server.write(path, text);
        }
        let env = server.read(".env");
        server.write(".env", &format!("{env}JWT_SECRET=fixture-jwt-secret\n"));
        server
            .fake
            .answers
            .lock()
            .unwrap()
            .insert("SELECT id".into(), "1\r\n2\r\n".into());
    }

    fn journal(server: &Server) -> Value {
        serde_json::from_str(&server.read(JOURNAL)).unwrap_or_default()
    }

    fn apps_untouched(server: &Server) {
        for path in ["app-data/store/photos/picture", "app-data/store/notes/note"] {
            assert_eq!(server.read(path), "before", "{path}");
        }
        for path in [
            "apps/store/photos/config.json",
            "user-config/store/photos/app.env",
            "app-data/shared",
            "media/film",
        ] {
            assert!(server.root.join(path).exists(), "{path}");
        }
        assert!(server.fake.runs("photos") && server.fake.runs("stranger"));
        assert!(server.fake.id("notes").is_some() && server.fake.volumes.lock().unwrap().contains_key("album"));
    }

    #[test]
    fn the_dashboard_goes_whatever_state_orbis_is_in() {
        let server = Server::new("uninstall");
        live_in(&server);
        server
            .fake
            .running
            .lock()
            .unwrap()
            .retain(|id| Some(id) != server.fake.id(CORE).as_ref());
        let database = server.fake.id(DATABASE).unwrap();
        server.fake.details.lock().unwrap().remove(&database);
        let mut holder = stuck(&server, "lock");
        let guard = usual(&server);
        assert_eq!(done(&guard, uninstall()), ("done".into(), String::new()));
        assert!(holder.wait().is_ok(), "whoever was stuck with the lock is ended");
        assert!(server.fake.id(CORE).is_none() && server.fake.id(PROXY).is_some());
        apps_untouched(&server);
        assert_eq!(done(&guard, uninstall()).0, "done", "it is gone already");

        let server = Server::new("silent");
        live_in(&server);
        let guard = self::guard(&server, Docker::at("/nonexistent"), Releases::new(None));
        for body in [uninstall(), reset("keep", false)] {
            let (state, reason) = done(&guard, body);
            assert!(state == "failed" && reason.contains("Docker does not work"), "{reason}");
        }
        assert!(server.units.took().contains(&"start docker.service".to_owned()));
        assert!(server.fake.runs(CORE) && !server.root.join(JOURNAL).exists());
        let (status, told, _) = ask(&guard, json!({ "action": "review-reset" }));
        assert!(status == 200 && told["notes"][0].text().contains("checked after you confirm"));
    }

    #[test]
    fn a_healthy_update_is_stopped_first_and_a_stuck_one_is_taken_back() {
        let server = Server::new("taken-over");
        live_in(&server);
        let guard = usual(&server);
        let units = &server.units;
        let change = Change::new(&identifier(), None, "2.0.0", json!({}));
        let start = |change| {
            launch::start(&server.place, &server.docker, units, change, |unit| {
                units.detach(unit, &[])
            })
        };
        let id = start(change).unwrap();
        for body in [uninstall(), reset("keep", false)] {
            let (state, reason) = done(&guard, body);
            assert!(state == "failed" && reason.contains("Stop the update"), "{reason}");
        }
        // Its worker is gone, and so is whoever should have noticed.
        units.active.lock().unwrap().clear();
        std::thread::scope(|scope| {
            scope.spawn(|| assert_eq!(done(&guard, reset("keep", false)), ("done".into(), String::new())));
            let watcher = format!("orbis-watch-{id}.service");
            assert!(files::wait_for(Duration::from_secs(10), 10, || units.runs(&watcher)));
            assert!(!server.root.join(JOURNAL).exists(), "that comes first");
            crate::install::watch(&server.place, &server.docker, units, &id).unwrap();
        });
        assert_eq!(journal(&server)["phase"], "complete");
    }

    #[test]
    fn a_reset_keeps_accounts_or_removes_them_and_never_an_app() {
        let server = Server::new("reset");
        live_in(&server);
        server
            .fake
            .running
            .lock()
            .unwrap()
            .retain(|id| Some(id) != server.fake.id(CORE).as_ref());
        let guard = usual(&server);
        let (status, told, _) = ask(&guard, json!({ "action": "review-reset" }));
        assert_eq!(
            (status, told),
            (
                200,
                json!({ "databaseLost": false, "reason": null, "keep": null, "stops": [], "notes": [], "password": false })
            )
        );
        let mut holder = stuck(&server, "admission.lock");
        let mut other = stuck(&server, "lock");
        server.fake.took();
        assert_eq!(done(&guard, reset("keep", false)), ("done".into(), String::new()));
        holder.wait().and(other.wait()).unwrap();
        let sql = server
            .fake
            .took()
            .into_iter()
            .find(|call| call.contains("BEGIN"))
            .unwrap();
        assert!(sql.contains("DELETE FROM link WHERE user_id IN (1,2); UPDATE") && !sql.contains(r#"FROM "user""#));
        let read = |path: &str| serde_json::from_str::<Value>(&server.read(path)).unwrap();
        assert_eq!(
            read("state/cluster.json"),
            json!({ "id": "here", "role": "standalone", "peers": [], "nonces": [] })
        );
        let sync = json!({ "revision": 4, "plans": [], "receipts": {},
            "receiving": { "revision": 2, "userId": null, "categories": [], "trustRevision": null } });
        assert_eq!(read("state/cluster-sync/settings.json"), sync);
        let settings = json!({ "port": 1, "guestDashboard": false, "themeBase": "light", "themeColor": "blue",
            "allowAutoThemes": true, "advancedSettings": false });
        assert_eq!(read("state/settings.json"), settings);
        for gone in [
            "desktop/1.json",
            "desktop/2.json",
            "theme-packs/2",
            "themes",
            "widgets/places/1.json",
            "wallpapers/1.image",
            "wallpapers/1.image.saved",
        ] {
            assert!(!server.root.join("state").join(gone).exists(), "{gone}");
        }
        for kept in [
            "state/desktop/shared.json",
            "state/widgets/own/clock.json",
            "state/agent-keys.json",
            "cache/cache.sqlite",
            "state/auth/recovery.json",
        ] {
            assert!(server.root.join(kept).exists(), "{kept}");
        }
        assert_eq!(read(JOURNAL)["accounts"], "keep");
        assert!(server.fake.runs(CORE), "it starts even if it was down before");
        apps_untouched(&server);

        for (body, status) in [
            (json!({ "password": "wrong" }), 400),
            (json!({ "password": null }), 400),
        ] {
            let mut request = reset("remove", false);
            request["password"] = body["password"].clone();
            assert_eq!(ask(&guard, request).0, status);
        }
        server.write("state/settings.json", "{ damaged");
        let mut request = reset("remove", false);
        request["totpCode"] = json!(crate::auth::tests::code());
        assert_eq!(done(&guard, request), ("done".into(), String::new()));
        let sql = server
            .fake
            .took()
            .into_iter()
            .find(|call| call.contains("BEGIN"))
            .unwrap();
        assert!(sql.contains(r#"DELETE FROM "user" WHERE id IN (1,2)"#), "{sql}");
        assert_eq!(read("state/auth/passkeys.json"), json!({ "users": { "9": {} } }));
        assert_eq!(
            read("state/settings.json")["themeBase"],
            "light",
            "a damaged one is replaced"
        );
        assert_eq!(server.read("state/settings.json.damaged"), "{ damaged");
        for gone in ["state/agent-keys.json", "state/widgets", "cache/cache.sqlite"] {
            assert!(!server.root.join(gone).exists(), "{gone}");
        }
        assert_eq!(server.read("data/postgres/table"), "before");
        apps_untouched(&server);
    }

    #[test]
    fn reviewing_a_reset_never_initializes_an_empty_database() {
        let server = Server::new("empty");
        live_in(&server);
        let guard = usual(&server);
        server.docker.halt(&server.fake.id(DATABASE).unwrap(), 1).unwrap();
        let data = server.root.join("data/postgres");
        std::fs::rename(&data, server.root.join("away")).unwrap();
        std::fs::create_dir(&data).unwrap();
        let seen = review(&guard);
        assert!(!server.fake.runs(DATABASE));
        assert_eq!(seen["databaseLost"], true);
        assert!(seen["keep"].text().contains("cannot be kept"));
        assert_eq!(files::items(&data).count(), 0);
        let decided = decide(&guard);
        let run = |lost| guard.reset("12345678-1", Accounts::Remove, lost, &[], &decided);
        assert!(run(false).unwrap_err().to_string().contains("nothing was changed"));
        assert!(!server.fake.runs(DATABASE));
        run(true).unwrap();
        assert!(server.fake.runs(DATABASE));
        assert!(server.fake.runs(CORE));
        apps_untouched(&server);
    }

    #[test]
    fn a_database_that_is_lost_is_put_aside_only_after_somebody_knew() {
        let server = Server::new("lost");
        live_in(&server);
        let guard = usual(&server);
        server.fake.refuse("psql", "invalid page in block 7");
        let before = server.see();
        let (_, told, _) = ask(&guard, json!({ "action": "review-reset" }));
        assert!(told["databaseLost"] == true && told["reason"].text().contains("invalid page"));
        assert!(told["keep"].text().contains("cannot be kept"));
        let run = |accounts, lost| {
            let orbis = guard.orbis();
            let reset = Reset {
                orbis: &orbis,
                root: &server.root,
            };
            reset
                .run("12345678-1", accounts, lost, || Ok(()), |_| ())
                .unwrap_err()
                .to_string()
        };
        assert!(run(Accounts::Remove, false).contains("any more, so nothing was changed"));
        assert!(run(Accounts::Keep, true).contains("cannot be kept"));
        assert!(server.see() == before, "nobody touched anything");
        assert!(
            run(Accounts::Remove, true).contains("could not be replaced"),
            "the new one does not work either"
        );
        assert_eq!(server.read("data/postgres/table"), "before", "the old one is back");
        assert!(!server.root.join(JOURNAL).exists());
        assert!(server.root.join("state/desktop/1.json").exists());

        // The new one works.
        let fake = server.fake.clone();
        *server.fake.hook.lock().unwrap() = Some(Box::new(move |call| {
            if call.contains("SELECT 1") {
                fake.refused.lock().unwrap().remove("psql");
            }
        }));
        let orbis = guard.orbis();
        let reset = Reset {
            orbis: &orbis,
            root: &server.root,
        };
        assert!(
            reset
                .run("12345678-1", Accounts::Remove, true, || Ok(()), |_| ())
                .unwrap()
        );
        assert_eq!(server.read("data/postgres-before-reset-12345678/table"), "before");
        assert_eq!(files::items(server.root.join("data/postgres")).count(), 0);
        assert_eq!(
            journal(&server)["users"],
            json!([1, 2, 9]),
            "only their files still name them"
        );
        assert!(!server.root.join("state/desktop/1.json").exists());
        assert!(!server.fake.took().iter().any(|call| call.contains("BEGIN")));
        apps_untouched(&server);
    }

    #[test]
    fn without_its_container_the_database_is_not_called_lost_for_good() {
        let server = Server::new("missing");
        live_in(&server);
        let database = server.fake.id(DATABASE).unwrap();
        server.fake.details.lock().unwrap().remove(&database);
        let guard = usual(&server);
        let (_, told, _) = ask(&guard, json!({ "action": "review-reset" }));
        assert!(told["reason"].text().contains("Restart Orbis first"));
        let package = server.package();
        link(&server.place.current(), &package.directory).unwrap();
        let mut request = reset("remove", true);
        request["totpCode"] = json!(crate::auth::tests::code());
        assert_eq!(done(&guard, request), ("done".into(), String::new()));
        assert_eq!(journal(&server)["phase"], "complete");
        let change = crate::change::read(&server.place.state).unwrap().unwrap();
        assert!(server.units.runs(&change.worker.unwrap()), "the installer puts it back");
        apps_untouched(&server);
    }

    fn review(guard: &Guard) -> Value {
        let (status, told, _) = ask(guard, json!({ "action": "review-reset" }));
        assert_eq!(status, 200, "{told}");
        told
    }

    #[test]
    fn looking_at_a_reset_ends_nobody_and_the_reset_says_what_it_ends() {
        let server = Server::new("look");
        live_in(&server);
        let guard = usual(&server);
        let units = &server.units;
        let mut holder = stuck(&server, "lock");
        assert_eq!(review(&guard)["databaseLost"], false);
        server.docker.stop(DATABASE, 1).unwrap();
        server.fake.took();
        let told = review(&guard);
        assert!(told["notes"][0].text().contains("checked after you confirm"), "{told}");
        assert!(
            !server.fake.runs(DATABASE),
            "somebody else is working, so it is not started"
        );
        assert!(holder.try_wait().unwrap().is_none(), "and goes on");
        holder.kill().unwrap();
        holder.wait().unwrap();
        server.docker.start(DATABASE).unwrap();

        units.active.lock().unwrap().insert("orbis-backup-a.service".into());
        assert_eq!(review(&guard)["stops"], json!(["orbis-backup-a.service"]));
        let (state, reason) = done(&guard, reset("keep", false));
        assert!(
            state == "failed" && reason.contains("A backup began meanwhile"),
            "{reason}"
        );
        assert!(units.runs("orbis-backup-a.service"), "nobody was told that");
        units.active.lock().unwrap().clear();

        let extra = json!({ "kind": "restore", "root": server.root });
        let change = Change::new(&identifier(), Some("1.0.0".into()), "1.0.0", extra);
        let start = |unit: &str| units.detach(unit, &[]);
        let id = launch::start(&server.place, &server.docker, units, change, start).unwrap();
        let before = server.see();
        let told = review(&guard);
        assert!(told["stops"] == json!([id]) && told["notes"][0].text().contains("being restored right now"));
        let (_, reason) = done(&guard, reset("keep", false));
        assert!(reason.contains("A restore began meanwhile"), "{reason}");
        assert!(server.see() == before && units.runs(&format!("orbis-update-{id}.service")));
        std::thread::scope(|scope| {
            let mut body = reset("keep", false);
            body["stops"] = json!([id]);
            let guard = &guard;
            scope.spawn(move || assert_eq!(done(guard, body), ("done".into(), String::new())));
            let undoing = || {
                let change = crate::change::read(&server.place.state).unwrap();
                change.is_some_and(|change| change.state == crate::change::State::Undoing)
            };
            assert!(files::wait_for(Duration::from_secs(10), 10, undoing));
            crate::install::watch(&server.place, &server.docker, units, &id).unwrap();
        });
        assert_eq!(journal(&server)["phase"], "complete");
    }

    #[test]
    fn a_suspended_database_stays_awake_until_the_reset_is_done() {
        let server = Server::new("asleep");
        live_in(&server);
        let guard = usual(&server);
        guard.orbis().suspend(|_| ()).unwrap();
        assert!(!server.fake.runs(DATABASE));
        assert!(review(&guard)["notes"] == json!([]) && !server.fake.runs(DATABASE));
        assert!(guard.orbis().suspended());
        let fake = server.fake.clone();
        let asleep = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen = asleep.clone();
        *server.fake.hook.lock().unwrap() = Some(Box::new(move |call| {
            if call.contains("psql") && !fake.runs(DATABASE) {
                seen.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }));
        assert_eq!(done(&guard, reset("keep", false)), ("done".into(), String::new()));
        assert!(
            !asleep.load(std::sync::atomic::Ordering::SeqCst),
            "it has to run for that"
        );
        assert!(server.fake.took().iter().any(|call| call.contains("BEGIN")));
        assert!(server.fake.runs(CORE) && !guard.orbis().suspended());
    }

    const RECOVERY: &str = "state/auth/recovery.json";

    #[test]
    fn removed_accounts_open_sentinel_until_the_dashboard_works_without_them() {
        for broken in [false, true] {
            let server = Server::new("operators");
            live_in(&server);
            let core = server.fake.id(CORE).unwrap();
            if broken {
                server.fake.refuse(&core, "no space left on device");
            }
            let first = usual(&server);
            let result = first.reset("12345678-1", Accounts::Remove, false, &[], &decide(&first));
            assert_eq!(result.is_err(), broken, "{result:?}");
            assert_eq!(server.read(RECOVERY) == NOBODY, !broken);
            // However often anything starts again.
            let guard = usual(&server);
            let opens = || guard.gate().accounts().is_ok();
            let session = || {
                let (mut here, mut there) = std::os::unix::net::UnixStream::pair().unwrap();
                std::io::Write::write_all(&mut there, b"GET /unlock HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
                let request = crate::http::Request::read(&mut here, 0, std::time::Instant::now() + LOOK);
                guard.respond(&request.unwrap()).0.status
            };
            assert!(opens());
            if broken {
                // The dashboard says this when it begins to start, and fails after that.
                files::replace(&server.root.join(RECOVERY), NOBODY.as_bytes(), 0o600).unwrap();
                assert!(session() == 200 && opens(), "somebody still has to repair it");
                decide(&usual(&server));
                server.fake.refused.lock().unwrap().clear();
                server.docker.start(&core).unwrap();
            }
            assert!(
                session() == 200 && opens(),
                "Docker health alone cannot release the accounts"
            );
            let token = guard.gate().open();
            fs::remove_file(server.root.join("state/orbis-reset/earlier-accounts.json")).unwrap();
            assert!(session() == 503 && !opens());
            assert_eq!(post(&guard, "session", json!({"recoveryToken":token})).0, 401);
            assert!(usual(&server).gate().accounts().is_err());
        }
    }

    #[test]
    fn an_erase_that_was_confirmed_before_keeps_the_accounts_until_the_dashboard_did_it() {
        let server = Server::new("erase");
        live_in(&server);
        let guard = usual(&server);
        let apps = json!([{ "id": 3, "urn": "photos:store" }]);
        let earlier = json!({ "version": 1, "id": identifier(), "accounts": "remove", "users": [5], "eraseApps": apps,
            "phase": "recovery", "createdAt": 1 });
        server.write(JOURNAL, &earlier.to_string());
        server.write("state/desktop/5.json", "{}");
        let accounts = server.read(RECOVERY);
        let told = review(&guard);
        assert!(
            told["notes"][0].text().contains("already confirmed") && told["keep"].text().contains("already started")
        );
        guard
            .reset("12345678-1", Accounts::Remove, false, &[], &decide(&guard))
            .unwrap();
        let left = journal(&server);
        assert_eq!(
            (&left["eraseApps"], &left["phase"], &left["users"]),
            (&apps, &json!("prepared"), &json!([1, 2, 5])),
            "the dashboard goes on with it, and knows whose files are still here"
        );
        assert_eq!(
            server.read(RECOVERY),
            accounts,
            "should that fail again, somebody can sign in"
        );
        assert!(server.root.join("state/desktop/1.json").exists());
        assert!(!server.fake.took().iter().any(|call| call.contains("BEGIN")));
        apps_untouched(&server);
    }

    /// A restore that goes on while the accounts here are already those of the backup.
    fn restoring() -> Server {
        for back in (1..).step_by(5) {
            let server = Server::new("restoring");
            live_in(&server);
            server.write(RECOVERY, &crate::auth::tests::accounts("from the backup"));
            let (id, key) = server.back_up();
            server.write(RECOVERY, include_str!("../../tests/fixtures/recovery.json"));
            if back == 1 {
                PASSED.set(faulty(None, || server.restore(&id, &key).unwrap()).0);
                continue;
            }
            faulty(Some((PASSED.get() - back, Fault::Cut)), || server.restore(&id, &key));
            let change = crate::change::read(&server.place.state).unwrap();
            if change.is_some_and(|change| change.state == crate::change::State::Changing)
                && server.read(RECOVERY).contains("operators")
                && !server.read(RECOVERY).contains("totp")
            {
                return server;
            }
        }
        unreachable!()
    }

    thread_local! {
        static PASSED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    #[test]
    fn all_unlocks_and_power_follow_the_original_owner_until_restore_commits() {
        let server = Server::new("restore-unlock");
        live_in(&server);
        let device = crate::passkey::tests::Device::make();
        let mut owner: Value = serde_json::from_str(&server.read(RECOVERY)).unwrap();
        owner["operators"][0]["passkeys"] = json!([device.stored("orbis.test")]);
        server.write(RECOVERY, &owner.to_string());
        let guard = usual(&server);
        let token = guard.gate().open();
        let power = json!({"action":"restart","recoveryToken":token});
        let turn = Turn::take(&server.place.state, LOOK).unwrap().unwrap();
        let mut record = turn
            .begin(Change::new("a", None, "1.0.0", json!({"kind":"restore"})))
            .unwrap();
        record.keep(&server.root.join(".env")).unwrap();
        server.write(".env", "JWT_SECRET=backup-key");
        let password = json!({"password":"fixture password","totpCode":crate::auth::tests::code()});
        assert_eq!(post(&guard, "unlock", password).0, 200);
        record
            .move_away(
                &server.root.join("state/auth"),
                &server.root.join("state/.orbis-before-a/auth"),
            )
            .unwrap();
        assert_eq!(post(&guard, "control", power.clone()).0, 202);
        let backup = json!({"password":"from the backup"});
        server.write(RECOVERY, &crate::auth::tests::accounts("from the backup"));
        assert_eq!(post(&guard, "unlock", backup.clone()).0, 400);
        assert_eq!(post(&guard, "control", power.clone()).0, 202);
        let fresh = usual(&server);
        let (_, challenge) = post(&fresh, "unlock", json!({"passkeyFor":"orbis.test"}));
        let answer = device.answer(challenge["challenge"].text(), "https://orbis.test", "orbis.test", 5);
        let (status, unlocked) = post(&fresh, "unlock", json!({"passkey":answer}));
        assert_eq!(status, 200, "{unlocked}");
        assert_eq!(post(&fresh, "session", unlocked.clone()).0, 204);
        record.complete(&[]).unwrap();
        assert_eq!(post(&guard, "control", power).0, 401);
        assert_eq!(post(&fresh, "session", unlocked).0, 401);
        assert_eq!(post(&fresh, "unlock", backup).0, 200);
    }

    #[test]
    fn during_a_restore_only_whoever_was_here_before_can_decide() {
        let server = restoring();
        let guard = usual(&server);
        let told = review(&guard);
        assert!(told["password"] == true && told["stops"] == json!(["a"]), "{told}");
        assert_eq!(ask(&guard, json!({ "action": "review-uninstall" })).1["password"], true);
        for (mut body, password) in [
            (reset("remove", false), "from the backup"),
            (reset("keep", false), "from the backup"),
            (uninstall(), "from the backup"),
            (uninstall(), ""),
        ] {
            body["password"] = json!(password);
            body["stops"] = json!(["a"]);
            assert_eq!(ask(&guard, body).0, 400, "Sentinel is open, but that is not enough");
        }
        let before = "app-data/store/photos/picture";
        let mut body = reset("remove", false);
        body["stops"] = json!(["a"]);
        body["totpCode"] = json!(crate::auth::tests::code());
        std::thread::scope(|scope| {
            let guard = &guard;
            scope.spawn(move || assert_eq!(done(guard, body), ("done".into(), String::new())));
            let going = || server.units.runs("orbis-watch-a.service");
            assert!(files::wait_for(Duration::from_secs(20), 10, going));
            crate::install::watch(&server.place, &server.docker, &server.units, "a").unwrap();
        });
        assert_eq!(journal(&server)["phase"], "complete");
        assert_eq!(
            (server.read(before), server.read(RECOVERY)),
            ("before".into(), NOBODY.into())
        );
        apps_untouched(&server);
    }

    #[test]
    fn nothing_is_ended_that_nobody_was_shown_and_nothing_goes_on_that_was() {
        let server = Server::new("shown");
        live_in(&server);
        let guard = usual(&server);
        let units = &server.units;
        let running = |unit: &str| units.active.lock().unwrap().insert(unit.to_owned());
        for (unit, name) in [
            ("orbis-backup-a.service", "A backup"),
            ("orbis-update-fetch-12345678.service", "An installation"),
        ] {
            for body in [uninstall(), reset("keep", false)] {
                let (_, told, work) = ask(&guard, body);
                // It begins between the answer and the work.
                running(unit);
                let before = server.see();
                work.unwrap()(&guard);
                let (state, reason) = went(&guard, &told["jobId"]);
                assert!(
                    state == "failed" && reason.contains(&format!("{name} began meanwhile")),
                    "{reason}"
                );
                assert!(server.see() == before && units.runs(unit));
                units.active.lock().unwrap().remove(unit);
            }
            running(unit);
            let (_, told, _) = ask(&guard, json!({ "action": "review-uninstall" }));
            assert_eq!(told["notes"].as_array().unwrap().len(), 1, "{told}");
            let mut body = reset("keep", false);
            body["stops"] = told["stops"].clone();
            assert_eq!(done(&guard, body), ("done".into(), String::new()));
            assert!(!units.runs(unit), "it cannot install anything later");
        }
        apps_untouched(&server);
    }

    #[test]
    fn the_accounts_have_to_be_the_same_when_it_begins() {
        let server = Server::new("others");
        live_in(&server);
        let guard = usual(&server);
        for body in [uninstall(), reset("keep", false)] {
            let (_, told, work) = ask(&guard, body);
            server.write(RECOVERY, &crate::auth::tests::accounts(&identifier()));
            work.unwrap()(&guard);
            let (state, reason) = went(&guard, &told["jobId"]);
            assert!(
                state == "failed" && reason.contains("accounts were changed"),
                "{reason}"
            );
        }
        assert!(server.fake.runs(CORE) && !server.root.join(JOURNAL).exists());
        assert!(server.root.join("state/desktop/1.json").exists());
    }

    #[test]
    fn a_watcher_that_never_finishes_releases_maintenance_and_power() {
        let server = Server::new("watcher");
        live_in(&server);
        let guard = usual(&server);
        let turn = Turn::take(&server.place.state, LOOK).unwrap().unwrap();
        drop(turn.begin(Change::new("old", None, "1.0.0", json!({}))).unwrap());
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(|| send.send(done(&guard, uninstall())).unwrap());
            assert!(files::wait_for(LOOK, 10, || server
                .units
                .runs("orbis-watch-old.service")));
            let result = receive.recv_timeout(Duration::from_secs(10));
            if result.is_err() {
                server.units.active.lock().unwrap().clear();
            }
            let (state, message) = result.unwrap();
            assert!(state == "failed" && message.contains("Try again"), "{message}");
        });
        assert!(guard.working.try_lock().is_ok());
        let body = json!({"action":"stop-orbis","confirmation":"SHUT DOWN ORBIS"});
        guard.control(body.as_object().unwrap()).1.unwrap()(&guard);
        assert!(!server.fake.runs(CORE));
        apps_untouched(&server);
    }

    #[test]
    fn uninstall_rechecks_the_change_and_jobs_before_taking_over() {
        for successor in [true, false] {
            let server = Server::new("successor");
            live_in(&server);
            let guard = usual(&server);
            let state = &server.place.state;
            let turn = || Turn::take(state, LOOK).unwrap().unwrap();
            let begin = |id| turn().begin(Change::new(id, None, "1.0.0", json!({}))).unwrap();
            drop(begin("old"));
            std::thread::scope(|scope| {
                let work = scope.spawn(|| done(&guard, uninstall()));
                let watcher = "orbis-watch-old.service";
                assert!(files::wait_for(LOOK, 5, || server.units.runs(watcher)));
                let admission = hold::admit(state, LOOK).unwrap();
                if successor {
                    let mut record = turn().record().unwrap().unwrap();
                    record.complete(&[]).unwrap();
                    record.settle().unwrap();
                    drop(record);
                    drop(begin("new"));
                } else {
                    server.units.start(&["orbis-backup-new.service".into()]).unwrap();
                }
                let mut child = successor.then(|| stuck(&server, "change.lock"));
                server.units.stop(&[watcher.into()]).unwrap();
                drop(admission);
                let (result, reason) = work.join().unwrap();
                if let Some(worker) = &mut child {
                    assert!(worker.try_wait().unwrap().is_none());
                    worker.kill().unwrap();
                    worker.wait().unwrap();
                    assert_eq!(crate::change::read(state).unwrap().unwrap().id, "new");
                } else {
                    assert!(server.units.runs("orbis-backup-new.service"));
                }
                assert_eq!(result, "failed", "{reason}");
                assert!(server.fake.runs(CORE));
            });
        }
    }

    #[test]
    fn the_dashboard_stays_gone_although_an_update_cannot_be_taken_back() {
        for at in 0.. {
            let server = Server::new("gone");
            live_in(&server);
            let guard = usual(&server);
            let turn = Turn::take(&server.place.state, LOOK).unwrap().unwrap();
            let mut record = turn
                .begin(Change::new(&identifier(), None, "2.0.0", json!({})))
                .unwrap();
            let core = server.fake.id(CORE).unwrap();
            let held = server.root.join("cannot/be/there");
            record
                .write(|change| {
                    change.undo = vec![
                        crate::change::Undo::Move {
                            path: held.clone(),
                            kept: server.root.join("state/marker"),
                        },
                        crate::change::Undo::Container {
                            name: CORE.into(),
                            id: core.clone(),
                        },
                        crate::change::Undo::StartContainers {
                            names: vec![CORE.into(), PROXY.into()],
                        },
                    ];
                })
                .unwrap();
            drop(record);
            server.write("cannot", "a file is in the way");
            let id = crate::change::read(&server.place.state).unwrap().unwrap().id;
            let watch = format!("orbis-watch-{id}.service");
            let beside = |work: &dyn Fn() -> bool| {
                let over = &std::sync::atomic::AtomicBool::new(false);
                std::thread::scope(|scope| {
                    let (server, watch) = (&server, &watch);
                    scope.spawn(move || {
                        while !over.load(std::sync::atomic::Ordering::Relaxed) {
                            if server.units.runs(watch) {
                                let _ = server.rescue();
                                server.units.active.lock().unwrap().remove(watch);
                            }
                            std::thread::sleep(Duration::from_millis(10));
                        }
                    });
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
                    over.store(true, std::sync::atomic::Ordering::Relaxed);
                    result.unwrap_or_else(|panic| std::panic::resume_unwind(panic))
                })
            };
            let cut = beside(&|| {
                let (_, told, work) = ask(&guard, uninstall());
                let work = work.unwrap_or_else(|| panic!("{told}"));
                faulty(Some((at, Fault::Cut)), || work(&guard)).1.is_none()
            });
            let next = usual(&server);
            if cut {
                beside(&|| {
                    next.interrupted_task().iter().for_each(|action| next.pick_up(action));
                    assert_eq!(done(&next, uninstall()), ("done".into(), String::new()), "{at}");
                    true
                });
            }
            assert!(server.fake.id(CORE).is_none(), "{at}");
            fs::remove_file(server.root.join("cannot")).unwrap();
            fs::create_dir_all(held.parent().unwrap()).unwrap();
            server.rescue().unwrap();
            assert!(
                server.fake.id(CORE).is_none() && server.fake.runs(PROXY),
                "nothing brings it back: {at}"
            );
            assert!(held.exists(), "but the rest is back: {at}");
            if !cut {
                assert!(at > 4, "{at}");
                return;
            }
        }
    }

    #[test]
    fn an_uninstall_that_was_cut_short_is_told_and_done_by_the_next_one() {
        for at in 0.. {
            let server = Server::new("uncut");
            live_in(&server);
            server
                .units
                .active
                .lock()
                .unwrap()
                .insert("orbis-backup-a.service".into());
            let guard = usual(&server);
            let mut body = uninstall();
            body["stops"] = json!(["orbis-backup-a.service"]);
            let (_, told, work) = ask(&guard, body);
            let cut = faulty(Some((at, Fault::Cut)), || work.unwrap()(&guard)).1.is_none();
            let next = usual(&server);
            let action = next.interrupted_task();
            action.iter().for_each(|action| next.pick_up(action));
            let state = went(&next, &told["jobId"]).0;
            assert_eq!(state, if action.is_some() { "failed" } else { "done" }, "{at}");
            assert!(action.is_none() || cut, "{at}");
            assert_eq!(done(&next, uninstall()).0, "done", "{at}");
            assert!(server.fake.id(CORE).is_none(), "{at}");
            apps_untouched(&server);
            if !cut {
                assert!(at > 3, "{at}");
                return;
            }
        }
    }

    #[test]
    fn a_result_is_on_the_disk_and_a_mistake_or_a_power_cut_is_one_too() {
        let server = Server::new("task");
        live_in(&server);
        let guard = usual(&server);
        let begin = |work: fn(&Guard) -> io::Result<()>| {
            let (response, work) = guard.begin("reset", move |guard, _| work(guard));
            let told: Value = serde_json::from_slice(&response.body).unwrap();
            (told["jobId"].clone(), work.unwrap())
        };
        let down = |guard: &Guard| guard.setup.docker.stop(CORE, 1);
        let (id, work) = begin(|guard| {
            guard.setup.docker.stop(CORE, 1)?;
            panic!("a mistake");
        });
        work(&guard);
        let next = usual(&server);
        let (state, reason) = went(&next, &id);
        assert!(state == "failed" && reason.contains("mistake"), "{reason}");
        assert!(server.fake.runs(CORE));
        assert_eq!(next.task(&json!("somebody else's")).status, 404);

        let (id, work) = begin(|guard| {
            guard.setup.docker.stop(CORE, 1)?;
            files::point()
        });
        assert!(faulty(Some((1, Fault::Cut)), || work(&guard)).1.is_none());
        assert!(!server.fake.runs(CORE));
        let next = usual(&server);
        let action = next.interrupted_task().unwrap();
        assert_eq!(went(&next, &id).0, "working");
        assert_eq!(ask(&next, uninstall()).0, 409, "it is not over yet");
        next.pick_up(&action);
        let (state, reason) = went(&usual(&server), &id);
        assert!(state == "failed" && reason.contains("interrupted"), "{reason}");
        assert!(server.fake.runs(CORE) && usual(&server).interrupted_task().is_none());
        assert_eq!(done(&next, reset("keep", false)), ("done".into(), String::new()));

        // Nothing begins that nobody could hear the end of, and what cannot be saved is no success.
        let file = server.place.state.join(TASK);
        let away = || {
            let _ = fs::remove_file(&file);
            fs::create_dir_all(file.join("in the way")).unwrap();
        };
        away();
        assert_eq!(ask(&next, uninstall()).0, 409);
        assert!(server.fake.runs(CORE));
        fs::remove_dir_all(&file).unwrap();
        let (_, told, work) = ask(&next, reset("keep", false));
        away();
        work.unwrap()(&next);
        let (state, reason) = went(&next, &told["jobId"]);
        assert!(state == "failed" && reason.contains("could not be saved"), "{reason}");
        down(&next).unwrap();
    }

    #[test]
    fn power_and_unlock_are_there_at_once_while_docker_hangs() {
        let server = Server::new("hangs");
        live_in(&server);
        let socket = server.folder.join("hangs.sock");
        let _silent = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let guard = self::guard(&server, Docker::at(&socket), Releases::new(None));
        let begun = std::time::Instant::now();
        let status = guard.status();
        assert!(begun.elapsed() < Duration::from_millis(2500), "{:?}", begun.elapsed());
        assert!(
            status["available"] == true && status["coreState"] == "unknown",
            "{status}"
        );
        guard.gate().keep_accounts().unwrap();
        let token = guard.gate().open();
        server.write(RECOVERY, NOBODY);
        let begun = std::time::Instant::now();
        assert_eq!(post(&guard, "session", json!({"recoveryToken":token})).0, 204);
        let challenge = json!({"passkeyFor":"orbis.test"});
        assert_eq!(post(&guard, "unlock", challenge).0, 200);
        let (response, work) = guard.control(json!({ "action": "restart" }).as_object().unwrap());
        assert!(response.status == 202 && work.is_some());
        assert!(begun.elapsed() < Duration::from_millis(500));
    }

    /// The new database does not work, and at one place the old one cannot be put back either.
    #[test]
    fn nobody_new_meets_sign_ins_of_old_accounts_when_no_database_works() {
        let mut lost = 0;
        for at in 0.. {
            let server = Server::new("neither");
            live_in(&server);
            server.fake.refuse("psql", "invalid page in block 7");
            let guard = usual(&server);
            let decided = guard.gate().accounts().unwrap();
            let fault = Some((at, Fault::Fail(1)));
            let run = || guard.reset("12345678-1", Accounts::Remove, true, &[], &decided);
            let (passed, result) = faulty(fault, run);
            assert!(result.unwrap().is_err());
            let there = server.root.join("state/desktop/1.json").exists();
            if server.read("data/postgres/table") == "before" {
                assert!(there && !server.root.join(JOURNAL).exists(), "{at} nothing was changed");
            } else {
                lost += 1;
                assert_eq!(server.read("data/postgres-before-reset-12345678/table"), "before");
                assert!(!there && !server.root.join("cache/cache.sqlite").exists());
                let keys: Value = serde_json::from_str(&server.read("state/auth/passkeys.json")).unwrap();
                assert_eq!(keys["users"], json!({}));
                assert_eq!(journal(&server)["phase"], "accounts", "the dashboard goes on with it");
            }
            assert!(usual(&server).gate().accounts().is_ok(), "{at} nobody is locked out");
            if at > passed {
                break;
            }
        }
        assert!(lost > 0, "that never happened");
    }

    /// Runs a reset with a fault at every place it passes, and then once more as the next one would.
    fn everywhere(accounts: Accounts, lost: bool) {
        let once = |fault: Option<(usize, Fault)>| {
            let server = Server::new("cut");
            live_in(&server);
            let cache = ["", "-wal", "-shm", "-journal"].map(|suffix| format!("cache/cache.sqlite{suffix}"));
            for file in &cache {
                server.write(file, "session:only-in-cache=77");
            }
            if lost {
                server.fake.refuse("psql", "invalid page in block 7");
                let fake = server.fake.clone();
                let mut broken = 1;
                let breaks = std::sync::Mutex::new(move |call: &str| {
                    if call.contains("SELECT 1") && broken == 1 {
                        broken = 0;
                        fake.refused.lock().unwrap().remove("psql");
                    }
                });
                *server.fake.hook.lock().unwrap() = Some(Box::new(move |call| breaks.lock().unwrap()(call)));
            }
            let guard = usual(&server);
            // Whoever these accounts belong to can always open Sentinel.
            let open = |guard: &Guard| {
                guard
                    .gate()
                    .accounts()
                    .unwrap_or_else(|error| panic!("{fault:?} {error}"))
            };
            let decided = open(&guard);
            let run = |guard: &Guard, id: &str, lost, decided: &Binding| guard.reset(id, accounts, lost, &[], decided);
            let (passed, result) = faulty(fault, || run(&guard, "12345678-1", lost, &decided));
            // Whoever comes next only has what is on the disk.
            let guard = usual(&server);
            let orbis = guard.orbis();
            let reset = Reset {
                orbis: &orbis,
                root: &server.root,
            };
            let kept = "data/postgres-before-reset-12345678";
            let old = ["data/postgres/table", &format!("{kept}/table")].map(|path| server.read(path) == "before");
            assert_eq!(
                old.iter().filter(|there| **there).count(),
                1,
                "{fault:?} the old database is there once"
            );
            if old[1] {
                assert!(!journal(&server)["users"].as_array().unwrap().contains(&json!(77)));
                for file in &cache {
                    assert!(
                        !server.root.join(file).exists(),
                        "{fault:?} Core could reopen {file} before Sentinel resumes"
                    );
                }
            }
            if !matches!(result, Some(Ok(()))) {
                if journal(&server)["phase"].is_string() && journal(&server)["phase"] != "complete" {
                    assert_eq!(reset.pending(), Some(accounts), "{fault:?}");
                }
                let over = journal(&server)["phase"] == "complete" && server.fake.runs(CORE);
                if !over || guard.gate().accounts().is_ok() {
                    let again = reset.look(LOOK, true).unwrap().unwrap();
                    run(&guard, "87654321-1", matches!(again, Database::Lost(_)), &open(&guard))
                        .unwrap_or_else(|error| panic!("{fault:?} {error}"));
                }
            }
            assert_eq!(journal(&server)["phase"], "complete", "{fault:?}");
            assert!(!server.root.join("state/desktop/1.json").exists(), "{fault:?}");
            assert_eq!(server.read("state/auth/recovery.json"), NOBODY, "{fault:?}");
            apps_untouched(&server);
            passed
        };
        let places = once(None);
        assert!(places > 20, "{places}");
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    loop {
                        let number = next.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if number / 2 >= places {
                            return;
                        }
                        let fault = [Fault::Cut, Fault::Fail(1)][number % 2];
                        once(Some((number / 2, fault)));
                    }
                });
            }
        });
    }

    #[test]
    fn a_reset_that_was_cut_short_is_finished_by_the_next_one() {
        everywhere(Accounts::Remove, false);
    }

    #[test]
    fn the_old_database_is_never_lost_wherever_that_is_cut() {
        everywhere(Accounts::Remove, true);
    }

    #[test]
    fn versions_come_from_the_releases_or_from_this_server() {
        let server = Server::new("versions");
        choose(&server.root, Channel::Nightly).unwrap();
        let (data, keys) = release(&server.folder, "1.0.0-beta.3", "here");
        let package = unpack(&data[..], &server.place.releases(), &keys, Trust::Official).unwrap();
        link(&server.place.current(), &package.directory).unwrap();
        fs::create_dir_all(server.place.settings.parent().unwrap()).unwrap();
        fs::write(
            &server.place.settings,
            format!("ORBIS_ROOT={}\n", server.root.display()),
        )
        .unwrap();
        let (older, keys) = release(&server.folder, "1.0.0-beta.2", "older");
        let feed: String = [
            "v1.0.0-beta.4",
            "v1.0.0-beta.3",
            "v1.0.0-beta.2",
            "v0.9.15-beta.9",
            "v0.9.15",
            "v0.9.14",
        ]
        .map(|tag| format!("<id>tag:github.com,2008:Repository/1/{tag}</id>"))
        .concat();
        let mut releases = Releases::new(Some(serve(&[
            ("/releases.atom", feed.as_bytes()),
            ("/releases/download/v1.0.0-beta.2/orbis.orbis", &older),
            (
                "/releases/download/v1.0.0-beta.2/release-manifest.json",
                br#"{"migrationFingerprint":"sha256:other"}"#,
            ),
        ])));
        releases.keys.clone_from(&keys);
        let guard = self::guard(&server, server.fake.docker(), releases);
        let (_, told, _) = ask(&guard, json!({ "action": "versions" }));
        let choice = |tag: &str, operation: &str| json!({ "tag": tag, "operation": operation });
        assert_eq!(
            told["versions"],
            json!([
                choice("v1.0.0-beta.4", "update"),
                choice("v1.0.0-beta.2", "downgrade"),
                choice("v0.9.15", "downgrade")
            ])
        );
        assert!(told["complete"] == true && told["offline"].is_null() && told["installed"] == "1.0.0-beta.3");
        let review = |guard: &Guard, tag: &str| ask(guard, json!({ "action": "review-version", "tag": tag }));
        let (status, told, _) = review(&guard, "v1.0.0-beta.2");
        assert_eq!((status, &told["operation"]), (200, &json!("downgrade")), "{told}");
        assert!(told["warnings"][0].text().contains("newest changes to your database"));
        assert_eq!(told["warnings"].as_array().unwrap().len(), 2, "nobody has another name");
        for (names, told) in [("me@example.org\nsomebody", 3), ("me@example.org\n", 2)] {
            let names = ("SELECT username".to_owned(), names.to_owned());
            server.fake.answers.lock().unwrap().extend([names]);
            let warnings = review(&guard, "v1.0.0-beta.2").1["warnings"].take();
            assert_eq!(warnings.as_array().unwrap().len(), told, "{warnings}");
            assert_eq!(warnings[1].text().contains("only accepts an email address"), told == 3);
        }
        assert_eq!(review(&guard, "v1.0.0-beta.4").0, 409, "it has no package yet");
        assert_eq!(review(&guard, "v0.9.14").0, 409);

        // The dashboard and its database are gone, and somebody is stuck.
        server.fake.running.lock().unwrap().clear();
        let mut holder = stuck(&server, "admission.lock");
        let install =
            |identity: &Value| json!({ "action": "install-version", "tag": "v1.0.0-beta.2", "identity": identity });
        let (status, sent, _) = ask(&guard, install(&told["identity"]));
        assert_eq!(status, 202, "{sent}");
        holder.wait().unwrap();
        assert!(
            server
                .units
                .runs(&format!("orbis-update-fetch-{}.service", sent["jobId"].text()))
        );

        // Without the release server only what is here with all its images counts.
        let offline = usual(&server);
        let (_, told, _) = ask(&offline, json!({ "action": "versions" }));
        assert!(told["versions"] == json!([]) && told["offline"].text().contains("could not be loaded"));
        unpack(&older[..], &server.place.releases(), &keys, Trust::Official).unwrap();
        let (_, told, _) = ask(&offline, json!({ "action": "versions" }));
        assert_eq!(told["versions"], json!([choice("v1.0.0-beta.2", "downgrade")]));
        let (status, told, _) = review(&offline, "v1.0.0-beta.2");
        assert!(status == 200 && told["warnings"][0].text().contains("could not check"));
        assert_eq!(told["identity"].text().len(), 64);

        // Going back must not be undone by the next automatic update.
        let folder = server.root.join("state/automatic-updates");
        files::directory(&folder, 0o700).unwrap();
        let revisions = |on: bool| {
            json!({ "orbis": { "revision": 1, "enabled": on, "time": "03:00" },
            "system": { "revision": 0, "enabled": false, "time": null } })
        };
        files::save(
            &folder.join("settings.json"),
            &json!({ "revision": 1, "settings": { "orbis": {} } }),
        )
        .unwrap();
        files::save(&folder.join("schedule-policy.json"), &revisions(true)).unwrap();
        let updater = Updater {
            place: &offline.setup.place,
            docker: &offline.setup.docker,
            units: &server.units,
            releases: &offline.setup.releases,
        };
        let order = Order {
            id: "b",
            tag: "v1.0.0-beta.2",
            identity: told["identity"].as_str(),
            install: true,
            extra: &[],
        };
        server.units.active.lock().unwrap().clear();
        updater.run(&order, |_| {}).expect("nothing has to be downloaded");
        assert!(server.units.runs("orbis-update-b.service"));
        let policy = || files::load::<Value>(&folder.join("schedule-policy.json"), 4096).unwrap();
        assert_eq!(policy()["orbis"]["enabled"], false);
        let record = Turn::take(&server.place.state, LOOK).unwrap().unwrap().record();
        let mut record = record.unwrap().unwrap();
        record
            .undo(&server.docker, &server.units, "The older one did not start.")
            .unwrap();
        assert_eq!(policy(), revisions(true), "it stays on if going back did not work");
    }
}
