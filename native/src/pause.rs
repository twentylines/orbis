//! Keeps the dashboard away from apps while a backup or a move copies their data.
//!
//! The dashboard marks every change to an app before it looks at the hold, and the hold is written before the marks are
//! read. Whichever comes first, one of the two sees the other.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::docker::Docker;
use crate::files::{self, locked};
use crate::http::refuse;
use crate::power::CORE;

pub const HOLD: &str = "state/app-hold.json";
/// One empty file for every app the dashboard is changing.
pub const CHANGES: &str = "state/app-changes";
/// The dashboard ignores a hold this long after it was last renewed, in case nobody is left to remove it.
const LASTS: Duration = Duration::from_secs(5 * 60);
const RENEWED: Duration = Duration::from_secs(60);
const PATIENCE: Duration = if cfg!(test) {
    Duration::from_secs(10)
} else {
    Duration::from_secs(30 * 60)
};

#[derive(Default)]
struct Stage {
    /// Whose hold this is. Nobody else renews or removes it.
    job: String,
    all: bool,
    waiting: Vec<String>,
    app: Option<String>,
    /// For a move of the app data: `copy` while apps still run, `still` once nothing about them may change.
    moving: Option<&'static str>,
    over: bool,
    failed: Option<String>,
}

impl Stage {
    fn write(&self, path: &Path) -> io::Result<()> {
        let until = (files::clock() + LASTS).as_millis() as u64;
        let mut hold =
            json!({ "job": self.job, "until": until, "all": self.all, "waiting": self.waiting, "app": self.app });
        if let Some(how) = self.moving {
            hold["move"] = how.into();
        }
        files::save(path, &hold).map_err(|error| {
            refuse(format!(
                "Apps could not be kept from changing during the {}: {error}",
                self.work()
            ))
        })
    }

    fn work(&self) -> &'static str {
        if self.moving.is_some() { "move" } else { "backup" }
    }

    fn renew(&self, path: &Path) -> io::Result<()> {
        if !belongs_to(path, &self.job) {
            return Err(refuse(format!(
                "Apps could be changed during the {}, because its hold is gone.",
                self.work()
            )));
        }
        self.write(path)
    }
}

fn belongs_to(path: &Path, job: &str) -> bool {
    files::load::<Value>(path, 1 << 20).is_some_and(|hold| hold["job"] == job)
}

pub struct Pause<'a> {
    docker: &'a Docker,
    root: PathBuf,
    shared: Arc<(Mutex<Stage>, Condvar)>,
    renewal: Option<JoinHandle<()>>,
}

pub fn release(root: &Path, job: &str) {
    let path = root.join(HOLD);
    if belongs_to(&path, job) {
        let _ = fs::remove_file(path);
    }
}

impl<'a> Pause<'a> {
    /// Nothing about any app changes from here on, once this returns.
    pub fn everything(docker: &'a Docker, root: &Path, job: &str) -> io::Result<Self> {
        Self::renewed_every(RENEWED, docker, root, job)
    }

    /// The same for a move of the app data. Apps can still start and stop until [`Pause::still`].
    pub fn moving(docker: &'a Docker, root: &Path, job: &str) -> io::Result<Self> {
        let first = Stage {
            job: job.to_owned(),
            all: true,
            moving: Some("copy"),
            ..Stage::default()
        };
        Self::begin(RENEWED, docker, root, first)
    }

    fn renewed_every(pause: Duration, docker: &'a Docker, root: &Path, job: &str) -> io::Result<Self> {
        let first = Stage {
            job: job.to_owned(),
            all: true,
            ..Stage::default()
        };
        Self::begin(pause, docker, root, first)
    }

    fn begin(pause: Duration, docker: &'a Docker, root: &Path, first: Stage) -> io::Result<Self> {
        let path = root.join(HOLD);
        first.write(&path)?;
        let shared = Arc::new((Mutex::new(first), Condvar::new()));
        let own = Arc::clone(&shared);
        let renewal = std::thread::Builder::new().spawn(move || {
            let mut stage = locked(&own.0);
            while !stage.over {
                stage = own
                    .1
                    .wait_timeout(stage, pause)
                    .unwrap_or_else(|error| error.into_inner())
                    .0;
                if !stage.over
                    && let Err(error) = stage.renew(&path)
                {
                    stage.failed.get_or_insert(error.to_string());
                }
            }
        })?;
        let pause = Self {
            docker,
            root: root.to_owned(),
            shared,
            renewal: Some(renewal),
        };
        pause.drain(None)?;
        Ok(pause)
    }

    /// From here on `app` stands still. Those that wait may start and stop, but what they consist of stays the same.
    pub fn only(&self, app: Option<&str>, waiting: &[&str]) -> io::Result<()> {
        self.check()?;
        let mut stage = locked(&self.shared.0);
        stage.all = false;
        stage.waiting = waiting.iter().map(|app| (*app).to_owned()).collect();
        stage.app = app.map(str::to_owned);
        stage.renew(&self.root.join(HOLD))?;
        drop(stage);
        app.map_or(Ok(()), |app| self.drain(Some(app)))
    }

