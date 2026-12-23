//! `.orbis` packages.
//!
//! This part of the format never changes, so any Orbis can install any other. The file is a plain tar that starts with
//! `manifest.json` and `manifest.sig`. The installed Orbis checks the signature, unpacks the files the manifest lists
//! and runs the program named by `entry` for this processor. Everything else is up to the new version.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use ring::signature::{ED25519, Ed25519KeyPair, KeyPair, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::archive::{self, BLOCK, intact, number, padding, words};
use crate::change::flush;
use crate::files;
use crate::guard::identifier;
use crate::http::{invalid, refuse};
use crate::json::Json;

pub const CONTRACT: u32 = 1;
const PURPOSE: &[u8] = b"orbis package v1\n";
const MANIFEST: &str = "manifest.json";
const SIGNATURE: &str = "manifest.sig";

#[derive(Clone, Debug, Deserialize)]
pub struct Manifest {
    pub contract: u32,
    pub version: String,
    /// Processor name to program.
    pub entry: BTreeMap<String, String>,
    pub files: BTreeMap<String, Entry>,
    /// Only the version that wrote it reads this.
    #[serde(default)]
    pub product: Value,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Entry {
    pub sha256: String,
    pub size: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Trust {
    Official,
    /// Only the server's administrator can choose this, at the terminal.
    Anyone,
}

pub struct Package {
    pub directory: PathBuf,
    pub manifest: Manifest,
    pub identity: String,
    /// As long as somebody has this open, nobody removes the directory.
    _in_use: File,
}

pub fn hex(bytes: impl AsRef<[u8]>) -> String {
    bytes.as_ref().iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.is_ascii() || !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).ok())
        .collect()
}

/// Public keys built into this program. More than one lets a key be replaced without stranding anyone.
pub fn publishers() -> Vec<Vec<u8>> {
    env!("ORBIS_PUBLISHERS")
        .split(',')
        .filter_map(|key| unhex(key.trim()))
        .filter(|key| !key.is_empty())
        .collect()
}

pub fn is_version(text: &str) -> bool {
    let (core, rest) = text
        .split_once('-')
        .map_or((text, None), |(core, rest)| (core, Some(rest)));
    text.len() <= 64
        && core.split('.').count() == 3
        && core
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
        && rest.is_none_or(|rest| {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
        })
}

fn is_plain(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 100
        && path.bytes().all(|byte| byte.is_ascii_graphic() && byte != b'\\')
        && Path::new(path)
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
        && !path.ends_with('/')
        && !path.contains("//")
        && path != MANIFEST
        && path != SIGNATURE
}

impl Manifest {
    fn read(text: &[u8]) -> io::Result<Self> {
        let manifest: Self =
            serde_json::from_slice(text).map_err(|error| invalid(format!("The package is damaged: {error}")))?;
        if manifest.contract != CONTRACT {
            return Err(invalid(
                "This package needs a newer installer. Run the Orbis install command.",
            ));
        }
        let sound = is_version(&manifest.version)
            && !manifest.files.is_empty()
            && manifest.files.len() <= 4096
            && manifest
                .files
                .iter()
                .all(|(path, entry)| is_plain(path) && entry.sha256.len() == 64 && unhex(&entry.sha256).is_some())
            && manifest.entry.values().all(|path| manifest.files.contains_key(path));
        if sound {
            Ok(manifest)
        } else {
            Err(invalid("The package is damaged: its list of files is not valid"))
        }
    }

    pub fn size(&self) -> u64 {
        self.files.values().fold(0, |sum, entry| sum.saturating_add(entry.size))
    }

    /// The program that installs this version on this server.
    pub fn program(&self) -> io::Result<&str> {
        self.entry
            .get(std::env::consts::ARCH)
            .map(String::as_str)
            .ok_or_else(|| invalid(format!("This package does not support {}.", std::env::consts::ARCH)))
    }
}

