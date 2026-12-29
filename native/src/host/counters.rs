//! Network, disk, file system and battery readings straight from the kernel.

use std::collections::{BTreeMap, HashMap};
use std::ffi::CString;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::parts;
use super::sample::{self, Latest, SAFE, Sample, safe};

const SHOWN: usize = 32;
const PSEUDO: &str = " proc sysfs devtmpfs devpts tmpfs ramfs cgroup cgroup2 securityfs debugfs tracefs configfs pstore \
     efivarfs mqueue hugetlbfs fusectl autofs binfmt_misc nsfs rpc_pipefs squashfs overlay bpf resctrl selinuxfs ";

type Previous = HashMap<Vec<String>, (Instant, [u64; 5])>;

pub struct Counters {
    pub(super) proc: PathBuf,
    sys: PathBuf,
    run: PathBuf,
    boot: Option<String>,
    previous: Mutex<[Previous; 2]>,
    quick: Arc<Sample>,
    slow: Arc<Sample>,
}

fn name(text: &str) -> bool {
    !matches!(text, "" | "." | "..")
        && text.len() <= 128
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.:@+!-".contains(&byte))
}

fn rate(now: u64, before: Option<u64>, elapsed: Option<f64>) -> Option<f64> {
    let elapsed = elapsed.filter(|elapsed| (0.5..=60.0).contains(elapsed))?;
    Some(now.checked_sub(before?)? as f64 / elapsed)
}

fn round(value: f64, digits: i32) -> f64 {
    let scale = 10_f64.powi(digits);
    (value * scale).round() / scale
}

pub(super) fn space(path: &Path) -> io::Result<(u64, u64, u64)> {
    let path = CString::new(path.as_os_str().as_bytes())?;
    let mut usage: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut usage) } != 0 {
        return Err(io::Error::last_os_error());
    }
    #[allow(clippy::unnecessary_cast)]
    let [unit, all, free, available] = [
        if usage.f_frsize == 0 {
            usage.f_bsize
        } else {
            usage.f_frsize
        } as u64,
        usage.f_blocks as u64,
        usage.f_bfree as u64,
        usage.f_bavail as u64,
    ];
    let bytes = |blocks: u64| blocks.checked_mul(unit).and_then(safe);
    match (bytes(all), bytes(free), bytes(available)) {
        (Some(all), Some(free), Some(available)) if available <= free && free <= all => Ok((all, free, available)),
        _ => Err(io::ErrorKind::InvalidData.into()),
    }
}

pub(super) struct Mount {
    pub id: String,
    pub kind: String,
    pub source: String,
    pub root: String,
    read_only: bool,
}

impl Counters {
    pub fn new(proc: impl Into<PathBuf>, sys: impl Into<PathBuf>) -> Arc<Self> {
        let proc = proc.into();
        let boot = sample::small(&proc.join("sys/kernel/random/boot_id")).filter(|id| id.len() == 36);
        Arc::new(Self {
            boot,
            proc,
            sys: sys.into(),
            run: parts::run(),
            previous: Mutex::default(),
            quick: Arc::default(),
            slow: Arc::default(),
        })
    }

    /// Lets the dashboard join old readings to the same device, but never to another one that took its name.
    fn history(&self, kind: &str, identity: &[String]) -> Option<String> {
        let counter: u64 = identity.last()?.parse().ok()?;
        let limit = if kind == "network" { 1 << 31 } else { u64::MAX };
        if counter == 0 || counter >= limit || identity.iter().any(String::is_empty) {
            return None;
        }
        let material = [&[self.boot.clone()?, kind.to_owned()], identity].concat().join("\0");
        Some(crate::package::hex(Sha256::digest(material)))
    }

    fn rows(
        &self,
        kind: &str,
        mut found: Vec<(String, Vec<String>, [u64; 5])>,
        previous: &mut Previous,
        show: impl Fn(&str, [u64; 5], [Option<f64>; 5]) -> Value,
    ) -> (Vec<Value>, usize) {
        let now = Instant::now();
        found.sort_unstable();
        let omitted = found.len().saturating_sub(SHOWN);
        let mut next = Previous::new();
        let mut rows = Vec::new();
        for (label, identity, counters) in found.into_iter().take(SHOWN) {
            let old = previous.get(&identity);
            let elapsed = old.map(|(at, _)| now.duration_since(*at).as_secs_f64());
            let rates = std::array::from_fn(|at| rate(counters[at], old.map(|(_, before)| before[at]), elapsed));
            let mut row = show(&label, counters, rates);
            if let Some(history) = self.history(kind, &identity) {
                row["historyId"] = history.into();
            }
            rows.push(row);
            next.insert(identity, (now, counters));
        }
        *previous = next;
        (rows, omitted)
    }

