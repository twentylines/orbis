//! Temperatures, fans and graphics cards. Reads fixed files and never writes to a device.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::hardware;
use super::sample::{self, Latest, SAFE, Sample};
use crate::command::{last_words, output};

mod graphics;
mod limits;
use graphics::Graphics;

const SHOWN: usize = 32;
/// A card without any program using it takes a moment to get ready.
const ANSWER: Duration = Duration::from_secs(5);
/// These chips have more inputs than a board connects. An open one shows zero or less.
const OPEN: [&str; 5] = ["nct", "it8", "w83", "f71", "asus"];
const MIB: f64 = 1_048_576.0;
const ASLEEP: &str = "Asleep to save power.";
const SILENT: &str = "The NVIDIA driver did not answer. If this stays, restart the server.";

pub struct Sensors {
    sys: PathBuf,
    tool: String,
    sample: Arc<Sample>,
    nvidia: Arc<Sample>,
    /// The cards on the PCI bus with their names, which takes a long list to find out.
    names: Mutex<Vec<(String, String)>>,
    /// Where older cards of NVIDIA slow down.
    limits: Arc<OnceLock<HashMap<String, f64>>>,
    /// Where the processor slows down, if it does not tell it itself.
    processor: OnceLock<Option<f64>>,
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
            let drawing = device.join("drm").exists();
            if drawing && self.asleep(&device) {
                continue;
            }
            let card = drawing.then(|| self.id("gpu", &device)).flatten();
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
                    "chip": chip_name, "status": status, "device": card,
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
}

fn suspended(state: &str) -> bool {
    matches!(state, "suspended" | "suspending")
}