fn check_signature(manifest: &[u8], signature: &[u8], keys: &[Vec<u8>]) -> io::Result<()> {
    let message = [PURPOSE, manifest].concat();
    let value: Value = serde_json::from_slice(signature).unwrap_or_default();
    let valid = value["signatures"].each().take(16).any(|one| {
        let bytes = one["ed25519"].as_str().and_then(unhex).unwrap_or_default();
        keys.iter()
            .any(|key| UnparsedPublicKey::new(&ED25519, key).verify(&message, &bytes).is_ok())
    });
    if valid {
        Ok(())
    } else {
        Err(invalid("This package was not signed by Orbis."))
    }
}

struct Member {
    path: String,
    size: u64,
}

fn cut_short(error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::UnexpectedEof {
        invalid("The package is incomplete. Download it again.")
    } else {
        error
    }
}

/// The next file, or nothing at the end of the archive.
fn next(source: &mut impl Read) -> io::Result<Option<Member>> {
    let mut block = [0; BLOCK];
    source.read_exact(&mut block).map_err(cut_short)?;
    if block.iter().all(|byte| *byte == 0) {
        return Ok(None);
    }
    let sound = intact(&block) && matches!(block[156], b'0' | 0) && block[345] == 0;
    match (
        sound,
        String::from_utf8(words(&block[..100])),
        number(&block[124..136]).ok(),
    ) {
        (true, Ok(path), Some(size)) => Ok(Some(Member { path, size })),
        _ => Err(invalid("The package is damaged.")),
    }
}

fn small(source: &mut impl Read, name: &str, limit: u64) -> io::Result<Vec<u8>> {
    let member = next(source)?.filter(|member| member.path == name && member.size <= limit);
    let member = member.ok_or_else(|| invalid("This file is not an Orbis package."))?;
    let mut data = vec![0; member.size as usize];
    source.read_exact(&mut data).map_err(cut_short)?;
    io::copy(&mut source.take(padding(member.size) as u64), &mut io::sink())?;
    Ok(data)
}

pub fn free_space(path: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes())?;
    let mut info: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut info) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info.f_bavail as u64 * info.f_frsize as u64)
}

/// Several needs on one disk add up. A place that does not exist yet counts for the directory it will be in.
pub fn require_spaces(needs: &[(&Path, u64)]) -> io::Result<()> {
    let mut disks: BTreeMap<u64, (&Path, u64)> = BTreeMap::new();
    for (path, bytes) in needs {
        let there = path.ancestors().find(|path| path.is_dir()).unwrap_or(path);
        let disk = std::os::unix::fs::MetadataExt::dev(&fs::metadata(there)?);
        disks.entry(disk).or_insert((there, 0)).1 += bytes;
    }
    disks.values().try_for_each(|(path, bytes)| require_space(path, *bytes))
}

pub fn require_space(path: &Path, bytes: u64) -> io::Result<()> {
    const RESERVE: u64 = 256 << 20;
    let free = free_space(path)?;
    if free >= bytes.saturating_add(RESERVE) {
        return Ok(());
    }
    let mebibytes = |bytes: u64| bytes.div_ceil(1 << 20);
    Err(io::Error::new(
        io::ErrorKind::StorageFull,
        format!(
            "Not enough space on {}: {} MB free, {} MB needed.",
            path.display(),
            mebibytes(free),
            mebibytes(bytes.saturating_add(RESERVE))
        ),
    ))
}

/// Reads and checks only what a package says about itself, and which package it is.
pub fn peek(mut source: impl Read, keys: &[Vec<u8>]) -> io::Result<(Manifest, String)> {
    let text = small(&mut source, MANIFEST, 1 << 20)?;
    check_signature(&text, &small(&mut source, SIGNATURE, 8 << 10)?, keys)?;
    Ok((Manifest::read(&text)?, hex(Sha256::digest(&text))))
}

/// The directory of a package names its contents, so one that was altered later is noticed.
fn directory_name(version: &str, identity: &str) -> String {
    format!("{version}-{}", identity.get(..12).unwrap_or_default())
}

/// A package that is here already and exactly the wanted one.
pub fn unpacked(releases: &Path, version: &str, identity: &str) -> Option<Package> {
    let package = Package::open(&releases.join(directory_name(version, identity))).ok()?;
    package.verified().ok().filter(|package| package.identity == identity)
}

