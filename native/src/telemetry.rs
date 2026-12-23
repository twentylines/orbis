//! Whole-server readings, taken only when somebody asks. An idle server does no sampling at all.

use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const FRESH: Duration = Duration::from_millis(900);
const BASELINE: Duration = Duration::from_secs(30);
const MAX_CPUS: usize = 256;

struct Counters {
    at: Instant,
    cpus: Vec<(u64, u64)>,
}

#[derive(Default)]
struct State {
    last: Option<Counters>,
    sample: Option<(Instant, Value)>,
}

pub struct Telemetry {
    proc: PathBuf,
    sys: PathBuf,
    state: Mutex<State>,
}

impl Telemetry {
    pub fn new(proc: impl Into<PathBuf>, sys: impl Into<PathBuf>) -> Self {
        Self {
            proc: proc.into(),
            sys: sys.into(),
            state: Mutex::default(),
        }
    }

    fn read(&self, name: &str) -> Option<String> {
        fs::read_to_string(self.proc.join(name))
            .ok()
            .filter(|text| text.len() < 1 << 20)
    }

    /// ARM processors do not say their name or speed in cpuinfo.
    fn board(&self) -> Option<String> {
        let text = self.read("device-tree/model")?;
        Some(text.trim_matches('\0').to_owned())
    }

    fn clocks(&self) -> Vec<f64> {
        (0..MAX_CPUS)
            .map_while(|cpu| {
                fs::read_to_string(
                    self.sys
                        .join(format!("devices/system/cpu/cpu{cpu}/cpufreq/scaling_cur_freq")),
                )
                .ok()
            })
            .filter_map(|text| text.trim().parse::<f64>().ok())
            .map(|kilohertz| kilohertz / 1000.0)
            .collect()
    }

    pub fn readings(&self) -> Value {
        let mut state = crate::files::locked(&self.state);
        let now = Instant::now();
        let reading = |kind: &str, age: Option<u128>, sample: Option<&Value>| {
            json!({
                "schema": "orbis-sentinel.system-readings.v1", "state": kind,
                "ageMs": age.map(|age| age as u64), "sample": sample,
            })
        };
        if let Some((at, sample)) = &state.sample
            && now.duration_since(*at) < FRESH
        {
            return reading("ready", Some(now.duration_since(*at).as_millis()), Some(sample));
        }
        let Some(cpus) = self.read("stat").as_deref().and_then(cpu_counters) else {
            return reading("unavailable", None, None);
        };
        let current = Counters { at: now, cpus };
        let usable = |last: &Counters| {
            let age = now.duration_since(last.at);
            age >= Duration::from_millis(100) && age <= BASELINE && last.cpus.len() == current.cpus.len()
        };
        let Some(last) = state.last.take().filter(usable) else {
            state.last = Some(current);
            state.sample = None;
            return reading("starting", None, None);
        };
        let percent: Option<Vec<f64>> = last
            .cpus
            .iter()
            .zip(&current.cpus)
            .map(|(before, after)| busy(*before, *after))
            .collect();
        let sample = percent.and_then(|percent| self.sample(&percent));
        state.last = Some(current);
        state.sample = sample.map(|sample| (now, sample));
        match &state.sample {
            Some((_, sample)) => reading("ready", Some(0), Some(sample)),
            None => reading("unavailable", None, None),
        }
    }

    fn sample(&self, percent: &[f64]) -> Option<Value> {
        let memory = self.read("meminfo")?;
        let bytes = |key: &str| {
            let line = memory
                .lines()
                .find_map(|line| line.strip_prefix(key)?.strip_prefix(':'))?;
            line.trim().strip_suffix(" kB")?.parse::<u64>().ok()?.checked_mul(1024)
        };
        let info = self.read("cpuinfo")?;
        let values = |key: &'static str| {
            let named = move |line: &'_ str| line.split_once(':').is_some_and(|(name, _)| name.trim() == key);
            info.lines()
                .filter(move |line| named(line))
                .filter_map(|line| line.split_once(':'))
                .map(|(_, value)| value)
        };
        let model = values("model name")
            .chain(values("Processor"))
            .map(str::to_owned)
            .next()
            .or_else(|| self.board())
            .unwrap_or_default()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let model = if model.is_empty() {
            format!("{} processor", std::env::consts::ARCH)
        } else {
            model
        };
        let mut clocks: Vec<f64> = values("cpu MHz")
            .filter_map(|value| value.trim().parse().ok())
            .collect();
        if clocks.is_empty() {
            clocks = self.clocks();
        }
        let clock = (!clocks.is_empty()).then(|| clocks.iter().sum::<f64>() / clocks.len() as f64 / 1000.0);
        let uptime: f64 = self.read("uptime")?.split_whitespace().next()?.parse().ok()?;
        let at = crate::files::clock().as_millis() as u64;
        Some(json!({
            "sampledAt": at,
            "cpu": {
                "model": model.chars().take(200).collect::<String>().trim(),
                "reportedClockGHz": clock,
                "totalPercent": percent[0],
                "perCorePercent": &percent[1..],
                "uptimeSeconds": uptime,
            },
            "memory": {
                "totalBytes": bytes("MemTotal")?, "availableBytes": bytes("MemAvailable")?,
                "swapTotalBytes": bytes("SwapTotal")?, "swapFreeBytes": bytes("SwapFree")?,
            },
        }))
    }
}

