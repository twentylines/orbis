use super::sample;
use crate::files::items;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::io::Read;
use std::path::Path;

fn label(text: &str) -> Option<String> {
    let value = sample::line(text.split('\0').next()?, 120);
    match value.to_ascii_lowercase().as_str() {
        ""
        | "none"
        | "unknown"
        | "default string"
        | "system product name"
        | "system manufacturer"
        | "to be filled by o.e.m." => None,
        _ => Some(value),
    }
}

pub(super) fn field(path: &Path, name: &str) -> Option<String> {
    label(&sample::read(&path.join(name), 512).ok()?)
}

fn model(sys: &Path) -> Option<String> {
    if let Some(name) = field(sys, "firmware/devicetree/base/model") {
        return Some(name);
    }
    let dmi = sys.join("class/dmi/id");
    let product = field(&dmi, "product_name")?;
    match field(&dmi, "sys_vendor") {
        Some(vendor) if !product.to_lowercase().starts_with(&vendor.to_lowercase()) => {
            Some(format!("{vendor} {product}"))
        }
        _ => Some(product),
    }
}

/// "brcm,bcm2712" as people know it.
pub(super) fn part(name: &str) -> String {
    let (maker, chip) = name.split_once(',').unwrap_or(("", name));
    let maker = match maker {
        "arm" if chip.starts_with("cortex") || chip.starts_with("neoverse") => "",
        "allwinner" => "Allwinner",
        "amlogic" => "Amlogic",
        "arm" => "Arm",
        "brcm" => "Broadcom",
        "fsl" | "nxp" => "NXP",
        "mediatek" => "MediaTek",
        "nvidia" => "NVIDIA",
        "qcom" => "Qualcomm",
        "rockchip" => "Rockchip",
        "samsung" => "Samsung",
        "starfive" => "StarFive",
        "ti" => "TI",
        other => other,
    };
    let chip = match chip {
        _ if chip.starts_with("bcm2712-v") => "VideoCore VII".into(),
        _ if chip.starts_with("bcm2711-v") => "VideoCore VI".into(),
        _ if chip.starts_with("bcm283") && chip.contains("-vc") => "VideoCore IV".into(),
        _ if chip.contains(|letter: char| letter.is_ascii_digit()) && !chip.contains('-') => chip.to_uppercase(),
        _ => chip
            .split('-')
            .map(|word| {
                let short = word.starts_with(|letter: char| letter.is_ascii_digit()) || word.len() < 4;
                let end = if short { word.len() } else { 1 };
                word[..end].to_uppercase() + &word[end..]
            })
            .collect::<Vec<_>>()
            .join("-"),
    };
    format!("{maker} {chip}").trim().to_owned()
}

/// Some servers with Arm have no list of their parts. The processor then only says its number.
fn arm(text: &str) -> Option<String> {
    let of = |wanted: &str| {
        text.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            (key.trim() == wanted).then(|| value.trim().to_owned())
        })
    };
    let maker = of("CPU implementer")?;
    let number = of("CPU part")?;
    let name = match (maker.as_str(), number.as_str()) {
        ("0x41", "0xd03") => "Cortex-A53",
        ("0x41", "0xd04") => "Cortex-A35",
        ("0x41", "0xd05") => "Cortex-A55",
        ("0x41", "0xd07") => "Cortex-A57",
        ("0x41", "0xd08") => "Cortex-A72",
        ("0x41", "0xd0b") => "Cortex-A76",
        ("0x41", "0xd0c") => "Arm Neoverse-N1",
        ("0x41", "0xd40") => "Arm Neoverse-V1",
        ("0x41", "0xd49") => "Arm Neoverse-N2",
        ("0x41", "0xd4f") => "Arm Neoverse-V2",
        ("0x41", "0xd8e") => "Arm Neoverse-N3",
        ("0x41", "0xd84") => "Arm Neoverse-V3",
        ("0xc0", _) => "Ampere",
        ("0x61", _) => "Apple",
        _ => return Some(format!("Arm processor {maker}:{number}")),
    };
    Some(name.to_owned())
}

