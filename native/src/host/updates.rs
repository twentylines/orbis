//! Orbis updates as the dashboard asks for them. The work itself happens in its own unit.

use std::cmp::Ordering;
use std::io;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::packages::refuse;
use crate::backup::Backups;
use crate::change;
use crate::config::Config;
use crate::docker::Docker;
use crate::guard::identifier;
use crate::json::Json;
use crate::launch;
use crate::place::Place;
use crate::releases::{Channel, Releases, Version, channel, choose, compare};
use crate::systemd::Units;
use crate::update::{self, Order, State, Updater};

const REVIEW: Duration = Duration::from_secs(15 * 60);

struct Plan {
    id: String,
    tag: String,
    identity: String,
    to_stable: bool,
    at: Instant,
    sent: bool,
    waiting: Option<String>,
}

pub enum ApplyError {
    Backup(io::Error),
    Update(io::Error),
}

impl From<io::Error> for ApplyError {
    fn from(error: io::Error) -> Self {
        Self::Update(error)
    }
}

pub struct Updates {
    place: Place,
    docker: Docker,
    units: Box<dyn Units>,
    releases: Releases,
    root: Option<PathBuf>,
    program: PathBuf,
    plan: Mutex<Option<Plan>>,
}

impl Updates {
    pub fn new(config: &Config, program: PathBuf, units: Box<dyn Units>) -> Self {
        Self {
            place: Place {
                state: config.state.clone(),
                ..Place::default()
            },
            docker: Docker::context(&config.context),
            units,
            releases: Releases::new(config.releases.clone()),
            root: config.root.clone(),
            program,
            plan: Mutex::default(),
        }
    }

    fn root(&self) -> io::Result<&PathBuf> {
        self.root
            .as_ref()
            .ok_or_else(|| refuse("Orbis does not know where its data is. Run the Orbis install command."))
    }

    fn reviewed<'a>(plan: &'a mut Option<Plan>, id: &str) -> io::Result<&'a mut Plan> {
        plan.as_mut()
            .filter(|plan| plan.id == id && plan.at.elapsed() < REVIEW)
            .ok_or_else(|| refuse("Review the update again."))
    }

    fn send(&self, plan: &Plan, install: bool, backup: Option<&str>) -> io::Result<()> {
        let updater = Updater {
            place: &self.place,
            docker: &self.docker,
            units: &*self.units,
            releases: &self.releases,
        };
        let order = Order {
            id: &plan.id,
            tag: &plan.tag,
            identity: Some(&plan.identity),
            install,
            extra: &[],
        };
        updater.send_after(&self.program, &order, plan.to_stable, backup)
    }

    pub fn choose(&self, body: &Value) -> io::Result<Value> {
        let wanted = body["channel"].as_str().and_then(Channel::parse);
        let wanted = wanted.ok_or_else(|| refuse("Choose a release channel."))?;
        let root = self.root()?;
        let (current, revision) = channel(root);
        if body["revision"] != revision.as_str() {
            return Err(refuse("The release channel changed. Refresh and try again."));
        }
        if wanted == Channel::Nightly && body["acknowledgeNightly"] != true {
            return Err(refuse("Confirm the Preview warning first."));
        }
        if wanted == Channel::Stable && !Version::parse(&crate::cli::installed(root)).is_none_or(Version::stable) {
            return Err(refuse("Install a stable release to leave Preview."));
        }
        if wanted != current {
            choose(root, wanted)?;
        }
        Ok(json!({ "channel": wanted.name() }))
    }

    pub fn review(&self, tag: &str, to_stable: bool) -> io::Result<Value> {
        let root = self.root()?;
        let installed = crate::cli::installed(root);
        let allowed = if to_stable { Channel::Stable } else { channel(root).0 };
        if !allowed.offers(tag) {
            return Err(refuse("This release is not on your update channel."));
        }
        if compare(tag, &installed) == Some(Ordering::Equal) {
            return Err(refuse("This release is already installed."));
        }
        let (manifest, identity) = self.releases.manifest(tag)?;
        let image = manifest.product["images"]["core"]["reference"].text();
        let digest = image.split_once('@').map(|(_, digest)| digest.to_owned());
        let id = identifier();
        *crate::files::locked(&self.plan) = Some(Plan {
            id: id.clone(),
            tag: tag.to_owned(),
            identity,
            to_stable,
            at: Instant::now(),
            sent: false,
            waiting: None,
        });
        Ok(json!({
            "planId": id,
            "currentTag": format!("v{installed}"),
            "targetTag": tag,
            "targetDigest": digest,
            "canDownload": true,
            "snapshotBytes": crate::install::saved(root),
            "backupPolicy": "automatic",
            "appsMustBeStopped": false,
        }))
    }

    /// Starts the download the first time and says how far it is every time.
    pub fn download(&self, id: &str) -> io::Result<Value> {
        let mut held = crate::files::locked(&self.plan);
        let plan = Self::reviewed(&mut held, id)?;
        if !plan.sent {
            self.send(plan, false, None)?;
            plan.sent = true;
        }
        let job = update::job(&self.place.state).filter(|job| job.id == plan.id);
        let state = match job.as_ref().map(|job| job.state) {
            None | Some(State::Downloading) => "downloading",
            Some(State::Ready) => "ready",
            Some(State::Failed) => {
                plan.sent = false;
                let reason = job.and_then(|job| job.reason).unwrap_or_default();
                return Err(refuse(&reason));
            }
        };
        Ok(json!({ "state": state, "download": job.map(|job| job.progress()) }))
    }

    pub fn apply(&self, id: &str, backups: Option<&Backups>) -> Result<Value, ApplyError> {
        let mut held = crate::files::locked(&self.plan);
        let plan = Self::reviewed(&mut held, id)?;
        if let Some(change) = change::read(&self.place.state)?
            && launch::at_work(&*self.units, &change)?
        {
            return Err(refuse("Another update is running.").into());
        }
        if let Some(waiting) = &plan.waiting
            && !update::job(&self.place.state).is_some_and(|job| {
                job.id == id && !job.cancelled && job.state == State::Failed && job.backup.as_ref() == Some(waiting)
            })
        {
            return Err(refuse("This update has already started.").into());
        }
        if let Some(backups) = backups {
            let run = backups.before_update().map_err(ApplyError::Backup)?;
            if let Err(error) = self.send(plan, true, Some(&run.id)) {
                let _ = backups.cancel(&run.id);
                return Err(error.into());
            }
            plan.waiting = Some(run.id);
            return Ok(json!({"jobId": id, "state": "running", "phase": "backing-up", "backupId": plan.waiting}));
        }
        let result = self.send(plan, true, None);
        *held = None;
        result?;
        Ok(json!({ "jobId": id, "state": "running" }))
    }

    /// An interrupted update takes itself back. This only asks for it now.
    pub fn recover(&self, id: &str) -> io::Result<Value> {
        let id = launch::recover(&self.place, &*self.units, Some(id))?;
        let id = id.ok_or_else(|| refuse("This is over. Nothing is left to take back."))?;
        Ok(json!({ "jobId": id, "state": "recovering" }))
    }
}
