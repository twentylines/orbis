use std::collections::BTreeSet;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStringExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::http::invalid;

/// Tests cut a run short here, or let it fail.
#[cfg(test)]
pub use crate::fake::point;
#[cfg(not(test))]
pub fn point() -> io::Result<()> {
    Ok(())
}

/// The clock of everything Orbis writes down.
pub fn clock() -> Duration {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default()
}

/// Reads a small file owned by root or this user that nobody else can change.
pub fn read_trusted(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let info = file.metadata()?;
    let owner = unsafe { libc::geteuid() };
    if !info.is_file() || (info.uid() != 0 && info.uid() != owner) || info.mode() & 0o022 != 0 {
        return Err(invalid("The file is not protected"));
    }
    let mut data = Vec::new();
    file.take(limit + 1).read_to_end(&mut data)?;
    if data.len() as u64 > limit {
        return Err(invalid("The file is too large"));
    }
    Ok(data)
}

/// The same for what Orbis wrote down as JSON. Nothing if it is missing, damaged or not protected.
pub fn load<T: DeserializeOwned>(path: &Path, limit: u64) -> Option<T> {
    serde_json::from_slice(&read_trusted(path, limit).ok()?).ok()
}

/// For what must not be overwritten or deleted by mistake: only a file that does not exist counts as absent.
pub fn known<T: DeserializeOwned>(path: &Path, limit: u64) -> io::Result<Option<T>> {
    let told = |error: io::Error| io::Error::new(error.kind(), format!("{} cannot be read: {error}", path.display()));
    match read_trusted(path, limit) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        text => serde_json::from_slice(&text.map_err(told)?)
            .map(Some)
            .map_err(|error| told(error.into())),
    }
}

pub fn save(path: &Path, value: &impl Serialize) -> io::Result<()> {
    replace(path, &serde_json::to_vec(value)?, 0o600)
}

/// A thread that failed while it held the lock does not make the rest unusable.
pub fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

/// Replaces a file so a power cut leaves either the old or the new content.
pub fn replace(path: &Path, data: &[u8], mode: u32) -> io::Result<()> {
    swap(path, data, mode)?;
    certain(path)
}

/// What this process is writing. In a container every run can have the same process number, so that alone says nothing.
static WRITING: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

struct Writing(PathBuf);

impl Drop for Writing {
    fn drop(&mut self) {
        locked(&WRITING).remove(&self.0);
    }
}