    fn network(&self, previous: &mut Previous) -> io::Result<(Vec<Value>, usize)> {
        let text = sample::read(&self.proc.join("net/dev"), 256 << 10)?;
        let base = self.sys.join("class/net");
        let addresses = parts::addresses();
        let found = text.lines().filter_map(|line| {
            let (label, values) = line.rsplit_once(':')?;
            let label = label.trim();
            let values: Vec<u64> = values.split_whitespace().map(sample::digits).collect::<Option<_>>()?;
            if label == "lo" || !name(label) || values.len() < 16 {
                return None;
            }
            let index = sample::small(&base.join(label).join("ifindex")).unwrap_or_default();
            Some((
                label.to_owned(),
                vec![label.to_owned(), index],
                [values[0], values[8], 0, 0, 0],
            ))
        });
        Ok(self.rows(
            "network",
            found.collect(),
            previous,
            |label, [received, sent, ..], rates| {
                let small = |file: &str| sample::small(&base.join(label).join(file));
                let index = small("ifindex").unwrap_or_default();
                let mut row = parts::adapter(&self.sys, &self.run, label, &index);
                row["addresses"] = addresses.get(label).cloned().unwrap_or_default().into();
                let state = small("operstate").filter(|state| matches!(state.as_str(), "up" | "down"));
                let counted = json!({
                    "interface": label, "state": state.unwrap_or_else(|| "unknown".to_owned()),
                    "speedMbps": small("speed").and_then(|speed| sample::digits(&speed)).and_then(safe),
                    "receivedBytes": safe(received), "transmittedBytes": safe(sent),
                    "rxBytesPerSecond": rates[0], "txBytesPerSecond": rates[1],
                });
                sample::with(&row, counted)
            },
        ))
    }

    fn disks(&self, previous: &mut Previous) -> io::Result<(Vec<Value>, usize)> {
        let text = sample::read(&self.proc.join("diskstats"), 256 << 10)?;
        let mut waiting = HashMap::new();
        let mut found = Vec::new();
        for line in text.lines() {
            let fields: Vec<&str> = line.split_whitespace().collect();
            let Some(label) = fields.get(2).filter(|label| name(label)) else {
                continue;
            };
            let numbers: Option<Vec<u64>> = fields
                .iter()
                .skip(3)
                .take(11)
                .map(|field| sample::digits(field))
                .collect();
            let Some(numbers) = numbers.filter(|numbers| numbers.len() == 11) else {
                continue;
            };
            let base = self.sys.join("class/block").join(label);
            let virtual_disk = ["loop", "ram", "zram", "sr", "fd"].iter().any(|kind| {
                let rest = label.strip_prefix(kind);
                rest.is_some_and(|rest| rest.starts_with(|next: char| next.is_ascii_digit()))
            });
            if virtual_disk || base.join("partition").exists() {
                continue;
            }
            let sequence = sample::small(&base.join("diskseq")).unwrap_or_default();
            let identity = vec![
                (*label).to_owned(),
                fields[0].to_owned(),
                fields[1].to_owned(),
                sequence,
            ];
            waiting.insert((*label).to_owned(), numbers[8]);
            // These sectors are always 512 bytes, whatever the disk itself uses.
            let bytes = |sectors: u64| sectors.saturating_mul(512);
            let counters = [
                bytes(numbers[2]),
                bytes(numbers[6]),
                numbers[9],
                numbers[0].saturating_add(numbers[4]),
                numbers[3].saturating_add(numbers[7]),
            ];
            found.push(((*label).to_owned(), identity, counters));
        }
        Ok(self.rows("disk", found, previous, |label, [read, written, ..], rates| {
            let response = match (rates[3], rates[4]) {
                (Some(done), Some(taken)) if done > 0.0 => Some(milli(taken / done)),
                _ => None,
            };
            json!({
                "device": label, "readBytes": safe(read), "writtenBytes": safe(written),
                "readBytesPerSecond": rates[0], "writeBytesPerSecond": rates[1],
                "busyPercent": rates[2].map(|busy| (busy / 10.0).min(100.0)),
                "inFlight": waiting.get(label).copied().and_then(safe), "responseMs": response,
            })
        }))
    }