/// For the moment in which directories below `releases` appear or are removed.
fn shelf(releases: &Path) -> io::Result<File> {
    let shelf = File::open(releases)?;
    if files::wait_lock(&shelf, Duration::from_secs(120))? {
        return Ok(shelf);
    }
    Err(refuse("Another Orbis command is still unpacking an update. Try again."))
}

/// Removes every version that nobody uses, except the one to keep, and what interrupted attempts left. Without `keep`
/// only the latter. Anything else in there is not ours.
pub fn clear(releases: &Path, keep: Option<&Path>) -> io::Result<()> {
    let _shelf = shelf(releases)?;
    for item in files::items(releases) {
        let (name, path) = (item.file_name().to_string_lossy().into_owned(), item.path());
        let attempt = name.starts_with('.') && name.ends_with(".partial");
        let old = keep.is_some_and(|keep| keep != path) && path.join(MANIFEST).is_file();
        if item.file_type()?.is_dir() && (attempt || old) && files::try_lock(&File::open(&path)?)? {
            fs::remove_dir_all(path)?;
        }
    }
    Ok(())
}

/// A directory of its own for everyone who unpacks something. Whatever was not published goes with it.
struct Attempt {
    path: PathBuf,
    _lock: File,
}

impl Attempt {
    fn new(releases: &Path, identity: &str) -> io::Result<Self> {
        let _shelf = shelf(releases)?;
        let path = releases.join(format!(".{}.{}.partial", &identity[..12], identifier()));
        fs::create_dir(&path)?;
        let lock = File::open(&path)?;
        files::try_lock(&lock)?;
        Ok(Self { path, _lock: lock })
    }

    /// The version may be there already, but damaged, and it may be the one that runs. So it is repaired in place, file
    /// by file, and is never missing.
    fn publish(self, releases: &Path, manifest: &Manifest, identity: &str) -> io::Result<Package> {
        let _shelf = shelf(releases)?;
        let directory = releases.join(directory_name(&manifest.version, identity));
        if let Some(package) = unpacked(releases, &manifest.version, identity) {
            return Ok(package);
        }
        if fs::symlink_metadata(&directory).is_ok() {
            for name in manifest.files.keys().map(String::as_str).chain([SIGNATURE, MANIFEST]) {
                let to = directory.join(name);
                fs::create_dir_all(to.parent().unwrap_or(&directory))?;
                if to.is_dir() {
                    fs::remove_dir_all(&to)?;
                }
                files::rename(&self.path.join(name), &to)?;
            }
        } else {
            files::rename(&self.path, &directory)?;
        }
        flush(&directory)?;
        files::certain(&directory)?;
        drop(self);
        unpacked(releases, &manifest.version, identity)
            .ok_or_else(|| refuse("The update could not be written to this disk correctly."))
    }
}

