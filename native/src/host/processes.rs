//! The busiest programs. Command lines and environments are never read, because they can hold passwords.

use std::cmp::Reverse;
use std::collections::HashMap;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};

use super::sample::{self, SAFE, Sample};

const SHOWN: usize = 20;
const SCAN: usize = 8192;
/// Shares come from two looks. Closer together they are too rough, further apart they are no longer about now.
const APART: std::ops::RangeInclusive<f64> = 0.25..=15.0;
const PAUSE: Duration = Duration::from_millis(400);

struct Process {
    name: String,
    ticks: u64,
    started: u64,
    memory: u64,
}

#[derive(Default)]
struct Before {
    at: Option<Instant>,
    host: Option<(u64, Vec<u32>)>,
    seen: HashMap<(u32, u64), (Instant, u64)>,
}

pub struct Processes {
    proc: PathBuf,
    page: u64,
    before: Mutex<Before>,
    sample: Arc<Sample>,
}

fn malformed() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

impl Processes {
    pub fn new(proc: impl Into<PathBuf>) -> Arc<Self> {
        Arc::new(Self {
            proc: proc.into(),
            page: u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).unwrap_or(4096),
            before: Mutex::default(),
            sample: Arc::default(),
        })
    }

    fn process(&self, id: u32) -> io::Result<Process> {
        let text = sample::read(&self.proc.join(format!("{id}/stat")), 4096)?;
        let (own, rest) = text.split_once(" (").ok_or_else(malformed)?;
        let (name, rest) = rest.rsplit_once(") ").ok_or_else(malformed)?;
        if own != id.to_string() {
            return Err(malformed());
        }
        let fields: Vec<&str> = rest.split_whitespace().collect();
        let number = |at: usize| {
            fields
                .get(at)
                .and_then(|field| sample::digits(field))
                .ok_or_else(malformed)
        };
        let name: String = name
            .chars()
            .map(|character| {
                if sample::printable(character) {
                    character
                } else {
                    '\u{fffd}'
                }
            })
            .take(64)
            .collect();
        let process = Process {
            name: if name.is_empty() { "Unknown".to_owned() } else { name },
            ticks: number(11)?.saturating_add(number(12)?),
            started: number(19)?,
            memory: number(21)?.saturating_mul(self.page),
        };
        if process.ticks.max(process.started).max(process.memory) > SAFE {
            return Err(malformed());
        }
        Ok(process)
    }

    fn host(&self) -> Option<(u64, Vec<u32>)> {
        let text = sample::read(&self.proc.join("stat"), 1 << 20).ok()?;
        let mut lines = text.lines();
        let mut first = lines.next()?.split_whitespace();
        if first.next() != Some("cpu") {
            return None;
        }
        let values: Vec<u64> = first.take(8).map(sample::digits).collect::<Option<_>>()?;
        let mut cores: Vec<u32> = lines
            .filter_map(|line| line.split_whitespace().next()?.strip_prefix("cpu")?.parse().ok())
            .collect();
        cores.sort_unstable();
        (values.len() >= 4 && !cores.is_empty()).then(|| (values.iter().sum(), cores))
    }

    fn ids(&self) -> io::Result<impl Iterator<Item = u32>> {
        Ok(std::fs::read_dir(&self.proc)?.flatten().filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str().filter(|name| !name.starts_with('0'))?;
            u32::try_from(sample::digits(name)?).ok()
        }))
    }

    /// The first of the two looks, when nobody looked just now.
    fn prepare(&self, before: &mut Before) -> io::Result<()> {
        let fresh = |at: Instant| APART.contains(&at.elapsed().as_secs_f64());
        if before.at.is_some_and(fresh) {
            return Ok(());
        }
        let host = self.host();
        let mut seen = HashMap::new();
        for id in self.ids()?.take(SCAN) {
            if let Ok(process) = self.process(id) {
                seen.insert((id, process.started), (Instant::now(), process.ticks));
            }
        }
        let at = Some(Instant::now());
        *before = Before { at, host, seen };
        std::thread::sleep(PAUSE);
        Ok(())
    }

    fn collect(&self) -> io::Result<Value> {
        let mut before = crate::files::locked(&self.before);
        self.prepare(&mut before)?;
        let began = Instant::now();
        let host = self.host();
        let passed = match (&host, &before.host) {
            (Some(now), Some(old)) if now.1 == old.1 => now.0.checked_sub(old.0).filter(|passed| *passed > 0),
            _ => None,
        };
        let mut seen = HashMap::new();
        let mut rows = Vec::new();
        let (mut scanned, mut unreadable, mut limited) = (0, 0, false);
        for id in self.ids()? {
            if scanned >= SCAN || began.elapsed() >= Duration::from_secs(1) {
                limited = true;
                break;
            }
            scanned += 1;
            let Ok(process) = self.process(id) else {
                unreadable += 1;
                continue;
            };
            let at = Instant::now();
            let share = before.seen.get(&(id, process.started)).and_then(|(when, ticks)| {
                let used = process.ticks.checked_sub(*ticks)?;
                let elapsed = at.duration_since(*when).as_secs_f64();
                (APART.contains(&elapsed) && used <= passed?).then(|| used as f64 / passed.unwrap() as f64 * 100.0)
            });
            seen.insert((id, process.started), (at, process.ticks));
            rows.push((id, process, share));
        }
        *before = Before {
            at: Some(Instant::now()),
            host,
            seen,
        };
        drop(before);
        let compared = rows.iter().filter(|row| row.2.is_some()).count();
        let show = |rows: &[(u32, Process, Option<f64>)]| -> Value {
            rows.iter()
                .take(SHOWN)
                .map(|(id, process, share)| {
                    json!({ "pid": id, "name": process.name, "cpuPercent": share, "memoryBytes": process.memory })
                })
                .collect()
        };
        let readable = rows.len();
        rows.sort_unstable_by_key(|(id, process, _)| (Reverse(process.memory), *id));
        let by_memory = show(&rows);
        rows.retain(|row| row.2.is_some());
        rows.sort_unstable_by(|one, other| {
            let share = |row: &(u32, Process, Option<f64>)| row.2.unwrap_or_default();
            share(other).total_cmp(&share(one)).then(one.0.cmp(&other.0))
        });
        Ok(json!({
            "available": true, "sampledAt": sample::iso(SystemTime::now()), "scanned": scanned, "readable": readable,
            "unreadable": unreadable, "compared": compared, "limited": limited,
            "byCpu": show(&rows), "byMemory": by_memory,
        }))
    }

    pub fn read(self: &Arc<Self>) -> Value {
        let own = Arc::clone(self);
        self.sample.renew(Duration::from_secs(2), move || own.collect());
        self.sample.latest(Duration::from_millis(1500)).show("Process", 30)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_programs_and_ignores_reused_ids() {
        let root = crate::fake::Folder::new("processes");
        let write = |id: u32, name: &str, ticks: u64, started: u64, pages: u64| {
            let directory = root.join(id.to_string());
            std::fs::create_dir_all(&directory).unwrap();
            let text = format!("{id} ({name}) S 1 1 1 0 -1 0 0 0 0 0 {ticks} 0 0 0 20 0 1 0 {started} 0 {pages} 0 0");
            std::fs::write(directory.join("stat"), text).unwrap();
        };
        let host =
            |total: u64| std::fs::write(root.join("stat"), format!("cpu {total} 0 0 0\ncpu0 1 0 0 0\n")).unwrap();
        write(5, "a) (b\u{7}", 100, 7, 3);
        write(6, "idle", 0, 7, 9);
        write(7, "reused", 50, 7, 1);
        host(1000);
        let processes = Processes::new(&root);
        let first = processes.collect().unwrap();
        assert_eq!(first["byMemory"][0]["pid"], 6);
        assert_eq!(first["byMemory"][1]["name"], "a) (b\u{fffd}");
        std::thread::sleep(PAUSE);
        write(5, "a", 150, 7, 3);
        write(7, "new", 60, 900, 1);
        host(1100);
        let second = processes.collect().unwrap();
        assert_eq!(
            (&second["compared"], &second["byCpu"][0]["cpuPercent"]),
            (&json!(2), &json!(50.0))
        );
    }

    #[test]
    fn the_first_look_already_knows_who_is_busy() {
        let processes = Processes::new("/proc");
        let busy = std::thread::spawn(|| {
            let until = Instant::now() + Duration::from_millis(900);
            while Instant::now() < until {
                std::hint::spin_loop();
            }
        });
        let value = processes.read();
        busy.join().unwrap();
        assert_eq!((&value["available"], &value["stale"]), (&json!(true), &json!(false)));
        let own = value["byCpu"].as_array().unwrap();
        let own = own.iter().find(|row| row["pid"] == std::process::id());
        assert!(own.unwrap()["cpuPercent"].as_f64().unwrap() > 0.0, "{value}");
    }
}