    pub(super) fn mounts(&self) -> io::Result<BTreeMap<Vec<u8>, Mount>> {
        let mut mounts = BTreeMap::new();
        for line in sample::read(&self.proc.join("self/mountinfo"), 1 << 20)?.lines() {
            let Some((left, right)) = line.split_once(" - ") else {
                continue;
            };
            let fields: Vec<&str> = left.split_whitespace().collect();
            let Some(kind) = right.split_whitespace().next().filter(|_| fields.len() >= 6) else {
                continue;
            };
            if PSEUDO.contains(&format!(" {kind} ")) && fields[4] != "/" {
                continue;
            }
            // The kernel writes unusual characters here as octal, such as `\040` for a space.
            let mount = crate::files::unescape(fields[4], b'\\', 3, 8);
            if mount.starts_with(b"/") && mount.len() <= 4096 {
                let read_only = fields[5].split(',').any(|option| option == "ro");
                // The root sorts first, and a later mount hides an earlier one at the same place.
                mounts.insert(
                    mount,
                    Mount {
                        id: fields[0].to_owned(),
                        kind: kind.chars().take(128).collect(),
                        read_only,
                        source: right.split_whitespace().nth(1).unwrap_or(fields[2]).to_owned(),
                        root: fields[3].to_owned(),
                    },
                );
            }
        }
        Ok(mounts)
    }

    fn filesystems(&self) -> io::Result<(Vec<Value>, usize, bool)> {
        let mounts = self.mounts()?;
        let omitted = mounts.len().saturating_sub(SHOWN);
        let (mut rows, mut failed) = (Vec::new(), false);
        for (mount, Mount { kind, read_only, .. }) in mounts.into_iter().take(SHOWN) {
            match space(Path::new(std::ffi::OsStr::from_bytes(&mount))) {
                Ok((0, ..)) => {}
                Ok((all, free, available)) => {
                    let shown: String = String::from_utf8_lossy(&mount)
                        .chars()
                        .map(|one| if one.is_control() { '\u{fffd}' } else { one })
                        .collect();
                    rows.push(json!({
                        "mount": shown, "filesystem": kind, "sizeBytes": all, "usedBytes": all - free,
                        "availableBytes": available, "readOnly": read_only,
                    }));
                }
                Err(_) => failed = true,
            }
        }
        Ok((rows, omitted, failed))
    }

    fn collect(&self) -> Value {
        let mut previous = crate::files::locked(&self.previous);
        let [before_network, before_disks] = &mut *previous;
        let mut value = json!({
            "sampledAt": sample::iso(SystemTime::now()), "network": [], "disks": [],
            "omitted": { "network": 0, "disks": 0 }, "unavailable": [], "load": parts::load(&self.proc),
        });
        for (part, result) in [
            ("network", self.network(before_network)),
            ("disks", self.disks(before_disks)),
        ] {
            match result {
                Ok((rows, omitted)) => {
                    value[part] = rows.into();
                    value["omitted"][part] = omitted.into();
                }
                Err(_) => value["unavailable"].as_array_mut().unwrap().push(part.into()),
            }
        }
        value
    }

    /// What a disk is, and whether the system starts from it or puts memory on it.
    fn described(&self) -> Value {
        let system = self.mounts().ok().and_then(|all| {
            let root = all.get(b"/".as_slice())?;
            Some(parts::disks_of(&self.sys, &root.source))
        });
        let swaps = sample::read(&self.proc.join("swaps"), 64 << 10).unwrap_or_default();
        let swap: std::collections::BTreeSet<_> = swaps
            .lines()
            .skip(1)
            .filter_map(|line| line.split_whitespace().next())
            .flat_map(|source| parts::disks_of(&self.sys, source))
            .collect();
        let mut found = json!({});
        for entry in crate::files::items(self.sys.join("block")).take(1024) {
            let label = entry.file_name().to_string_lossy().into_owned();
            let mut row = super::hardware::drive(&entry.path()).unwrap_or_else(|| json!({}));
            row["system"] = system.as_ref().is_some_and(|all| all.contains(&label)).into();
            row["swap"] = swap.contains(&label).into();
            found[label] = row;
        }
        found
    }

    fn devices(&self) -> Value {
        let (rows, omitted, failed) = self.filesystems().unwrap_or((Vec::new(), 0, true));
        json!({ "battery": super::battery::read(&self.sys), "filesystems": rows, "omitted": omitted, "failed": failed, "drives": self.described() })
    }

