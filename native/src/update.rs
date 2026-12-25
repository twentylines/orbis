//! From the name of a release to a running installer. The dashboard, automatic updates and the terminal all come here.

use std::fs::File;
use std::io;
use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::change::now;
use crate::docker::Docker;
use crate::docker::found;
use crate::files;
use crate::hold;
use crate::http::refuse;
use crate::install::{Product, fetch};
use crate::launch::launch;
use crate::package::{Package, Trust, unpack, unpacked};
use crate::place::Place;
use crate::releases::{Releases, same, unpublished};
use crate::systemd::Units;
use crate::web::Web;

const FILE: &str = "download.json";
const LOCK: &str = "download.lock";
const STUCK: &str = "Another download is stuck and could not be ended. Restart the server.";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    Downloading,
    Ready,
    Failed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Job {
    pub id: String,
    pub tag: String,
    /// Whether the release is installed as soon as it is here.
    pub install: bool,
    pub state: State,
    pub done: u64,
    /// Unknown until every part has said how large it is.
    pub all: Option<u64>,
    pub started: u64,
    pub changed: u64,
    pub reason: Option<String>,
}

impl Job {
    fn save(&mut self, state: &Path) -> io::Result<()> {
        self.changed = now();
        files::save(&state.join(FILE), self)
    }

    /// The download in the form the dashboard draws.
    pub fn progress(&self) -> Value {
        let ready = self.state == State::Ready;
        let all = if ready { Some(self.done) } else { self.all };
        json!({
            "schema": "orbis.download-progress.v1",
            "phase": if ready { "complete" } else { "downloading" },
            "currentBytes": self.done,
            "totalBytes": all,
            "totalKnown": all.is_some(),
            "alreadyCached": ready && self.done == 0,
            "layersComplete": 0,
            "layersTotal": 0,
            "updatedAt": self.changed,
        })
    }
}

/// The last download. One whose worker is gone has failed, whatever its file says.
pub fn job(state: &Path) -> Option<Job> {
    let mut job: Job = files::load(&state.join(FILE), 1 << 16)?;
    let recent = job.changed + 5 > now();
    if job.state == State::Downloading
        && !recent
        && files::lock_file(&state.join(LOCK))
            .and_then(|file| files::try_lock(&file))
            .unwrap_or(false)
    {
        job.state = State::Failed;
        job.reason = Some("The download was interrupted.".to_owned());
    }
    Some(job)
}

/// Ends whoever downloads something, also at the terminal. Only under admission, so it is not just handing it over.
pub fn end_download(state: &Path) -> io::Result<()> {
    let held = files::lock_file(&state.join(LOCK))?;
    if files::try_lock(&held)? || hold::end_holder(&held) {
        return Ok(());
    }
    Err(refuse(STUCK))
}

pub struct Order<'a> {
    pub id: &'a str,
    pub tag: &'a str,
    /// The package that was reviewed, if somebody did.
    pub identity: Option<&'a str>,
    pub install: bool,
    pub extra: &'a [String],
}

pub struct Updater<'a> {
    pub place: &'a Place,
    pub docker: &'a Docker,
    pub units: &'a dyn Units,
    pub releases: &'a Releases,
}