/// The same without knowing which of them it would be. After a failure it is still the old one.
pub fn swap(path: &Path, data: &[u8], mode: u32) -> io::Result<()> {
    let parent = path.parent().ok_or_else(|| invalid("The path has no directory"))?;
    let name = path
        .file_name()
        .ok_or_else(|| invalid("The path has no name"))?
        .to_string_lossy();
    static WRITES: AtomicU32 = AtomicU32::new(0);
    let number = WRITES.fetch_add(1, Ordering::Relaxed);
    let temporary = parent.join(format!(".{name}.{}-{number}.tmp", std::process::id()));
    locked(&WRITING).insert(temporary.clone());
    let _writing = Writing(temporary.clone());
    clear_leftovers(path);
    let result = (|| {
        point()?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&temporary)?;
        file.write_all(data)?;
        file.sync_all()?;
        rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

/// Files of writers that were killed halfway. One whose process still runs is in use.
pub fn clear_leftovers(path: &Path) {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return;
    };
    let prefix = format!(".{}.", name.to_string_lossy());
    for entry in items(parent) {
        let name = entry.file_name();
        let writer = name.to_str().and_then(|name| {
            let from = name.strip_prefix(&*prefix)?.strip_suffix(".tmp")?;
            from.split('-').next()?.parse::<u32>().ok()
        });
        let over = |pid| match pid == std::process::id() {
            true => !locked(&WRITING).contains(&entry.path()),
            false => !Path::new(&format!("/proc/{pid}")).exists(),
        };
        if writer.is_some_and(over) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// `KEY=value` files, as written for systemd and Compose.
pub fn setting(path: &Path, key: &str) -> Option<String> {
    fs::read_to_string(path).ok()?.lines().find_map(|line| {
        let (name, value) = line.split_once('=')?;
        let value = value.trim();
        let quoted = |mark: char| value.strip_prefix(mark).and_then(|value| value.strip_suffix(mark));
        (name.trim() == key).then(|| quoted('"').or_else(|| quoted('\'')).unwrap_or(value).to_owned())
    })
}

/// A file that is only there to be locked. What is in it stays.
pub fn lock_file(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

pub fn try_lock(file: &File) -> io::Result<bool> {
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        return Ok(true);
    }
    match io::Error::last_os_error() {
        error if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
        error => Err(error),
    }
}

pub fn wait_lock(file: &File, timeout: Duration) -> io::Result<bool> {
    let settled = retry(timeout, 100, || match try_lock(file) {
        Ok(false) => Err(()),
        result => Ok(result),
    });
    settled.unwrap_or(Ok(false))
}

/// Tries until it works or the time is over. The last failure is the reason. The pause is in milliseconds.
pub fn retry<T, E>(limit: Duration, pause: u64, mut work: impl FnMut() -> Result<T, E>) -> Result<T, E> {
    let deadline = Instant::now() + limit;
    loop {
        match work() {
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(pause)),
            result => return result,
        }
    }
}

pub fn wait_for(limit: Duration, pause: u64, mut ready: impl FnMut() -> bool) -> bool {
    retry(limit, pause, || ready().then_some(()).ok_or(())).is_ok()
}

/// What is in a directory, as far as it can be read.
pub fn items(path: impl AsRef<Path>) -> impl Iterator<Item = fs::DirEntry> {
    fs::read_dir(path).into_iter().flatten().flatten()
}

/// Makes a directory with exactly these rights, whether it is there already or not.
pub fn directory(path: &Path, mode: u32) -> io::Result<()> {
    fs::create_dir_all(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

/// A name that was added, moved or removed survives a power cut from here on.
pub fn sync_name(path: &Path) -> io::Result<()> {
    point()?;
    File::open(path.parent().ok_or(io::ErrorKind::InvalidFilename)?)?.sync_all()
}

/// The same, tried again for a while. The name is there already, so giving up at once would contradict what everybody sees.
pub fn certain(path: &Path) -> io::Result<()> {
    let (limit, pause) = if cfg!(test) { (30, 5) } else { (5000, 200) };
    retry(Duration::from_millis(limit), pause, || sync_name(path))
}

pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    point()?;
    #[cfg(test)]
    crate::fake::hold_mounts(&[from, to])?;
    fs::rename(from, to)
}

/// The same place, whatever links lead to it. What does not exist yet is judged by the directory it will be in.
pub fn real(path: &Path) -> PathBuf {
    match (path.canonicalize(), path.parent(), path.file_name()) {
        (Ok(path), ..) => path,
        (_, Some(parent), Some(name)) => real(parent).join(name),
        _ => path.to_owned(),
    }
}

pub fn identity(path: &Path) -> io::Result<Option<(u64, u64)>> {
    match fs::metadata(path) {
        Ok(info) => Ok(Some((info.dev(), info.ino()))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn within(path: &Path, root: &Path) -> io::Result<bool> {
    if path.starts_with(root) {
        return Ok(true);
    }
    if let Some(root) = identity(root)? {
        for ancestor in path.ancestors() {
            if identity(ancestor)? == Some(root) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// Every place where something else is mounted.
pub fn mounts() -> io::Result<Vec<PathBuf>> {
    let text = fs::read_to_string("/proc/self/mountinfo")?;
    let places = text.lines().filter_map(|line| line.split(' ').nth(4));
    let places = places.map(|place| PathBuf::from(OsString::from_vec(unescape(place, b'\\', 3, 8))));
    #[cfg(test)]
    let places = places.chain(crate::fake::mounted());
    Ok(places.collect())
}

/// A process that holds an flock. The kernel shows the lock beside every descriptor that keeps it, also in a child that
/// only inherited it. The same inode number exists on other disks, so the device has to fit too.
pub fn lock_holder(file: &File) -> Option<i32> {
    let info = file.metadata().ok()?;
    let inode = format!(":{} ", info.ino());
    let keeps_it = |pid: &i32| {
        items(format!("/proc/{pid}/fdinfo"))
            .filter(|item| {
                fs::read_to_string(item.path()).is_ok_and(|text| {
                    text.lines()
                        .any(|line| line.starts_with("lock:") && line.contains("FLOCK") && line.contains(&inode))
                })
            })
            .filter_map(|item| fs::metadata(Path::new(&format!("/proc/{pid}/fd")).join(item.file_name())).ok())
            .any(|other| (other.dev(), other.ino()) == (info.dev(), info.ino()))
    };
    items("/proc").find_map(|item| item.file_name().to_str()?.parse().ok().filter(keeps_it))
}

/// Replaces a mark and the digits after it with the byte they stand for.
pub fn unescape(text: &str, mark: u8, digits: usize, base: u32) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let code = text.get(at + 1..=at + digits).filter(|_| bytes[at] == mark);
        let code = code.and_then(|code| u8::from_str_radix(code, base).ok());
        out.push(code.unwrap_or(bytes[at]));
        at += if code.is_some() { 1 + digits } else { 1 };
    }
    out
}

/// Reads text in which every character stands for `width` bits.
pub fn unpack_bits(text: &str, width: u32, value: impl Fn(u8) -> Option<u8>) -> Option<Vec<u8>> {
    let (mut buffer, mut bits, mut out) = (0u32, 0, Vec::new());
    for byte in text.trim_end_matches('=').bytes() {
        buffer = buffer << width | u32::from(value(byte)?);
        bits += width;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn replaces_and_guards_files() {
        let root = crate::fake::Folder::new("files");
        let path = root.join("value");
        replace(&path, b"one", 0o600).unwrap();
        fs::write(root.join(".value.4194999.tmp"), "half").unwrap();
        replace(&path, b"two", 0o600).unwrap();
        assert_eq!(read_trusted(&path, 3).unwrap(), b"two");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::write(root.join(format!(".value.{}-999.tmp", std::process::id())), "half").unwrap();
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| (0..5).for_each(|_| replace(&path, b"two", 0o600).unwrap()));
            }
        });
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        assert!(read_trusted(&path, 2).is_err());
        symlink(&path, root.join("link")).unwrap();
        assert!(read_trusted(&root.join("link"), 9).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
        assert!(read_trusted(&path, 9).is_err());
        fs::write(&path, "A=1\nB = \"two words\"\nC='x'\n").unwrap();
        assert_eq!(setting(&path, "B").as_deref(), Some("two words"));
        assert_eq!(setting(&path, "C").as_deref(), Some("x"));
        assert_eq!(setting(&path, "D"), None);
    }

    #[test]
    fn finds_the_process_holding_a_lock() {
        let path = std::env::temp_dir().join(format!("orbis-lock-{}", std::process::id()));
        let (first, second) = (File::create(&path).unwrap(), File::open(&path).unwrap());
        assert!(try_lock(&first).unwrap());
        assert!(!wait_lock(&second, Duration::from_millis(10)).unwrap());
        assert_eq!(lock_holder(&second), Some(std::process::id() as i32));
        let elsewhere = File::open("/proc/self/status").unwrap();
        assert_eq!(lock_holder(&elsewhere), None);
        drop(first);
        assert!(try_lock(&second).unwrap());
        fs::remove_file(path).unwrap();
    }
}