    pub fn read(self: &Arc<Self>) -> Value {
        let own = Arc::clone(self);
        self.quick.renew(Duration::from_millis(900), move || Ok(own.collect()));
        // A disk that hangs only holds up its own readings.
        let own = Arc::clone(self);
        self.slow.renew(Duration::from_secs(10), move || Ok(own.devices()));
        let wait = Duration::from_millis(50);
        let mut value = self.quick.latest(wait).show("Host", 30);
        if value["available"] == false {
            return value;
        }
        let devices = match self.slow.latest(wait) {
            Latest::Taken { value, age, .. } if age.as_secs() < 30 => value,
            _ => Arc::new(json!({ "battery": null, "filesystems": [], "omitted": 0, "failed": true })),
        };
        value["battery"] = devices["battery"].clone();
        value["hardware"] = parts::inside().clone();
        if let Some(disks) = value["disks"].as_array_mut() {
            for disk in disks {
                let known = &devices["drives"][disk["device"].as_str().unwrap_or_default()];
                if known.is_object() {
                    *disk = sample::with(disk, known.clone());
                }
            }
        }
        value["filesystems"] = devices["filesystems"].clone();
        value["omitted"]["filesystems"] = devices["omitted"].clone();
        let unavailable = value["unavailable"].as_array_mut().unwrap();
        if devices["failed"] == true {
            unavailable.insert(0, "filesystems".into());
        }
        let missing = unavailable.len();
        let any = ["filesystems", "network", "disks"]
            .iter()
            .any(|part| value[*part].as_array().is_some_and(|rows| !rows.is_empty()));
        value["available"] = (any || missing < 3).into();
        value
    }
}

pub(super) fn percent(part: f64, whole: f64) -> f64 {
    round((part * 100.0 / whole).min(100.0), 1)
}

pub(super) fn milli(value: f64) -> f64 {
    round(value, 3)
}

pub(super) const LARGEST: f64 = SAFE as f64;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measures_rates_per_device_and_hides_secrets() {
        let root = crate::fake::Folder::new("counters");
        let write = |path: &str, text: String| {
            let path = root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        let net = |received: u64, sent: u64| {
            let line = format!(" eth0: {received} 0 0 0 0 0 0 0 {sent} 0 0 0 0 0 0 0\n");
            write(
                "proc/net/dev",
                format!("Inter-| x\n    lo: 1 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0\n{line}"),
            );
        };
        let disk = |sectors: u64, busy: u64| {
            let line = |name: &str| format!("8 0 {name} 1 0 {sectors} 0 1 0 2 0 3 {busy} 0\n");
            write(
                "proc/diskstats",
                line("sda") + &line("sda1") + &line("loop0") + &line("fd0"),
            );
        };
        write(
            "proc/sys/kernel/random/boot_id",
            "01234567-89ab-cdef-0123-456789abcdef\n".into(),
        );
        write("sys/class/net/eth0/ifindex", "2\n".into());
        write("sys/class/net/eth0/operstate", "up\n".into());
        write("sys/class/net/eth0/speed", "-1\n".into());
        write("sys/class/block/sda1/partition", "1".into());
        std::fs::create_dir_all(root.join("a b")).unwrap();
        let place = root.to_str().unwrap();
        write(
            "proc/self/mountinfo",
            format!(
                "1 0 8:1 / {place}/a\\040b ro,noatime - ext4 //user:secret@nas rw\n2 0 8:1 / {place}/gone rw - ext4 x rw\n\
                 3 0 8:1 / /proc rw - proc proc rw\n"
            ),
        );
        net(1000, 5);
        disk(10, 0);
        let counters = Counters::new(root.join("proc"), root.join("sys"));
        let first = counters.collect();
        assert_eq!(first["network"].as_array().unwrap().len(), 1);
        assert_eq!(first["disks"].as_array().unwrap().len(), 1);
        assert_eq!(first["network"][0]["rxBytesPerSecond"], Value::Null);
        assert_eq!(
            (&first["network"][0]["speedMbps"], &first["network"][0]["state"]),
            (&Value::Null, &json!("up"))
        );
        std::thread::sleep(Duration::from_millis(600));
        net(4000, 1);
        disk(20, 600);
        let second = counters.collect();
        let speed = second["network"][0]["rxBytesPerSecond"].as_f64().unwrap();
        assert!((3000.0..=5000.0).contains(&speed), "{speed}");
        assert_eq!(second["network"][0]["txBytesPerSecond"], Value::Null);
        assert_eq!(second["network"][0]["historyId"], first["network"][0]["historyId"]);
        assert!(second["disks"][0]["historyId"].is_null());
        assert!(second["disks"][0]["busyPercent"].as_f64().unwrap() > 50.0);
        let devices = counters.devices();
        assert_eq!(devices["filesystems"][0]["mount"], format!("{place}/a b"));
        assert_eq!(
            (&devices["filesystems"][0]["readOnly"], &devices["failed"]),
            (&json!(true), &json!(true))
        );
        assert!(!devices.to_string().contains("secret"));
    }
}