impl Drop for Attempt {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Checks and unpacks a package into its own directory under `releases`. An interrupted attempt leaves nothing usable.
pub fn unpack(source: impl Read, releases: &Path, keys: &[Vec<u8>], trust: Trust) -> io::Result<Package> {
    let mut source = io::BufReader::with_capacity(1 << 20, source);
    let text = small(&mut source, MANIFEST, 1 << 20)?;
    let signature = small(&mut source, SIGNATURE, 8 << 10)?;
    if trust == Trust::Official {
        check_signature(&text, &signature, keys)?;
    }
    let manifest = Manifest::read(&text)?;
    manifest.program()?;
    let identity = hex(Sha256::digest(&text));
    if let Some(package) = unpacked(releases, &manifest.version, &identity) {
        return Ok(package);
    }
    fs::create_dir_all(releases)?;
    let _ = clear(releases, None);
    require_space(releases, manifest.size())?;
    let attempt = Attempt::new(releases, &identity)?;
    let staging = &attempt.path;
    let result = (|| {
        files::replace(&staging.join(MANIFEST), &text, 0o644)?;
        files::replace(&staging.join(SIGNATURE), &signature, 0o644)?;
        let programs: BTreeSet<&String> = manifest.entry.values().collect();
        let mut missing: BTreeSet<&str> = manifest.files.keys().map(String::as_str).collect();
        while let Some(member) = next(&mut source)? {
            let expected = manifest
                .files
                .get(&member.path)
                .filter(|entry| entry.size == member.size && missing.remove(member.path.as_str()))
                .ok_or_else(|| invalid("The package is damaged: it holds a file that is not listed."))?;
            let path = staging.join(&member.path);
            fs::create_dir_all(path.parent().unwrap_or(staging))?;
            let mode = if programs.contains(&member.path) { 0o755 } else { 0o644 };
            let file = OpenOptions::new().write(true).create_new(true).mode(mode).open(&path)?;
            let mut output = Hashing {
                file,
                hash: Sha256::new(),
            };
            if io::copy(&mut (&mut source).take(member.size), &mut output)? != member.size {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            output.file.sync_all()?;
            if hex(output.hash.finalize()) != expected.sha256 {
                return Err(invalid(format!(
                    "The package is damaged: {} does not match.",
                    member.path
                )));
            }
            io::copy(&mut (&mut source).take(padding(member.size) as u64), &mut io::sink())?;
        }
        if !missing.is_empty() {
            return Err(invalid("The package is damaged: some files are missing."));
        }
        Ok(())
    })();
    result.map_err(cut_short)?;
    attempt.publish(releases, &manifest, &identity)
}

struct Hashing {
    file: File,
    hash: Sha256,
}

impl Write for Hashing {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let count = self.file.write(data)?;
        self.hash.update(&data[..count]);
        Ok(count)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn digest(path: &Path) -> io::Result<Entry> {
    let mut hash = Sha256::new();
    let size = io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(Entry {
        sha256: hex(hash.finalize()),
        size,
    })
}

impl Package {
    pub fn open(directory: &Path) -> io::Result<Self> {
        // The link to the installed version may point elsewhere by the time this is used.
        let directory = &fs::canonicalize(directory)?;
        let in_use = File::open(directory)?;
        // Whoever just unpacked it can still have it for a moment.
        let shared = || match unsafe { libc::flock(in_use.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) } {
            0 => Ok(()),
            _ => Err(refuse("This version of Orbis is just being removed.")),
        };
        files::retry(Duration::from_secs(1), 20, shared)?;
        let text = fs::read(directory.join(MANIFEST))?;
        Ok(Self {
            manifest: Manifest::read(&text)?,
            identity: hex(Sha256::digest(&text)),
            directory: directory.to_owned(),
            _in_use: in_use,
        })
    }

    /// The package, if it is still exactly what was unpacked here.
    pub fn verified(self) -> io::Result<Self> {
        let expected = directory_name(&self.manifest.version, &self.identity);
        let listed = |(path, entry): (&String, &Entry)| {
            let same = digest(&self.directory.join(path)).is_ok_and(|found| found == *entry);
            (!same).then(|| path.clone())
        };
        let changed = if self.directory.file_name() == Some(expected.as_ref()) {
            self.manifest.files.iter().find_map(listed)
        } else {
            Some(MANIFEST.to_owned())
        };
        match changed {
            None => Ok(self),
            Some(name) => Err(invalid(format!(
                "The installed files of Orbis are damaged: {} was changed.",
                self.directory.join(name).display()
            ))),
        }
    }

    pub fn program(&self) -> io::Result<PathBuf> {
        Ok(self.directory.join(self.manifest.program()?))
    }
}

fn append(output: &mut impl Write, path: &str, size: u64, mut source: impl Read) -> io::Result<()> {
    let entry = archive::Entry {
        mode: 0o644,
        ..archive::Entry::file(path, size)
    };
    output.write_all(&archive::block(&entry, b'0', size))?;
    if io::copy(&mut source, output)? != size {
        return Err(invalid("A file changed while it was being packed"));
    }
    output.write_all(&[0; BLOCK][..padding(size)])
}

fn collect(root: &Path, directory: &Path, files: &mut BTreeMap<String, Entry>) -> io::Result<()> {
    for item in fs::read_dir(directory)? {
        let item = item?;
        let kind = item.file_type()?;
        let path = item.path();
        if kind.is_dir() {
            collect(root, &path, files)?;
            continue;
        }
        let name = path
            .strip_prefix(root)
            .ok()
            .and_then(Path::to_str)
            .unwrap_or_default()
            .to_owned();
        if name == MANIFEST || name == SIGNATURE {
            continue;
        }
        if !kind.is_file() || !is_plain(&name) {
            return Err(invalid(format!("{} cannot be packed", path.display())));
        }
        files.insert(name, digest(&path)?);
    }
    Ok(())
}

/// Builds a package from a directory whose `manifest.json` lacks only the list of files.
pub fn pack(directory: &Path, key: Option<&[u8]>, output: impl Write) -> io::Result<()> {
    let mut value: Value = serde_json::from_slice(&fs::read(directory.join(MANIFEST))?)?;
    let mut files = BTreeMap::new();
    collect(directory, directory, &mut files)?;
    value["contract"] = json!(CONTRACT);
    value["files"] = json!(files);
    let text = serde_json::to_vec(&value)?;
    Manifest::read(&text)?;
    let signatures = match key {
        Some(key) => {
            let pair = Ed25519KeyPair::from_pkcs8_maybe_unchecked(key).map_err(|_| invalid("Unusable signing key"))?;
            json!([{ "ed25519": hex(pair.sign(&[PURPOSE, &text].concat()).as_ref()) }])
        }
        None => json!([]),
    };
    let signature = json!({ "signatures": signatures }).to_string();
    let mut output = io::BufWriter::with_capacity(1 << 20, output);
    append(&mut output, MANIFEST, text.len() as u64, &text[..])?;
    append(&mut output, SIGNATURE, signature.len() as u64, signature.as_bytes())?;
    for (path, entry) in &files {
        append(&mut output, path, entry.size, File::open(directory.join(path))?)?;
    }
    output.write_all(&[0; BLOCK * 2])?;
    output.flush()
}

pub fn public_key(key: &[u8]) -> io::Result<String> {
    let pair = Ed25519KeyPair::from_pkcs8_maybe_unchecked(key).map_err(|_| invalid("Unusable signing key"))?;
    Ok(hex(pair.public_key().as_ref()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;

    struct Lab {
        root: crate::fake::Folder,
        key: Vec<u8>,
        keys: Vec<Vec<u8>>,
    }

    impl Lab {
        fn new(name: &str) -> Self {
            let root = crate::fake::Folder::new(name);
            fs::create_dir_all(root.join("source/bin")).unwrap();
            let key = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
                .unwrap()
                .as_ref()
                .to_vec();
            let keys = vec![unhex(&public_key(&key).unwrap()).unwrap()];
            let lab = Self { root, key, keys };
            lab.write("bin/orbis", &[7; 1500]);
            lab.write("notes", b"");
            let entry = json!({ std::env::consts::ARCH: "bin/orbis" });
            let manifest = json!({ "version": "9.9.9-beta.1", "entry": entry, "future": { "anything": [1] } });
            lab.write(MANIFEST, manifest.to_string().as_bytes());
            lab
        }

        fn write(&self, name: &str, data: &[u8]) {
            fs::write(self.root.join("source").join(name), data).unwrap();
        }

        fn pack(&self, key: Option<&[u8]>) -> Vec<u8> {
            let mut data = Vec::new();
            pack(&self.root.join("source"), key, &mut data).unwrap();
            data
        }

        fn unpack(&self, data: &[u8], trust: Trust) -> io::Result<Package> {
            unpack(data, &self.root.join("releases"), &self.keys, trust)
        }

        fn leftovers(&self) -> usize {
            fs::read_dir(self.root.join("releases")).map_or(0, Iterator::count)
        }
    }

    #[test]
    fn unpacks_what_it_packed_and_ignores_unknown_fields() {
        let lab = Lab::new("round");
        let data = lab.pack(Some(&lab.key));
        let package = lab.unpack(&data, Trust::Official).unwrap();
        assert_eq!(package.manifest.version, "9.9.9-beta.1");
        assert_eq!(fs::read(package.program().unwrap()).unwrap(), [7; 1500]);
        fs::write(package.program().unwrap(), b"damaged").unwrap();
        let error = Package::open(&package.directory).unwrap().verified().err().unwrap();
        assert!(error.to_string().contains("bin/orbis was changed"), "{error}");
        lab.unpack(&data, Trust::Official).unwrap().verified().unwrap();
        assert_eq!(lab.leftovers(), 1);
    }

    #[test]
    fn a_copy_that_describes_itself_differently_is_replaced() {
        let lab = Lab::new("altered");
        let data = lab.pack(Some(&lab.key));
        let package = lab.unpack(&data, Trust::Official).unwrap();
        let identity = package.identity;
        let path = package.directory.join(MANIFEST);
        let mut altered: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        altered["product"] = json!({ "commit": "another" });
        fs::write(&path, altered.to_string()).unwrap();
        let version = package.manifest.version;
        let releases = lab.root.join("releases");
        assert!(unpacked(&releases, &version, &identity).is_none());
        assert!(
            Package::open(&package.directory).unwrap().verified().is_err(),
            "it is not started either"
        );
        let again = lab.unpack(&data, Trust::Official).unwrap();
        assert_eq!(
            (&again.identity, again.manifest.product),
            (&identity, package.manifest.product)
        );
        assert!(unpacked(&releases, &version, &identity).is_some());
        check_signature(
            &fs::read(&path).unwrap(),
            &fs::read(again.directory.join(SIGNATURE)).unwrap(),
            &lab.keys,
        )
        .unwrap();
    }

    /// Something happens while a package is read halfway.
    struct Halfway<'a, F: FnMut()> {
        data: &'a [u8],
        at: usize,
        then: Option<F>,
    }

    impl<F: FnMut()> Read for Halfway<'_, F> {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            if self.data.len() <= self.at
                && let Some(mut then) = self.then.take()
            {
                then();
            }
            let count = out.len().min(100);
            self.data.read(&mut out[..count])
        }
    }

    #[test]
    fn two_who_unpack_the_same_package_do_not_meet() {
        let lab = Lab::new("two");
        let data = lab.pack(Some(&lab.key));
        let releases = lab.root.join("releases");
        let meanwhile = || {
            // Another one cleans up, begins as well and is cut short, and a third one finishes.
            clear(&releases, Some(&releases.join("none"))).unwrap();
            assert!(lab.unpack(&data[..data.len() / 2], Trust::Official).is_err());
            assert_eq!(lab.leftovers(), 1, "only the first one is still busy");
            drop(lab.unpack(&data, Trust::Official).unwrap());
        };
        let source = Halfway {
            data: &data,
            at: 1000,
            then: Some(meanwhile),
        };
        let package = unpack(source, &releases, &lab.keys, Trust::Official).unwrap();
        assert_eq!(lab.leftovers(), 1);
        package.verified().unwrap();
    }

    #[test]
    fn only_what_nobody_uses_is_cleaned_up() {
        let lab = Lab::new("clean");
        let releases = lab.root.join("releases");
        let package = lab.unpack(&lab.pack(Some(&lab.key)), Trust::Official).unwrap();
        for name in [".0123456789ab.partial", "1.0.0-0123456789ab", "of-somebody"] {
            fs::create_dir(releases.join(name)).unwrap();
        }
        fs::write(releases.join("1.0.0-0123456789ab").join(MANIFEST), "{}").unwrap();
        clear(&releases, None).unwrap();
        assert_eq!(lab.leftovers(), 3, "an attempt that was given up");
        clear(&releases, Some(&releases.join("current"))).unwrap();
        assert_eq!(lab.leftovers(), 2, "an old version");
        let directory = package.directory.clone();
        drop(package.verified().unwrap());
        clear(&releases, Some(&directory)).unwrap();
        assert_eq!(lab.leftovers(), 2);
        clear(&releases, Some(&releases.join("current"))).unwrap();
        assert!(!directory.exists() && releases.join("of-somebody").exists());
    }

    #[test]
    fn a_damaged_version_is_repaired_without_ever_being_gone() {
        use crate::fake::{Fault, faulty};
        let lab = Lab::new("repair");
        let data = lab.pack(Some(&lab.key));
        let directory = lab.unpack(&data, Trust::Official).unwrap().directory;
        for at in 0.. {
            fs::write(directory.join("bin/orbis"), "damaged").unwrap();
            let (_, result) = faulty(Some((at, Fault::Cut)), || lab.unpack(&data, Trust::Official).map(drop));
            assert!(directory.join("bin/orbis").exists() && directory.join(MANIFEST).exists());
            lab.unpack(&data, Trust::Official).unwrap().verified().unwrap();
            assert_eq!(lab.leftovers(), 1);
            if result.is_some() {
                assert!(at > 6, "{at}");
                break;
            }
        }
    }

    #[test]
    fn standard_tools_can_read_a_package() {
        let lab = Lab::new("tar");
        let file = lab.root.join("a.orbis");
        fs::write(&file, lab.pack(None)).unwrap();
        let list = std::process::Command::new("tar")
            .arg("-tf")
            .arg(&file)
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&list.stdout),
            "manifest.json\nmanifest.sig\nbin/orbis\nnotes\n"
        );
    }

