//! Temperatures, fans and graphics cards. Reads fixed files and never writes to a device.

use std::cell::Cell;
use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::sample::{self, Latest, SAFE, Sample};
use crate::command::{last_words, output};

const SHOWN: usize = 32;
/// A card without any program using it takes a moment to get ready.
const ANSWER: Duration = Duration::from_secs(5);
/// These chips have more inputs than a board connects. An open one shows zero or less.
const OPEN: [&str; 5] = ["nct", "it8", "w83", "f71", "asus"];
/// How long Intel graphics are watched to see how much of the time they work.
const WATCH: Duration = Duration::from_millis(500);
const MIB: f64 = 1_048_576.0;
const ASLEEP: &str = "Asleep to save power.";
const SILENT: &str = "The NVIDIA driver did not answer. If this stays, restart the server.";

pub struct Sensors {
    sys: PathBuf,
    tool: String,
    sample: Arc<Sample>,
    nvidia: Arc<Sample>,
}

/// Idle times in milliseconds of one card, and when they were read.
struct Idle {
    row: usize,
    at: Instant,
    parts: Vec<(PathBuf, f64)>,
}

#[derive(Default)]
struct Graphics {
    found: Found,
    /// Rows of the cards that only their own tool can read, with their place on the PCI bus.
    nvidia: Vec<(usize, String)>,
    idle: Vec<Idle>,
}

struct Scan<'a> {
    sys: &'a Path,
    until: Instant,
    reads: Cell<u32>,
    limited: Cell<bool>,
    unreadable: Cell<u32>,
}

#[derive(Default)]
struct Found {
    rows: Vec<Value>,
    seen: HashSet<String>,
    omitted: u32,
}

impl Found {
    /// Several entries can lead to the same device.
    fn room(&mut self, id: &str) -> bool {
        if !self.seen.insert(id.to_owned()) {
            return false;
        }
        let room = self.rows.len() < SHOWN;
        self.omitted += u32::from(!room);
        room
    }
}

