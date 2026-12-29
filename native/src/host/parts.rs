//! What is inside the server: the processor, the memory in its slots, disks and network adapters.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::CStr;
use std::io::Read;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde_json::{Value, json};

use super::hardware::{counts, field, label};
use super::sample::{self, safe};
use crate::files::items;

const SLOTS: usize = 64;

/// One entry of the list that the maker of the computer wrote.
pub(super) struct Entry {
    pub kind: u8,
    bytes: Vec<u8>,
    texts: Vec<String>,
}

impl Entry {
    fn byte(&self, at: usize) -> Option<u8> {
        self.bytes.get(at).copied()
    }

    fn number(&self, at: usize, size: usize) -> Option<u64> {
        let bytes = self.bytes.get(at..at + size)?;
        Some(bytes.iter().rev().fold(0, |sum, byte| sum << 8 | u64::from(*byte)))
    }

    pub fn text(&self, at: usize) -> Option<String> {
        let text = label(self.texts.get(usize::from(self.byte(at)?).checked_sub(1)?)?)?;
        let plain = text.to_ascii_lowercase().replace(' ', "");
        (!matches!(plain.as_str(), "notspecified" | "undefined" | "nodimm" | "n/a")
            && !text.bytes().all(|one| one == b'0'))
        .then_some(text)
    }
}

pub(super) fn entries(root: &Path) -> Vec<Entry> {
    let mut bytes = Vec::new();
    if let Ok(table) = std::fs::File::open(root.join("sys/firmware/dmi/tables/DMI")) {
        let _ = table.take(1 << 20).read_to_end(&mut bytes);
    }
    let mut rest = bytes.as_slice();
    let mut found = Vec::new();
    while let [kind, size, ..] = *rest {
        let size = usize::from(size).max(4);
        let Some(texts) = rest.get(size..) else { break };
        let Some(end) = texts.windows(2).position(|two| two == [0, 0]) else {
            break;
        };
        found.push(Entry {
            kind,
            bytes: rest[..size].to_vec(),
            texts: texts[..end]
                .split(|byte| *byte == 0)
                .map(|text| String::from_utf8_lossy(text).into_owned())
                .collect(),
        });
        rest = &texts[end + 2..];
    }
    found
}

fn memory_kind(code: u8) -> Option<&'static str> {
    Some(match code {
        0x12 => "DDR",
        0x13 | 0x14 => "DDR2",
        0x18 | 0x19 => "DDR3",
        0x1a => "DDR4",
        0x1b => "LPDDR",
        0x1c => "LPDDR2",
        0x1d => "LPDDR3",
        0x1e => "LPDDR4",
        0x20 => "HBM",
        0x21 => "HBM2",
        0x22 => "DDR5",
        0x23 => "LPDDR5",
        0x24 => "HBM3",
        _ => return None,
    })
}

/// Some computers only write down the number of the maker, with zeros and a second copy behind it.
fn maker(text: String) -> Option<String> {
    let code = text.strip_prefix("0x").unwrap_or(&text).to_ascii_uppercase();
    if code.len() < 4
        || !code.bytes().all(|one| one.is_ascii_hexdigit())
        || !code.bytes().any(|one| one.is_ascii_digit())
    {
        return Some(text);
    }
    let name = match &code[..4] {
        "802C" | "2C00" => "Micron",
        "80CE" | "CE00" => "Samsung",
        "80AD" | "AD00" => "SK hynix",
        "0198" => "Kingston",
        "029E" => "Corsair",
        "04CB" => "ADATA",
        "04CD" => "G.Skill",
        "04EF" => "Team Group",
        "059B" | "859B" => "Crucial",
        "830B" | "0B83" => "Nanya",
        _ => return None,
    };
    Some(name.to_owned())
}