/// The name the maker of the computer wrote down for its first processor.
fn written(root: &Path) -> Option<String> {
    let table = std::fs::File::open(root.join("sys/firmware/dmi/tables/DMI")).ok()?;
    let mut bytes = Vec::new();
    table.take(1 << 20).read_to_end(&mut bytes).ok()?;
    let mut rest = bytes.as_slice();
    while let [kind, size, ..] = *rest {
        let size = usize::from(size);
        let texts = rest.get(size.max(4)..)?;
        let end = texts.windows(2).position(|two| two == [0, 0])?;
        if kind == 4 {
            let wanted = usize::from(*rest.get(16).filter(|_| size > 16)?).checked_sub(1)?;
            let name = label(&String::from_utf8_lossy(
                texts[..end].split(|byte| *byte == 0).nth(wanted)?,
            ))?;
            return (!name.eq_ignore_ascii_case("NotSpecified") && !name.eq_ignore_ascii_case("Not Specified"))
                .then_some(name);
        }
        rest = &texts[end + 2..];
    }
    None
}

/// How many processors, cores and threads there are.
fn counts(root: &Path) -> (usize, usize, usize) {
    let (mut packages, mut cores, mut threads) = (BTreeSet::new(), BTreeSet::new(), 0);
    for cpu in items(root.join("sys/devices/system/cpu")).take(4096) {
        let name = cpu.file_name();
        if name
            .to_str()
            .and_then(|name| name.strip_prefix("cpu"))
            .and_then(sample::digits)
            .is_none()
        {
            continue;
        }
        let place = cpu.path().join("topology");
        let (Some(package), Some(core)) = (field(&place, "physical_package_id"), field(&place, "core_id")) else {
            continue;
        };
        let cluster = field(&place, "cluster_id");
        cores.insert((package.clone(), cluster, core));
        packages.insert(package);
        threads += 1;
    }
    (packages.len(), cores.len(), threads)
}

fn processor(root: &Path) -> Option<String> {
    let tree = root.join("sys/firmware/devicetree/base");
    let mut kinds = BTreeSet::new();
    for cpu in items(tree.join("cpus")).take(256) {
        if cpu.file_name().as_encoded_bytes().starts_with(b"cpu@")
            && let Some(name) = field(&cpu.path(), "compatible")
        {
            kinds.insert(part(&name));
        }
    }
    let name = if kinds.is_empty() {
        let mut text = String::new();
        let info = std::fs::File::open(root.join("proc/cpuinfo")).ok()?;
        info.take(4096).read_to_string(&mut text).ok()?;
        let model = text.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            (key.trim() == "model name").then(|| label(value)).flatten()
        });
        model.or_else(|| written(root)).or_else(|| arm(&text))?
    } else {
        let kinds = kinds.into_iter().take(4).collect::<Vec<_>>().join(" and ");
        let chip = sample::read(&tree.join("compatible"), 512)
            .ok()
            .and_then(|all| label(all.trim_end_matches('\0').rsplit('\0').next()?));
        match chip {
            Some(chip) => format!("{} ({kinds})", part(&chip)),
            None => kinds,
        }
    };
    let name = name.replace("(R)", "").replace("(TM)", "").replace("(tm)", "");
    let words: Vec<_> = name
        .split_whitespace()
        .filter(|word| !word.ends_with("-Core"))
        .collect();
    let name = words.join(" ");
    let name = name.strip_suffix(" Processor").unwrap_or(&name);
    let (packages, cores, threads) = counts(root);
    let many = |count: usize, one: &str| format!("{count} {one}{}", if count == 1 { "" } else { "s" });
    let mut name = if packages > 1 {
        format!("{packages} × {name}")
    } else {
        name.to_owned()
    };
    if cores > 0 {
        name += &format!(", {}", many(cores, "core"));
    }
    if threads > cores {
        name += &format!(", {}", many(threads, "thread"));
    }
    Some(name)
}

struct Card {
    /// Where it stands on the PCI bus.
    place: String,
    /// The numbers of its maker, its chip and the version of that chip.
    id: [String; 3],
    /// What its own driver calls it.
    name: Option<String>,
}

/// "TU104 [GeForce RTX 2070 SUPER]" without the name of the chip.
pub(super) fn known(vendor: &str, name: &str) -> String {
    let maker = match vendor {
        "10de" => "NVIDIA",
        "1002" => "AMD",
        "8086" => "Intel",
        "102b" => "Matrox",
        "15ad" => "VMware",
        _ => "",
    };
    let name = match name.rfind('[') {
        Some(at) if name.ends_with(']') && matches!(vendor, "10de" | "1002" | "8086") => &name[at + 1..name.len() - 1],
        _ => name,
    };
    if name.to_lowercase().starts_with(&maker.to_lowercase()) {
        name.to_owned()
    } else {
        format!("{maker} {name}")
    }
}

