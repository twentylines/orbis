//! When the history grows by itself, and which moments are given up again.

use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::files;
use crate::http::refuse;

const DAY: i64 = 86_400;
/// After a run that failed.
const AGAIN: i64 = 6 * 3600;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Every {
    #[default]
    Never,
    Day,
    Week,
}

/// `day` counts from Sunday, like the calendar of the system. The time is the one on the clock of this server.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct Schedule {
    pub every: Every,
    #[serde(default)]
    pub day: u8,
    #[serde(default)]
    pub hour: u8,
    #[serde(default)]
    pub minute: u8,
    /// When it was chosen. What it would have done before that is not made up for.
    #[serde(default)]
    pub since: i64,
}

fn file(root: &Path) -> PathBuf {
    root.join("backups/history.json")
}

pub fn zone(now: i64) -> serde_json::Value {
    let mut local: libc::tm = unsafe { std::mem::zeroed() };
    let clock = now as libc::time_t;
    if unsafe { libc::localtime_r(&clock, &mut local) }.is_null() {
        return serde_json::Value::Null;
    }
    let name = match std::env::var("TZ") {
        Ok(zone) => {
            let zone = zone.trim_start_matches(':').trim_start_matches("/usr/share/zoneinfo/");
            (!zone.starts_with('/') && !zone.contains("..") && Path::new("/usr/share/zoneinfo").join(zone).is_file())
                .then(|| zone.to_owned())
        }
        Err(_) => crate::fresh::time_zone(),
    };
    serde_json::json!({"name": name, "offsetMinutes": local.tm_gmtoff / 60})
}

impl Schedule {
    pub fn read(root: &Path) -> Self {
        files::load(&file(root), 4096).unwrap_or_default()
    }

    pub fn save(self, root: &Path) -> io::Result<()> {
        if self.day > 6 || self.hour > 23 || self.minute > 59 {
            return Err(refuse("Choose a day and a time that exist."));
        }
        files::directory(&root.join("backups"), 0o700)?;
        files::save(&file(root), &self)
    }

    /// The last and the next time this comes around, in seconds.
    fn around(self, now: i64) -> Option<(i64, i64)> {
        let days = match self.every {
            Every::Never => return None,
            Every::Day => 1,
            Every::Week => 7,
        };
        // The calendar knows about days with 23 and 25 hours.
        let at = |offset: i32| {
            let clock = now as libc::time_t;
            let mut parts: libc::tm = unsafe { std::mem::zeroed() };
            unsafe { libc::localtime_r(&clock, &mut parts) };
            if days == 7 {
                parts.tm_mday += i32::from(self.day) - parts.tm_wday;
            }
            parts.tm_mday += offset * days;
            (parts.tm_hour, parts.tm_min, parts.tm_sec) = (i32::from(self.hour), i32::from(self.minute), 0);
            parts.tm_isdst = -1;
            unsafe { libc::mktime(&mut parts) }
        };
        let last = (-1..=1).rev().map(at).find(|at| *at <= now)?;
        let next = (0..=2).map(at).find(|at| *at > now)?;
        Some((last, next))
    }

    pub fn next(self, now: i64) -> Option<i64> {
        self.around(now).map(|(_, next)| next)
    }

    /// A time that passed while the server was off counts as well. `last` is when the newest run began, and whether it
    /// worked.
    pub fn is_due(self, now: i64, last: Option<(i64, bool)>) -> bool {
        let Some((time, _)) = self.around(now) else {
            return false;
        };
        match last {
            _ if time < self.since => false,
            Some((began, true)) => began < time,
            Some((began, false)) => began < time || began + AGAIN < now,
            None => true,
        }
    }
}

pub struct Age<'a> {
    pub id: &'a str,
    pub at: i64,
    pub why: &'a str,
    pub whole: bool,
    /// Those whose data is in it.
    pub apps: Vec<&'a str>,
}