/// Asks the driver's own tool. The driver's library cannot be used from a static program.
fn ask(tool: &str, places: &str, known: &OnceLock<HashMap<String, f64>>) -> Value {
    let query = |more: &str| {
        let fields = format!(
            "--query-gpu=pci.bus_id,utilization.gpu,memory.used,memory.total,temperature.gpu,name,driver_version,\
             power.draw,power.limit,fan.speed,clocks.gr{more}"
        );
        output(
            tool,
            &[&fields, "--format=csv,noheader,nounits", "-i", places],
            64 << 10,
            ANSWER,
        )
    };
    // An older tool answers nothing at all when it does not know one of the fields.
    let video = ",utilization.encoder,utilization.decoder";
    let tries = [
        (1, format!(",temperature.gpu.tlimit{video}")),
        (0, video.to_owned()),
        (0, String::new()),
    ];
    let mut first = 0;
    let mut answer = Err(io::ErrorKind::NotFound.into());
    for (more, fields) in tries {
        first = more;
        answer = query(&fields);
        if !matches!(&answer, Ok(answer) if String::from_utf8_lossy(&answer.text).contains("not a valid field")) {
            break;
        }
    }
    let answer = match answer {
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
        let [
            place,
            busy,
            used,
            total,
            heat,
            name,
            version,
            watts,
            most,
            fan,
            clock,
            ref more @ ..,
        ] = fields[..]
        else {
            continue;
        };
        let Some(place) = limits::place(place) else { continue };
        let (left, video) = more.split_at(first.min(more.len()));
        let number = |text: &str, high: f64| text.parse::<f64>().ok().filter(|value| (0.0..=high).contains(value));
        let bytes = |text: &str| number(text, SAFE as f64 / MIB).map(|size| (size * MIB) as u64);
        let total = bytes(total).filter(|total| *total > 0);
        let used = bytes(used).filter(|used| total.is_none_or(|total| *used <= total));
        let named =
            |text: &str| Some(sample::line(text, 128)).filter(|text| !text.is_empty() && !text.starts_with('['));
        let heat = number(heat, 200.0);
        // A newer card tells how many whole degrees are left until it slows down.
        let left = left.first().and_then(|left| left.parse::<f64>().ok());
        let limit = heat.and_then(|heat| {
            if let Some(left) = left {
                return Some((heat + left).ceil());
            }
            let known = known.get_or_init(|| {
                output(tool, &["-q", "-d", "TEMPERATURE"], 256 << 10, ANSWER)
                    .map(|answer| limits::reported(&String::from_utf8_lossy(&answer.text)))
                    .unwrap_or_default()
            });
            known.get(&place).copied()
        });
        let mut row = json!({
            "limitCelsius": limit.filter(|limit| (50.0..=150.0).contains(limit)),
            "utilizationPercent": number(busy, 100.0), "memoryUsedBytes": used, "memoryTotalBytes": total,
            "celsius": heat, "driverVersion": named(version),
            "watts": number(watts, 10_000.0), "wattsLimit": number(most, 10_000.0).filter(|most| *most > 0.0),
            "fanPercent": number(fan, 100.0), "clockMhz": number(clock, 100_000.0),
            "videoPercent": video.iter().filter_map(|text| number(text, 100.0)).reduce(f64::max),
        });
        if let Some(name) = named(name) {
            row["label"] = hardware::known("10de", &name).into();
        }
        rows.insert(place, row);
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
            names: Mutex::default(),
            limits: Arc::default(),
            processor: OnceLock::new(),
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

    fn name(&self, scan: &Scan, cards: &mut Graphics) {
        let mut names = crate::files::locked(&self.names);
        if names.is_empty()
            || cards
                .places()
                .any(|place| names.iter().all(|(known, _)| known != place))
        {
            *names = hardware::named_cards(self.sys.parent().unwrap_or(&self.sys));
        }
        scan.without_driver(&names, cards);
        cards.name(&names);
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
            let (tool, places, limits) = (self.tool.clone(), places.join(","), Arc::clone(&self.limits));
            let since = Instant::now();
            self.nvidia
                .renew(Duration::ZERO, move || Ok(ask(&tool, &places, &limits)));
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
                row["utilizationPercent"] = json!(0);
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
        let silent = |sensor: &&mut Value| sensor["chip"] == "k10temp" && sensor["criticalCelsius"].is_null();
        for sensor in temperatures.rows.iter_mut().filter(silent) {
            let limit = self.processor.get_or_init(|| {
                let root = self.sys.parent().unwrap_or(&self.sys);
                limits::processor(&sample::read(&root.join("proc/cpuinfo"), 4 << 20).ok()?)
            });
            sensor["criticalCelsius"] = json!(limit);
        }
        self.name(&scan, &mut cards);
        cards.watched();
        self.ask_nvidia(&mut cards);
        let cards = cards.in_order();
        for card in &cards.rows {
            let id = card["id"].as_str().unwrap_or_default();
            // This driver tells its temperature only through its own tool.
            let heat = &card["celsius"];
            let own = id.replacen("gpu", "temperature", 1);
            if card["driver"] == "nvidia" && heat.is_number() && temperatures.room(&own) {
                temperatures.rows.push(json!({
                    "id": own, "label": "GPU", "chip": card["label"], "status": "available",
                    "celsius": heat, "criticalCelsius": card["limitCelsius"], "device": card["label"],
                }));
            }
            for sensor in temperatures.rows.iter_mut().chain(&mut fans.rows) {
                if sensor["device"] == id {
                    sensor["device"] = card["label"].clone();
                    sensor["chip"] = card["label"].clone();
                }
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
                names: Mutex::default(),
                limits: Arc::default(),
                processor: OnceLock::new(),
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
            echo '00000000:01:00.0, 7, 3054, 16303, 61, NVIDIA GeForce RTX 5080, 620.85.02, 25.5, 360.00, 30, 1552, 27, 0, 42'
            echo '00000000:02:00.0, [N/A], [N/A], [N/A], [N/A], Tesla K80, [N/A], [N/A], [N/A], [N/A], [N/A]'";
        let value = machine.tool(known).collect();
        let cards = value["gpus"].as_array().unwrap();
        assert_eq!((cards.len(), &cards[1]["label"]), (2, &json!("NVIDIA Tesla K80")));
        assert_eq!(cards[0]["label"], "NVIDIA GeForce RTX 5080");
        let more = [
            "driverVersion",
            "watts",
            "wattsLimit",
            "fanPercent",
            "clockMhz",
            "videoPercent",
            "kind",
        ];
        assert_eq!(
            more.map(|name| cards[0][name].clone()),
            [
                json!("620.85.02"),
                json!(25.5),
                json!(360.0),
                json!(30.0),
                json!(1552.0),
                json!(42.0),
                json!("dedicated")
            ]
        );
        assert!(more[..6].iter().all(|name| cards[1][name].is_null()));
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
        assert_eq!(
            (&cards[0]["celsius"], &heat[0]["device"]),
            (&json!(61.0), &cards[0]["label"])
        );
        let asked = std::fs::read_to_string(machine.0.join("nvidia-smi.asked")).unwrap();
        assert_eq!(heat[0]["criticalCelsius"], 88.0);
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
        let other = note(machine.tool("echo '00000000:09:00.0, 1, 1, 2, 40, Tesla, 1, 1, 1, 1, 1'"));
        assert_eq!(other, "The NVIDIA driver does not answer for this card.");
    }

    #[test]
    fn a_limit_comes_from_the_hardware_or_its_maker() {
        let report =
            "GPU 00000000:01:00.0\n    Temperature\n        GPU Max Operating T.Limit Temp Specification   : 0 C
GPU 00000000:08:00.0\n    Temperature\n        GPU Current Temp   : 32.94 C\n        GPU Slowdown Temp  : 92 C
        GPU Max Operating Temp   : 88 C\n        Memory Max Operating Temp   : N/A\n";
        assert_eq!(
            limits::reported(report),
            HashMap::from([("0000:08:00.0".to_owned(), 88.0)])
        );
        for (name, limit) in [
            ("Ryzen 7 9800X3D 8-Core Processor", Some(95.0)),
            ("Ryzen 9 7950X 16-Core Processor", Some(95.0)),
            ("Ryzen 7 7800X3D 8-Core Processor", Some(89.0)),
            ("Ryzen 9 9955HX 16-Core Processor", None),
            ("Ryzen 7 7840U w/ Radeon 780M Graphics", None),
            ("Ryzen 7 5800X 8-Core Processor", None),
            ("Ryzen AI 9 HX 370 w/ Radeon 890M", None),
            ("EPYC 7543 32-Core Processor", None),
        ] {
            let list = format!("processor\t: 0\nmodel name\t: AMD {name}\n");
            assert_eq!(limits::processor(&list), limit, "{name}");
        }
        let machine = Machine::new();
        machine.write("class/hwmon/hwmon0/name", "k10temp");
        machine.write("class/hwmon/hwmon0/temp1_input", "45250");
        machine.write(
            "../proc/cpuinfo",
            "model name\t: AMD Ryzen 7 9800X3D 8-Core Processor\n",
        );
        let value = machine.sensors("nvidia-smi").collect();
        assert_eq!(value["temperatures"][0]["criticalCelsius"], 95.0);
    }

    #[test]
    fn an_older_tool_of_nvidia_is_asked_without_the_newer_fields() {
        let machine = Machine::new();
        machine.card("card1", "nvidia", "active");
        let old = "case \"$1\" in -q) printf 'GPU 00000000:01:00.0\\n  GPU Max Operating Temp : 90 C\\n'; exit;; *encoder*) echo 'Field \"utilization.encoder\" is not a valid field to query.'; exit 2;; esac
            echo '00000000:01:00.0, 7, 3054, 16303, 61, GeForce GTX 1060, 470.1, 25, 120, 30, 900'";
        let value = machine.tool(old).collect();
        let card = &value["gpus"][0];
        assert_eq!(
            (&card["label"], &card["note"]),
            (&json!("NVIDIA GeForce GTX 1060"), &Value::Null)
        );
        assert_eq!((&card["watts"], &card["videoPercent"]), (&json!(25.0), &Value::Null));
        assert_eq!(value["temperatures"][0]["criticalCelsius"], 90.0);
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
        assert_eq!(value["gpus"][2]["utilizationPercent"], 0);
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

    #[test]
    fn graphics_inside_an_intel_processor_tell_their_clock_memory_and_power() {
        let machine = Machine::new();
        let device = "devices/0000:00:02.0";
        machine.write(&format!("{device}/vendor"), "0x8086");
        machine.write("bus/pci/drivers/i915/bind", "");
        machine.link(&format!("{device}/driver"), "bus/pci/drivers/i915");
        machine.link("class/drm/card0/device", device);
        machine.write("class/drm/card0/gt_act_freq_mhz", "1150");
        machine.write(
            "kernel/debug/dri/0/i915_gem_objects",
            "5 shrinkable [0 free] objects, 20480 bytes\nsystem: total:0x1 bytes\n",
        );
        machine.write("class/powercap/intel-rapl:0:0/name", "core");
        machine.write("class/powercap/intel-rapl:0:0/energy_uj", "77");
        machine.write("class/powercap/intel-rapl:0:1/name", "uncore");
        let energy = "class/powercap/intel-rapl:0:1/energy_uj";
        machine.write(energy, "1000000");
        let file = machine.0.join("sys").join(energy);
        let sensors = machine.sensors("nvidia-smi");
        let working = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            std::fs::write(file, "6000000").unwrap();
        });
        let value = sensors.collect();
        working.join().unwrap();
        let card = &value["gpus"][0];
        assert_eq!(
            (&card["label"], &card["kind"]),
            (&json!("Intel graphics"), &json!("integrated"))
        );
        assert_eq!(
            (&card["clockMhz"], &card["memoryUsedBytes"]),
            (&json!(1150), &json!(20480))
        );
        assert_eq!(card["memoryTotalBytes"], Value::Null);
        let watts = card["watts"].as_f64().unwrap();
        assert!((5.0..=10.1).contains(&watts), "{watts}");

        machine.write(&format!("{device}/power/runtime_status"), "suspended");
        let value = machine.sensors("nvidia-smi").collect();
        let card = &value["gpus"][0];
        let told = [
            "utilizationPercent",
            "videoPercent",
            "clockMhz",
            "memoryUsedBytes",
            "watts",
            "note",
        ];
        assert_eq!(
            told.map(|name| card[name].clone()),
            [json!(0), json!(0), json!(0), json!(20480), json!(0.0), Value::Null]
        );
    }

    #[test]
    fn graphics_inside_an_amd_processor_share_the_memory_of_the_server() {
        for (inside, used, watts) in [(true, 300, Value::Null), (false, 100, json!(26.0))] {
            let machine = Machine::new();
            machine.card("card1", "amdgpu", "active");
            let write = |file: &str, text: &str| machine.write(&format!("devices/0000:01:00.0/{file}"), text);
            let all = [("vram", 1000, 100), ("gtt", 5000, 200)];
            for (kind, total, used) in all {
                write(&format!("mem_info_{kind}_total"), &total.to_string());
                write(&format!("mem_info_{kind}_used"), &used.to_string());
            }
            write("hwmon/hwmon3/temp1_input", "46000");
            write("hwmon/hwmon3/power1_input", "26000000");
            write("hwmon/hwmon3/freq1_input", "600000000");
            write("hwmon/hwmon3/name", "amdgpu");
            write("drm/card1/dev", "");
            if inside {
                write("hwmon/hwmon3/in1_label", "vddnb");
            }
            machine.link("class/hwmon/hwmon3", "devices/0000:01:00.0/hwmon/hwmon3");
            machine.link("devices/0000:01:00.0/hwmon/hwmon3/device", "devices/0000:01:00.0");
            let value = machine.sensors("nvidia-smi").collect();
            let card = &value["gpus"][0];
            assert_eq!((&card["memoryUsedBytes"], &card["watts"]), (&json!(used), &watts));
            assert_eq!((&card["celsius"], &card["clockMhz"]), (&json!(46.0), &json!(600.0)));
            let sensor = &value["temperatures"][0];
            assert_eq!((&sensor["device"], &sensor["chip"]), (&card["label"], &card["label"]));
        }
    }

    #[test]
    fn a_small_board_shows_its_graphics_once() {
        let machine = Machine::new();
        for (card, chip) in [("card0", "brcm,bcm2712-vc6"), ("card1", "brcm,bcm2712-v3d")] {
            machine.write(&format!("devices/platform/{card}/of_node/compatible"), chip);
            machine.link(&format!("class/drm/{card}/device"), &format!("devices/platform/{card}"));
        }
        let file = "devices/platform/card1/gpu_stats";
        let told = |time: u64, busy: u64| {
            format!("queue\ttimestamp\tjobs\truntime\nbin\t{time}\t4\t0\nrender\t{time}\t9\t{busy}\n")
        };
        machine.write(file, &told(1_000_000_000, 500_000_000));
        let path = machine.0.join("sys").join(file);
        let sensors = machine.sensors("nvidia-smi");
        let working = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            std::fs::write(path, told(2_000_000_000, 750_000_000)).unwrap();
        });
        let value = sensors.collect();
        working.join().unwrap();
        let cards = value["gpus"].as_array().unwrap();
        assert_eq!((cards.len(), &cards[0]["label"]), (1, &json!("Broadcom VideoCore VII")));
        assert_eq!(cards[0]["utilizationPercent"], 25.0);
    }

    #[test]
    fn a_card_without_a_driver_is_named_too() {
        let machine = Machine::new();
        machine.card("card5", "i915", "active");
        for (place, vendor, chip) in [
            ("0000:05:00.0", "0x8086", "0x56a0"),
            ("0000:06:00.0", "0x10de", "0x2c02"),
            ("0000:07:00.0", "0x10de", "0x1e84"),
        ] {
            for (file, text) in [("class", "0x030000"), ("vendor", vendor), ("device", chip)] {
                machine.write(&format!("devices/{place}/{file}"), text);
            }
            machine.link(&format!("bus/pci/devices/{place}"), &format!("devices/{place}"));
        }
        machine.write("bus/pci/drivers/vfio-pci/bind", "");
        machine.link("devices/0000:07:00.0/driver", "bus/pci/drivers/vfio-pci");
        let value = machine.sensors("nvidia-smi").collect();
        let cards: Vec<_> = value["gpus"]
            .each()
            .map(|card| (card["label"].text(), card["note"].as_str()))
            .collect();
        assert_eq!(
            cards,
            [
                ("Intel Arc A770", None),
                ("NVIDIA GeForce RTX 5080", Some("No driver is installed for this card.")),
                ("NVIDIA GeForce RTX 2070 SUPER", Some("In use by a virtual machine.")),
            ]
        );
    }

    /// `cargo test --lib this_machine -- --ignored --nocapture`
    #[test]
    #[ignore = "reads the hardware of this machine"]
    fn this_machine() {
        let value = Sensors::new("/sys").collect();
        println!("{:#}\n{}", value["gpus"], value["temperatures"]);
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
