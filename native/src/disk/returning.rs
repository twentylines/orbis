use std::fs::OpenOptions;
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt};

use super::*;
use crate::partial::Folder;
use crate::systemd::run;

const LAST: &str = "app-data-mounts.json";
const PROBLEM: &str = "app-data-problem.json";
const LIMIT: Duration = Duration::from_secs(3);

pub fn probe(action: &str, what: &str, seconds: u64) -> io::Result<String> {
    let args = if action == "disk-check" {
        vec![action, what]
    } else {
        vec!["app-data-work", action, what]
    };
    let text = crate::command::probe(&args, Duration::from_secs(seconds))?;
    String::from_utf8(text).map_err(|_| io::ErrorKind::InvalidData.into())
}

pub fn check(record: &str) -> io::Result<()> {
    if serde_json::from_str::<Disk>(record)?.shown_here() {
        print!("yes");
    }
    Ok(())
}

pub fn report(state: &Path, disk: &Disk, message: &str) -> io::Result<()> {
    if reason(state, disk).as_deref() != Some(message) {
        files::save(&state.join(PROBLEM), &(disk, message))?;
    }
    Ok(())
}

pub(super) fn reason(state: &Path, disk: &Disk) -> Option<String> {
    let (for_disk, message): (Disk, String) = files::known(&state.join(PROBLEM), 1 << 20).ok()??;
    (for_disk == *disk).then_some(message)
}

fn device(uuid: &str) -> Option<String> {
    if uuid.is_empty() || uuid.contains('/') {
        return None;
    }
    let info = fs::metadata(Path::new("/dev/disk/by-uuid").join(uuid)).ok()?;
    let dev = info.rdev();
    info.file_type()
        .is_block_device()
        .then(|| format!("{}:{}", libc::major(dev), libc::minor(dev)))
}

pub(super) fn encrypted(uuid: &str) -> Option<String> {
    let name = fs::read_to_string(format!("/sys/dev/block/{}/dm/uuid", device(uuid)?)).ok()?;
    let id = name.strip_prefix("CRYPT-LUKS")?.split('-').nth(1)?;
    if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!(
        "{}-{}-{}-{}-{}",
        &id[..8],
        &id[8..12],
        &id[12..16],
        &id[16..20],
        &id[20..]
    ))
}

pub(super) fn on_disk(disk: &Disk, path: &Path) -> bool {
    let Some(dev) = device(&disk.mark.uuid) else {
        return false;
    };
    if !Path::new("/sys/dev/block").join(&dev).exists() {
        return false;
    }
    mounts().is_ok_and(|all| {
        of(&all, path)
            .is_some_and(|mount| mount.device == dev || mount.kind == "btrfs" && number(path) == disk.mark.uuid)
    })
}

