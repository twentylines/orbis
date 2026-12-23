//! Temperatures, fans and graphics cards. Reads fixed files and never writes to a device.

use std::cell::Cell;
use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::sample::{self, SAFE, Sample};

const SHOWN: usize = 32;

pub struct Sensors {
    sys: PathBuf,
    sample: Arc<Sample>,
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

    fn cards(&self, found: &mut Found) -> io::Result<()> {
        let all = self.sys.join("class/drm");
        for name in self.list(&all, |name| {
            name.strip_prefix("card").and_then(sample::digits).is_some()
        })? {
            let device = all.join(&name).join("device");
            let Some(id) = self.id("gpu", &device) else { continue };
            if self.over() {
                break;
            }
            if !found.room(&id) {
                continue;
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
            // These files mean this only for this driver.
            let read = |file: &str, low: i64, high: i64| {
                let known = driver.as_deref() == Some("amdgpu");
                known.then(|| self.number(&device.join(file), low, high)).flatten()
            };
            let total = read("mem_info_vram_total", 1, SAFE as i64);
            let used = read("mem_info_vram_used", 0, total.unwrap_or(SAFE as i64));
            found.rows.push(json!({
                "id": id, "label": name, "vendor": vendor, "driver": driver,
                "utilizationPercent": read("gpu_busy_percent", 0, 100),
                "memoryUsedBytes": used, "memoryTotalBytes": total,
            }));
        }
        Ok(())
    }
}

impl Sensors {
    pub fn new(sys: impl Into<PathBuf>) -> Arc<Self> {
        let sys: PathBuf = sys.into();
        Arc::new(Self {
            sys: sys.canonicalize().unwrap_or(sys),
            sample: Arc::default(),
        })
    }

    fn collect(&self) -> Value {
        let scan = Scan {
            sys: &self.sys,
            until: Instant::now() + Duration::from_secs(1),
            reads: Cell::default(),
            limited: Cell::default(),
            unreadable: Cell::default(),
        };
        let (mut temperatures, mut fans, mut cards) = (Found::default(), Found::default(), Found::default());
        let mut unavailable = Vec::new();
        if scan.chips(&mut temperatures, &mut fans).is_err() {
            unavailable.extend(["temperatures", "fans"]);
        }
        if scan.cards(&mut cards).is_err() {
            unavailable.push("gpus");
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
        self.sample.renew(Duration::from_secs(30), move || Ok(own.collect()));
        self.sample.latest(Duration::from_millis(50)).show("Sensor", 90)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(heat.len(), 2);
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
