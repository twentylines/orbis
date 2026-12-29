//! What each graphics card is and does. Every driver tells it in a way of its own.

use std::fs::File;
use std::io::{self, Read};
use std::os::fd::FromRawFd;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::super::{hardware, sample};
use super::{ASLEEP, Found, SAFE, Scan};

/// How long a card is watched to see how much of the time it works.
const WATCH: Duration = Duration::from_millis(500);
const VIRTUAL: [&str; 6] = ["0x1234", "0x1414", "0x15ad", "0x1af4", "0x1b36", "0x80ee"];

#[derive(Clone, Copy, PartialEq)]
enum Tells {
    Idle,
    Busy,
    Video,
    Energy,
}

enum Counter {
    /// Milliseconds.
    Time(PathBuf),
    /// Millionths of a joule.
    Energy(PathBuf),
    /// The name of one queue in a list of all of them.
    Queue(PathBuf, String),
    /// A counter of the kernel for this device, in nanoseconds.
    Event(File),
}

/// Counters of one card and what they said at first. The amount and the time are both in nanoseconds.
pub(super) struct Watch {
    row: usize,
    since: Instant,
    counters: Vec<(Tells, Counter, (f64, f64))>,
}

#[derive(Default)]
pub(super) struct Graphics {
    pub(super) found: Found,
    /// Rows of the cards that only their own tool can read, with their place on the PCI bus.
    pub(super) nvidia: Vec<(usize, String)>,
    places: Vec<(usize, String)>,
    watched: Vec<Watch>,
}

impl Counter {
    fn read(&self, since: Instant) -> Option<(f64, f64)> {
        let number = |path: &Path| sample::small(path)?.parse::<f64>().ok();
        let now = || since.elapsed().as_nanos() as f64;
        match self {
            Self::Time(path) => number(path).map(|time| (time * 1e6, now())),
            Self::Energy(path) => number(path).map(|energy| (energy * 1e3, now())),
            Self::Queue(path, queue) => {
                let text = sample::read(path, 4096).ok()?;
                let line = text
                    .lines()
                    .find_map(|line| line.strip_prefix(queue)?.strip_prefix('\t'))?;
                let mut fields = line.split('\t').map(|field| field.trim().parse::<f64>().ok());
                let time = fields.next()??;
                Some((fields.nth(1)??, time))
            }
            Self::Event(file) => {
                let mut answer = [0; 16];
                (&*file).read_exact(&mut answer).ok()?;
                let [amount, time] = [0, 8].map(|at| u64::from_ne_bytes(answer[at..at + 8].try_into().unwrap()));
                Some((amount as f64, time as f64))
            }
        }
    }
}

/// Opens one counter of a device. The kernel only counts from here on.
fn event(kind: u32, config: u64, processor: libc::c_int) -> io::Result<File> {
    #[repr(C)]
    #[derive(Default)]
    struct Wanted {
        kind: u32,
        size: u32,
        config: u64,
        period: u64,
        sampled: u64,
        answer: u64,
        flags: u64,
        others: [u64; 2],
    }
    const WITH_TIME: u64 = 1;
    const CLOSED_FOR_CHILDREN: libc::c_ulong = 8;
    let wanted = Wanted {
        kind,
        size: size_of::<Wanted>() as u32,
        config,
        answer: WITH_TIME,
        ..Wanted::default()
    };
    // SAFETY: The kernel only reads as many bytes as the size says, and hands out a new file.
    let opened = unsafe {
        libc::syscall(
            libc::SYS_perf_event_open,
            &raw const wanted,
            -1 as libc::pid_t,
            processor,
            -1 as libc::c_int,
            CLOSED_FOR_CHILDREN,
        )
    };
    match libc::c_int::try_from(opened) {
        // SAFETY: Nothing else knows this file.
        Ok(file) if file >= 0 => Ok(unsafe { File::from_raw_fd(file) }),
        _ => Err(io::Error::last_os_error()),
    }
}