/// The chips on these boards cannot be changed, and nothing on them says what they are.
fn board_memory(root: &Path) -> Option<Value> {
    let model = field(&root.join("sys"), "firmware/devicetree/base/model")?;
    let model = model.strip_prefix("Raspberry Pi ")?;
    let model = model.strip_prefix("Compute Module ").unwrap_or(model);
    let kind = match model.as_bytes().first()? {
        b'5' => "LPDDR4X",
        b'4' => "LPDDR4",
        b'2' | b'3' | b'Z' => "LPDDR2",
        _ => return None,
    };
    Some(json!({ "kind": kind, "form": "Soldered", "slots": null, "modules": [] }))
}

/// A virtual server has no real modules, so nothing is said about them.
fn memory(root: &Path, entries: &[Entry]) -> Option<Value> {
    let arrays: Vec<&Entry> = entries
        .iter()
        .filter(|entry| entry.kind == 16 && entry.byte(5) == Some(3))
        .collect();
    let handles: BTreeSet<_> = arrays.iter().filter_map(|entry| entry.number(2, 2)).collect();
    let slots: Vec<&Entry> = entries
        .iter()
        .filter(|entry| entry.kind == 17 && entry.number(4, 2).is_some_and(|own| handles.contains(&own)))
        .take(SLOTS)
        .collect();
    let (mut installed, mut kinds, mut forms) = (0_u64, BTreeSet::new(), BTreeSet::new());
    let (mut speeds, mut rated) = (BTreeSet::new(), BTreeSet::new());
    let mut modules = Vec::new();
    for slot in &slots {
        let size = match slot.number(0x0c, 2) {
            None | Some(0 | 0xffff) => 0,
            Some(0x7fff) => slot.number(0x1c, 4).unwrap_or(0) << 20,
            Some(size) if size & 0x8000 != 0 => (size & 0x7fff) << 10,
            Some(size) => size << 20,
        };
        let names = [slot.text(0x11), slot.text(0x10)].map(Option::unwrap_or_default);
        let mut row = json!({ "slot": names[1], "bank": names[0], "sizeBytes": size });
        if size > 0 {
            installed = installed.checked_add(size)?;
            kinds.extend(slot.byte(0x12).and_then(memory_kind));
            forms.extend(match slot.byte(0x0e) {
                Some(0x09) => Some("DIMM"),
                Some(0x0d) => Some("SO-DIMM"),
                Some(0x05 | 0x0b | 0x10) => Some("Soldered"),
                Some(0x0f) => Some("FB-DIMM"),
                Some(0x11) => Some("CAMM"),
                _ => None,
            });
            let speed = |at, more| match slot.number(at, 2)? {
                0 => None,
                0xffff => slot.number(more, 4).filter(|speed| *speed > 0),
                speed => Some(speed),
            };
            let own = speed(0x15, 0x54);
            rated.extend(own);
            speeds.extend(speed(0x20, 0x58).or(own));
            row["maker"] = slot.text(0x17).and_then(maker).into();
            row["part"] = slot.text(0x1a).into();
        }
        modules.push(row);
    }
    if installed == 0 || kinds.is_empty() {
        return board_memory(root);
    }
    let correction = arrays.iter().any(|entry| matches!(entry.byte(6), Some(4..=6)));
    let soldered = forms.iter().all(|form| *form == "Soldered") && !forms.is_empty();
    Some(json!({
        "kind": kinds.into_iter().collect::<Vec<_>>().join(" and "),
        "form": forms.into_iter().next(),
        // Modules of different speed all run at the slowest one.
        "speed": speeds.first(), "ratedSpeed": rated.first(),
        "installedBytes": safe(installed), "errorCorrection": correction,
        "slots": (!soldered).then_some(slots.len()),
        "modules": if soldered { Vec::new() } else { modules },
    }))
}

fn cache_size(text: &str) -> Option<u64> {
    let digits = text.trim_end_matches(|one: char| one.is_ascii_alphabetic());
    let unit = match &text[digits.len()..] {
        "K" => 10,
        "M" => 20,
        "" => 0,
        _ => return None,
    };
    sample::digits(digits)?.checked_mul(1 << unit)
}