fn place(disk: &Disk) -> io::Result<&Path> {
    let inner = disk.inner.strip_prefix("/").map_err(|_| io::ErrorKind::InvalidData)?;
    let path = &disk.mark.path;
    path.ancestors()
        .nth(inner.components().count())
        .filter(|base| base.is_absolute() && !inner.as_os_str().is_empty() && base.join(inner) == *path)
        .ok_or(io::ErrorKind::InvalidData.into())
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Seen {
    boot: String,
    disk: Disk,
    mounts: Vec<Mount>,
}

fn boot() -> io::Result<String> {
    fs::read_to_string("/proc/sys/kernel/random/boot_id")
}

fn remember(state: &Path, disk: &Disk) -> io::Result<()> {
    let base = place(disk)?;
    let mut all = mounts()?;
    all.retain(|m| m.place == disk.home || m.place == base);
    let Some(home) = all.iter().find(|m| m.place == disk.home) else {
        return Ok(());
    };
    let (dev, root) = (home.device.clone(), home.root.clone());
    let inner = disk.inner.strip_prefix("/").map_err(|_| io::ErrorKind::InvalidData)?;
    all.retain(|m| m.device == dev && (m.place == disk.home || m.root.join(inner) == root));
    let seen = Seen {
        boot: boot()?,
        disk: disk.clone(),
        mounts: all,
    };
    let file = state.join(LAST);
    if files::known(&file, 1 << 20).ok().flatten().as_ref() != Some(&seen) {
        files::save(&file, &seen)?;
    }
    Ok(())
}

fn dead(mount: &Mount, known: &[Mount], gone: bool, error: Option<i32>) -> bool {
    known.contains(mount) && (gone || error == Some(libc::EIO))
}

fn detach(mount: &Mount) -> io::Result<()> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
        .open(&mount.place)?;
    let fd = file.as_raw_fd();
    let info = fs::read_to_string(format!("/proc/self/fdinfo/{fd}"))?;
    let id = info
        .lines()
        .find_map(|line| line.strip_prefix("mnt_id:")?.trim().parse::<u64>().ok());
    if id != Some(mount.id)
        || mounts()?
            .iter()
            .any(|other| other != mount && other.place.starts_with(&mount.place))
    {
        return Err(refuse(format!(
            "Another mount uses {}. Check it before reconnecting the disk.",
            mount.place.display()
        )));
    }
    let path = CString::new(format!("/proc/self/fd/{fd}"))?;
    if unsafe { libc::umount2(path.as_ptr(), libc::MNT_DETACH) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn matches_uuid(source: &str, uuid: &str) -> bool {
    source == format!("/dev/disk/by-uuid/{uuid}") || source == format!("UUID={uuid}")
}

fn configured(text: &str, path: &Path, uuid: &str) -> io::Result<String> {
    let value = |key: &str| text.lines().find_map(|line| line.strip_prefix(key)).unwrap_or("");
    let source = value("What=");
    let unit = format!("{}.mount", escape(path));
    if path == Path::new("/")
        || value("LoadState=") != "loaded"
        || value("FragmentPath=").is_empty()
        || Path::new(value("Where=")) != path
    {
        return Err(refuse(format!(
            "No mount is configured for {}. Mount the app data disk there or add it to /etc/fstab.",
            path.display()
        )));
    }
    if !matches_uuid(source, uuid) {
        return Err(refuse(format!(
            "The mount at {} does not specify the app data disk. Check that it uses UUID={uuid}.",
            path.display()
        )));
    }
    for service in [value("Requires="), value("Wants=")]
        .into_iter()
        .flat_map(str::split_whitespace)
    {
        if ["systemd-fsck", "systemd-makefs", "systemd-growfs", "systemd-cryptsetup"]
            .iter()
            .any(|name| service.starts_with(name))
        {
            return Err(refuse(format!(
                "The mount would start {service}. Check the disk and mount it manually at {}.",
                path.display()
            )));
        }
    }
    Ok(unit)
}

fn fstab(table: &str, path: &Path, uuid: &str) -> io::Result<bool> {
    let mut found = false;
    for line in table.lines().map(str::trim).filter(|line| !line.starts_with('#')) {
        let mut fields = line.split_whitespace();
        let (Some(source), Some(target)) = (fields.next(), fields.next()) else {
            continue;
        };
        let bytes = files::unescape(target, b'\\', 3, 8);
        if Path::new(std::ffi::OsStr::from_bytes(&bytes)) != path {
            continue;
        }
        if found || !matches_uuid(source, uuid) {
            return Err(refuse(format!(
                "Check /etc/fstab. {} needs one entry for UUID={uuid}.",
                path.display()
            )));
        }
        found = true;
    }
    Ok(found)
}

fn mount_disk(path: &Path, uuid: &str) -> io::Result<()> {
    let target = path.to_str().ok_or(io::ErrorKind::InvalidData)?;
    let table = match fs::read_to_string("/etc/fstab") {
        Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
        table => table?,
    };
    if path == Path::new("/") || mounts()?.iter().any(|m| m.place == path) {
        return Err(refuse(format!(
            "Check the mount at {} before reconnecting the disk.",
            path.display()
        )));
    }
    let result = if fstab(&table, path, uuid)? {
        run("mount", &["--target", target], LIMIT)
    } else {
        let name = format!("{}.mount", escape(path));
        let fields = "--property=LoadState,FragmentPath,What,Where,Requires,Wants";
        let shown = crate::command::output("systemctl", &["show", fields, "--", &name], 1 << 20, LIMIT)?;
        let text = if shown.status == Some(4) {
            Vec::new()
        } else {
            shown.good("systemctl")?
        };
        let unit = configured(&String::from_utf8_lossy(&text), path, uuid)?;
        run("systemctl", &["start", "--", &unit], LIMIT)
    };
    result.map_err(|e| {
        refuse(format!(
            "Could not mount {target}. {e}. Check the disk and its mount settings."
        ))
    })?;
    Ok(())
}

fn bind(disk: &Disk) -> io::Result<()> {
    let source = Folder::open(&disk.mark.path).map_err(|e| {
        refuse(format!(
            "Cannot open {}. {e}. Check the app data folder on the disk.",
            disk.mark.path.display()
        ))
    })?;
    let home = Folder::open(&disk.home)?;
    if !on_disk(disk, &disk.mark.path) || !disk.mark.is_here() || !source.is_at(&disk.mark.path) {
        return Err(refuse(format!(
            "{} does not match the saved app data folder. Check the disk and its contents.",
            disk.mark.path.display()
        )));
    }
    if !is_closed(&disk.home) || !home.is_at(&disk.home) || is_mounted(&disk.home)? {
        return Err(refuse(format!(
            "{} is in use. Check what is there before reconnecting the disk.",
            disk.home.display()
        )));
    }
    let from = CString::new(source.path.as_os_str().as_bytes())?;
    let to = CString::new(home.path.as_os_str().as_bytes())?;
    if unsafe {
        libc::mount(
            from.as_ptr(),
            to.as_ptr(),
            std::ptr::null(),
            libc::MS_BIND,
            std::ptr::null(),
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn recover(state: &Path, disk: &Disk) -> io::Result<()> {
    let base = place(disk)?;
    let uuid = &disk.mark.uuid;
    if let Some(reason) = missing_reason(disk) {
        return Err(refuse(reason));
    }
    let source = format!("/dev/disk/by-uuid/{uuid}");
    let actual = run("blkid", &["-p", "-s", "UUID", "-o", "value", "--", &source], LIMIT).map_err(|e| {
        refuse(format!(
            "Could not read the disk for {}. {e}. Check the connection.",
            base.display()
        ))
    })?;
    if actual.trim() != uuid {
        return Err(refuse(format!(
            "The wrong disk is connected. Connect the disk with UUID={uuid}."
        )));
    }
    let seen: Option<Seen> = files::known(&state.join(LAST), 1 << 20)?;
    let boot = boot()?;
    let seen = seen.filter(|s| s.disk == *disk && s.boot == boot);
    let known = seen.as_ref().map_or(&[][..], |s| s.mounts.as_slice());
    for path in [&*disk.home, base] {
        let all = mounts()?;
        let Some(mount) = all.iter().find(|m| m.place == path) else {
            continue;
        };
        let gone = !mount.device.starts_with("0:") && !Path::new("/sys/dev/block").join(&mount.device).try_exists()?;
        let folder = if path == base { &disk.mark.path } else { path };
        let error = if gone || !known.contains(mount) {
            None
        } else {
            files::read_trusted(&folder.join(MARKER), 256)
                .err()
                .and_then(|e| e.raw_os_error())
        };
        if path != Path::new("/") && dead(mount, known, gone, error) {
            detach(mount)?;
        } else if path == disk.home || !on_disk(disk, path) {
            return Err(refuse(format!(
                "Orbis cannot verify the mount at {}. Check it and mount the app data disk at {}.",
                path.display(),
                base.display()
            )));
        }
    }
    if !is_mounted(base)? {
        mount_disk(base, uuid)?;
    }
    bind(disk)
}

pub(crate) fn observe(state: &Path, disk: &Disk) -> io::Result<()> {
    change::remove(&state.join(PROBLEM))?;
    if !disk.mark.uuid.is_empty() {
        remember(state, disk)?;
    }
    Ok(())
}

pub(crate) fn missing_reason(disk: &Disk) -> Option<String> {
    unavailable(
        disk,
        device(&disk.mark.uuid).is_some(),
        disk.encrypted.as_deref().and_then(device).is_some(),
    )
}

fn unavailable(disk: &Disk, present: bool, encrypted: bool) -> Option<String> {
    let path = disk.mark.path.display();
    if disk.mark.uuid.is_empty() {
        return Some(format!(
            "No filesystem UUID was saved for {path}. Mount the original disk manually and start orbis-app-data.service."
        ));
    }
    if present {
        return None;
    }
    if encrypted {
        return Some(format!(
            "The encrypted disk for {path} is connected but its filesystem is unavailable. Unlock it on the server."
        ));
    }
    Some(format!(
        "The disk for {path} is unavailable. Connect it and unlock it if it is encrypted."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn disk() -> Disk {
        Disk {
            home: "/opt/orbis/server/app-data".into(),
            inner: "/nested/app-data".into(),
            mark: Mark {
                path: "/mnt/two/nested/app-data".into(),
                uuid: "1234".into(),
                marker: "right".into(),
                number: 45,
            },
            encrypted: None,
        }
    }

    #[test]
    fn only_the_recorded_filesystem_can_return() {
        let mut disk = disk();
        assert!(unavailable(&disk, true, false).is_none());
        assert!(unavailable(&disk, false, false).unwrap().contains("Connect"));
        assert!(unavailable(&disk, false, true).unwrap().contains("Unlock"));
        disk.mark.uuid.clear();
        assert!(unavailable(&disk, true, false).unwrap().contains("No filesystem UUID"));
    }

    #[test]
    fn only_the_configured_mount_for_this_uuid_is_started() {
        let disk = disk();
        let base = place(&disk).unwrap();
        assert_eq!(base, Path::new("/mnt/two"));
        let table = "# UUID=abc /mnt/two\nUUID=1234 /mnt/two ext4 defaults 0 2";
        assert!(fstab(table, base, "1234").unwrap());
        assert!(fstab(table, base, "another").is_err());
        assert!(fstab(&format!("{table}\n{table}"), base, "1234").is_err());
        assert!(!fstab("", base, "1234").unwrap());
        assert!(fstab(r"UUID=1234 /mnt/a\040b ext4 defaults", Path::new("/mnt/a b"), "1234").unwrap());
        assert!(
            configured("LoadState=not-found", base, "1234")
                .unwrap_err()
                .to_string()
                .contains("No mount")
        );
        let unit = "LoadState=loaded\nFragmentPath=/etc/systemd/system/mnt-two.mount\nWhere=/mnt/two\nWhat=/dev/disk/by-uuid/1234";
        assert_eq!(configured(unit, base, "1234").unwrap(), "mnt-two.mount");
        assert!(configured(unit, base, "4567").is_err());
        assert!(configured(unit, Path::new("/mnt/other"), "1234").is_err());
        assert!(configured(&format!("{unit}\nRequires=systemd-fsck@disk.service"), base, "1234").is_err());
    }

    #[test]
    fn only_a_known_dead_mount_can_be_detached() {
        let known = parse(
            "29 1 8:17 / /mnt/two rw - ext4 /dev/sdb1 rw\n30 1 8:17 /nested/app-data /opt/orbis/server/app-data rw - ext4 /dev/sdb1 rw",
        );
        assert_eq!(known.len(), 2);
        for mount in &known {
            assert!(!dead(mount, &known, false, None));
            assert!(!dead(mount, &known, false, Some(libc::ENOENT)));
            assert!(!dead(mount, &known, false, Some(libc::ETIMEDOUT)));
            assert!(dead(mount, &known, true, None));
            assert!(dead(mount, &known, false, Some(libc::EIO)));
            let mut replacement = mount.clone();
            replacement.id += 8;
            assert!(!dead(&replacement, &known, true, Some(libc::EIO)));
            assert!(!dead(mount, &[], true, Some(libc::EIO)));
        }
    }
}
