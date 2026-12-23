use std::path::Path;

use serde_json::{Value, json};

use super::counters::{LARGEST, milli, percent};
use super::sample::{self, small};

const MICRO: f64 = 1_000_000.0;
/// Thirty days. Anything longer is a wrong reading.
const LONGEST: f64 = 2_592_000.0;

struct Battery {
    percent: f64,
    state: &'static str,
    health: Option<f64>,
    watts: Option<f64>,
    now: Option<f64>,
    full: Option<f64>,
    design: Option<f64>,
    remaining: Option<f64>,
    cycles: Option<f64>,
    labels: [Option<String>; 2],
}

fn charging(state: &str) -> Option<bool> {
    (state != "unknown").then_some(state == "charging")
}

fn duration(seconds: f64) -> Option<f64> {
    (0.0..=LONGEST).contains(&seconds).then(|| seconds.round())
}

impl Battery {
    /// `Err` means the reading cannot be trusted, `Ok(None)` that this supplies no power to the server.
    fn read(base: &Path) -> Result<Option<Self>, ()> {
        let text = |file: &str| small(&base.join(file));
        if text("type").ok_or(())? != "Battery" || text("scope").as_deref() == Some("Device") {
            return Ok(None);
        }
        match text("present").as_deref() {
            Some("0") => return Ok(None),
            None | Some("1") => {}
            Some(_) => return Err(()),
        }
        let count = |file: &str| {
            let text = text(file)?;
            let value = sample::digits(text.strip_prefix('-').unwrap_or(&text))? as f64;
            (value <= LARGEST).then_some(value)
        };
        let (mut now, full, design) = (count("energy_now"), count("energy_full"), count("energy_full_design"));
        let (charge, charge_full, charge_design) =
            (count("charge_now"), count("charge_full"), count("charge_full_design"));
        let some = |value: Option<f64>| value.filter(|value| *value > 0.0);
        let capacity = if text("capacity").is_some() {
            count("capacity")
        } else {
            let (now, full) = if some(full).is_some() {
                (now, full)
            } else {
                (charge, some(charge_full))
            };
            now.zip(full)
                .filter(|(now, full)| now <= full)
                .map(|(now, full)| (now * 100.0 / full).round())
        };
        let capacity = capacity.filter(|capacity| *capacity <= 100.0).ok_or(())?;
        let state = match text("status").as_deref() {
            Some("Charging") => "charging",
            Some("Discharging") => "discharging",
            Some("Full") => "full",
            Some("Not charging") => "idle",
            _ => "unknown",
        };
        let current = count("current_now");
        let volts = some(count("voltage_now"));
        let watts = count("power_now")
            .map(|power| power / MICRO)
            .or_else(|| Some(current? * volts? / MICRO / MICRO))
            .filter(|watts| *watts <= MICRO);
        if now > full && full.is_some() {
            now = None;
        }
        let health = full
            .zip(some(design))
            .or_else(|| charge_full.zip(some(charge_design)))
            .map(|(full, design)| percent(full, design));
        let filling = state == "charging";
        let remaining = matches!(state, "charging" | "discharging").then(|| {
            some(count(if filling {
                "time_to_full_now"
            } else {
                "time_to_empty_now"
            }))
            .or_else(|| {
                let amount = if filling { full? - now? } else { now? };
                Some(amount / MICRO / some(watts)? * 3600.0)
            })
            .or_else(|| {
                let amount = if filling { charge_full? - charge? } else { charge? };
                Some(amount / some(current)? * 3600.0)
            })
        });
        let label = |file: &str| text(file).filter(|text| !text.is_empty() && !text.chars().any(char::is_control));
        Ok(Some(Self {
            percent: capacity,
            state,
            health,
            watts: watts.map(milli),
            now: now.map(|now| now / MICRO),
            full: full.map(|full| full / MICRO),
            design: design.map(|design| design / MICRO),
            remaining: remaining.flatten().and_then(duration),
            cycles: count("cycle_count"),
            labels: [label("manufacturer"), label("model_name")],
        }))
    }

    fn describe(&self, count: usize, charging: Option<bool>) -> Value {
        json!({
            "percent": self.percent, "charging": charging, "state": self.state, "healthPercent": self.health,
            "powerWatts": self.watts, "energyNowWh": self.now, "energyFullWh": self.full,
            "energyDesignWh": self.design, "timeRemainingSeconds": self.remaining, "cycleCount": self.cycles,
            "manufacturer": self.labels[0], "model": self.labels[1], "batteryCount": count,
        })
    }
}