/// Processors that share a cache name each other, so each cache counts once.
fn caches(root: &Path) -> [Option<u64>; 3] {
    let mut seen = BTreeSet::new();
    let mut sizes = [None; 3];
    for cpu in items(root.join("sys/devices/system/cpu")).take(4096) {
        if !cpu.file_name().to_str().is_some_and(|name| {
            name.strip_prefix("cpu")
                .is_some_and(|rest| rest.starts_with(|one: char| one.is_ascii_digit()))
        }) {
            continue;
        }
        for cache in items(cpu.path().join("cache")).take(16) {
            let read = |name: &str| sample::small(&cache.path().join(name));
            let (Some(level), Some(kind), Some(shared), Some(size)) =
                (read("level"), read("type"), read("shared_cpu_list"), read("size"))
            else {
                continue;
            };
            let (Some(level), Some(size)) = (sample::digits(&level), cache_size(&size)) else {
                continue;
            };
            if (1..=3).contains(&level) && seen.insert((level, kind, shared)) {
                let sum: &mut Option<u64> = &mut sizes[level as usize - 1];
                *sum = Some(sum.unwrap_or(0) + size);
            }
        }
    }
    sizes
}

fn processor(root: &Path, entries: &[Entry]) -> Value {
    let cpu = root.join("sys/devices/system/cpu/cpu0");
    let read = |name: &str| sample::digits(&sample::small(&cpu.join(name))?).filter(|value| *value > 0);
    let written = |at| {
        let entry = entries.iter().find(|entry| entry.kind == 4)?;
        entry.number(at, 2).filter(|speed| (200..20_000).contains(speed))
    };
    let mut info = String::new();
    if let Ok(file) = std::fs::File::open(root.join("proc/cpuinfo")) {
        let _ = file.take(16 << 10).read_to_string(&mut info);
    }
    let flag = |wanted: &str| {
        info.lines()
            .find_map(|line| line.strip_prefix("flags"))
            .is_some_and(|flags| flags.split_whitespace().any(|flag| flag == wanted))
    };
    let x86 = info.lines().any(|line| line.starts_with("flags"));
    let virtualization = if flag("hypervisor") {
        Some("guest")
    } else if root.join("dev/kvm").exists() || flag("vmx") || flag("svm") {
        Some("on")
    } else {
        x86.then_some("off")
    };
    let (packages, cores, threads) = counts(root);
    let known = |count: usize| (count > 0).then_some(count);
    let [l1, l2, l3] = caches(root);
    json!({
        "sockets": known(packages), "cores": known(cores), "threads": known(threads),
        "baseMhz": read("cpufreq/base_frequency").map(|value| value / 1000)
            .or_else(|| read("acpi_cppc/nominal_freq"))
            .or_else(|| if virtualization == Some("guest") { None } else { written(0x16) }),
        "maxMhz": read("cpufreq/cpuinfo_max_freq").map(|value| value / 1000),
        "virtualization": virtualization,
        "l1Bytes": l1, "l2Bytes": l2, "l3Bytes": l3,
    })
}

fn look(root: &Path) -> Value {
    let entries = entries(root);
    json!({ "cpu": processor(root, &entries), "memory": memory(root, &entries) })
}

/// None of this changes while the server runs.
pub(super) fn inside() -> &'static Value {
    static FOUND: OnceLock<Value> = OnceLock::new();
    FOUND.get_or_init(|| look(Path::new("/")))
}

