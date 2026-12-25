//! What one confirmed action of Sentinel rests on, from its first step to its last: nothing else can change this
//! installation, only what somebody was shown was ended for it, and whoever decided may decide about the installation that
//! is left.

use std::fs::File;
use std::io;
use std::sync::MutexGuard;
use std::time::Duration;

use serde_json::{Value, json};

use super::{Guard, problem, refusal};
use crate::auth::{Access, Binding, Refusal};
use crate::change::{self, Change, Record, State, Turn};
use crate::files;
use crate::hold;
use crate::http::{Response, refuse};
use crate::launch;
use crate::power::{CORE, Orbis};
use crate::restore::is_restore;
use crate::update;

const FETCH: &str = "orbis-update-fetch-";
const INSTALLATION: &str = "An installation";
pub(super) const UPDATING: &str = "Orbis is updating and starts by itself afterwards. Stop the update to go back now.";

/// Work that somebody else began and that an action ends.
pub(super) struct Doing {
    pub id: String,
    name: &'static str,
    pub note: &'static str,
}

/// Lets go of everything when it is dropped, in this order.
pub(super) struct Held<'a> {
    /// A change that could not be taken back. Otherwise the right to begin one, so nobody else has it.
    pub left: Result<Turn, Box<Record>>,
    _power: File,
    _working: MutexGuard<'a, ()>,
}

impl Guard {
    /// What an action has to end before it can begin.
    pub(super) fn doing(&self, change: Option<&Change>) -> io::Result<Vec<Doing>> {
        let setup = &self.setup;
        let mut all = Vec::new();
        if let Some(change) = change.filter(|change| is_restore(change) && !change.over()) {
            all.push(Doing {
                id: change.id.clone(),
                name: "A restore",
                note: "A backup is being restored right now. This stops it and puts back what was there before.",
            });
        }
        let job = update::job(&setup.place.state);
        let working = job.as_ref().filter(|job| job.state == update::State::Downloading);
        let mut downloads = Vec::from_iter(working.map(|job| job.id.clone()));
        // One that only just began has not written anything down yet.
        let units = setup.units.active("orbis-update-fetch-*.service")?;
        let begun = units
            .iter()
            .filter_map(|unit| unit.strip_prefix(FETCH)?.strip_suffix(".service"));
        downloads.extend(begun.map(str::to_owned));
        downloads.sort();
        downloads.dedup();
        // What is only kept for later is in nobody's way.
        downloads.retain(|id| job.as_ref().is_none_or(|job| job.id != *id || job.install));
        all.extend(downloads.into_iter().map(|id| Doing {
            id,
            name: INSTALLATION,
            note: "Another version of Orbis is being downloaded and installed right now. This ends it.",
        }));
        for unit in setup.units.active(crate::backup::UNITS)? {
            all.push(Doing {
                id: unit,
                name: "A backup",
                note: "A backup is being made or checked right now. This ends it.",
            });
        }
        Ok(all)
    }