impl Scan<'_> {
    fn over(&self) -> bool {
        let over = self.reads.get() >= 2048 || Instant::now() >= self.until;
        self.limited.set(self.limited.get() || over);
        over
    }

    fn inside(&self, path: &Path) -> Option<PathBuf> {
        path.canonicalize().ok().filter(|path| path.starts_with(self.sys))
    }

    fn text(&self, path: &Path) -> Option<String> {
        if self.over() || !path.exists() {
            return None;
        }
        self.reads.set(self.reads.get() + 1);
        let text = self
            .inside(path)
            .filter(|path| path.is_file())
            .and_then(|path| sample::read(&path, 256).ok());
        if text.is_none() {
            self.unreadable.set(self.unreadable.get() + 1);
        }
        text.map(|text| text.trim().to_owned())
    }

    fn number(&self, path: &Path, low: i64, high: i64) -> Option<i64> {
        let text = self.text(path)?;
        let number = text.parse().ok().filter(|value| (low..=high).contains(value));
        if number.is_none() {
            self.unreadable.set(self.unreadable.get() + 1);
        }
        number
    }

    fn id(&self, kind: &str, path: &Path) -> Option<String> {
        let path = self.inside(path)?;
        let hash = Sha256::digest(path.as_os_str().as_encoded_bytes());
        Some(format!("{kind}:{}", crate::package::hex(&hash[..8])))
    }

    fn list(&self, directory: &Path, wanted: impl Fn(&str) -> bool) -> io::Result<Vec<String>> {
        let entries = match std::fs::read_dir(directory) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            entries => entries?,
        };
        let mut names = Vec::new();
        for (index, entry) in entries.enumerate() {
            if index >= 512 || self.over() {
                self.limited.set(true);
                break;
            }
            names.extend(entry?.file_name().into_string().ok().filter(|name| wanted(name)));
        }
        names.sort_unstable();
        Ok(names)
    }

    fn chips(&self, temperatures: &mut Found, fans: &mut Found) -> io::Result<()> {
        let all = self.sys.join("class/hwmon");
        for name in self.list(&all, |name| {
            name.strip_prefix("hwmon").and_then(sample::digits).is_some()
        })? {
            let chip = all.join(&name);
            let device = chip.join("device");
            if device.join("drm").exists() && self.asleep(&device) {
                continue;
            }
            let label = |file: &str, fallback: String| {
                let text = self.text(&chip.join(file)).map(|text| sample::line(&text, 128));
                text.filter(|text| !text.is_empty()).unwrap_or(fallback)
            };
            let chip_name = label("name", name);
            let channel = |name: &str| {
                let name = name.strip_suffix("_input")?;
                let number = name.strip_prefix("temp").or_else(|| name.strip_prefix("fan"))?;
                (sample::digits(number)? > 0).then(|| (name.to_owned(), number.to_owned()))
            };
            for input in self.list(&chip, |name| channel(name).is_some())? {
                let Some((prefix, number)) = channel(&input).filter(|_| !self.over()) else {
                    break;
                };
                let hot = prefix.starts_with("temp");
                let (kind, title, group) = if hot {
                    ("temperature", "Temperature", &mut *temperatures)
                } else {
                    ("fan", "Fan", &mut *fans)
                };
                let Some(id) = self.id(kind, &chip.join(&input)) else {
                    continue;
                };
                if !group.room(&id) {
                    continue;
                }
                let flags = self.unreadable.get();
                let flag = |name: &str| self.number(&chip.join(format!("{prefix}_{name}")), 0, 1);
                let (fault, enabled) = (flag("fault"), flag("enable"));
                let low = if hot { -273_150 } else { 0 };
                let mut value = None;
                let status = if fault == Some(1) {
                    "fault"
                } else if enabled == Some(0) {
                    "disabled"
                } else {
                    if self.unreadable.get() == flags {
                        value = self.number(&chip.join(&input), low, 1_000_000);
                        if hot && OPEN.iter().any(|kind| chip_name.starts_with(kind)) {
                            value = value.filter(|value| *value > 0);
                        }
                    }
                    value.map_or("unavailable", |_| "available")
                };
                let mut row = json!({
                    "id": id, "label": label(&format!("{prefix}_label"), format!("{title} {number}")),
                    "chip": chip_name, "status": status,
                });
                let degrees = |value: Option<i64>| value.map(|value| value as f64 / 1000.0);
                if hot {
                    row["celsius"] = json!(degrees(value));
                    let critical = self.number(&chip.join(format!("{prefix}_crit")), low, 1_000_000);
                    row["criticalCelsius"] = json!(degrees(critical));
                } else {
                    row["rpm"] = json!(value);
                }
                group.rows.push(row);
            }
        }
        Ok(())
    }

    /// Some drivers wake a card up to answer, which costs a laptop hours of battery.
    fn asleep(&self, device: &Path) -> bool {
        self.text(&device.join("power/runtime_status"))
            .is_some_and(|state| suspended(&state))
    }

    fn idle(&self, card: &Path, device: &Path, driver: &str) -> Vec<(PathBuf, f64)> {
        let numbered = |directory: &Path, prefix: &str| -> Vec<PathBuf> {
            let wanted = |name: &str| name.strip_prefix(prefix).and_then(sample::digits).is_some();
            let names = self.list(directory, wanted).unwrap_or_default();
            names.iter().map(|name| directory.join(name)).collect()
        };
        let mut files: Vec<PathBuf> = match driver {
            "i915" => numbered(&card.join("gt"), "gt")
                .iter()
                .map(|part| part.join("rc6_residency_ms"))
                .collect(),
            "xe" => numbered(device, "tile")
                .iter()
                .map(PathBuf::as_path)
                .chain([device])
                .flat_map(|tile| numbered(tile, "gt"))
                .map(|part| part.join("gtidle/idle_residency_ms"))
                .collect(),
            _ => return Vec::new(),
        };
        if files.is_empty() && driver == "i915" {
            files.push(card.join("power/rc6_residency_ms"));
        }
        files
            .into_iter()
            .filter_map(|file| {
                // Zero since the start means that this part never reports being idle.
                let idle = self.number(&file, 0, SAFE as i64).filter(|idle| *idle > 0)?;
                Some((self.inside(&file)?, idle as f64))
            })
            .collect()
    }

    fn card(&self, label: &str, card: &Path, device: &Path, all: &mut Graphics) {
        let Some(id) = self.id("gpu", device) else { return };
        if self.over() || !all.found.room(&id) {
            return;
        }
        let vendor = match self.text(&device.join("vendor")).as_deref() {
            Some("0x1002") => Some("AMD"),
            Some("0x10de") => Some("NVIDIA"),
            Some("0x8086") => Some("Intel"),
            Some("0x1a03") => Some("ASPEED"),
            Some("0x1af4") => Some("Virtio"),
            _ => None,
        };
        let driver = self
            .inside(&device.join("driver"))
            .and_then(|path| Some(sample::line(path.file_name()?.to_str()?, 128)));
        let mut row = json!({
            "id": id, "label": label, "vendor": vendor, "driver": driver, "note": null,
            "utilizationPercent": null, "memoryUsedBytes": null, "memoryTotalBytes": null,
        });
        let index = all.found.rows.len();
        match driver.as_deref() {
            Some("amdgpu" | "nvidia" | "i915" | "xe") if self.asleep(device) => {
                row["note"] = ASLEEP.into();
            }
            Some("amdgpu") => {
                let read = |file: &str, low: i64, high: i64| self.number(&device.join(file), low, high);
                let total = read("mem_info_vram_total", 1, SAFE as i64);
                row["utilizationPercent"] = json!(read("gpu_busy_percent", 0, 100));
                row["memoryUsedBytes"] = json!(read("mem_info_vram_used", 0, total.unwrap_or(SAFE as i64)));
                row["memoryTotalBytes"] = json!(total);
            }
            Some("nvidia") => {
                let place = self
                    .inside(device)
                    .and_then(|path| Some(path.file_name()?.to_str()?.to_owned()));
                all.nvidia.extend(place.map(|place| (index, place)));
            }
            Some(driver) => {
                let at = Instant::now();
                let parts = self.idle(card, device, driver);
                if !parts.is_empty() {
                    all.idle.push(Idle { row: index, at, parts });
                }
            }
            None => {}
        }
        all.found.rows.push(row);
    }

    fn cards(&self, all: &mut Graphics) -> io::Result<()> {
        let cards = self.sys.join("class/drm");
        for name in self.list(&cards, |name| {
            name.strip_prefix("card").and_then(sample::digits).is_some()
        })? {
            let card = cards.join(&name);
            self.card(&name, &card, &card.join("device"), all);
        }
        // Without a screen, this driver can work without a card above.
        let driver = self.sys.join("bus/pci/drivers/nvidia");
        for name in self.list(&driver, |name| name.contains(':'))? {
            let device = driver.join(&name);
            self.card(&name, &device, &device, all);
        }
        Ok(())
    }
}