/// How much is running, and what the memory is used for.
pub(super) fn load(proc: &Path) -> Value {
    let text = sample::read(&proc.join("loadavg"), 256).unwrap_or_default();
    let fields: Vec<&str> = text.split_whitespace().collect();
    let average: Vec<f64> = fields.iter().take(3).filter_map(|value| value.parse().ok()).collect();
    let threads = fields.get(3).and_then(|value| sample::digits(value.split_once('/')?.1));
    let processes = items(proc)
        .filter(|entry| {
            let name = entry.file_name();
            name.as_encoded_bytes().iter().all(u8::is_ascii_digit)
        })
        .count();
    let files = sample::read(&proc.join("sys/fs/file-nr"), 256).ok();
    let memory = sample::read(&proc.join("meminfo"), 16 << 10).unwrap_or_default();
    let of = |wanted: &str| {
        let line = memory
            .lines()
            .find_map(|line| line.strip_prefix(wanted)?.strip_prefix(':'))?;
        safe(sample::digits(line.trim().strip_suffix(" kB")?)?.checked_mul(1024)?)
    };
    let cached = || (of("Cached")? + of("Buffers")? + of("SReclaimable")?).checked_sub(of("Shmem")?);
    json!({
        "processes": (processes > 0).then_some(processes), "threads": threads,
        "openFiles": files.and_then(|text| sample::digits(text.split_whitespace().next()?)).and_then(safe),
        "average": (average.len() == 3).then_some(average),
        "committedBytes": of("Committed_AS"), "commitLimitBytes": of("CommitLimit"),
        "cachedBytes": cached(), "kernelBytes": of("SUnreclaim"),
    })
}

/// The whole disks a device lies on, through encryption, volumes and partitions.
fn below(sys: &Path, name: &str, depth: usize, found: &mut BTreeSet<String>) {
    let place = sys.join("class/block").join(name);
    if depth == 0 || !place.exists() {
        return;
    }
    if place.join("partition").exists() {
        let parent = place.canonicalize().ok().and_then(|real| {
            let parent = real.parent()?.file_name()?.to_str()?;
            Some(parent.to_owned())
        });
        if let Some(parent) = parent {
            below(sys, &parent, depth - 1, found);
        }
        return;
    }
    let mut parts = items(place.join("slaves")).take(64).peekable();
    if parts.peek().is_none() {
        found.insert(name.to_owned());
    }
    for part in parts {
        if let Some(part) = part.file_name().to_str() {
            below(sys, part, depth - 1, found);
        }
    }
}

pub(super) fn disks_of(sys: &Path, source: &str) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    let device = Path::new(source);
    if device.starts_with("/dev") {
        let real = device.canonicalize().unwrap_or_else(|_| device.to_owned());
        if let Some(name) = real.file_name().and_then(|name| name.to_str()) {
            below(sys, name, 8, &mut found);
        }
    }
    found
}

/// What the device list of the system calls an adapter, without the words of its maker around it.
fn adapter_name(udev: &str) -> Option<String> {
    let of = |wanted: &str| {
        udev.lines()
            .find_map(|line| label(line.strip_prefix("E:")?.strip_prefix(wanted)?.strip_prefix('=')?))
    };
    let model = of("ID_MODEL_FROM_DATABASE")?;
    let model = model.split([' ', '(', '[']).fold(String::new(), |mut whole, word| {
        let short = model.find(['(', '[']).unwrap_or(model.len());
        if !word.is_empty() && whole.len() + word.len() < short {
            whole = if whole.is_empty() {
                word.to_owned()
            } else {
                format!("{whole} {word}")
            };
        }
        whole
    });
    let maker = of("ID_VENDOR_FROM_DATABASE").unwrap_or_default();
    let mut maker = maker.as_str();
    for end in [
        ", Inc.",
        " Inc.",
        " Corporation",
        " Corp.",
        " Co., Ltd.",
        " Ltd.",
        " Semiconductor",
        " Limited",
    ] {
        maker = maker.strip_suffix(end).unwrap_or(maker);
    }
    let name = if maker.is_empty() || model.to_lowercase().starts_with(&maker.to_lowercase()) {
        model
    } else {
        format!("{maker} {model}")
    };
    (!name.is_empty()).then_some(name)
}