/// The list inside Orbis has one line for each card: maker, chip, perhaps its version, and the name.
fn listed([vendor, chip, version]: &[String; 3], list: &str) -> Option<String> {
    let find = |id: String| list.lines().find_map(|line| line.strip_prefix(&id)?.strip_prefix(' '));
    let name = find(format!("{vendor}{chip}{version}")).or_else(|| find(format!("{vendor}{chip}")))?;
    Some(known(vendor, name))
}

/// The list of the system may know a card that is newer than Orbis.
fn system([vendor, chip, _]: &[String; 3], list: &str) -> Option<String> {
    let mut lines = list.lines().skip_while(|line| {
        line.strip_prefix(vendor.as_str())
            .is_none_or(|rest| !rest.starts_with("  "))
    });
    lines.next()?;
    let name = lines
        .take_while(|line| line.starts_with('\t') || line.starts_with('#'))
        .find_map(|line| line.strip_prefix('\t')?.strip_prefix(chip.as_str())?.strip_prefix("  "))?;
    Some(known(vendor, &label(name)?))
}

fn cards(root: &Path) -> Vec<Card> {
    let mut places: Vec<_> = items(root.join("sys/bus/pci/devices"))
        .take(4096)
        .map(|entry| entry.path())
        .collect();
    places.sort_unstable();
    let number = |place: &Path, name: &str| Some(field(place, name)?.trim_start_matches("0x").to_lowercase());
    places
        .iter()
        .filter(|place| field(place, "class").is_some_and(|class| class.starts_with("0x03")))
        .filter_map(|place| {
            let driver = root.join("proc/driver/nvidia/gpus").join(place.file_name()?);
            let name = sample::read(&driver.join("information"), 4096).ok().and_then(|text| {
                text.lines()
                    .find_map(|line| label(line.strip_prefix("Model:")?))
                    .filter(|name| !name.contains("Unknown"))
            });
            Some(Card {
                place: place.file_name()?.to_str()?.to_owned(),
                id: [
                    number(place, "vendor")?,
                    number(place, "device")?,
                    number(place, "revision").unwrap_or_default(),
                ],
                name,
            })
        })
        .collect()
}

/// Every graphics card on the PCI bus with its place and its name.
pub(super) fn named_cards(root: &Path) -> Vec<(String, String)> {
    let cards = cards(root);
    if cards.is_empty() {
        return Vec::new();
    }
    let mut own = String::new();
    let packed: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/cards.gz"));
    let _ = flate2::read::GzDecoder::new(packed).read_to_string(&mut own);
    let other = || {
        [
            "usr/share/hwdata/pci.ids",
            "usr/share/misc/pci.ids",
            "usr/share/pci.ids",
        ]
        .iter()
        .find_map(|path| sample::read(&root.join(path), 8 << 20).ok())
        .unwrap_or_default()
    };
    let name = |Card { place, id, name }| {
        let name = name
            .or_else(|| listed(&id, &own))
            .or_else(|| system(&id, &other()))
            .unwrap_or_else(|| known(&id[0], &format!("graphics ({}:{})", id[0], id[1])));
        (place, name.trim().to_owned())
    };
    cards.into_iter().map(name).collect()
}

fn graphics(root: &Path) -> Vec<String> {
    let mut names: Vec<_> = named_cards(root).into_iter().map(|(_, name)| name).collect();
    let mut parts = BTreeSet::new();
    for entry in items(root.join("sys/class/drm")).take(128) {
        if entry
            .file_name()
            .to_str()
            .and_then(|s| s.strip_prefix("card"))
            .and_then(sample::digits)
            .is_some()
            && let Some(name) = field(&entry.path(), "device/of_node/compatible")
        {
            parts.insert(part(&name));
        }
    }
    names.extend(parts);
    let mut result = Vec::new();
    for name in &names {
        let count = names.iter().filter(|one| *one == name).count();
        let shown = if count > 1 {
            format!("{count} × {name}")
        } else {
            name.clone()
        };
        if !result.contains(&shown) {
            result.push(shown);
        }
    }
    result
}