impl Updater<'_> {
    /// Gets everything the release needs while the installed version keeps working.
    fn download(&self, job: &mut Job, identity: Option<&str>, mut show: impl FnMut(&Job)) -> io::Result<Package> {
        let state = &self.place.state;
        let mut last = None::<Instant>;
        let mut news = |job: &mut Job, done: u64, all: Option<u64>| {
            (job.done, job.all) = (done, all);
            if last.is_none_or(|at| at.elapsed() > Duration::from_millis(400)) {
                last = Some(Instant::now());
                let _ = job.save(state);
                show(job);
            }
        };
        let tag = job.tag.clone();
        let mut size = 0;
        let releases = self.place.releases();
        // What was downloaded before is installed without the release server.
        let here = identity.and_then(|identity| unpacked(&releases, tag.trim_start_matches('v'), identity));
        let package = if let Some(package) = here {
            package
        } else {
            let source = Web::default().download(&self.releases.file(&tag), |done, all| {
                size = all;
                news(job, done, None);
            });
            let source = source.map_err(|error| unpublished(&tag, error))?;
            unpack(source, &releases, &self.releases.keys, Trust::Official)?
        };
        same(&tag, &package.manifest.version)?;
        if identity.is_some_and(|identity| identity != package.identity) {
            return Err(refuse(
                "This release was replaced after you reviewed it. Review the update again.",
            ));
        }
        let product = Product::of(&package)?;
        let mut missing = Vec::new();
        for image in product.images.values() {
            if found(self.docker.image(&image.reference))?.is_none() {
                missing.push((image, image.sizes.get(std::env::consts::ARCH).copied()));
            }
        }
        let whole = missing.iter().try_fold(size, |sum, (_, size)| Some(sum + (*size)?));
        let mut done = size;
        for (image, expected) in missing {
            let mut part = 0;
            fetch(self.docker, &package, image, |now, all| {
                part = all;
                let at = done + expected.map_or(now, |size| now.min(size));
                news(job, at, whole.map(|whole| whole.max(at)));
            })?;
            done += expected.unwrap_or(part);
        }
        job.done = done;
        Ok(package)
    }

    /// The newest request counts. Whoever is stuck with an older download is ended, but not while it hands its release
    /// over.
    fn claim(&self) -> io::Result<File> {
        self.place.create()?;
        let state = &self.place.state;
        let held = files::lock_file(&state.join(LOCK))?;
        if files::wait_lock(&held, Duration::from_secs(if cfg!(test) { 1 } else { 3 }))? {
            return Ok(held);
        }
        let _admission = hold::admit(state, hold::LONGEST)?;
        if files::try_lock(&held)? || hold::end_holder(&held) {
            return Ok(held);
        }
        Err(refuse(STUCK))
    }

    /// Downloads a release, and installs it if that was asked for.
    pub fn run(&self, order: &Order, show: impl FnMut(&Job)) -> io::Result<()> {
        let state = &self.place.state;
        let mut job = Job {
            id: order.id.to_owned(),
            tag: order.tag.to_owned(),
            install: order.install,
            state: State::Downloading,
            done: 0,
            all: None,
            started: now(),
            changed: 0,
            reason: None,
        };
        // Somebody may be waiting for this very job, so it always says how it went.
        let held = self.claim().and_then(|held| job.save(state).map(|()| held));
        let package = match &held {
            Ok(_) => self.download(&mut job, order.identity, show),
            Err(error) => Err(refuse(error.to_string())),
        };
        let result = package.and_then(|package| {
            if !order.install {
                return Ok(());
            }
            launch(self.place, self.docker, self.units, &package, order.id, order.extra).map(drop)
        });
        match &result {
            Ok(_) => job.state = State::Ready,
            Err(error) => {
                job.state = State::Failed;
                job.reason = Some(error.to_string());
            }
        }
        job.save(state)?;
        result
    }

    /// Hands the work to its own unit, so it goes on when the dashboard or this service stops.
    pub fn send(&self, program: &Path, order: &Order, stable: bool) -> io::Result<()> {
        // The newest request counts. One that is just handing its release over does so first.
        let _admission = hold::admit(&self.place.state, hold::LONGEST)?;
        let running = self.units.active("orbis-update-fetch-*.service")?;
        let _ = self.units.end(&running);
        let mut arguments: Vec<String> = [&*program.to_string_lossy(), "fetch", order.tag, "--id", order.id]
            .map(str::to_owned)
            .to_vec();
        if let Some(identity) = order.identity {
            arguments.extend(["--identity", identity].map(str::to_owned));
        }
        if order.install {
            arguments.push("--install".to_owned());
        }
        if stable {
            arguments.push("--return-to-stable".to_owned());
        }
        self.units
            .detach(&format!("orbis-update-fetch-{}.service", order.id), &arguments)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::{Fake, FakeUnits, Folder, release, serve};

    #[test]
    fn what_was_downloaded_and_reviewed_is_what_gets_installed() {
        let root = Folder::new("offline");
        let place = Place::under(&root);
        std::fs::create_dir_all(&place.units).unwrap();
        let fake = Fake::new(&root, &[]);
        for image in ["core:1", "database:1", "proxy:1"] {
            fake.images.lock().unwrap().insert(image.into(), "sha256:1".into());
        }
        let (docker, units) = (fake.docker(), FakeUnits::default());
        let run = |home: String, keys: &[Vec<u8>], identity: Option<&str>, install: bool| {
            let mut releases = Releases::new(Some(home));
            releases.keys = keys.to_vec();
            let updater = Updater {
                place: &place,
                docker: &docker,
                units: &units,
                releases: &releases,
            };
            let order = Order {
                id: "a",
                tag: "v9.9.9",
                identity,
                install,
                extra: &[],
            };
            updater.run(&order, |_| {})
        };
        let path = "/releases/download/v9.9.9/orbis.orbis";
        let (reviewed, keys) = release(&root, "9.9.9", "one");
        let identity = crate::package::peek(&reviewed[..], &keys).unwrap().1;
        let (replaced, new_keys) = release(&root, "9.9.9", "two");
        let error = run(serve(&[(path, &replaced)]), &new_keys, Some(&identity), true).unwrap_err();
        assert!(error.to_string().contains("replaced"), "{error}");
        assert!(
            run(serve(&[(path, &reviewed)]), &new_keys, Some(&identity), true).is_err(),
            "not signed by us"
        );
        run(serve(&[(path, &reviewed)]), &keys, Some(&identity), false).unwrap();
        assert_eq!(job(&place.state).unwrap().state, State::Ready);
        assert!(!units.runs("orbis-update-a.service"));
        let nobody = "http://127.0.0.1:9".to_owned();
        run(nobody.clone(), &keys, Some(&identity), true).expect("it needs no network any more");
        assert!(units.runs("orbis-update-a.service"));
        let error = run(nobody, &keys, Some(&identity), true).unwrap_err().to_string();
        assert!(
            error.contains("Wait for the current"),
            "nobody is told that it was installed: {error}"
        );
        assert_eq!(job(&place.state).unwrap().state, State::Failed);

        // Whoever waits for this job hears how it went, whatever is in its way.
        std::fs::remove_file(place.state.join(FILE)).unwrap();
        let lock = place.state.join(LOCK);
        let mut stuck = std::process::Command::new("flock")
            .args(["--no-fork".as_ref(), lock.as_os_str(), "sleep".as_ref(), "60".as_ref()])
            .spawn()
            .unwrap();
        let taken = || {
            files::lock_file(&lock)
                .and_then(|file| files::try_lock(&file))
                .is_ok_and(|free| !free)
        };
        assert!(files::wait_for(Duration::from_secs(5), 10, taken));
        run("http://127.0.0.1:9".into(), &keys, Some(&identity), false).expect("the stuck one is ended");
        stuck.wait().unwrap();
        assert_eq!(job(&place.state).unwrap().state, State::Ready);
        std::fs::remove_file(&lock).unwrap();
        std::fs::create_dir(&lock).unwrap();
        let error = run("http://127.0.0.1:9".into(), &keys, Some(&identity), true).unwrap_err();
        let job = job(&place.state).unwrap();
        assert_eq!((job.state, job.reason), (State::Failed, Some(error.to_string())));
    }
}