fn together(all: &[Battery]) -> Option<Value> {
    let sum = |field: fn(&Battery) -> Option<f64>| all.iter().map(field).sum::<Option<f64>>();
    let usable = |one: &Battery| {
        one.now
            .zip(one.full)
            .is_some_and(|(now, full)| full > 0.0 && now <= full)
    };
    let (now, full) = (sum(|one| one.now)?, sum(|one| one.full)?);
    if full > LARGEST / MICRO || !all.iter().all(usable) {
        return None;
    }
    let same = all.iter().all(|one| one.state == all[0].state);
    let state = if same { all[0].state } else { "unknown" };
    let watts = sum(|one| one.watts).filter(|_| state != "unknown");
    let design = sum(|one| one.design);
    let flag = charging(all[0].state).filter(|flag| all.iter().all(|one| charging(one.state) == Some(*flag)));
    let remaining = match state {
        "discharging" => watts.filter(|watts| *watts > 0.0).map(|watts| now / watts * 3600.0),
        "charging" => all
            .iter()
            .map(|one| one.remaining)
            .try_fold(0.0_f64, |longest, one| Some(longest.max(one?))),
        _ => None,
    };
    let total = Battery {
        percent: (now * 100.0 / full).round().min(100.0),
        state,
        health: design
            .filter(|design| *design > 0.0)
            .map(|design| percent(full, design)),
        watts,
        now: Some(now),
        full: Some(full),
        design,
        remaining: remaining.and_then(duration),
        cycles: None,
        labels: [None, None],
    };
    Some(total.describe(all.len(), flag))
}

pub fn read(sys: &Path) -> Value {
    let Ok(entries) = std::fs::read_dir(sys.join("class/power_supply")) else {
        return Value::Null;
    };
    let mut all = Vec::new();
    for entry in entries.flatten().take(32) {
        match Battery::read(&entry.path()) {
            Ok(battery) => all.extend(battery),
            Err(()) => return Value::Null,
        }
    }
    match &all[..] {
        [] => Value::Null,
        [one] => one.describe(1, charging(one.state)),
        all => together(all).unwrap_or(Value::Null),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_one_or_more_batteries() {
        let root = crate::fake::Folder::new("battery");
        let write = |name: &str, fields: &[(&str, &str)]| {
            let base = root.join("class/power_supply").join(name);
            std::fs::create_dir_all(&base).unwrap();
            for (file, text) in fields {
                std::fs::write(base.join(file), text).unwrap();
            }
        };
        write("AC", &[("type", "Mains")]);
        write("mouse", &[("type", "Battery"), ("scope", "Device"), ("capacity", "3")]);
        assert_eq!(read(&root), Value::Null);
        write(
            "BAT0",
            &[
                ("type", "Battery\n"),
                ("status", "Discharging\n"),
                ("energy_now", "25000000"),
                ("energy_full", "50000000"),
                ("energy_full_design", "60000000"),
                ("power_now", "-10000000"),
                ("cycle_count", "12"),
                ("model_name", "X"),
            ],
        );
        let one = read(&root);
        assert_eq!((&one["percent"], &one["powerWatts"]), (&json!(50.0), &json!(10.0)));
        assert_eq!(
            (&one["timeRemainingSeconds"], &one["healthPercent"]),
            (&json!(9000.0), &json!(83.3))
        );
        assert_eq!(
            (&one["charging"], &one["model"], &one["batteryCount"]),
            (&json!(false), &json!("X"), &json!(1))
        );
        write(
            "BAT1",
            &[
                ("type", "Battery"),
                ("status", "Discharging"),
                ("capacity", "100"),
                ("energy_now", "50000000"),
                ("energy_full", "50000000"),
                ("power_now", "5000000"),
            ],
        );
        let both = read(&root);
        assert_eq!(
            (&both["percent"], &both["timeRemainingSeconds"]),
            (&json!(75.0), &json!(18000.0))
        );
        assert_eq!(
            (&both["healthPercent"], &both["batteryCount"]),
            (&Value::Null, &json!(2))
        );
        write("BAT1", &[("capacity", "101")]);
        assert_eq!(read(&root), Value::Null);
    }
}