fn drive(path: &Path) -> Option<Value> {
    let id = path.file_name()?.to_str()?;
    if !path.join("device").exists()
        || path.join("partition").exists()
        || id.starts_with("sr")
        || id.ends_with("boot0")
        || id.ends_with("boot1")
        || id.ends_with("rpmb")
    {
        return None;
    }
    let sectors = sample::digits(&sample::small(&path.join("size"))?)?;
    let size = sample::safe(sectors.checked_mul(512)?)?;
    if size == 0 {
        return None;
    }
    let mut row = json!({"sizeBytes":size});
    let name = field(path, "device/model").or_else(|| field(path, "device/name"));
    if let Some(value) = &name {
        row["name"] = json!(value);
    }
    let kind = if id.starts_with("mmcblk") {
        field(path, "device/type")
    } else if id.starts_with("vd") || id.starts_with("xvd") {
        Some("Virtual disk".into())
    } else if id.starts_with("nvme") {
        Some("NVMe".into())
    } else {
        match field(path, "queue/rotational").as_deref() {
            Some("1") => Some("Hard disk".into()),
            Some("0") => Some("SSD".into()),
            _ => None,
        }
    };
    if let Some(value) = kind {
        row["kind"] = json!(value);
    }
    Some(row)
}

fn collect(root: &Path) -> Value {
    let sys = root.join("sys");
    let mut value = json!({});
    if let Some(name) = model(&sys) {
        value["model"] = json!(name);
    }
    if let Some(name) = processor(root) {
        value["processor"] = json!(name);
    }
    let cards: Vec<_> = graphics(root).into_iter().take(8).collect();
    if !cards.is_empty() {
        value["graphics"] = json!(cards);
    }
    let mut disks: Vec<_> = items(sys.join("block")).take(1024).map(|entry| entry.path()).collect();
    disks.sort_unstable();
    let drives: Vec<_> = disks.iter().filter_map(|path| drive(path)).take(32).collect();
    if !drives.is_empty() {
        value["drives"] = json!(drives);
    }
    value
}