fn suspended(state: &str) -> bool {
    matches!(state, "suspended" | "suspending")
}

/// The share of time in which the busiest part of the card was not idle.
fn activity(idle: &Idle) -> Option<f64> {
    let rest = WATCH.saturating_sub(idle.at.elapsed());
    std::thread::sleep(rest);
    let shares = idle.parts.iter().filter_map(|(file, before)| {
        let now: f64 = sample::small(file)?.parse().ok()?;
        let passed = idle.at.elapsed().as_secs_f64() * 1000.0;
        let share = 1.0 - (now - before) / passed;
        (now >= *before).then_some(share.clamp(0.0, 1.0))
    });
    shares.reduce(f64::max).map(|share| (share * 1000.0).round() / 10.0)
}

/// Asks the driver's own tool. The driver's library cannot be used from a static program.
fn ask(tool: &str, places: &str) -> Value {
    let arguments = [
        "--query-gpu=pci.bus_id,utilization.gpu,memory.used,memory.total,temperature.gpu",
        "--format=csv,noheader,nounits",
        "-i",
        places,
    ];
    let answer = match output(tool, &arguments, 64 << 10, ANSWER) {
        Ok(answer) => answer,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return "Install nvidia-smi, a part of the NVIDIA driver, to see activity and memory.".into();
        }
        Err(error) if error.kind() == io::ErrorKind::TimedOut => return SILENT.into(),
        Err(_) => return "The NVIDIA driver could not be asked for its readings.".into(),
    };
    let text = String::from_utf8_lossy(&answer.text);
    let mut rows = serde_json::Map::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split(',').map(str::trim).collect();
        let [place, busy, used, total, heat] = fields[..] else {
            continue;
        };
        // The tool writes more zeros in front of the place than the kernel.
        let Some((zeros, place)) = place.split_once(':') else {
            continue;
        };
        let Ok(domain) = u32::from_str_radix(zeros, 16) else {
            continue;
        };
        let number = |text: &str, high: f64| text.parse::<f64>().ok().filter(|value| (0.0..=high).contains(value));
        let bytes = |text: &str| number(text, SAFE as f64 / MIB).map(|size| (size * MIB) as u64);
        let total = bytes(total).filter(|total| *total > 0);
        let used = bytes(used).filter(|used| total.is_none_or(|total| *used <= total));
        rows.insert(
            format!("{domain:04x}:{}", place.to_ascii_lowercase()),
            json!({
                "utilizationPercent": number(busy, 100.0), "memoryUsedBytes": used, "memoryTotalBytes": total,
                "celsius": number(heat, 200.0),
            }),
        );
    }
    if !rows.is_empty() {
        return rows.into();
    }
    if text.contains("version mismatch") {
        return "The NVIDIA driver was updated. Restart the server to see activity and memory.".into();
    }
    let said = sample::line(&last_words(&answer.text), 180);
    if said.is_empty() {
        return SILENT.into();
    }
    format!("The NVIDIA driver reported a problem: {said}").into()
}