fn round(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn on_bus(name: &str) -> bool {
    let mut parts = name.split([':', '.']);
    name.contains('.') && parts.clone().count() == 4 && parts.all(|part| u32::from_str_radix(part, 16).is_ok())
}

impl Watch {
    /// The busiest part of the card, its parts for video, and how much power it takes.
    fn end(&self) -> [Option<f64>; 3] {
        std::thread::sleep(WATCH.saturating_sub(self.since.elapsed()));
        let mut shares = Vec::new();
        for (tells, counter, before) in &self.counters {
            if let Some(now) = counter.read(self.since)
                && now.0 >= before.0
                && now.1 > before.1
            {
                shares.push((*tells, (now.0 - before.0) / (now.1 - before.1)));
            }
        }
        let most = |wanted: &dyn Fn(Tells) -> Option<bool>| {
            let known = shares.iter().filter_map(|(tells, share)| {
                let share = share.clamp(0.0, 1.0);
                wanted(*tells).map(|idle| if idle { 1.0 - share } else { share })
            });
            known.reduce(f64::max).map(|share| round(share * 100.0))
        };
        let watts = shares.iter().find(|(tells, _)| *tells == Tells::Energy);
        [
            most(&|tells| (tells != Tells::Energy).then_some(tells == Tells::Idle)),
            most(&|tells| (tells == Tells::Video).then_some(false)),
            watts.map(|(_, power)| round(*power)),
        ]
    }
}

impl Graphics {
    pub(super) fn places(&self) -> impl Iterator<Item = &String> {
        self.places.iter().map(|(_, place)| place)
    }

    pub(super) fn name(&mut self, names: &[(String, String)]) {
        for (row, place) in &self.places {
            if let Some((_, name)) = names.iter().find(|(known, _)| known == place) {
                self.found.rows[*row]["label"] = name.as_str().into();
            }
        }
    }

    pub(super) fn watched(&mut self) {
        for watch in &self.watched {
            let row = &mut self.found.rows[watch.row];
            let names = ["utilizationPercent", "videoPercent", "watts"];
            for (name, value) in names.into_iter().zip(watch.end()) {
                if value.is_some() {
                    row[name] = json!(value);
                }
            }
        }
    }

    /// Cards of their own first. A small board has one chip that draws and one for the screen, both with one name.
    pub(super) fn in_order(self) -> Found {
        let Self { mut found, places, .. } = self;
        let place = |row: usize| places.iter().find(|(index, _)| *index == row).map(|(_, place)| place);
        let mut rows: Vec<_> = found.rows.drain(..).enumerate().collect();
        rows.sort_by_cached_key(|(index, row)| {
            let kind = match row["kind"].as_str() {
                Some("dedicated") => 0,
                Some("integrated") => 1,
                _ => 2,
            };
            (
                kind,
                row["utilizationPercent"].is_null() && place(*index).is_none(),
                place(*index),
            )
        });
        for (index, row) in rows {
            let twice = place(index).is_none() && found.rows.iter().any(|other: &Value| other["label"] == row["label"]);
            if !twice {
                found.rows.push(row);
            }
        }
        found
    }
}

impl Scan<'_> {
    fn numbered(&self, directory: &Path, prefix: &str) -> Vec<PathBuf> {
        let wanted = |name: &str| name.strip_prefix(prefix).and_then(sample::digits).is_some();
        let names = self.list(directory, wanted).unwrap_or_default();
        names.iter().map(|name| directory.join(name)).collect()
    }

    fn idle(&self, card: &Path, device: &Path, driver: &str) -> Vec<Counter> {
        let mut files: Vec<PathBuf> = match driver {
            "i915" => self
                .numbered(&card.join("gt"), "gt")
                .iter()
                .map(|part| part.join("rc6_residency_ms"))
                .collect(),
            _ => self
                .numbered(device, "tile")
                .iter()
                .map(PathBuf::as_path)
                .chain([device])
                .flat_map(|tile| self.numbered(tile, "gt"))
                .map(|part| part.join("gtidle/idle_residency_ms"))
                .collect(),
        };
        if files.is_empty() && driver == "i915" {
            files.push(card.join("power/rc6_residency_ms"));
        }
        files
            .into_iter()
            // Zero since the start means that this part never reports being idle.
            .filter(|file| self.number(file, 1, SAFE as i64).is_some())
            .filter_map(|file| Some(Counter::Time(self.inside(&file)?)))
            .collect()
    }

    /// The kernel counts how long each part of Intel graphics works, as intel_gpu_top shows it.
    fn engines(&self, place: Option<&str>) -> Vec<(Tells, Counter)> {
        let all = self.sys.join("bus/event_source/devices");
        let own = place.map(|place| all.join(format!("i915_{}", place.replace(':', "_"))));
        let source = own.filter(|own| own.exists()).unwrap_or_else(|| all.join("i915"));
        let Some(kind) = self.number(&source.join("type"), 0, i64::from(u32::MAX)) else {
            return Vec::new();
        };
        let processor = self.text(&source.join("cpumask")).and_then(|text| {
            let first = text.split([',', '-']).next()?;
            first.parse().ok()
        });
        let parts = self.list(&source.join("events"), |name| {
            name.contains("-busy") && !name.contains('.')
        });
        let open = |name: &String| {
            let text = self.text(&source.join("events").join(name))?;
            let config = u64::from_str_radix(text.strip_prefix("config=0x")?, 16).ok()?;
            let counter = Counter::Event(event(kind as u32, config, processor.unwrap_or(0)).ok()?);
            let tells = if name.starts_with("vcs") {
                Tells::Video
            } else {
                Tells::Busy
            };
            Some((tells, counter))
        };
        parts.unwrap_or_default().iter().filter_map(open).collect()
    }

    fn intel(
        &self,
        name: &str,
        card: &Path,
        place: Option<&str>,
        row: &mut Value,
        asleep: bool,
    ) -> Vec<(Tells, Counter)> {
        let device = &card.join("device");
        let driver = row["driver"].as_str().unwrap_or_default().to_owned();
        let own = row["kind"] == "dedicated";
        let mut counters = if asleep {
            Vec::new()
        } else if driver == "i915" {
            self.engines(place)
        } else {
            Vec::new()
        };
        if counters.is_empty() && !asleep {
            let idle = self.idle(card, device, &driver);
            counters.extend(idle.into_iter().map(|counter| (Tells::Idle, counter)));
        }
        let clocks = ["gt_act_freq_mhz", "device/tile0/gt0/freq0/act_freq"];
        let clock = || clocks.iter().find_map(|file| self.number(&card.join(file), 0, 100_000));
        row["clockMhz"] = json!(if asleep { Some(0) } else { clock() });
        if asleep && driver == "i915" {
            row["videoPercent"] = json!(0);
        }
        let details = self.sys.join("kernel/debug/dri").join(name.trim_start_matches("card"));
        let read = |file: &str| sample::read(&details.join(file), 64 << 10).unwrap_or_default();
        let bytes = |text: &str| text.trim().parse::<u64>().ok().filter(|bytes| *bytes <= SAFE);
        if own {
            let totals = [
                card.join("lmem_total_bytes"),
                device.join("tile0/physical_vram_size_bytes"),
            ];
            let total = totals.iter().find_map(|file| self.number(file, 1, SAFE as i64));
            let used = read("vram0_mm")
                .lines()
                .find_map(|line| bytes(line.trim().strip_prefix("usage:")?));
            row["memoryUsedBytes"] = json!(used.filter(|used| total.is_none_or(|total| *used <= total as u64)));
            row["memoryTotalBytes"] = json!(total);
        } else {
            // "5 shrinkable [0 free] objects, 20480 bytes"
            let list = read("i915_gem_objects");
            let used = list.lines().next().and_then(|line| {
                let (_, size) = line.split_once("objects, ")?;
                bytes(size.strip_suffix("bytes")?)
            });
            row["memoryUsedBytes"] = json!(used);
        }
        let power = if own {
            self.monitor(device)
                .map(|chip| ["energy1_input", "energy2_input"].map(|file| chip.join(file)))
                .and_then(|files| files.into_iter().find(|file| file.exists()))
        } else {
            // The processor measures its graphics apart from its cores.
            let zones = self.list(&self.sys.join("class/powercap"), |name| name.matches(':').count() == 2);
            zones.unwrap_or_default().iter().find_map(|zone| {
                let zone = self.sys.join("class/powercap").join(zone);
                (self.text(&zone.join("name"))? == "uncore").then(|| zone.join("energy_uj"))
            })
        };
        let power = power.filter(|file| self.number(file, 1, i64::MAX).is_some());
        counters.extend(power.map(|file| (Tells::Energy, Counter::Energy(file))));
        counters
    }

    fn monitor(&self, device: &Path) -> Option<PathBuf> {
        self.numbered(&device.join("hwmon"), "hwmon").into_iter().next()
    }

    /// What the chip that watches over the card says.
    fn watched_over(&self, device: &Path, row: &mut Value) {
        let Some(chip) = self.monitor(device) else { return };
        let read = |files: &[&str], high: i64| {
            files
                .iter()
                .map(|file| chip.join(file))
                .find(|file| file.exists())
                .and_then(|file| self.number(&file, 0, high))
        };
        let scaled = |value: Option<i64>, by: f64| json!(value.map(|value| round(value as f64 / by)));
        row["celsius"] = scaled(read(&["temp1_input", "temp2_input"], 1_000_000), 1e3);
        row["fanRpm"] = json!(read(&["fan1_input"], 1_000_000));
        if let Some(clock) = read(&["freq1_input"], 100_000_000_000) {
            row["clockMhz"] = scaled(Some(clock), 1e6);
        }
        // Inside a processor this is the power of the whole processor.
        if row["kind"] == "dedicated" {
            row["watts"] = scaled(read(&["power1_average", "power1_input"], 10_000_000_000), 1e6);
            let most = read(&["power1_cap"], 10_000_000_000).filter(|most| *most > 0);
            row["wattsLimit"] = scaled(most, 1e6);
        }
    }

    fn amd(&self, device: &Path, row: &mut Value) {
        let read = |file: &str, low: i64, high: i64| self.number(&device.join(file), low, high);
        row["utilizationPercent"] = json!(read("gpu_busy_percent", 0, 100));
        row["videoPercent"] = json!(read("vcn_busy_percent", 0, 100));
        let memory = |kind: &str| {
            let total = read(&format!("mem_info_{kind}_total"), 1, SAFE as i64)?;
            Some((read(&format!("mem_info_{kind}_used"), 0, total), total))
        };
        let (mut used, mut total) = memory("vram").map_or((None, None), |(used, total)| (used, Some(total)));
        // Inside a processor its own part is small. It takes the rest from the memory of the server.
        if row["kind"] == "integrated"
            && let Some((more, most)) = memory("gtt")
        {
            used = used.zip(more).map(|(used, more)| used + more);
            total = total.map(|total| total + most);
        }
        row["memoryUsedBytes"] = json!(used);
        row["memoryTotalBytes"] = json!(total);
    }

    fn queues(&self, device: &Path) -> Vec<(Tells, Counter)> {
        let Some(file) = self.inside(&device.join("gpu_stats")) else {
            return Vec::new();
        };
        let text = sample::read(&file, 4096).unwrap_or_default();
        let names = text.lines().skip(1).filter_map(|line| line.split_once('\t'));
        names
            .map(|(name, _)| (Tells::Busy, Counter::Queue(file.clone(), name.to_owned())))
            .collect()
    }

    fn row(&self, device: &Path, all: &mut Graphics) -> Option<(Value, Option<String>)> {
        let id = self.id("gpu", device)?;
        let place = self.inside(device).and_then(|path| {
            // The card of a virtual machine has a device of its own below the one on the bus.
            let above = path.ancestors().take(2).filter_map(|path| path.file_name()?.to_str());
            above.into_iter().find(|name| on_bus(name)).map(str::to_owned)
        });
        let maker = self.text(&device.join("vendor"));
        let part = hardware::field(device, "of_node/compatible").map(|name| hardware::part(&name));
        // The screen of a server before its real driver starts is not a card.
        if (place.is_none() && maker.is_none() && part.is_none()) || self.over() || !all.found.room(&id) {
            return None;
        }
        let driver = self
            .inside(&device.join("driver"))
            .and_then(|path| Some(sample::line(path.file_name()?.to_str()?, 128)));
        let vendor = match maker.as_deref() {
            Some("0x1002") => Some("AMD"),
            Some("0x10de") => Some("NVIDIA"),
            Some("0x8086") => Some("Intel"),
            Some("0x1a03") => Some("ASPEED"),
            Some("0x1af4") => Some("Virtio"),
            _ => None,
        };
        let dedicated = match (vendor, driver.as_deref()) {
            _ if maker.as_deref().is_some_and(|maker| VIRTUAL.contains(&maker)) => None,
            (Some("NVIDIA"), _) | (_, Some("nvidia" | "nouveau")) => Some(true),
            (Some("Intel"), _) => Some(place.as_deref() != Some("0000:00:02.0")),
            // Only a chip inside a processor knows the voltage around it.
            (_, Some("amdgpu")) => Some(self.monitor(device).is_none_or(|chip| !chip.join("in1_label").exists())),
            _ => part.is_some().then_some(false),
        };
        let label = part
            .or_else(|| vendor.map(|vendor| format!("{vendor} graphics")))
            .unwrap_or_else(|| "Graphics".to_owned());
        let row = json!({
            "id": id, "label": label, "vendor": vendor, "driver": driver, "driverVersion": null, "note": null,
            "kind": dedicated.map(|own| if own { "dedicated" } else { "integrated" }),
            "utilizationPercent": null, "videoPercent": null, "memoryUsedBytes": null, "memoryTotalBytes": null,
            "celsius": null, "watts": null, "wattsLimit": null, "clockMhz": null, "fanRpm": null, "fanPercent": null,
        });
        Some((row, place))
    }

    fn card(&self, name: &str, card: &Path, device: &Path, all: &mut Graphics) {
        let Some((mut row, place)) = self.row(device, all) else {
            return;
        };
        let index = all.found.rows.len();
        let driver = row["driver"].as_str().unwrap_or_default().to_owned();
        let asleep = self.asleep(device) && matches!(driver.as_str(), "amdgpu" | "nvidia" | "nouveau" | "i915" | "xe");
        if asleep {
            row["utilizationPercent"] = json!(0);
        }
        // Graphics inside a processor nap whenever nothing moves. What they tell then does not wake them up.
        let napping = asleep && row["kind"] == "integrated" && matches!(driver.as_str(), "i915" | "xe");
        if asleep && !napping {
            row["note"] = ASLEEP.into();
        } else {
            if !napping {
                self.watched_over(device, &mut row);
            }
            let since = Instant::now();
            let counters = match driver.as_str() {
                "amdgpu" => {
                    self.amd(device, &mut row);
                    Vec::new()
                }
                "nvidia" => {
                    all.nvidia.extend(place.clone().map(|place| (index, place)));
                    Vec::new()
                }
                "i915" | "xe" => self.intel(name, card, place.as_deref(), &mut row, napping),
                _ => {
                    let clock = self.list(&device.join("devfreq"), |_| true).unwrap_or_default();
                    let clock = clock
                        .first()
                        .map(|name| device.join("devfreq").join(name).join("cur_freq"));
                    let clock = clock.and_then(|file| self.number(&file, 0, 100_000_000_000));
                    if let Some(clock) = clock {
                        row["clockMhz"] = json!(round(clock as f64 / 1e6));
                    }
                    self.queues(device)
                }
            };
            let counters: Vec<_> = counters
                .into_iter()
                .filter_map(|(tells, counter)| {
                    let before = counter.read(since)?;
                    Some((tells, counter, before))
                })
                .collect();
            if !counters.is_empty() {
                all.watched.push(Watch {
                    row: index,
                    since,
                    counters,
                });
            }
        }
        all.places.extend(place.map(|place| (index, place)));
        all.found.rows.push(row);
    }

    pub(super) fn cards(&self, all: &mut Graphics) -> io::Result<()> {
        let cards = self.sys.join("class/drm");
        for name in self.list(&cards, |name| {
            name.strip_prefix("card").and_then(sample::digits).is_some()
        })? {
            let card = cards.join(&name);
            self.card(&name, &card, &card.join("device"), all);
        }
        // Without a screen, this driver can work without a card above.
        let driver = self.sys.join("bus/pci/drivers/nvidia");
        for name in self.list(&driver, on_bus)? {
            let device = driver.join(&name);
            self.card(&name, &device, &device, all);
        }
        Ok(())
    }

    /// Cards that nothing on this server uses are still part of it.
    pub(super) fn without_driver(&self, names: &[(String, String)], all: &mut Graphics) {
        for (place, _) in names {
            let device = self.sys.join("bus/pci/devices").join(place);
            let Some((mut row, _)) = self.row(&device, all) else {
                continue;
            };
            row["note"] = match row["driver"].as_str() {
                None => "No driver is installed for this card.".into(),
                Some("vfio-pci") => "In use by a virtual machine.".into(),
                Some(_) => Value::Null,
            };
            all.places.push((all.found.rows.len(), place.clone()));
            all.found.rows.push(row);
        }
    }
}