pub(super) fn adapter(sys: &Path, run: &Path, interface: &str, index: &str) -> Value {
    let place = sys.join("class/net").join(interface);
    let kind = if place.join("wireless").exists() || place.join("phy80211").exists() {
        Some("Wi-Fi")
    } else if place.join("device").exists() {
        (sample::small(&place.join("type")).as_deref() == Some("1")).then_some("Ethernet")
    } else {
        None
    };
    let udev = sample::digits(index)
        .and_then(|index| sample::read(&run.join(format!("udev/data/n{index}")), 32 << 10).ok())
        .unwrap_or_default();
    json!({ "kind": kind, "adapter": kind.and_then(|_| adapter_name(&udev)) })
}

/// The addresses of every connection. Those that only work on the cable itself are left out.
pub(super) fn addresses() -> BTreeMap<String, Vec<String>> {
    let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut list = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut list) } != 0 {
        return found;
    }
    let mut next = list;
    while let Some(entry) = unsafe { next.as_ref() } {
        next = entry.ifa_next;
        let family = unsafe { entry.ifa_addr.as_ref() }.map(|address| i32::from(address.sa_family));
        let address = match family {
            Some(libc::AF_INET) => {
                let address = unsafe { entry.ifa_addr.cast::<libc::sockaddr_in>().read_unaligned() };
                Ipv4Addr::from(address.sin_addr.s_addr.to_ne_bytes()).to_string()
            }
            Some(libc::AF_INET6) => {
                let address = unsafe { entry.ifa_addr.cast::<libc::sockaddr_in6>().read_unaligned() };
                let address = Ipv6Addr::from(address.sin6_addr.s6_addr);
                if address.segments()[0] & 0xffc0 == 0xfe80 {
                    continue;
                }
                address.to_string()
            }
            _ => continue,
        };
        let name = unsafe { CStr::from_ptr(entry.ifa_name) }.to_string_lossy().into_owned();
        let own = found.entry(name).or_default();
        if own.len() < 8 {
            own.push(address);
        }
    }
    unsafe { libc::freeifaddrs(list) };
    for own in found.values_mut() {
        own.sort_by_key(|address| address.contains(':'));
    }
    found
}

