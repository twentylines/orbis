//! What Sentinel does to the installation itself: removing the dashboard, installing another version and resetting it.
//! None of it needs the dashboard, and whatever keeps the lock too long is ended.

use std::io;
use std::time::Duration;

use serde_json::{Map, Value, json};

use super::{Guard, Work, identifier, problem, refusal};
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

/// Work that takes longer than one answer. Its identifier is only known to whoever asked for it, so it can still say
/// how it went once the accounts are gone.
pub(super) struct Task {
    id: String,
    action: &'static str,
    state: &'static str,
    step: String,
    reason: Option<String>,
}

type Body = Map<String, Value>;

impl Guard {
    pub(super) fn task(&self, id: &Value) -> Response {
        match &*files::locked(&self.task) {
            Some(task) if *id == *task.id => Response::json(
                200,
                &json!({ "id": task.id, "action": task.action, "state": task.state, "step": task.step, "reason": task.reason }),
            ),
            _ => problem(404, "This is over. Sentinel was started again since."),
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
        let mut task = files::locked(&self.task);
        if let Some(task) = task.as_ref().filter(|task| task.state == "working") {
            let doing = if task.action == "reset" {
                "resetting Orbis"
            } else {
                "removing the dashboard"
            };
            return (problem(409, &format!("Sentinel is still {doing}.")), None);
        }
        *task = Some(Task {
            id: id.clone(),
            action,
            state: "working",
            step: String::new(),
            reason: None,
        });
        let answer = Response::json(202, &json!({ "jobId": id, "state": "accepted" }));
        let work: Work = Box::new(move |guard| {
            let result = work(guard, &id);
            if let Err(error) = &result {
                eprintln!("{action}: {error}");
            }
            if let Some(task) = &mut *files::locked(&guard.task) {
                task.state = if result.is_ok() { "done" } else { "failed" };
                task.reason = result.err().map(|error| error.to_string());
            }
        });
        (answer, Some(work))
    }

    /// An update that works is not ended without being asked. One that is stuck is no reason to wait.
    pub(super) fn updating(&self) -> Option<Response> {
        let setup = &self.setup;
        let change = crate::change::read(&setup.place.state).ok().flatten()?;
        launch::at_work(&*setup.units, &change).unwrap_or(false).then(|| {
            let message = if is_restore(&change) {
                "A backup is being restored. Orbis starts by itself afterwards."
            } else {
                "Orbis is updating and starts by itself afterwards. Stop the update to go back now."
            };
            problem(409, message)
        })
    }

    /// What a reset would cut short.
    fn at_work(&self) -> Option<&'static str> {
        let setup = &self.setup;
        let change = crate::change::read(&setup.place.state).ok().flatten();
        if change.is_some_and(|change| is_restore(&change) && !change.over()) {
            return Some("restore");
        }
        setup.units.busy(crate::backup::UNITS).then_some("backup")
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
        Some(match text("action")? {
            "versions" => told(Ok(self.versions().list())),
            "review-version" => told(self.versions().review(text("tag")?)),
            "install-version" => match (self.updating(), text("tag"), text("identity")) {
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
            "uninstall" if confirmed("UNINSTALL ORBIS") => match self.updating() {
                Some(busy) => (busy, None),
                None => self.begin("uninstall", |guard, _| guard.uninstall()),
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
                let work = self.at_work();
                if work.is_some() && work != text("stops") {
                    let begun = format!("A {} began meanwhile, so nothing was changed. Choose again.", work?);
                    return Some((problem(409, &begun), None));
                }
                if work != Some("restore")
                    && let Some(busy) = self.updating()
                {
                    return Some((busy, None));
                }
                if accounts == Accounts::Remove
                    && let Err(error) =
                        self.gate()
                            .confirm(from, text("password").unwrap_or_default(), text("totpCode"))
                {
                    return Some((refusal(&error), None));
                }
                let token = text("recoveryToken").unwrap_or_default().to_owned();
                self.begin("reset", move |guard, id| guard.reset(id, accounts, lost, &token))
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

    fn uninstall(&self) -> io::Result<()> {
        let setup = &self.setup;
        if let Err(error) = launch::recovered(&setup.place, &*setup.units) {
            eprintln!("The dashboard is removed although the last change is not settled: {error}");
        }
        self.docker_answers()?;
        let mut result = Ok(());
        self.exclusive(|orbis| {
            crate::backup::give_way(&setup.root, &setup.docker, &*setup.units);
            result = orbis.remove_dashboard();
        });
        result.map_err(|error| refuse(format!("The dashboard could not be removed. {error}")))
    }

    /// Only looks. Nobody has decided anything yet, so nobody is waited for or ended, and what could not be seen without
    /// that is looked at after the decision.
    fn review_reset(&self) -> io::Result<Value> {
        let orbis = self.orbis();
        let reset = Reset {
            orbis: &orbis,
            root: &self.setup.root,
        };
        let stops = self.at_work();
        let mut database = None;
        if stops != Some("restore") {
            database = reset.look(LOOK, false).ok().flatten();
            // Nobody works on anything, so a sleeping one can be woken for this.
            if database.is_none()
                && stops.is_none()
                && let Ok(_working) = self.working.try_lock()
                && let Some(_held) = hold::attempt(&self.setup.state, Duration::ZERO)?
                && self.updating().is_none()
            {
                database = reset.look(LOOK, true).ok().flatten();
                if orbis.intent() != "on" {
                    let _ = self.setup.docker.stop(DATABASE, 30);
                }
            }
        }
        let lost = matches!(database, Some(Database::Lost(_)));
        let erasing = reset.erasing().is_some();
        let notes = [
            (stops == Some("restore")).then_some(
                "A backup is being restored right now. The reset stops that and puts back what was there before.",
            ),
            (stops == Some("backup")).then_some("A backup is being made right now. The reset ends it."),
            (erasing && !lost)
                .then_some("Erasing all apps and their data was already confirmed. Orbis goes on with it when it starts."),
            (erasing && lost).then_some(
                "Erasing all apps was already confirmed, but without the database Orbis cannot go on with it. They stay.",
            ),
            database.is_none().then_some(
                "The database is checked after you confirm. If it cannot be opened, nothing is changed and you can choose again.",
            ),
        ];
        Ok(json!({
            "databaseLost": lost,
            "reason": match &database { Some(Database::Lost(reason)) => Some(reason), _ => None },
            "keep": reset.refusal(Accounts::Keep, database.as_ref()),
            "stops": stops,
            "notes": Vec::from_iter(notes.into_iter().flatten()),
        }))
    }

    fn reset(&self, id: &str, accounts: Accounts, lost: bool, token: &str) -> io::Result<()> {
        let setup = &self.setup;
        launch::give_up_restore(&setup.place, &*setup.units, "Orbis was reset during the restore.")?;
        launch::recovered(&setup.place, &*setup.units)?;
        let incomplete = {
            let _working = files::locked(&self.working);
            let orbis = self.orbis();
            let admission = hold::admit(&setup.state, hold::SOON)?;
            // Only downloads are left. They would install something in the middle of this.
            orbis.stop_update();
            if crate::change::read(&setup.place.state)?.is_some() {
                return Err(refuse(
                    "Another change to Orbis began, so nothing was changed. Try again.",
                ));
            }
            let _held = hold::demand(&setup.state)?;
            drop(admission);
            crate::backup::give_way(&setup.root, &setup.docker, &*setup.units);
            self.docker_answers()?;
            self.change_accounts(&orbis, id, accounts, lost, token)?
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
        token: &str,
    ) -> io::Result<bool> {
        let reset = Reset {
            orbis,
            root: &self.setup.root,
        };
        let removes = accounts == Accounts::Remove;
        self.gate().keep(token, removes);
        let result = reset.run(id, accounts, lost, |step| self.step(step));
        if result.is_ok() {
            self.step("starting");
        }
        let incomplete = orbis.incomplete();
        let started = if incomplete { Ok(()) } else { orbis.start(|_| ()) };
        let broken = result.is_ok() && (incomplete || started.is_err());
        self.gate().keep(token, removes && broken);
        match (result, started) {
            (Ok(()), Ok(())) => Ok(incomplete),
            (Ok(()), Err(error)) => Err(refuse(format!(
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
mod tests {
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
        })
    }

    fn usual(server: &Server) -> Guard {
        guard(server, server.fake.docker(), Releases::new(Some(NOWHERE.into())))
    }

    fn ask(guard: &Guard, body: Value) -> (u16, Value, Option<Work>) {
        let (response, work) = guard.maintain("", body.as_object().unwrap()).unwrap();
        (response.status, serde_json::from_slice(&response.body).unwrap(), work)
    }

    /// Does what was asked and says how it went.
    fn done(guard: &Guard, body: Value) -> (String, String) {
        let (status, told, work) = ask(guard, body);
        assert_eq!((status, &told["state"]), (202, &json!("accepted")), "{told}");
        work.unwrap()(guard);
        let task: Value = serde_json::from_slice(&guard.task(&told["jobId"]).body).unwrap();
        (task["state"].text().to_owned(), task["reason"].text().to_owned())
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
            ("state/cluster.json", r#"{"id":"here","invite":{"a":1}}"#),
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
            let (status, told, work) = ask(&guard, body);
            assert!(status == 409 && work.is_none() && told["message"].text().contains("Stop the update"));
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
                json!({ "databaseLost": false, "reason": null, "keep": null, "stops": null, "notes": [] })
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
        assert_eq!(read("state/cluster.json"), json!({ "id": "here" }));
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
            reset.run("12345678-1", accounts, lost, |_| ()).unwrap_err().to_string()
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
        reset.run("12345678-1", Accounts::Remove, true, |_| ()).unwrap();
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
        assert_eq!(review(&guard)["stops"], "backup");
        assert_eq!(ask(&guard, reset("keep", false)).0, 409, "nobody was told that");
        units.active.lock().unwrap().clear();

        let extra = json!({ "kind": "restore", "root": server.root });
        let change = Change::new(&identifier(), Some("1.0.0".into()), "1.0.0", extra);
        let start = |unit: &str| units.detach(unit, &[]);
        let id = launch::start(&server.place, &server.docker, units, change, start).unwrap();
        let before = server.see();
        let told = review(&guard);
        assert!(told["stops"] == "restore" && told["notes"][0].text().contains("being restored right now"));
        let (status, told, _) = ask(&guard, reset("keep", false));
        assert!(
            status == 409 && told["message"].text().contains("began meanwhile"),
            "{told}"
        );
        assert!(server.see() == before && units.runs(&format!("orbis-update-{id}.service")));
        std::thread::scope(|scope| {
            let mut body = reset("keep", false);
            body["stops"] = json!("restore");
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

    #[test]
    fn removed_accounts_no_longer_open_sentinel_and_nobody_is_locked_out_of_a_broken_one() {
        for broken in [false, true] {
            let server = Server::new("operators");
            live_in(&server);
            let guard = usual(&server);
            let code = crate::auth::tests::code();
            let unlock = || guard.gate().unlock("", "fixture password", Some(&code));
            let token = unlock().unwrap();
            if broken {
                server
                    .fake
                    .refuse(&server.fake.id(CORE).unwrap(), "no space left on device");
            }
            let result = guard.reset("12345678-1", Accounts::Remove, false, &token);
            assert_eq!(result.is_err(), broken, "{result:?}");
            assert_eq!(server.read("state/auth/recovery.json"), NOBODY);
            assert_eq!(unlock(), Err(crate::auth::Refusal::Unavailable));
            assert_eq!(
                guard.gate().granted(&token),
                broken,
                "whoever did it can still repair it"
            );
            assert!(!guard.gate().granted("somebody else"));
        }
    }

    #[test]
    fn an_erase_that_was_confirmed_before_is_not_forgotten() {
        let server = Server::new("erase");
        live_in(&server);
        let guard = usual(&server);
        let apps = json!([{ "id": 3, "urn": "photos:store" }]);
        let earlier = json!({ "version": 1, "id": identifier(), "accounts": "remove", "users": [5], "eraseApps": apps,
            "phase": "recovery", "createdAt": 1 });
        server.write(JOURNAL, &earlier.to_string());
        server.write("state/desktop/5.json", "{}");
        let told = review(&guard);
        assert!(
            told["notes"][0].text().contains("already confirmed") && told["keep"].text().contains("already started")
        );
        guard.reset("12345678-1", Accounts::Remove, false, "").unwrap();
        let left = journal(&server);
        assert_eq!(
            (&left["eraseApps"], &left["phase"], &left["users"]),
            (&apps, &json!("accounts"), &json!([])),
            "the dashboard goes on with it, and spares whoever gets an old number"
        );
        assert!(!server.root.join("state/desktop/5.json").exists());
        assert!(server.fake.took().iter().any(|call| call.contains("IN (1,2,5)")));
        apps_untouched(&server);
    }

    /// Runs a reset with a fault at every place it passes, and then once more as the next one would.
    fn everywhere(accounts: Accounts, lost: bool) {
        let once = |fault: Option<(usize, Fault)>| {
            let server = Server::new("cut");
            live_in(&server);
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
            let orbis = guard.orbis();
            let reset = Reset {
                orbis: &orbis,
                root: &server.root,
            };
            let run = |id: &str, lost| reset.run(id, accounts, lost, |_| ());
            let (passed, result) = faulty(fault, || run("12345678-1", lost));
            let kept = "data/postgres-before-reset-12345678";
            let old = ["data/postgres/table", &format!("{kept}/table")].map(|path| server.read(path) == "before");
            assert_eq!(
                old.iter().filter(|there| **there).count(),
                1,
                "{fault:?} the old database is there once"
            );
            if !matches!(result, Some(Ok(()))) {
                if journal(&server)["phase"].is_string() && journal(&server)["phase"] != "complete" {
                    assert_eq!(reset.pending(), Some(accounts), "{fault:?}");
                }
                if reset.pending().is_some() && accounts == Accounts::Remove {
                    assert_ne!(
                        server.read("state/auth/recovery.json"),
                        NOBODY,
                        "{fault:?} nobody is locked out before it is done"
                    );
                }
                let again = reset.look(LOOK, true).unwrap().unwrap();
                run("87654321-1", matches!(again, Database::Lost(_)))
                    .unwrap_or_else(|error| panic!("{fault:?} {error}"));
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
            for _ in 0..8 {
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
