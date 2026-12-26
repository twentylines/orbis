use super::sample;
use crate::files::items;
use serde_json::{Value, json};
use std::collections::BTreeSet;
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

fn field(path: &Path, name: &str) -> Option<String> {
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

fn processor(root: &Path) -> Option<String> {
    let tree = root.join("sys/firmware/devicetree/base/cpus");
    let mut cores = BTreeSet::new();
    for cpu in items(tree).take(256) {
        if cpu.file_name().as_encoded_bytes().starts_with(b"cpu@")
            && let Some(name) = field(&cpu.path(), "compatible")
        {
            cores.insert(name.replace(',', " "));
        }
    }
    if !cores.is_empty() {
        return Some(cores.into_iter().take(4).collect::<Vec<_>>().join(", "));
    }
    if cfg!(any(target_arch = "arm", target_arch = "aarch64")) {
        return None;
    }
    use std::io::Read;
    let mut text = String::new();
    std::fs::File::open(root.join("proc/cpuinfo"))
        .ok()?
        .take(4096)
        .read_to_string(&mut text)
        .ok()?;
    text.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        (key.trim() == "model name").then(|| label(value)).flatten()
    })
}

fn graphics(root: &Path) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    let mut cards = BTreeSet::new();
    for entry in items(root.join("sys/bus/pci/devices")).take(1024) {
        let device = entry.path();
        if field(&device, "class").is_some_and(|s| s.starts_with("0x03"))
            && let (Some(vendor), Some(chip)) = (field(&device, "vendor"), field(&device, "device"))
        {
            cards.insert((
                vendor.trim_start_matches("0x").to_owned(),
                chip.trim_start_matches("0x").to_owned(),
            ));
        }
    }
    for entry in items(root.join("sys/class/drm")).take(128) {
        if entry
            .file_name()
            .to_str()
            .and_then(|s| s.strip_prefix("card"))
            .and_then(sample::digits)
            .is_some()
            && let Some(name) = field(&entry.path(), "device/of_node/compatible")
        {
            names.insert(name.replace(',', " "));
        }
    }
    if !cards.is_empty()
        && let Some(ids) = [
            "usr/share/hwdata/pci.ids",
            "usr/share/misc/pci.ids",
            "usr/share/pci.ids",
        ]
        .iter()
        .find_map(|p| sample::read(&root.join(p), 8 << 20).ok())
    {
        let mut vendor = "";
        for line in ids.lines() {
            if line.starts_with('#') || line.starts_with("\t\t") {
                continue;
            }
            if let Some(device) = line.strip_prefix('\t') {
                if let Some((id, name)) = device.split_once("  ")
                    && cards.iter().any(|(v, d)| v == vendor && d == id)
                    && let Some(name) = label(name)
                {
                    names.insert(name);
                }
            } else if let Some((id, _)) = line.split_once("  ") {
                vendor = id;
            }
        }
    }
    names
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
        for db in ["usr/share/misc/pci.ids", "usr/share/hwdata/pci.ids"] {
            write(db, "1234  Other\n\t1234  Wrong\n8086  Intel\n\t1234  UHD Graphics\n");
            let result = collect(&root);
            assert_eq!(result["model"], "Dell OptiPlex");
            if !cfg!(any(target_arch = "arm", target_arch = "aarch64")) {
                assert_eq!(result["processor"], "Intel Core");
            }
            assert_eq!(result["graphics"], json!(["UHD Graphics"]));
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
        write("sys/class/drm/card0/device/of_node/compatible", "brcm,bcm2712-v3d\0");
        let result = collect(&root);
        assert_eq!(result["processor"], "arm cortex-a76");
        assert_eq!(result["model"], "Raspberry Pi 5");
        assert_eq!(result["graphics"], json!(["brcm bcm2712-v3d"]));
    }
}