    #[test]
    fn refuses_what_orbis_did_not_sign() {
        let lab = Lab::new("trust");
        let stranger = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        for data in [lab.pack(None), lab.pack(Some(stranger.as_ref()))] {
            let error = lab.unpack(&data, Trust::Official).err().unwrap();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            lab.unpack(&data, Trust::Anyone).unwrap();
            fs::remove_dir_all(lab.root.join("releases")).unwrap();
        }
    }

    #[test]
    fn any_change_or_cut_leaves_nothing_behind() {
        let lab = Lab::new("damage");
        let data = lab.pack(Some(&lab.key));
        let flipped = (0..data.len() - 2 * BLOCK).step_by(97).map(|at| {
            let mut copy = data.clone();
            copy[at] ^= 0x20;
            copy
        });
        let cut = (0..data.len() - 2 * BLOCK).step_by(211).map(|at| data[..at].to_vec());
        let mut accepted = 0;
        for copy in flipped.chain(cut) {
            match lab.unpack(&copy, Trust::Official) {
                Ok(package) => {
                    accepted += 1;
                    package.verified().expect("only padding may differ");
                    fs::remove_dir_all(lab.root.join("releases")).unwrap();
                }
                Err(error) => {
                    assert_eq!(lab.leftovers(), 0);
                    let error = error.to_string();
                    assert!(copy.len() == data.len() || error.contains("incomplete"), "{error}");
                }
            }
        }
        assert!(accepted < 12, "{accepted}");
    }

    #[test]
    fn refuses_paths_outside_the_package() {
        for path in [
            "../x",
            "/x",
            "a/../x",
            "a//b",
            "a/",
            "",
            "./a",
            "manifest.json",
            "a\\b",
            "a b",
        ] {
            assert!(!is_plain(path), "{path}");
        }
        assert!(is_plain("images/core.tar"));
        for version in ["1.2", "1.2.3.4", "1.2.x", "1.2.3-", "1.2.3-a/b", "../1.2.3"] {
            assert!(!is_version(version), "{version}");
        }
        assert!(is_version("0.9.15-beta.2"));
    }

    #[test]
    fn needs_on_one_disk_add_up_and_others_do_not() {
        let (one, other) = (std::env::temp_dir(), Path::new("/dev/shm"));
        let part = |path: &Path| free_space(path).unwrap() / 10 * 6;
        assert!(require_spaces(&[(&one, part(&one)), (&one.join("not/there/yet"), part(&one))]).is_err());
        let disk = |path: &Path| std::os::unix::fs::MetadataExt::dev(&fs::metadata(path).unwrap());
        if disk(&one) != disk(other) {
            require_spaces(&[(&one, part(&one)), (other, part(other))]).unwrap();
        }
    }
}