    /// From here on not even a start or stop happens any more.
    pub fn still(&self) -> io::Result<()> {
        self.check()?;
        let mut stage = locked(&self.shared.0);
        stage.moving = Some("still");
        stage.renew(&self.root.join(HOLD))?;
        drop(stage);
        self.drain(None)
    }

    /// A copy made while the hold may have ended is worth nothing.
    pub fn check(&self) -> io::Result<()> {
        locked(&self.shared.0)
            .failed
            .clone()
            .map_or(Ok(()), |failed| Err(refuse(failed)))
    }

    /// The change that is still going on, for one app or for any.
    fn changing(&self, app: Option<&str>) -> io::Result<Option<String>> {
        let items = match fs::read_dir(self.root.join(CHANGES)) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            items => items?,
        };
        for item in items {
            let name = item?.file_name().to_string_lossy().into_owned();
            if app.is_none_or(|app| app == name) {
                return Ok(Some(name));
            }
        }
        Ok(None)
    }

    fn drain(&self, app: Option<&str>) -> io::Result<()> {
        let deadline = Instant::now() + PATIENCE;
        while let Some(busy) = self.changing(app)? {
            let core = self.docker.inspect(CORE);
            let gone = core
                .as_ref()
                .is_err_and(|error| error.kind() == io::ErrorKind::NotFound);
            if gone || core.is_ok_and(|core| core["State"]["Running"] == false) {
                // Nobody is left who could finish it.
                return Ok(());
            }
            if Instant::now() > deadline {
                return Err(refuse(match locked(&self.shared.0).work() {
                    "move" => format!("{busy} is still being changed. Move the app data again when that is done."),
                    _ => format!("{busy} is still being changed. Make the backup again when that is done."),
                }));
            }
            self.check()?;
            std::thread::sleep(Duration::from_millis(300));
        }
        Ok(())
    }
}

impl Drop for Pause<'_> {
    fn drop(&mut self) {
        locked(&self.shared.0).over = true;
        self.shared.1.notify_all();
        if let Some(renewal) = self.renewal.take() {
            let _ = renewal.join();
        }
        release(&self.root, &locked(&self.shared.0).job);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the dashboard would see now.
    fn seen(root: &Path) -> Option<serde_json::Value> {
        files::load(&root.join(HOLD), 1 << 20)
    }
    use crate::fake::Fake;

    fn eventually(ready: impl FnMut() -> bool) -> bool {
        files::wait_for(Duration::from_secs(5), 10, ready)
    }

    #[test]
    fn waits_for_the_dashboard_and_keeps_the_hold_alive() {
        let root = crate::fake::Folder::new("pause");
        fs::create_dir_all(root.join(CHANGES)).unwrap();
        let fake = Fake::new(&root, &[CORE]);
        let docker = fake.docker();
        let mark = |app: &str| root.join(CHANGES).join(app);
        fs::write(mark("one:store"), "").unwrap();
        let quick = Duration::from_millis(20);
        std::thread::scope(|scope| {
            let making = scope.spawn(|| {
                let pause = Pause::renewed_every(quick, &docker, &root, "a").unwrap();
                fs::write(mark("two:store"), "").unwrap();
                pause.only(Some("three:store"), &["three:store", "two:store"]).unwrap();
                pause
            });
            let held = eventually(|| seen(&root).is_some_and(|hold| hold["all"] == true));
            let waiting = !making.is_finished();
            fs::remove_file(mark("one:store")).unwrap();
            assert!(held && waiting, "the dashboard still changes an app");
            let pause = making.join().unwrap();
            let hold = seen(&root).unwrap();
            assert_eq!((&hold["all"], &hold["app"]), (&json!(false), &json!("three:store")));
            assert_eq!(hold["waiting"], json!(["three:store", "two:store"]));
            let until = hold["until"].as_u64().unwrap();
            assert!(
                eventually(|| seen(&root).is_some_and(|hold| hold["until"].as_u64().unwrap() > until)),
                "it is renewed"
            );

            fake.running.lock().unwrap().clear();
            pause.only(Some("two:store"), &[]).unwrap();
            {
                let _stage = locked(&pause.shared.0);
                fs::rename(root.join("state"), root.join("away")).unwrap();
            }
            assert!(
                eventually(|| pause.check().is_err()),
                "a hold that cannot be renewed ends the backup"
            );
            assert!(pause.only(None, &[]).is_err());
            fs::rename(root.join("away"), root.join("state")).unwrap();
        });
        assert!(seen(&root).is_none(), "nothing is held afterwards");
    }

    #[test]
    fn a_hold_belongs_to_one_backup() {
        let root = crate::fake::Folder::new("owner");
        fs::create_dir_all(root.join("state")).unwrap();
        let docker = Docker::at("/nonexistent");
        let first = Pause::renewed_every(Duration::from_millis(20), &docker, &root, "a").unwrap();
        let second = {
            let _stage = locked(&first.shared.0);
            Pause::everything(&docker, &root, "b").unwrap()
        };
        assert!(eventually(|| first.check().is_err()), "whoever lost it does not go on");
        assert!(first.only(None, &[]).is_err());
        drop(first);
        release(&root, "a");
        assert_eq!(seen(&root).unwrap()["job"], "b", "and leaves it to its owner");
        second.only(Some("one:store"), &[]).unwrap();
        drop(second);
        assert!(seen(&root).is_none());
    }
}