/// Every day of a week, every week of a month and every month of a year. What somebody kept by hand stays.
pub fn outdated<'a>(moments: &[Age<'a>], now: i64) -> Vec<&'a str> {
    let mut sorted = Vec::from_iter(moments);
    sorted.sort_by_key(|moment| std::cmp::Reverse(moment.at));
    let mut seen = BTreeSet::new();
    let newest = sorted.iter().find(|moment| moment.whole).map(|moment| moment.id);
    let mut updates = 0;
    // One that lacks something only counts where nothing better is.
    let mut fills = |moment: &Age| {
        let age = now - moment.at;
        match moment.why {
            "hand" => return true,
            "before" => return age < 30 * DAY,
            "update" => {
                updates += 1;
                return updates <= 3;
            }
            _ if !moment.whole && age < 7 * DAY => return true,
            _ => {}
        }
        let days = moment.at.div_euclid(DAY);
        // The first day of 1970 was a Thursday.
        [
            (8, 0, days),
            (35, 1, (days + 3).div_euclid(7)),
            (370, 2, days.div_euclid(30)),
        ]
        .into_iter()
        .map(|(most, kind, period)| age < most * DAY && seen.insert((kind, period)))
        .fold(false, |stays, one| stays | one)
    };
    sorted.sort_by_key(|moment| !moment.whole);
    let mut left = Vec::from_iter(
        sorted
            .iter()
            .filter(|moment| !fills(moment) && Some(moment.id) != newest),
    );
    // An app can lose its data, or be removed. The last there was of it stays for a year.
    let last = sorted.iter().filter(|moment| now - moment.at < 370 * DAY);
    let mut keeps: BTreeMap<&str, &Age> = BTreeMap::new();
    for (app, moment) in last.flat_map(|moment| moment.apps.iter().map(move |app| (*app, *moment))) {
        let kept = keeps.entry(app).or_insert(moment);
        if kept.at < moment.at {
            *kept = moment;
        }
    }
    left.retain(|moment| !keeps.values().any(|kept| kept.id == moment.id));
    left.into_iter().map(|moment| moment.id).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_that_was_missed_is_made_up_for_once() {
        let daily = Schedule {
            every: Every::Day,
            hour: 3,
            ..Schedule::default()
        };
        let now = 1_798_187_400;
        let (last, next) = daily.around(now).unwrap();
        assert!(last <= now && now < next && (23..=25).contains(&((next - last) / 3600)));
        assert!(daily.is_due(now, None));
        assert!(daily.is_due(now, Some((last - 1, true))));
        assert!(!daily.is_due(now, Some((last + 1, true))));
        assert!(!daily.is_due(last + 60, Some((last + 1, false))));
        assert!(daily.is_due(last + AGAIN + 60, Some((last + 1, false))));
        assert!(!Schedule::default().is_due(now, None));
        let new = Schedule { since: now, ..daily };
        assert!(!new.is_due(now, None) && new.is_due(next, None));
        for day in 0..7 {
            let weekly = Schedule {
                every: Every::Week,
                day,
                ..daily
            };
            let (last, next) = weekly.around(now).unwrap();
            assert!(last <= now && now < next, "{day}");
            assert!((167..=169).contains(&((next - last) / 3600)), "{day}");
        }
    }

    #[test]
    fn old_moments_get_rarer_and_important_ones_stay() {
        let now = 1_798_187_400;
        let names: Vec<String> = (0..400).map(|day| format!("d{day}")).collect();
        let mut all: Vec<Age> = names
            .iter()
            .enumerate()
            .map(|(day, id)| Age {
                id,
                at: now - day as i64 * DAY - 60,
                why: "schedule",
                whole: true,
                apps: if day < 200 {
                    vec!["photos"]
                } else {
                    vec!["photos", "removed"]
                },
            })
            .collect();
        let extra = |id, days, why, whole| Age {
            id,
            at: now - days * DAY,
            why,
            whole,
            apps: Vec::new(),
        };
        all.extend([
            extra("mine", 900, "hand", true),
            extra("part", 20, "schedule", false),
            extra("before", 20, "before", false),
            extra("old before", 40, "before", false),
        ]);
        all.extend(
            ["u1", "u2", "u3", "u4"]
                .iter()
                .zip(500..)
                .map(|(id, days)| extra(id, days, "update", true)),
        );
        let gone = outdated(&all, now);
        let left = Vec::from_iter(all.iter().map(|one| one.id).filter(|id| !gone.contains(id)));
        assert!(
            left.starts_with(&["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"]),
            "{left:?}"
        );
        assert!((22..=30).contains(&left.len()), "{left:?}");
        assert!(["mine", "before", "u1", "u2", "u3"].iter().all(|id| left.contains(id)));
        assert!(
            left.contains(&"d200"),
            "the last with an app that was removed: {left:?}"
        );
        assert!(["part", "old before", "u4", "d399"].iter().all(|id| gone.contains(id)));
        // A bad day pushes out nothing, and a bad month is better than none.
        let mut mixed = Vec::from_iter(all.iter().filter(|one| one.why == "schedule").map(|one| Age {
            apps: Vec::new(),
            ..*one
        }));
        for one in &mut mixed {
            one.whole = !(1..=60).contains(&((now - one.at) / DAY));
        }
        mixed.push(extra("evening", 100, "schedule", false));
        let gone = outdated(&mixed, now);
        assert!(gone.contains(&"evening") && !gone.contains(&"d0"));
        let bad = mixed.iter().filter(|one| !one.whole && now - one.at > 7 * DAY);
        assert!(bad.filter(|one| !gone.contains(&one.id)).count() >= 3);
        // Nothing is left of a history that rested for years, except for its end.
        let rested = Vec::from_iter(all.into_iter().filter(|one| one.why == "schedule"));
        assert_eq!(rested.len() - outdated(&rested, now + 3000 * DAY).len(), 1);
    }
}