    /// Ends what was `shown`, and nothing else. If anything else is there by now, or a restore is final, nothing changes.
    /// With `anyway`, also beside a change that cannot be taken back.
    pub(super) fn hold(&self, shown: &[String], reason: &str, anyway: bool) -> io::Result<Held<'_>> {
        let (place, units) = (&self.setup.place, &*self.setup.units);
        let working = files::locked(&self.working);
        loop {
            let admission = hold::admit(&place.state, hold::SOON)?;
            let change = change::read(&place.state)?;
            let doing = self.doing(change.as_ref())?;
            if let Some(new) = doing.iter().find(|one| !shown.contains(&one.id)) {
                return Err(refuse(format!(
                    "{} began meanwhile, so nothing was changed. Choose again.",
                    new.name
                )));
            }
            let is_final = |id: &String| {
                change::result(&place.state, id)
                    .is_some_and(|change| is_restore(&change) && change.state == State::Complete)
            };
            if shown.iter().any(is_final) {
                return Err(refuse(
                    "The restore finished meanwhile, so nothing was changed. Choose again.",
                ));
            }
            let Some(change) = change else {
                self.end(&doing)?;
                let turn = Turn::take(&place.state, Duration::from_secs(2))?;
                let left = Ok(turn.ok_or_else(|| refuse("Another Orbis command is just beginning. Try again."))?);
                return self.held(left, working, admission);
            };
            if is_restore(&change) {
                if change.state == State::Changing {
                    launch::stopped(place, units, &change, reason)?;
                }
            } else if launch::at_work(units, &change)? {
                return Err(refuse(UPDATING));
            }
            drop(admission);
            // One that goes back already does that by itself.
            let busy = || launch::at_work(units, &change).unwrap_or(false);
            files::wait_for(Duration::from_secs(60), 500, || !busy());
            let Err(error) = launch::recovered(place, units) else {
                continue;
            };
            if !anyway {
                return Err(error);
            }
            let admission = hold::admit(&place.state, hold::SOON)?;
            let turn = match Turn::take(&place.state, Duration::from_secs(2))? {
                Some(turn) => turn,
                None => Turn::insist(&place.state)?,
            };
            if let Some(record) = turn.record()?.filter(|record| record.change.id == change.id) {
                self.end(&doing)?;
                return self.held(Err(record.into()), working, admission);
            }
        }
    }

    fn held<'a>(
        &'a self,
        left: Result<Turn, Box<Record>>,
        working: MutexGuard<'a, ()>,
        admission: File,
    ) -> io::Result<Held<'a>> {
        let setup = &self.setup;
        let power = hold::demand(&setup.state)?;
        drop(admission);
        // Starts the apps again that a backup had stopped.
        crate::backup::give_way(&setup.root, &setup.docker, &*setup.units);
        Ok(Held {
            left,
            _power: power,
            _working: working,
        })
    }

    /// Only under admission, so nothing of it can hand its work over to somebody else.
    fn end(&self, doing: &[Doing]) -> io::Result<()> {
        let setup = &self.setup;
        let units: Vec<String> = doing
            .iter()
            .flat_map(|one| [one.id.clone(), format!("{FETCH}{}.service", one.id)])
            .collect();
        let active = setup.units.active("orbis-*.service")?;
        let units: Vec<String> = units.into_iter().filter(|unit| active.contains(unit)).collect();
        setup.units.end(&units)?;
        if doing.iter().any(|one| one.name == INSTALLATION) {
            update::end_download(&setup.place.state)?;
        }
        Ok(())
    }

    /// Where the accounts of the installation are that is left once a restore is taken back. Nothing if they are where
    /// they always are.
    fn access_left(&self) -> io::Result<Option<Access>> {
        let change = change::read(&self.setup.place.state)?;
        let Some(change) = change.filter(|change| is_restore(change) && !change.over()) else {
            return Ok(None);
        };
        let root = &self.setup.root;
        let (accounts, environment) = (
            files::real(&root.join("state")).join("auth/recovery.json"),
            files::real(root).join(".env"),
        );
        let former = |path| change.former(path).unwrap_or_default();
        let left = Access {
            accounts: former(&accounts),
            environment: former(&environment),
        };
        Ok((left.accounts != accounts).then_some(left))
    }

    /// Whether Sentinel was opened by somebody else than the installation that is left knows.
    pub(super) fn needs_password(&self) -> bool {
        self.access_left().ok().flatten().is_some()
    }

    /// Whoever decides has an account of the installation that is left. With `password`, they also have to prove it now.
    pub(super) fn decided(
        &self,
        from: &str,
        body: &super::maintenance::Body,
        password: bool,
    ) -> Result<Binding, Response> {
        let text = |key: &str| body.get(key).and_then(Value::as_str);
        let left = self.access_left().map_err(|error| problem(409, &error.to_string()))?;
        let mut gate = self.gate();
        if left.is_none() && !password {
            let token = text("recoveryToken").unwrap_or_default();
            return gate
                .opened_by(token)
                .ok_or_else(|| problem(401, "Unlock Sentinel again."));
        }
        gate.confirm(from, left.as_ref(), text("password").unwrap_or_default(), text("totpCode"))
            .map_err(|error| match error {
                Refusal::Unavailable if left.is_some() => problem(
                    409,
                    "Nobody had an account here before the restore, so nobody can decide this. Wait until the restore is over.",
                ),
                error => refusal(&error),
            })
    }

    /// Asked once nobody can change an account any more, and before anything happens to one.
    pub(super) fn still_decided(&self, decided: &Binding) -> io::Result<()> {
        let left = self.access_left()?;
        if self.gate().accounts(left.as_ref()).is_ok_and(|now| now == *decided) {
            return Ok(());
        }
        Err(refuse(
            "The accounts were changed meanwhile, so nothing was changed. Unlock Sentinel again.",
        ))
    }

    /// The accounts from before a reset stop to count once the dashboard works, because whoever comes next can sign up
    /// there. Until then nobody else could repair it.
    pub(super) fn settle_accounts(&self) {
        if !self.gate().waits_for_dashboard() {
            return;
        }
        let docker = self.setup.docker.within(super::PATIENCE);
        let core = Orbis::new(
            &docker,
            &*self.setup.units,
            Some(self.setup.root.clone()),
            &self.setup.state,
            0,
        )
        .stack()
        .ok()
        .and_then(|stack| stack.into_iter().find(|item| item.is(CORE)));
        let core = core.and_then(|core| docker.inspect(&core.id).ok()).unwrap_or_default();
        if core["State"]["Running"] == true && core["State"]["Health"]["Status"] == "healthy" {
            self.gate().forget_accounts();
        }
    }
}

impl Held<'_> {
    /// The dashboard stays gone, whatever is taken back later.
    pub(super) fn remove_dashboard(&mut self, orbis: &Orbis) -> io::Result<()> {
        if let Err(record) = &mut self.left {
            for id in record.give_up(CORE)? {
                crate::docker::found(orbis.docker.force_remove(&id))?;
            }
        }
        orbis.remove_dashboard()
    }
}

/// What a dialog says and sends back, so that nothing else is ended.
pub(super) fn told(doing: &[Doing]) -> (Value, Vec<&'static str>) {
    let mut notes: Vec<_> = doing.iter().map(|one| one.note).collect();
    notes.dedup();
    (json!(doing.iter().map(|one| &one.id).collect::<Vec<_>>()), notes)
}