/// Total and idle time for the whole server, then for each processor.
fn cpu_counters(text: &str) -> Option<Vec<(u64, u64)>> {
    let mut result = Vec::new();
    for line in text.lines().take_while(|line| line.starts_with("cpu")) {
        // Guest time is already counted as user time, so only the first eight fields are added.
        let fields: Vec<u64> = line
            .split_whitespace()
            .skip(1)
            .take(8)
            .map(|value| value.parse().ok())
            .collect::<Option<_>>()?;
        if fields.len() < 4 || result.len() > MAX_CPUS {
            return None;
        }
        result.push((fields.iter().sum(), fields[3] + fields.get(4).unwrap_or(&0)));
    }
    (result.len() > 1).then_some(result)
}

fn busy(before: (u64, u64), after: (u64, u64)) -> Option<f64> {
    let (total, idle) = (after.0.checked_sub(before.0)?, after.1.checked_sub(before.1)?);
    match total {
        0 => Some(0.0),
        _ if idle <= total => Some(100.0 * (total - idle) as f64 / total as f64),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &std::path::Path, busy: u64) {
        fs::write(
            root.join("stat"),
            format!(
                "cpu {} 0 0 100 0 0 0 0 5 5\ncpu0 {busy} 0 0 50 0 0 0 0\ncpu1 0 0 0 50 0 0 0 0\nintr 1\n",
                busy
            ),
        )
        .unwrap();
    }

    #[test]
    fn measures_only_between_two_requests() {
        let root = crate::fake::Folder::new("telemetry");
        fs::write(
            root.join("meminfo"),
            "MemTotal: 100 kB\nMemAvailable: 40 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n",
        )
        .unwrap();
        fs::write(
            root.join("cpuinfo"),
            "model name\t: Lab  CPU\ncpu MHz\t\t: 2000.0\ncpu MHz\t\t: 4000.0\n",
        )
        .unwrap();
        fs::write(root.join("uptime"), "12.5 1.0\n").unwrap();
        write(&root, 0);
        let telemetry = Telemetry::new(&root, &root);
        assert_eq!(telemetry.readings()["state"], "starting");
        write(&root, 0);
        std::thread::sleep(Duration::from_millis(120));
        fs::write(
            root.join("stat"),
            "cpu 50 0 0 150 0 0 0 0\ncpu0 50 0 0 50 0 0 0 0\ncpu1 0 0 0 100 0 0 0 0\n",
        )
        .unwrap();
        let reading = telemetry.readings();
        assert_eq!(reading["state"], "ready");
        assert_eq!(reading["sample"]["cpu"]["totalPercent"], 50.0);
        assert_eq!(reading["sample"]["cpu"]["perCorePercent"], json!([100.0, 0.0]));
        assert_eq!(reading["sample"]["cpu"]["reportedClockGHz"], 3.0);
        assert_eq!(reading["sample"]["cpu"]["model"], "Lab CPU");
        assert_eq!(reading["sample"]["memory"]["availableBytes"], 40 * 1024);
        assert_eq!(
            telemetry.readings()["sample"],
            reading["sample"],
            "shared between readers"
        );
        fs::write(root.join("cpuinfo"), "processor\t: 0\nCPU part\t: 0xd0b\n").unwrap();
        let plain = telemetry.sample(&[0.0, 0.0]).unwrap();
        assert_eq!(plain["cpu"]["reportedClockGHz"], Value::Null);
        assert!(plain["cpu"]["model"].as_str().unwrap().ends_with(" processor"));
        fs::create_dir_all(root.join("device-tree")).unwrap();
        fs::write(root.join("device-tree/model"), "Raspberry Pi 5 Model B\0").unwrap();
        let clock = root.join("devices/system/cpu/cpu0/cpufreq");
        fs::create_dir_all(&clock).unwrap();
        fs::write(clock.join("scaling_cur_freq"), "2400000\n").unwrap();
        let arm = telemetry.sample(&[0.0, 0.0]).unwrap();
        assert_eq!(arm["cpu"]["model"], "Raspberry Pi 5 Model B");
        assert_eq!(arm["cpu"]["reportedClockGHz"], 2.4);
    }

    #[test]
    fn reads_this_server() {
        let telemetry = Telemetry::new("/proc", "/sys");
        telemetry.readings();
        std::thread::sleep(Duration::from_millis(150));
        let reading = telemetry.readings();
        assert_eq!(reading["state"], "ready", "{reading}");
    }
}