impl Sensors {
    pub fn new(sys: impl Into<PathBuf>) -> Arc<Self> {
        let sys: PathBuf = sys.into();
        Arc::new(Self {
            sys: sys.canonicalize().unwrap_or(sys),
            tool: "nvidia-smi".to_owned(),
            sample: Arc::default(),
            nvidia: Arc::default(),
        })
    }

    /// Places of the NVIDIA cards that sleep at this moment.
    fn sleeping(&self) -> Vec<String> {
        let driver = self.sys.join("bus/pci/drivers/nvidia");
        let names = std::fs::read_dir(&driver).into_iter().flatten().flatten();
        names
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| {
                name.contains(':')
                    && sample::small(&driver.join(name).join("power/runtime_status"))
                        .is_some_and(|state| suspended(&state))
            })
            .collect()
    }

    /// Never more than one question at a time. A driver that hangs cannot be ended, and must not hold up the rest.
    fn ask_nvidia(&self, cards: &mut Graphics) {
        if cards.nvidia.is_empty() {
            return;
        }
        // The tool opens every card, whichever one it is asked about. One may have gone to sleep since the scan.
        let sleeping = self.sleeping();
        let answer = if !sleeping.is_empty() {
            Arc::new("Not read, so that another NVIDIA card can stay asleep.".into())
        } else {
            let places: Vec<&str> = cards.nvidia.iter().map(|(_, place)| place.as_str()).collect();
            let (tool, places) = (self.tool.clone(), places.join(","));
            let since = Instant::now();
            self.nvidia.renew(Duration::ZERO, move || Ok(ask(&tool, &places)));
            match self.nvidia.latest(ANSWER + Duration::from_secs(1)) {
                Latest::Taken {
                    value,
                    age,
                    failed: false,
                } if age <= since.elapsed() => value,
                _ => Arc::new(SILENT.into()),
            }
        };
        for (index, place) in &cards.nvidia {
            let row = &mut cards.found.rows[*index];
            if sleeping.contains(place) {
                row["note"] = ASLEEP.into();
                continue;
            }
            let known = answer.get(place.to_ascii_lowercase());
            match (known, answer.as_str()) {
                (Some(known), _) => *row = sample::with(row, known.clone()),
                (None, note) => {
                    row["note"] = note
                        .unwrap_or("The NVIDIA driver does not answer for this card.")
                        .into()
                }
            }
        }
    }

    fn collect(&self) -> Value {
        let scan = Scan {
            sys: &self.sys,
            until: Instant::now() + Duration::from_secs(1),
            reads: Cell::default(),
            limited: Cell::default(),
            unreadable: Cell::default(),
        };
        let (mut temperatures, mut fans, mut cards) = (Found::default(), Found::default(), Graphics::default());
        let mut unavailable = Vec::new();
        if scan.chips(&mut temperatures, &mut fans).is_err() {
            unavailable.extend(["temperatures", "fans"]);
        }
        if scan.cards(&mut cards).is_err() {
            unavailable.push("gpus");
        }
        for idle in &cards.idle {
            cards.found.rows[idle.row]["utilizationPercent"] = json!(activity(idle));
        }
        self.ask_nvidia(&mut cards);
        let mut cards = cards.found;
        for card in &mut cards.rows {
            // This driver tells its temperature only through its own tool.
            let heat = card.as_object_mut().and_then(|card| card.remove("celsius"));
            let id = card["id"]
                .as_str()
                .unwrap_or_default()
                .replacen("gpu", "temperature", 1);
            if let Some(heat) = heat.filter(Value::is_number)
                && temperatures.room(&id)
            {
                temperatures.rows.push(json!({
                    "id": id, "label": "GPU", "chip": "nvidia", "status": "available",
                    "celsius": heat, "criticalCelsius": null,
                }));
            }
        }
        json!({
            "available": true, "sampledAt": sample::iso(SystemTime::now()),
            "omitted": { "temperatures": temperatures.omitted, "fans": fans.omitted, "gpus": cards.omitted },
            "temperatures": temperatures.rows, "fans": fans.rows, "gpus": cards.rows,
            "unavailable": unavailable, "limited": scan.limited.get(), "unreadable": scan.unreadable.get(),
        })
    }

    pub fn read(self: &Arc<Self>) -> Value {
        let own = Arc::clone(self);
        self.sample.renew(Duration::from_secs(10), move || Ok(own.collect()));
        self.sample.latest(Duration::from_millis(900)).show("Sensor", 90)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::Json;

    struct Machine(crate::fake::Folder);

    impl Machine {
        fn new() -> Self {
            let root = crate::fake::Folder::new("graphics");
            std::fs::create_dir_all(root.join("sys/class/drm")).unwrap();
            Self(root)
        }

        fn write(&self, path: &str, text: &str) {
            let path = self.0.join("sys").join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        fn link(&self, from: &str, to: &str) {
            let from = self.0.join("sys").join(from);
            std::fs::create_dir_all(from.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(self.0.join("sys").join(to), from).unwrap();
        }

        fn card(&self, name: &str, driver: &str, power: &str) {
            let place = format!("0000:0{}:00.0", name.trim_start_matches("card"));
            let device = format!("devices/{place}");
            self.write(&format!("{device}/power/runtime_status"), power);
            self.write(&format!("bus/pci/drivers/{driver}/bind"), "");
            self.link(&format!("{device}/driver"), &format!("bus/pci/drivers/{driver}"));
            self.link(&format!("bus/pci/drivers/{driver}/{place}"), &device);
            self.link(&format!("class/drm/{name}/device"), &device);
        }

        fn tool(&self, script: &str) -> Arc<Sensors> {
            use std::os::unix::fs::PermissionsExt;
            let tool = self.0.join("nvidia-smi");
            std::fs::write(&tool, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o700)).unwrap();
            self.sensors(&tool.display().to_string())
        }

        fn sensors(&self, tool: &str) -> Arc<Sensors> {
            Arc::new(Sensors {
                sys: self.0.join("sys").canonicalize().unwrap(),
                tool: tool.to_owned(),
                sample: Arc::default(),
                nvidia: Arc::default(),
            })
        }
    }

    #[test]
    fn asks_the_tool_of_nvidia_about_its_cards() {
        let machine = Machine::new();
        machine.card("card1", "nvidia", "active");
        machine.card("card2", "nvidia", "active");
        std::fs::remove_file(machine.0.join("sys/class/drm/card2/device")).unwrap();
        let known = "echo \"$@\" > \"$0.asked\"
            echo '00000000:01:00.0, 7, 3054, 16303, 61'; echo '00000000:02:00.0, [N/A], [N/A], [N/A], [N/A]'";
        let value = machine.tool(known).collect();
        let cards = value["gpus"].as_array().unwrap();
        assert_eq!((cards.len(), &cards[1]["label"]), (2, &json!("0000:02:00.0")));
        assert_eq!(
            (
                &cards[0]["utilizationPercent"],
                &cards[0]["memoryUsedBytes"],
                &cards[0]["memoryTotalBytes"]
            ),
            (&json!(7.0), &json!(3054u64 << 20), &json!(16303u64 << 20))
        );
        assert_eq!(
            (&cards[1]["utilizationPercent"], &cards[1]["note"]),
            (&Value::Null, &Value::Null)
        );
        let heat = value["temperatures"].as_array().unwrap();
        assert_eq!((heat.len(), &heat[0]["celsius"]), (1, &json!(61.0)));
        assert_eq!(cards[0].get("celsius"), None);
        let asked = std::fs::read_to_string(machine.0.join("nvidia-smi.asked")).unwrap();
        assert!(asked.trim().ends_with("-i 0000:01:00.0,0000:02:00.0"), "{asked}");
    }

    #[test]
    fn says_why_nvidia_readings_are_missing() {
        let machine = Machine::new();
        machine.card("card1", "nvidia", "active");
        let note = |sensors: Arc<Sensors>| sensors.collect()["gpus"][0]["note"].text().to_owned();
        assert!(note(machine.sensors("/nowhere/nvidia-smi")).starts_with("Install nvidia-smi"));
        let updated = "echo 'Failed to initialize NVML: Driver/library version mismatch'; exit 18";
        assert!(note(machine.tool(updated)).contains("Restart the server"));
        assert!(note(machine.tool("echo 'No devices were found'; exit 6")).ends_with("No devices were found"));
        assert_eq!(note(machine.tool("exit 1")), SILENT);
        let other = note(machine.tool("echo '00000000:09:00.0, 1, 1, 2, 40'"));
        assert_eq!(other, "The NVIDIA driver does not answer for this card.");
    }

    #[test]
    fn a_tool_that_hangs_is_ended_and_the_rest_still_arrives() {
        let machine = Machine::new();
        machine.card("card1", "nvidia", "active");
        machine.write("class/hwmon/hwmon0/temp1_input", "45250");
        let value = machine.tool("echo $$ > \"$0.pid\"; exec sleep 60").collect();
        assert_eq!(value["gpus"][0]["note"], SILENT);
        assert_eq!(value["temperatures"][0]["celsius"], 45.25);
        let process = std::fs::read_to_string(machine.0.join("nvidia-smi.pid")).unwrap();
        assert!(!Path::new("/proc").join(process.trim()).exists());
    }

    #[test]
    fn a_sleeping_card_is_left_alone() {
        let machine = Machine::new();
        machine.card("card1", "nvidia", "suspended");
        machine.card("card2", "nvidia", "active");
        machine.card("card3", "amdgpu", "suspended");
        machine.write("devices/0000:03:00.0/gpu_busy_percent", "7");
        machine.write("devices/0000:03:00.0/drm/card3/dev", "");
        machine.write("class/hwmon/hwmon0/temp1_input", "45250");
        machine.link("class/hwmon/hwmon0/device", "devices/0000:03:00.0");
        let value = machine.tool("touch \"$0.asked\"").collect();
        assert!(!machine.0.join("nvidia-smi.asked").exists());
        let notes: Vec<&str> = value["gpus"].each().map(|card| card["note"].text()).collect();
        assert_eq!((notes[0], notes[2]), ("Asleep to save power.", "Asleep to save power."));
        assert!(notes[1].contains("another NVIDIA card"));
        assert_eq!(value["gpus"][2]["utilizationPercent"], Value::Null);
        assert_eq!(value["temperatures"], json!([]));
    }

    #[test]
    fn a_card_that_falls_asleep_during_the_scan_is_left_alone() {
        let machine = Machine::new();
        machine.card("card1", "nvidia", "active");
        machine.card("card2", "nvidia", "active");
        machine.card("card3", "i915", "active");
        machine.write("class/drm/card3/gt/gt0/rc6_residency_ms", "1000");
        let sensors = machine.tool("touch \"$0.asked\"");
        let power = machine.0.join("sys/devices/0000:01:00.0/power/runtime_status");
        let falling = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            std::fs::write(power, "suspended").unwrap();
        });
        let value = sensors.collect();
        falling.join().unwrap();
        assert!(!machine.0.join("nvidia-smi.asked").exists());
        assert_eq!(value["gpus"][0]["note"], ASLEEP);
        assert!(value["gpus"][1]["note"].text().contains("another NVIDIA card"));
        assert_eq!(value["gpus"][2]["utilizationPercent"], 100.0);
    }

    #[test]
    fn intel_graphics_are_busy_when_their_busiest_part_is() {
        let machine = Machine::new();
        machine.card("card1", "i915", "active");
        machine.card("card2", "xe", "active");
        machine.card("card3", "i915", "active");
        machine.write("class/drm/card1/gt/gt0/rc6_residency_ms", "1000");
        machine.write("class/drm/card1/gt/gt1/rc6_residency_ms", "0");
        let idle = "devices/0000:02:00.0/tile0/gt0/gtidle/idle_residency_ms";
        machine.write(idle, "1000");
        let file = machine.0.join("sys").join(idle);
        let sensors = machine.sensors("nvidia-smi");
        let counting = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            std::fs::write(file, "1400").unwrap();
        });
        let value = sensors.collect();
        counting.join().unwrap();
        assert_eq!(value["gpus"][0]["utilizationPercent"], 100.0);
        let partly = value["gpus"][1]["utilizationPercent"].as_f64().unwrap();
        assert!((1.0..60.0).contains(&partly), "{partly}");
        assert_eq!(value["gpus"][2]["utilizationPercent"], Value::Null);
    }

    /// `cargo test --lib this_machine -- --ignored --nocapture`
    #[test]
    #[ignore = "reads the hardware of this machine"]
    fn this_machine() {
        println!("{:#}", Sensors::new("/sys").collect()["gpus"]);
    }

    #[test]
    fn reads_chips_and_cards_only_inside_sysfs() {
        let root = crate::fake::Folder::new("sensors");
        let write = |path: &str, text: &str| {
            let path = root.join("sys").join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("secret"), "42000").unwrap();
        write("class/hwmon/hwmon0/name", "k10\u{1}temp\n");
        write("class/hwmon/hwmon0/temp1_input", "45250\n");
        write("class/hwmon/hwmon0/temp1_crit", "95000\n");
        write("class/hwmon/hwmon0/temp2_fault", "1\n");
        write("class/hwmon/hwmon0/temp2_input", "1\n");
        write("class/hwmon/hwmon0/fan1_input", "-4\n");
        write("class/hwmon/hwmon1/name", "nct6799\n");
        write("class/hwmon/hwmon1/temp1_input", "-62000\n");
        std::os::unix::fs::symlink(root.join("secret"), root.join("sys/class/hwmon/hwmon0/temp3_input")).unwrap();
        write("devices/gpu/vendor", "0x1002\n");
        write("devices/gpu/gpu_busy_percent", "7\n");
        write("devices/gpu/mem_info_vram_total", "100\n");
        write("devices/gpu/mem_info_vram_used", "101\n");
        write("bus/amdgpu/bind", "");
        std::os::unix::fs::symlink(root.join("sys/bus/amdgpu"), root.join("sys/devices/gpu/driver")).unwrap();
        for card in ["card0", "card1"] {
            std::fs::create_dir_all(root.join("sys/class/drm").join(card)).unwrap();
            let device = root.join("sys/class/drm").join(card).join("device");
            std::os::unix::fs::symlink(root.join("sys/devices/gpu"), device).unwrap();
        }
        let value = Sensors::new(root.join("sys")).collect();
        let heat = value["temperatures"].as_array().unwrap();
        assert_eq!((heat.len(), &heat[2]["status"]), (3, &json!("unavailable")));
        assert_eq!(
            (&heat[0]["celsius"], &heat[0]["criticalCelsius"]),
            (&json!(45.25), &json!(95.0))
        );
        assert_eq!(
            (&heat[0]["chip"], &heat[1]["status"]),
            (&json!("k10 temp"), &json!("fault"))
        );
        assert_eq!(value["fans"][0]["status"], "unavailable");
        assert_eq!(value["gpus"].as_array().unwrap().len(), 1);
        assert_eq!(
            (&value["gpus"][0]["vendor"], &value["gpus"][0]["utilizationPercent"]),
            (&json!("AMD"), &json!(7))
        );
        assert_eq!(value["gpus"][0]["memoryUsedBytes"], Value::Null);
        assert_eq!(value["unreadable"], 2);
    }
}