pub(super) fn run() -> PathBuf {
    PathBuf::from("/run")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn put(root: &Path, path: &str, value: impl AsRef<[u8]>) {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, value).unwrap();
    }

    fn entry(kind: u8, size: usize, values: &[(usize, &[u8])], texts: &str) -> Vec<u8> {
        let mut bytes = vec![0; size];
        (bytes[0], bytes[1]) = (kind, size as u8);
        for (at, value) in values {
            bytes[*at..at + value.len()].copy_from_slice(value);
        }
        bytes.extend(texts.as_bytes());
        bytes.extend(if texts.is_empty() { &[0, 0][..] } else { &[0] });
        bytes
    }

    fn slot(size: u16, kind: u8, form: u8, speeds: [u16; 2], bank: &str) -> Vec<u8> {
        let texts = format!("DIMM 1\0{bank}\0KLEVV\0SECRET\0KD5KGUD80  \0");
        let mut values: Vec<(usize, Vec<u8>)> = vec![
            (4, vec![7, 0]),
            (0x0c, size.to_le_bytes().to_vec()),
            (0x0e, vec![form]),
            (0x10, vec![1, 2]),
            (0x12, vec![kind]),
            (0x15, speeds[0].to_le_bytes().to_vec()),
            (0x17, vec![3, 4]),
            (0x1a, vec![5]),
            (0x20, speeds[1].to_le_bytes().to_vec()),
        ];
        if size == 0x7fff {
            values.push((0x1c, 65_536_u32.to_le_bytes().to_vec()));
        }
        let values: Vec<(usize, &[u8])> = values.iter().map(|(at, value)| (*at, value.as_slice())).collect();
        entry(17, 0x5c, &values, &texts)
    }

    #[test]
    fn reads_the_modules_in_their_slots() {
        let root = crate::fake::Folder::new("slots");
        let array = |correction| entry(16, 23, &[(2, &[7, 0]), (4, &[3, 3, correction])], "");
        let other = entry(17, 0x28, &[(4, &[9, 0]), (0x0c, &[16, 0]), (0x12, &[0x1a])], "");
        let table = [
            array(3),
            slot(0, 2, 2, [0, 0], "P0 CHANNEL A"),
            slot(24_576, 0x22, 9, [4800, 6200], "P0 CHANNEL A"),
            slot(0, 2, 2, [0, 0], "P0 CHANNEL B"),
            slot(24_576, 0x22, 9, [4800, 6200], "P0 CHANNEL B"),
            other,
        ];
        put(&root, "sys/firmware/dmi/tables/DMI", table.concat());
        let found = look(&root)["memory"].clone();
        assert_eq!(found["kind"], "DDR5");
        assert_eq!(found["form"], "DIMM");
        assert_eq!((&found["speed"], &found["ratedSpeed"]), (&json!(6200), &json!(4800)));
        assert_eq!(found["installedBytes"], json!(48_u64 << 30));
        assert_eq!(found["slots"], 4);
        assert_eq!(found["errorCorrection"], false);
        assert_eq!(found["modules"][0]["sizeBytes"], 0);
        assert_eq!(
            found["modules"][1],
            json!({ "slot": "DIMM 1", "bank": "P0 CHANNEL A", "sizeBytes": 24_u64 << 30, "maker": "KLEVV", "part": "KD5KGUD80" })
        );
        assert!(!found.to_string().contains("SECRET"));

        put(
            &root,
            "sys/firmware/dmi/tables/DMI",
            [
                array(6),
                slot(0x7fff, 0x1a, 9, [3200, 0], "A"),
                slot(0x7fff, 0x1a, 9, [2666, 0], "B"),
            ]
            .concat(),
        );
        let found = look(&root)["memory"].clone();
        assert_eq!(
            (&found["speed"], &found["errorCorrection"]),
            (&json!(2666), &json!(true))
        );
        assert_eq!(found["installedBytes"], json!(128_u64 << 30));

        put(
            &root,
            "sys/firmware/dmi/tables/DMI",
            [array(3), slot(8192, 0x23, 0x0b, [6400, 6400], "A")].concat(),
        );
        let found = look(&root)["memory"].clone();
        assert_eq!(
            (&found["kind"], &found["form"], &found["slots"]),
            (&json!("LPDDR5"), &json!("Soldered"), &Value::Null)
        );
    }

    #[test]
    fn knows_makers_by_their_number() {
        let of = |text: &str| maker(text.to_owned());
        assert_eq!(of("802C0000802C").as_deref(), Some("Micron"));
        assert_eq!(of("0x04CD").as_deref(), Some("G.Skill"));
        assert_eq!(of("SK Hynix").as_deref(), Some("SK Hynix"));
        assert_eq!(of("ADDEAD").as_deref(), Some("ADDEAD"));
        assert_eq!(of("7F7F7F7F").as_deref(), None);
    }

    #[test]
    fn says_nothing_about_the_memory_of_a_virtual_server_and_survives_a_broken_table() {
        let root = crate::fake::Folder::new("virtual");
        let array = entry(16, 23, &[(2, &[7, 0]), (4, &[1, 3, 6])], "");
        put(
            &root,
            "sys/firmware/dmi/tables/DMI",
            [array, slot(8192, 7, 9, [0, 0], "")].concat(),
        );
        put(&root, "proc/cpuinfo", "flags : fpu svm hypervisor\n");
        let found = look(&root);
        assert_eq!(found["memory"], Value::Null);
        assert_eq!(found["cpu"]["virtualization"], "guest");
        for broken in [
            &[17][..],
            &[17, 200, 0],
            &[17, 0, 0, 0, 0],
            &[16, 4, 0, 0, b'x', 0],
            &[17, 6, 0, 0, 7, 0, 0, 0],
        ] {
            put(&root, "sys/firmware/dmi/tables/DMI", broken);
            assert_eq!(look(&root)["memory"], Value::Null);
        }
        put(
            &root,
            "sys/firmware/devicetree/base/model",
            "Raspberry Pi 5 Model B Rev 1.0\0",
        );
        assert_eq!(look(&root)["memory"]["kind"], "LPDDR4X");
        put(
            &root,
            "sys/firmware/devicetree/base/model",
            "Raspberry Pi Compute Module 4\0",
        );
        assert_eq!(look(&root)["memory"]["kind"], "LPDDR4");
    }

    #[test]
    fn counts_a_shared_cache_once() {
        let root = crate::fake::Folder::new("cache");
        for (cpu, pair) in [(0, "0,2"), (1, "1,3"), (2, "0,2"), (3, "1,3")] {
            let caches = [
                (1, "Data", "48K", pair),
                (1, "Instruction", "32K", pair),
                (3, "Unified", "96M", "0-3"),
            ];
            for (index, (level, kind, size, shared)) in caches.into_iter().enumerate() {
                let place = format!("sys/devices/system/cpu/cpu{cpu}/cache/index{index}");
                put(&root, &format!("{place}/level"), format!("{level}\n"));
                put(&root, &format!("{place}/type"), format!("{kind}\n"));
                put(&root, &format!("{place}/size"), format!("{size}\n"));
                put(&root, &format!("{place}/shared_cpu_list"), format!("{shared}\n"));
            }
        }
        put(&root, "sys/devices/system/cpu/cpu0/acpi_cppc/nominal_freq", "4700\n");
        put(&root, "proc/cpuinfo", "flags\t\t: fpu\n");
        let cpu = look(&root)["cpu"].clone();
        assert_eq!(cpu["l1Bytes"], 160 << 10);
        assert_eq!(cpu["l2Bytes"], Value::Null);
        assert_eq!(cpu["l3Bytes"], 96 << 20);
        assert_eq!((&cpu["baseMhz"], &cpu["virtualization"]), (&json!(4700), &json!("off")));
    }

    #[test]
    fn finds_the_disk_below_volumes_and_names_an_adapter() {
        let root = crate::fake::Folder::new("below");
        let sys = root.join("sys");
        put(&root, "sys/block/sda/sda2/partition", "2");
        fs::create_dir_all(root.join("sys/block/sda/slaves")).unwrap();
        fs::create_dir_all(root.join("sys/block/dm-0/slaves/sda2")).unwrap();
        fs::create_dir_all(root.join("sys/block/dm-1/slaves/dm-0")).unwrap();
        fs::create_dir_all(sys.join("class/block")).unwrap();
        for (name, place) in [("sda", "sda"), ("sda2", "sda/sda2"), ("dm-0", "dm-0"), ("dm-1", "dm-1")] {
            std::os::unix::fs::symlink(sys.join("block").join(place), sys.join("class/block").join(name)).unwrap();
        }
        assert_eq!(disks_of(&sys, "/dev/dm-1"), BTreeSet::from(["sda".to_owned()]));
        assert!(disks_of(&sys, "//user:secret@nas").is_empty());
        for (maker, model, name) in [
            (
                "Intel Corporation",
                "Ethernet Controller I226-V",
                "Intel Ethernet Controller I226-V",
            ),
            (
                "Aquantia Corp.",
                "AQC113CS Ethernet Controller [Antigua 10G] (X)",
                "Aquantia AQC113CS Ethernet Controller",
            ),
            (
                "Realtek Semiconductor Co., Ltd.",
                "RTL8125 2.5GbE Controller",
                "Realtek RTL8125 2.5GbE Controller",
            ),
        ] {
            let udev = format!("E:ID_BUS=pci\nE:ID_VENDOR_FROM_DATABASE={maker}\nE:ID_MODEL_FROM_DATABASE={model}\n");
            assert_eq!(adapter_name(&udev).as_deref(), Some(name));
        }
    }

    #[test]
    #[ignore = "Says what this computer is."]
    fn this_computer() {
        let root = std::env::var_os("ORBIS_PARTS_ROOT").map_or_else(|| PathBuf::from("/"), PathBuf::from);
        println!("{}\n{}\n{:?}", look(&root), load(Path::new("/proc")), addresses());
    }
}