pub(super) fn read() -> Value {
    collect(Path::new("/"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn put(root: &Path, path: &str, value: &str) {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, value).unwrap();
    }

    #[test]
    fn reports_only_hardware_labels_and_whole_disks() {
        let root = crate::fake::Folder::new("hardware");
        let write = |path, value| put(&root, path, value);
        write("sys/class/dmi/id/product_serial", "private");
        write("sys/class/dmi/id/product_uuid", "private");
        write("sys/class/dmi/id/product_name", "System Product Name");
        write("sys/block/loop0/size", "123");
        assert_eq!(collect(&root), json!({}));
        write("sys/class/dmi/id/product_name", "OptiPlex");
        write("sys/class/dmi/id/sys_vendor", "Dell");
        write("proc/cpuinfo", "processor : 0\nmodel name : Intel   Core\n");
        write("sys/block/sda/device/model", "Example");
        write("sys/block/sda/device/serial", "private");
        write("sys/block/sda/size", "1000");
        write("sys/block/sda/queue/rotational", "1");
        write("sys/block/sda1/device/model", "Partition");
        write("sys/block/sda1/size", "100");
        write("sys/block/sda1/partition", "1");
        write("sys/bus/pci/devices/card/class", "0x030000");
        write("sys/bus/pci/devices/card/vendor", "0x8086");
        write("sys/bus/pci/devices/card/device", "0x1234");
        write("sys/devices/system/cpu/cpu0/topology/physical_package_id", "0");
        write("sys/devices/system/cpu/cpu0/topology/core_id", "0");
        write("sys/devices/system/cpu/cpu1/topology/physical_package_id", "0");
        write("sys/devices/system/cpu/cpu1/topology/core_id", "0");
        for db in ["usr/share/misc/pci.ids", "usr/share/hwdata/pci.ids"] {
            write(db, "1234  Other\n\t1234  Wrong\n8086  Intel\n\t1234  UHD Graphics\n");
            let result = collect(&root);
            assert_eq!(result["model"], "Dell OptiPlex");
            if !cfg!(any(target_arch = "arm", target_arch = "aarch64")) {
                assert_eq!(result["processor"], "Intel Core, 1 core, 2 threads");
            }
            assert_eq!(result["graphics"], json!(["Intel UHD Graphics"]));
            assert_eq!(
                result["drives"],
                json!([{"name":"Example","sizeBytes":512000,"kind":"Hard disk"}])
            );
            assert!(!result.to_string().contains("private"));
            fs::remove_file(root.join(db)).unwrap();
        }
    }

    #[test]
    fn reads_device_tree_and_omits_missing_fields_in_a_vm() {
        let root = crate::fake::Folder::new("tree");
        let write = |path, value| put(&root, path, value);
        write("sys/block/vda/size", "2048");
        fs::create_dir_all(root.join("sys/block/vda/device")).unwrap();
        assert_eq!(
            collect(&root),
            json!({"drives":[{"kind":"Virtual disk","sizeBytes":1048576}]})
        );
        write("sys/firmware/devicetree/base/model", "Raspberry Pi 5\0");
        write(
            "sys/firmware/devicetree/base/cpus/cpu@0/compatible",
            "arm,cortex-a76\0arm,armv8\0",
        );
        write(
            "sys/firmware/devicetree/base/compatible",
            "raspberrypi,5-model-b\0brcm,bcm2712\0",
        );
        write("sys/class/drm/card0/device/of_node/compatible", "brcm,bcm2712-v3d\0");
        write("sys/class/drm/card1/device/of_node/compatible", "brcm,bcm2712-vc6\0");
        let result = collect(&root);
        assert_eq!(result["processor"], "Broadcom BCM2712 (Cortex-A76)");
        assert_eq!(result["model"], "Raspberry Pi 5");
        assert_eq!(result["graphics"], json!(["Broadcom VideoCore VII"]));
    }

    #[test]
    fn names_graphics_cards_without_a_list_of_the_system() {
        let root = crate::fake::Folder::new("cards");
        let card = |place: &str, class: &str, vendor: &str, device: &str, revision: &str| {
            for (name, value) in [
                ("class", class),
                ("vendor", vendor),
                ("device", device),
                ("revision", revision),
            ] {
                put(&root, &format!("sys/bus/pci/devices/{place}/{name}"), value);
            }
        };
        card("0000:01:00.0", "0x030000", "0x10de", "0x2c02", "0xa1");
        card("0000:02:00.0", "0x030200", "0x10de", "0x1e84", "0xa1");
        card("0000:03:00.0", "0x030000", "0x1002", "0x744c", "0xc8");
        card("0000:04:00.0", "0x030000", "0x1002", "0x744c", "0xc8");
        card("0000:05:00.0", "0x030000", "0x8086", "0x4680", "0x0c");
        card("0000:06:00.0", "0x030000", "0x10de", "0xfffe", "0x00");
        card("0000:07:00.0", "0x020000", "0x8086", "0x4680", "0x00");
        card("0000:08:00.0", "0x030000", "0x1234", "0x1111", "0x02");
        put(
            &root,
            "proc/driver/nvidia/gpus/0000:02:00.0/information",
            "Model: \t\t NVIDIA GeForce RTX 2070 SUPER\nIRQ: 1\n",
        );
        assert_eq!(
            graphics(&root),
            [
                "NVIDIA GeForce RTX 5080",
                "NVIDIA GeForce RTX 2070 SUPER",
                "2 × AMD Radeon RX 7900 XTX",
                "Intel UHD Graphics 770",
                "NVIDIA graphics (10de:fffe)",
                "QEMU graphics",
            ]
        );
    }

    #[test]
    fn names_a_server_processor_with_arm() {
        let root = crate::fake::Folder::new("arm");
        put(
            &root,
            "proc/cpuinfo",
            "processor : 0\nCPU implementer : 0x41\nCPU part : 0xd0c\n",
        );
        assert_eq!(processor(&root).as_deref(), Some("Arm Neoverse-N1"));
        let mut table = vec![1, 4, 0, 0, b'x', 0, 0, 4, 26, 0, 0];
        table.resize(7 + 26, 0);
        table[7 + 16] = 2;
        table.extend(b"Ampere(R)\0Ampere(R) Altra(R) Processor Q80-30\0\0");
        std::fs::create_dir_all(root.join("sys/firmware/dmi/tables")).unwrap();
        std::fs::write(root.join("sys/firmware/dmi/tables/DMI"), table).unwrap();
        assert_eq!(processor(&root).as_deref(), Some("Ampere Altra Processor Q80-30"));
    }

    #[test]
    #[ignore = "Says what this computer is."]
    fn this_computer() {
        println!("{}", read());
    }
}
