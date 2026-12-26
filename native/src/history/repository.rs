//! What a history consists of on the disk: packs with encrypted pieces, lists of where each piece is, and snapshots.
//!
//! Everything is first written under another name and gets its own once it is safe. The order is packs, lists,
//! snapshots, so whatever a cut leaves behind is never missing something.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use aes::cipher::{BlockEncrypt, KeyInit, KeyIvInit, StreamCipher};
use poly1305::Poly1305;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::chunks::Chunker;
use super::moment;
use crate::auth::random;
use crate::base64;
use crate::files;
use crate::http::{invalid, refuse};
use crate::json::Json;
use crate::package::{hex, require_space, unhex};
use crate::tls::unbase64;

pub type Id = [u8; 32];

pub const DAMAGED: &str = "A part of this history is damaged.";
pub const WRONG: &str = "This recovery key does not open this history.";
pub const ABSENT: &str = "There is no history here.";
const PLACES: [&str; 5] = ["data", "index", "keys", "locks", "snapshots"];
/// Files that are not complete yet.
const DRAFTS: &str = "unfinished";
const PACK: usize = 16 << 20;
/// Nothing in a history is larger than this.
const LIMIT: u64 = 1 << 30;
/// Only restic itself cuts with this, and it refuses a history without such a number.
/// Where packs go whose contents changed on the disk.
const DAMAGED_PACKS: &str = "damaged";
const POLYNOMIAL: &str = "3da3358b4dc173";
/// Locks older than this belong to programs that are gone.
const STALE: u64 = 1800;
/// A history must not fill the disk that everything else runs on.
pub const ROOM: u64 = if cfg!(test) { 0 } else { 768 << 20 };
/// Until a pack that nobody needs is deleted.
const DELAY: Duration = Duration::from_secs(24 * 3600);
const REFRESH: Duration = Duration::from_secs(300);
/// After this many packs their list is saved, so that a cut does not cost the whole work.
const LISTED: usize = 32;
const PIECES: usize = 64 << 10;
/// How long it takes to try a key, as a power of two. Restic reads it from the key file.
const COST: u8 = if cfg!(test) { 4 } else { 15 };

fn sha(data: &[u8]) -> Id {
    Sha256::digest(data).into()
}

pub fn id(text: &str) -> io::Result<Id> {
    let bytes = unhex(text).and_then(|bytes| bytes.try_into().ok());
    bytes.ok_or_else(|| invalid(DAMAGED))
}

fn now() -> String {
    let time = files::clock();
    moment::write(time.as_secs() as i64, time.subsec_nanos())
}

#[derive(Clone)]
struct Master([u8; 64]);

struct Unlocked {
    secret: Id,
    file: Id,
    master: Master,
}

#[derive(Default)]
pub(super) struct Reading {
    unlocked: Option<Unlocked>,
    source: Option<((u64, u64), String, Id)>,
    snapshots: BTreeMap<String, Snapshot>,
    indexes: Vec<String>,
    trees_only: bool,
    packs: Vec<Id>,
    known: [HashMap<Id, Spot>; 2],
}

impl Reading {
    pub(super) fn enter(&mut self, at: &Path, secret: &str) -> io::Result<Repository> {
        let repository = Repository::enter_with(at, secret, &mut self.unlocked)?;
        repository.others(false)?;
        let source = (repository.identity, repository.id.clone(), sha(&repository.master.0));
        if self.source.as_ref() != Some(&source) {
            self.source = Some(source);
            self.snapshots.clear();
            self.indexes.clear();
            self.packs.clear();
            self.known = Default::default();
        }
        Ok(repository)
    }

    pub(super) fn snapshots(
        &mut self,
        repository: &Repository,
        verify: Option<&str>,
    ) -> io::Result<&BTreeMap<String, Snapshot>> {
        let current = names(&repository.at.join("snapshots"))?;
        self.snapshots.retain(|name, snapshot| {
            current.binary_search(name).is_ok() && verify.is_none_or(|run| snapshot.tag("run:") != Some(run))
        });
        for name in current {
            if let std::collections::btree_map::Entry::Vacant(entry) = self.snapshots.entry(name) {
                match repository.read("snapshots", entry.key()) {
                    Ok(snapshot) => {
                        entry.insert(snapshot);
                    }
                    Err(error) if error.kind() == io::ErrorKind::InvalidData => {}
                    Err(error) => return Err(error),
                }
            }
        }
        Ok(&self.snapshots)
    }

    pub(super) fn load(&mut self, repository: &mut Repository, preview: bool) -> io::Result<()> {
        let indexes = names(&repository.at.join("index"))?;
        if indexes == self.indexes && (!preview || !self.trees_only) {
            repository.packs = std::mem::take(&mut self.packs);
            repository.known = std::mem::take(&mut self.known);
        } else {
            self.known = Default::default();
            self.packs.clear();
            let mode = if preview { Load::Preview } else { Load::Browse };
            repository.load(&indexes, mode)?;
            self.trees_only = !preview && repository.known[Kind::Data as usize].len() >= PIECES;
            if self.trees_only {
                repository.known[Kind::Data as usize] = HashMap::new();
            }
            self.indexes = indexes;
        }
        Ok(())
    }

    pub(super) fn finish(&mut self, mut repository: Repository) -> io::Result<()> {
        repository.connected()?;
        self.packs = std::mem::take(&mut repository.packs);
        self.known = std::mem::take(&mut repository.known);
        Ok(())
    }
}

impl Master {
    fn new() -> io::Result<Self> {
        let mut key: [u8; 64] = random()?;
        for at in [51, 55, 59, 63] {
            key[at] &= 15;
        }
        for at in [52, 56, 60] {
            key[at] &= 252;
        }
        Ok(Self(key))
    }

    fn of(secret: &str, salt: &[u8], costs: scrypt::Params) -> io::Result<Self> {
        let mut key = [0; 64];
        scrypt::scrypt(secret.as_bytes(), salt, &costs, &mut key).map_err(|_| invalid(WRONG))?;
        Ok(Self(key))
    }

    fn save(&self) -> Value {
        let text = |from: usize, to: usize| base64::encode(&self.0[from..to], base64::LETTERS, "=");
        json!({ "mac": { "k": text(32, 48), "r": text(48, 64) }, "encrypt": text(0, 32) })
    }

    fn load(value: &Value) -> Option<Self> {
        let part = |value: &Value| value.as_str().and_then(unbase64);
        let parts = [
            part(&value["encrypt"])?,
            part(&value["mac"]["k"])?,
            part(&value["mac"]["r"])?,
        ];
        (parts[0].len() == 32 && parts[1].len() == 16)
            .then(|| parts.concat().try_into().ok().map(Self))
            .flatten()
    }

    fn stream(&self, start: &[u8], data: &mut [u8]) {
        ctr::Ctr128BE::<aes::Aes256>::new(self.0[..32].into(), start.into()).apply_keystream(data);
    }

    fn tag(&self, start: &[u8], sealed: &[u8]) -> [u8; 16] {
        let mut mask = aes::Block::clone_from_slice(start);
        aes::Aes128::new(self.0[32..48].into()).encrypt_block(&mut mask);
        let mut key = [0; 32];
        key[..16].copy_from_slice(&self.0[48..]);
        key[16..].copy_from_slice(&mask);
        Poly1305::new(&key.into()).compute_unpadded(sealed).into()
    }

    fn seal(&self, plain: &[u8]) -> io::Result<Vec<u8>> {
        let start: [u8; 16] = random()?;
        let mut out = Vec::with_capacity(plain.len() + 32);
        out.extend(start);
        out.extend(plain);
        self.stream(&start, &mut out[16..]);
        let tag = self.tag(&start, &out[16..]);
        out.extend(tag);
        Ok(out)
    }

    fn open(&self, mut sealed: Vec<u8>) -> Option<Vec<u8>> {
        let length = sealed.len().checked_sub(32)?;
        let (start, rest) = sealed.split_at_mut(16);
        let (data, tag) = rest.split_at_mut(length);
        if !bool::from(self.tag(start, data).ct_eq(tag)) {
            return None;
        }
        self.stream(start, data);
        sealed.copy_within(16..16 + length, 0);
        sealed.truncate(length);
        Some(sealed)
    }
}

/// Where a piece is.
#[derive(Clone, Copy, Debug)]
struct Spot {
    pack: u32,
    offset: u32,
    length: u32,
    /// Its real size, if it is compressed.
    raw: Option<std::num::NonZero<u32>>,
}

/// The pack that is still being filled.
const FILLING: u32 = u32::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Data,
    Tree,
}

#[derive(Default)]
struct Pack {
    data: Vec<u8>,
    pieces: Vec<(Id, Spot)>,
}

#[derive(Deserialize, Serialize)]
struct Piece {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    offset: u32,
    length: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    uncompressed_length: Option<std::num::NonZero<u32>>,
}

#[derive(Deserialize, Serialize)]
struct Listed {
    id: String,
    blobs: Vec<Piece>,
}

#[derive(Default, Deserialize, Serialize)]
struct Index {
    packs: Vec<Listed>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Snapshot {
    pub time: String,
    pub tree: String,
    pub paths: Vec<String>,
    pub hostname: String,
    pub username: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(default)]
    pub program_version: String,
}

impl Snapshot {
    /// The rest of the first tag that starts like this.
    pub fn is(&self, tag: &str) -> bool {
        self.tags.iter().any(|one| one == tag)
    }

    pub fn tag(&self, start: &str) -> Option<&str> {
        self.tags.iter().find_map(|tag| tag.strip_prefix(start))
    }

    pub fn number(&self, start: &str) -> Option<u64> {
        self.tag(start)?.parse().ok()
    }

    pub fn seconds(&self) -> i64 {
        moment::read(&self.time).unwrap_or_default().0
    }
}

struct Lock {
    path: PathBuf,
    since: Instant,
}

pub(crate) const BUSY: &str = "Another program is working with this history. Try again later.";

fn lock(directory: &File, exclusive: bool) -> io::Result<()> {
    let result = files::retry(Duration::from_millis(100), 10, || {
        if exclusive {
            directory.try_lock()
        } else {
            directory.try_lock_shared()
        }
    });
    result.map_err(|error| match error {
        fs::TryLockError::WouldBlock => refuse(BUSY),
        fs::TryLockError::Error(error) => error,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Load {
    Verify,
    Preview,
    Browse,
}

pub struct Repository {
    directory: File,
    pub(super) identity: (u64, u64),
    location: PathBuf,
    at: PathBuf,
    pub id: String,
    master: Master,
    packs: Vec<Id>,
    known: [HashMap<Id, Spot>; 2],
    /// Packs that are gone or too short. What was in them counts as missing, so the next run adds it again.
    bad: HashSet<u32>,
    changed: HashSet<u32>,
    /// Pieces that are in more than one pack.
    double: Vec<(Kind, Id)>,
    filling: [Pack; 2],
    waiting: Vec<Listed>,
    squeeze: zstd::bulk::Compressor<'static>,
    lock: Option<Lock>,
    exclusive: bool,
    /// This server, and since when it runs.
    here: (String, String),
    /// How much this run added.
    pub stored: u64,
}

/// Some network drives cannot do this for a directory, and have nothing to do then.
fn settle(directory: &Path) -> io::Result<()> {
    match File::open(directory).and_then(|directory| directory.sync_all()) {
        Err(error) if matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOTSUP | libc::ENOSYS)) => Ok(()),
        result => result,
    }
}

fn names(directory: &Path) -> io::Result<Vec<String>> {
    let mut names = Vec::new();
    for item in fs::read_dir(directory)? {
        if let Ok(name) = item?.file_name().into_string()
            && name.len() == 64
        {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

fn write(at: &Path, place: &str, name: &str, data: &[u8]) -> io::Result<()> {
    let directory = at.join(place);
    fs::create_dir_all(&directory)?;
    fs::create_dir_all(at.join(DRAFTS))?;
    let draft = at.join(DRAFTS).join(name);
    files::point()?;
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&draft)?;
    file.write_all(data)?;
    file.sync_all()?;
    files::point()?;
    if name == "config" {
        let from = std::ffi::CString::new(draft.as_os_str().as_encoded_bytes())?;
        let to = std::ffi::CString::new(directory.join(name).as_os_str().as_encoded_bytes())?;
        let here = libc::AT_FDCWD;
        if unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                here,
                from.as_ptr(),
                here,
                to.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
    } else {
        fs::rename(&draft, directory.join(name))?;
    }
    files::point()?;
    settle(&directory)?;
    if place.starts_with("data/") {
        settle(&at.join("data"))?;
    }
    Ok(())
}

pub fn read_small(path: &Path) -> io::Result<Vec<u8>> {
    let file = File::open(path)?;
    let size = file.metadata()?.len();
    if size > LIMIT {
        return Err(invalid(DAMAGED));
    }
    let mut data = Vec::with_capacity(size as usize);
    file.take(LIMIT + 1).read_to_end(&mut data)?;
    if data.len() as u64 > LIMIT {
        return Err(invalid(DAMAGED));
    }
    Ok(data)
}

/// A new key file for the same history.
fn key_file(at: &Path, master: &Master, secret: &str) -> io::Result<()> {
    let salt: [u8; 64] = random()?;
    let costs = scrypt::Params::new(COST, 8, 1, 32).map_err(|_| invalid(WRONG))?;
    let data = Master::of(secret, &salt, costs)?.seal(master.save().to_string().as_bytes())?;
    let text = json!({
        "created": now(),
        "username": "orbis",
        "hostname": "orbis",
        "kdf": "scrypt",
        "N": 1 << COST,
        "r": 8,
        "p": 1,
        "salt": base64::encode(&salt, base64::LETTERS, "="),
        "data": base64::encode(&data, base64::LETTERS, "="),
    })
    .to_string();
    write(at, "keys", &hex(sha(text.as_bytes())), text.as_bytes())
}

fn unlock(at: &Path, secret: &str, cached: &mut Option<Unlocked>) -> io::Result<Master> {
    let mut keys = match names(&at.join("keys")) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(refuse(ABSENT)),
        keys => keys?,
    };
    if let Some(saved) = cached.as_ref()
        && let Ok(index) = keys.binary_search(&hex(saved.file))
    {
        keys.swap(0, index);
    }
    let secret_id = sha(secret.as_bytes());
    let open = |name: &String| -> Option<Master> {
        let bytes = read_small(&at.join("keys").join(name)).ok()?;
        let file_id = sha(&bytes);
        if let Some(saved) = cached.as_ref()
            && saved.file == file_id
            && bool::from(saved.secret.ct_eq(&secret_id))
        {
            return Some(saved.master.clone());
        }
        let file: Value = serde_json::from_slice(&bytes).ok()?;
        let cost = file["N"]
            .as_u64()
            .filter(|cost| cost.is_power_of_two() && *cost <= 1 << 20)?;
        let small = |key: &str| file[key].as_u64().filter(|value| (1..=16).contains(value));
        let costs = scrypt::Params::new(cost.ilog2() as u8, small("r")? as u32, small("p")? as u32, 32).ok()?;
        let key = Master::of(secret, &unbase64(file["salt"].as_str()?)?, costs).ok()?;
        let master = Master::load(&serde_json::from_slice(&key.open(unbase64(file["data"].as_str()?)?)?).ok()?)?;
        *cached = Some(Unlocked {
            secret: secret_id,
            file: file_id,
            master: master.clone(),
        });
        Some(master)
    };
    keys.iter().find_map(open).ok_or_else(|| invalid(WRONG))
}

fn squeezer() -> io::Result<zstd::bulk::Compressor<'static>> {
    zstd::bulk::Compressor::new(3)
}

fn here() -> (String, String) {
    let text = |path: &str| fs::read_to_string(path).unwrap_or_default().trim().to_owned();
    let server = hex(sha(text("/etc/machine-id").as_bytes()));
    (
        format!("orbis-{}", &server[..12]),
        text("/proc/sys/kernel/random/boot_id"),
    )
}

impl Repository {
    pub fn exists(at: &Path) -> bool {
        at.join("config").is_file()
    }

    /// Only in an empty directory, or in one where this was cut short before.
    pub fn create(at: &Path, secret: &str) -> io::Result<Self> {
        Self::initialize(at, || Ok(secret.to_owned()))
    }

    pub fn initialize(at: &Path, secret: impl FnOnce() -> io::Result<String>) -> io::Result<Self> {
        fs::create_dir_all(at)?;
        let location = at;
        let directory = File::open(location)?;
        lock(&directory, true)?;
        let pinned = PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()));
        let at = &pinned;
        for item in fs::read_dir(at)? {
            let name = item?.file_name();
            let own = name
                .to_str()
                .is_some_and(|name| PLACES.contains(&name) || name == DRAFTS);
            let begun = matches!(name.to_str(), Some("keys" | DRAFTS));
            if !own || !begun && fs::read_dir(at.join(&name))?.next().is_some() {
                return Err(refuse("Choose an empty directory for the history."));
            }
        }
        for name in names(&at.join("keys")).unwrap_or_default() {
            fs::remove_file(at.join("keys").join(name))?;
        }
        for place in PLACES {
            fs::create_dir_all(at.join(place))?;
        }
        let secret = secret()?;
        let master = Master::new()?;
        key_file(at, &master, &secret)?;
        let id = hex(random::<32>()?);
        let config = json!({ "version": 2, "id": id, "chunker_polynomial": POLYNOMIAL });
        let sealed = master.seal(config.to_string().as_bytes())?;
        write(at, "", "config", &sealed)?;
        settle(location.parent().unwrap_or(location))?;
        directory.unlock()?;
        let repository = Self::open(location, &secret)?;
        if repository.id != id {
            return Err(refuse("The history disk changed during setup."));
        }
        Ok(repository)
    }

    pub fn open(at: &Path, secret: &str) -> io::Result<Self> {
        let mut repository = Self::enter(at, secret)?;
        repository.others(false)?;
        repository.refresh()?;
        Ok(repository)
    }

    /// Enough to see which snapshots there are, without remembering where every piece is.
    pub fn enter(at: &Path, secret: &str) -> io::Result<Self> {
        Self::enter_with(at, secret, &mut None)
    }

    fn enter_with(at: &Path, secret: &str, cached: &mut Option<Unlocked>) -> io::Result<Self> {
        let location = at.to_owned();
        let directory = File::open(at)?;
        lock(&directory, false)?;
        let at = PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()));
        let master = unlock(&at, secret, cached)?;
        let info = directory.metadata()?;
        let mut repository = Self {
            identity: (info.dev(), info.ino()),
            directory,
            location,
            at,
            id: String::new(),
            master,
            packs: Vec::new(),
            known: Default::default(),
            bad: HashSet::new(),
            changed: HashSet::new(),
            double: Vec::new(),
            filling: Default::default(),
            waiting: Vec::new(),
            squeeze: squeezer()?,
            lock: None,
            exclusive: false,
            here: here(),
            stored: 0,
        };
        let config: Value = repository.document(read_small(&repository.at.join("config"))?)?;
        if config["version"] != 2 {
            return Err(refuse("This history was made by a newer or much older program."));
        }
        repository.id = config["id"].as_str().ok_or_else(|| invalid(DAMAGED))?.to_owned();
        Ok(repository)
    }

    /// Another key for people, or for another server.
    pub fn add_key(&self, secret: &str) -> io::Result<()> {
        key_file(&self.at, &self.master, secret)
    }

    pub fn chunker(&self) -> Chunker {
        Chunker::new(&self.master.0)
    }

    /// To change something. Only what was there after the lock counts.
    pub fn work_on(at: &Path, secret: &str) -> io::Result<Self> {
        let mut repository = Self::enter(at, secret)?;
        repository.claim()?;
        Ok(repository)
    }

    /// Reads where everything is.
    fn refresh(&mut self) -> io::Result<()> {
        self.load(&names(&self.at.join("index"))?, Load::Verify)
    }

    fn load(&mut self, indexes: &[String], mode: Load) -> io::Result<()> {
        self.packs.clear();
        self.known = Default::default();
        self.bad.clear();
        self.changed.clear();
        self.double.clear();
        let mut numbers: HashMap<Id, u32> = HashMap::new();
        for name in indexes {
            self.alive()?;
            let indexed = (mode == Load::Verify)
                .then(|| fs::metadata(self.at.join("index").join(name))?.modified())
                .transpose()?;
            let index: Index = self.read("index", name)?;
            for pack in index.packs {
                let pack_id = id(&pack.id)?;
                let new = self.packs.len() as u32;
                let number = *numbers.entry(pack_id).or_insert(new);
                if number == new {
                    self.packs.push(pack_id);
                }
                if number == new
                    && let Some(indexed) = indexed
                {
                    let end = pack
                        .blobs
                        .iter()
                        .map(|piece| u64::from(piece.offset) + u64::from(piece.length));
                    match fs::metadata(self.pack(number)) {
                        Ok(info) if info.len() > end.max().unwrap_or_default() => {
                            if info.modified()? > indexed {
                                self.changed.insert(number);
                            }
                        }
                        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
                        _ => drop(self.bad.insert(number)),
                    }
                }
                if self.bad.contains(&number) {
                    continue;
                }
                for piece in pack.blobs {
                    let spot = Spot {
                        pack: number,
                        offset: piece.offset,
                        length: piece.length,
                        raw: piece.uncompressed_length,
                    };
                    let kind = if piece.kind == "tree" { Kind::Tree } else { Kind::Data };
                    let piece = id(&piece.id)?;
                    if mode == Load::Browse && kind == Kind::Data && self.known[Kind::Data as usize].len() >= PIECES {
                        continue;
                    }
                    let other = self.known[kind as usize].insert(piece, spot);
                    if let Some(other) = other.filter(|other| other.pack != number) {
                        if self.piece(kind, &piece).is_err() {
                            self.known[kind as usize].insert(piece, other);
                        }
                        if mode == Load::Verify {
                            self.double.push((kind, piece));
                        }
                    }
                }
            }
        }
        Ok(())
    }

    /// From now on nobody else may clean up here.
    pub fn claim(&mut self) -> io::Result<()> {
        self.claim_as(false)?;
        self.refresh()
    }

    pub fn maintain(&mut self) -> io::Result<()> {
        if !self.exclusive {
            if let Err(error) = lock(&self.directory, true) {
                // An unsuccessful flock upgrade can drop the shared lock.
                lock(&self.directory, false)?;
                self.refresh()?;
                return Err(error);
            }
            self.claim_as(true)
                .and_then(|()| self.refresh())
                .inspect_err(|_| self.exclusive = false)?;
        }
        Ok(())
    }

    /// Two programs that look at the same time both see nothing, so this looks again once its own lock is there.
    fn claim_as(&mut self, exclusive: bool) -> io::Result<()> {
        self.others(exclusive)?;
        self.exclusive = exclusive;
        self.renew()?;
        let alone = self.others(exclusive).inspect_err(|_| self.release())?;
        if exclusive && alone {
            for item in files::items(self.at.join(DRAFTS)) {
                let _ = fs::remove_file(item.path());
            }
        }
        Ok(())
    }

    pub fn release(&mut self) {
        if let Some(lock) = self.lock.take() {
            let _ = fs::remove_file(lock.path);
        }
    }

    /// Refuses when somebody else is in the way. Returns whether nobody else is here at all.
    fn others(&self, exclusive: bool) -> io::Result<bool> {
        let mut alone = true;
        for name in names(&self.at.join("locks"))? {
            let lock: Value = match self.read("locks", &name) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                other => other?,
            };
            let since = moment::read(lock["time"].text()).unwrap_or_default().0;
            let old = files::clock().as_secs().saturating_sub(since.max(0) as u64) > STALE;
            let own = self.lock.as_ref().is_some_and(|own| own.path.ends_with(&name));
            let over = old || !own && self.is_dead(&lock);
            if (exclusive || lock["exclusive"] == true) && !over && !own {
                return Err(refuse(BUSY));
            }
            alone &= over || own;
            if over && !own && exclusive {
                let _ = fs::remove_file(self.at.join("locks").join(name));
            }
        }
        Ok(alone)
    }

    /// Whether the program that wrote this lock is gone for certain. In one program nothing works here twice.
    fn is_dead(&self, lock: &Value) -> bool {
        let (host, boot) = &self.here;
        let process = lock["pid"].as_u64().unwrap_or_default();
        let gone =
            || process == u64::from(std::process::id()) || !Path::new("/proc").join(process.to_string()).exists();
        lock["hostname"] == host.as_str() && lock["boot"].is_string() && (lock["boot"] != boot.as_str() || gone())
    }

    fn renew(&mut self) -> io::Result<()> {
        let lock = json!({
            "time": now(),
            "exclusive": self.exclusive,
            "hostname": self.here.0,
            "boot": self.here.1,
            "username": "orbis",
            "pid": std::process::id(),
            "uid": 0,
            "gid": 0,
        });
        let name = self.write("locks", &lock)?;
        let path = self.at.join("locks").join(name);
        let since = Instant::now();
        if let Some(old) = self.lock.replace(Lock { path, since }) {
            let _ = fs::remove_file(old.path);
        }
        Ok(())
    }

    /// Called now and then during long work.
    pub fn alive(&mut self) -> io::Result<()> {
        match &self.lock {
            Some(lock) if lock.since.elapsed() > REFRESH => self.renew(),
            _ => Ok(()),
        }
    }

    fn document<T: DeserializeOwned>(&self, sealed: Vec<u8>) -> io::Result<T> {
        let plain = self.master.open(sealed).ok_or_else(|| invalid(DAMAGED))?;
        let plain = match plain.first() {
            Some(2) => {
                let mut text = Vec::new();
                let source = zstd::stream::read::Decoder::new(&plain[1..])?;
                io::copy(&mut io::Read::take(source, LIMIT), &mut text)?;
                text
            }
            _ => plain,
        };
        serde_json::from_slice(&plain).map_err(|_| invalid(DAMAGED))
    }

    fn read<T: DeserializeOwned>(&self, place: &str, name: &str) -> io::Result<T> {
        let sealed = read_small(&self.at.join(place).join(name))?;
        if hex(sha(&sealed)) != name {
            return Err(invalid(DAMAGED));
        }
        self.document(sealed)
    }

    fn write(&mut self, place: &str, value: &impl Serialize) -> io::Result<String> {
        self.connected()?;
        let mut plain = vec![2];
        plain.extend(self.squeeze.compress(&serde_json::to_vec(value)?)?);
        let sealed = self.master.seal(&plain)?;
        let name = hex(sha(&sealed));
        write(&self.at, place, &name, &sealed)?;
        Ok(name)
    }

    pub(super) fn connected(&self) -> io::Result<()> {
        let disk = self.directory.metadata()?;
        let now = fs::metadata(&self.location)?;
        if (disk.dev(), disk.ino()) != (now.dev(), now.ino()) {
            return Err(refuse(
                "The history disk changed. Reconnect the original disk and try again.",
            ));
        }
        Ok(())
    }

    pub fn has(&self, kind: Kind, id: &Id) -> bool {
        self.known[kind as usize].contains_key(id)
    }

    pub fn reusable(&self, id: &Id) -> bool {
        self.known[Kind::Data as usize]
            .get(id)
            .is_some_and(|spot| !self.changed.contains(&spot.pack) || self.piece(Kind::Data, id).is_ok())
    }

    /// Keeps this piece, unless it is there already.
    pub fn add(&mut self, kind: Kind, data: &[u8]) -> io::Result<Id> {
        let id = sha(data);
        if let Some(spot) = self.known[kind as usize].get(&id) {
            if spot.pack == FILLING {
                return Ok(id);
            }
            match self.piece(kind, &id) {
                Ok(_) => return Ok(id),
                Err(error) if error.kind() == io::ErrorKind::InvalidData => {}
                Err(error) => return Err(error),
            }
        }
        let small = self.squeeze.compress(data)?;
        let small = Some(small).filter(|small| small.len() < data.len());
        let sealed = self.master.seal(small.as_deref().unwrap_or(data))?;
        let pack = &mut self.filling[kind as usize];
        let spot = Spot {
            pack: FILLING,
            offset: pack.data.len() as u32,
            length: sealed.len() as u32,
            raw: small.and_then(|_| std::num::NonZero::new(data.len() as u32)),
        };
        pack.data.extend(sealed);
        pack.pieces.push((id, spot));
        self.known[kind as usize].insert(id, spot);
        if pack.data.len() >= PACK || pack.pieces.len() >= PIECES {
            self.close(kind)?;
        }
        Ok(id)
    }

    fn close(&mut self, kind: Kind) -> io::Result<()> {
        let Pack { mut data, pieces } = std::mem::take(&mut self.filling[kind as usize]);
        if pieces.is_empty() {
            return Ok(());
        }
        let mut head = Vec::new();
        for (id, spot) in &pieces {
            head.push(kind as u8 | u8::from(spot.raw.is_some()) << 1);
            head.extend(spot.length.to_le_bytes());
            head.extend(spot.raw.iter().flat_map(|raw| raw.get().to_le_bytes()));
            head.extend(id);
        }
        let head = self.master.seal(&head)?;
        self.connected()?;
        require_space(&self.location, ROOM + data.len() as u64)?;
        data.extend(&head);
        data.extend((head.len() as u32).to_le_bytes());
        let id = sha(&data);
        let name = hex(id);
        write(&self.at, &format!("data/{}", &name[..2]), &name, &data)?;
        self.stored += data.len() as u64;
        let number = self.packs.len() as u32;
        self.packs.push(id);
        for (id, spot) in &pieces {
            self.known[kind as usize].insert(*id, Spot { pack: number, ..*spot });
        }
        let piece = |(id, spot): &(Id, Spot)| Piece {
            id: hex(id),
            kind: if kind == Kind::Tree { "tree" } else { "data" }.to_owned(),
            offset: spot.offset,
            length: spot.length,
            uncompressed_length: spot.raw,
        };
        self.waiting.push(Listed {
            id: name,
            blobs: pieces.iter().map(piece).collect(),
        });
        if self.waiting.len() >= LISTED || self.waiting.iter().map(|pack| pack.blobs.len()).sum::<usize>() >= PIECES {
            self.note()?;
        }
        self.alive()
    }

    fn note(&mut self) -> io::Result<()> {
        if self.waiting.is_empty() {
            return Ok(());
        }
        let index = Index {
            packs: std::mem::take(&mut self.waiting),
        };
        let written = self.write("index", &index);
        if written.is_err() {
            self.waiting = index.packs;
        }
        written.map(|_| ())
    }

    /// Everything added so far can be found again after this.
    pub fn flush(&mut self) -> io::Result<()> {
        self.close(Kind::Data)?;
        self.close(Kind::Tree)?;
        self.note()
    }

    pub fn piece(&self, kind: Kind, id: &Id) -> io::Result<Vec<u8>> {
        let spot = self.known[kind as usize].get(id).ok_or_else(|| invalid(DAMAGED))?;
        let mut sealed = vec![0; spot.length as usize];
        if spot.pack == FILLING {
            let from = spot.offset as usize;
            sealed.copy_from_slice(&self.filling[kind as usize].data[from..from + spot.length as usize]);
        } else {
            let read = File::open(self.pack(spot.pack))
                .and_then(|file| file.read_exact_at(&mut sealed, u64::from(spot.offset)));
            read.map_err(|error| match error.kind() {
                io::ErrorKind::UnexpectedEof | io::ErrorKind::NotFound => invalid(DAMAGED),
                _ => error,
            })?;
        }
        let plain = self.master.open(sealed).ok_or_else(|| invalid(DAMAGED))?;
        let plain = match spot.raw {
            Some(raw) => zstd::bulk::decompress(&plain, raw.get() as usize).map_err(|_| invalid(DAMAGED))?,
            None => plain,
        };
        if sha(&plain) != *id {
            return Err(invalid(DAMAGED));
        }
        Ok(plain)
    }

    fn pack(&self, number: u32) -> PathBuf {
        let name = hex(self.packs[number as usize]);
        self.at.join("data").join(&name[..2]).join(name)
    }

    /// Makes a tree one of the states this server can go back to.
    pub fn keep(&mut self, snapshot: &Snapshot) -> io::Result<String> {
        self.flush()?;
        self.write("snapshots", snapshot)
    }

    /// All snapshots, and the names of those that cannot be read.
    pub fn snapshots(&self) -> io::Result<(BTreeMap<String, Snapshot>, Vec<String>)> {
        let (mut found, mut damaged) = (BTreeMap::new(), Vec::new());
        for name in names(&self.at.join("snapshots"))? {
            match self.read("snapshots", &name) {
                Ok(snapshot) => {
                    found.insert(name, snapshot);
                }
                Err(error) if error.kind() == io::ErrorKind::InvalidData => damaged.push(name),
                Err(error) => return Err(error),
            }
        }
        Ok((found, damaged))
    }

    /// In this order, and for certain. Otherwise a power cut could bring back a snapshot whose data is gone by then.
    pub fn forget<'a>(&self, snapshots: impl IntoIterator<Item = &'a String>) -> io::Result<()> {
        let place = self.at.join("snapshots");
        for snapshot in snapshots {
            files::point()?;
            fs::remove_file(place.join(snapshot))?;
        }
        files::point()?;
        settle(&place)
    }

    fn mark(&self, tree: &Id, used: &mut [HashSet<Id>; 2]) -> io::Result<()> {
        if !used[Kind::Tree as usize].insert(*tree) {
            return Ok(());
        }
        for node in super::tree::list(self, tree)? {
            for piece in node.pieces() {
                let piece = piece?;
                if !self.has(Kind::Data, &piece) {
                    return Err(invalid(DAMAGED));
                }
                used[Kind::Data as usize].insert(piece);
            }
            if node.kind == "dir" {
                self.mark(&node.subtree()?, used)?;
            }
        }
        Ok(())
    }

    /// Frees what no snapshot needs any more. If anything is unclear, nothing is removed.
    ///
    /// A pack first disappears from the lists and is deleted a day later. Until then a mistake can be repaired.
    pub fn clean(&mut self) -> io::Result<u64> {
        self.flush()?;
        self.maintain()?;
        let (snapshots, damaged) = self.snapshots()?;
        if !damaged.is_empty() {
            return Err(invalid(DAMAGED));
        }
        // Others may have removed some without making that certain.
        settle(&self.at.join("snapshots"))?;
        let mut used = [HashSet::new(), HashSet::new()];
        for snapshot in snapshots.values() {
            self.mark(&id(&snapshot.tree)?, &mut used)?;
            self.alive()?;
        }
        // One copy of these will go, so the other one has to be good.
        for (kind, piece) in &self.double {
            if used[*kind as usize].contains(piece) {
                self.piece(*kind, piece)?;
            }
        }
        let listed: HashSet<Id> = self.packs.iter().copied().collect();
        let mut freed = 0;
        for directory in fs::read_dir(self.at.join("data"))? {
            self.alive()?;
            for name in names(&directory?.path())? {
                let pack = self.at.join("data").join(&name[..2]).join(&name);
                let info = fs::metadata(&pack)?;
                let age = info.modified()?.elapsed().unwrap_or_default();
                if !listed.contains(&id(&name)?) && age > DELAY {
                    files::point()?;
                    fs::remove_file(&pack)?;
                    freed += info.len();
                }
            }
        }

        let mut needed = vec![0u64; self.packs.len()];
        for (kind, used) in used.iter().enumerate() {
            for piece in used {
                let spot = self.known[kind].get(piece).ok_or_else(|| invalid(DAMAGED))?;
                needed[spot.pack as usize] += u64::from(spot.length);
            }
        }
        let mut dropped = HashSet::new();
        for (number, needed) in needed.iter().enumerate() {
            let number = number as u32;
            // One that is mostly needed stays as it is.
            if self.bad.contains(&number) || needed * 3 < fs::metadata(self.pack(number))?.len() * 2 {
                dropped.insert(number);
            }
        }
        if dropped.is_empty() {
            return Ok(freed);
        }
        for (kind, used) in [Kind::Data, Kind::Tree].into_iter().zip(&used) {
            for piece in used {
                if dropped.contains(&self.known[kind as usize][piece].pack) {
                    let data = self.piece(kind, piece)?;
                    self.known[kind as usize].remove(piece);
                    self.add(kind, &data)?;
                }
            }
        }
        let old = names(&self.at.join("index"))?;
        self.flush()?;
        // Their day begins now, also if the power fails right after this.
        for number in &dropped {
            files::point()?;
            let pack = match File::open(self.pack(*number)) {
                Err(error) if error.kind() == io::ErrorKind::NotFound && self.bad.contains(number) => continue,
                file => file?,
            };
            pack.set_modified(std::time::SystemTime::now())?;
            pack.sync_all()?;
        }
        let gone: HashSet<String> = dropped.iter().map(|number| hex(self.packs[*number as usize])).collect();
        // The pieces that are still needed are in new packs, and those are in a list already.
        for name in old {
            self.alive()?;
            let mut index: Index = self.read("index", &name)?;
            let before = index.packs.len();
            index.packs.retain(|pack| !gone.contains(&pack.id));
            if index.packs.len() < before {
                if !index.packs.is_empty() {
                    self.write("index", &index)?;
                }
                files::point()?;
                fs::remove_file(self.at.join("index").join(name))?;
            }
        }
        settle(&self.at.join("index"))?;
        self.refresh()?;
        Ok(freed)
    }

    /// Saves what can still be read of these packs and puts them away. The rest counts as missing from then on.
    pub fn set_aside(&mut self, packs: &[String]) -> io::Result<()> {
        self.maintain()?;
        for pack in packs {
            let number = self.packs.iter().position(|known| hex(known) == *pack);
            let number = number.ok_or(io::ErrorKind::NotFound)? as u32;
            for kind in [Kind::Data, Kind::Tree] {
                let inside = self.known[kind as usize].iter().filter(|(_, spot)| spot.pack == number);
                for piece in Vec::from_iter(inside.map(|(id, _)| *id)) {
                    let data = self.piece(kind, &piece);
                    self.known[kind as usize].remove(&piece);
                    match data {
                        Ok(data) => drop(self.add(kind, &data)?),
                        Err(error) if error.kind() == io::ErrorKind::InvalidData => {}
                        Err(error) => return Err(error),
                    }
                }
            }
            self.flush()?;
            self.bad.insert(number);
            let (from, aside) = (self.pack(number), self.at.join(DAMAGED_PACKS));
            fs::create_dir_all(&aside)?;
            if from.exists() {
                files::point()?;
                fs::rename(&from, aside.join(pack))?;
                settle(&aside)?;
                settle(from.parent().unwrap_or(&self.at))?;
            }
        }
        Ok(())
    }

    /// Finds packs that are gone or too short. `part` of `parts` is read completely.
    pub fn check(&self, part: usize, parts: usize) -> io::Result<Vec<String>> {
        let mut ends = vec![0; self.packs.len()];
        for spot in self.known.iter().flat_map(HashMap::values) {
            if spot.pack != FILLING {
                let end = u64::from(spot.offset) + u64::from(spot.length);
                ends[spot.pack as usize] = end.max(ends[spot.pack as usize]);
            }
        }
        let mut damaged = Vec::new();
        for (number, end) in ends.into_iter().enumerate() {
            let path = self.pack(number as u32);
            let whole = match fs::metadata(&path) {
                _ if self.bad.contains(&(number as u32)) => false,
                Ok(info) if info.len() <= end => false,
                Ok(_)
                    if !self.changed.contains(&(number as u32))
                        && usize::from(self.packs[number][0]) % parts != part =>
                {
                    true
                }
                Ok(_) => {
                    let mut hash = Sha256::new();
                    io::copy(&mut File::open(&path)?, &mut hash)? > end
                        && <Id>::from(hash.finalize()) == self.packs[number]
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => false,
                Err(error) => return Err(error),
            };
            if !whole {
                damaged.push(hex(self.packs[number]));
            }
        }
        Ok(damaged)
    }
}

impl Drop for Repository {
    fn drop(&mut self) {
        self.release();
        let _ = self.directory.unlock();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lock_ends_with_the_program_that_wrote_it() {
        let root = crate::fake::Folder::new("locks");
        let repository = Repository::create(&root.join("history"), "secret").unwrap();
        let mut child = std::process::Command::new("true").spawn().unwrap();
        child.wait().unwrap();
        let (host, boot) = &repository.here;
        let dead = |host: &str, boot: &str, process: u32| {
            repository.is_dead(&json!({ "hostname": host, "boot": boot, "pid": process }))
        };
        assert!(dead(host, boot, child.id()));
        assert!(dead(host, "an earlier one", 1));
        assert!(!dead(host, boot, 1));
        assert!(!dead("another server", "an earlier one", child.id()));
        assert!(!repository.is_dead(&json!({ "hostname": host, "pid": child.id() })));
    }

    #[test]
    fn setup_respects_a_creator_and_a_reader_prevents_cleanup() {
        let root = crate::fake::Folder::new("ownership");
        let at = root.join("history");
        fs::create_dir(&at).unwrap();
        let owner = File::open(&at).unwrap();
        owner.try_lock().unwrap();
        assert!(Repository::create(&at, "other").is_err());
        assert!(!Repository::exists(&at));
        drop(owner);
        let reader = Repository::create(&at, "secret").unwrap();
        let prune = || {
            std::process::Command::new("flock")
                .arg("-n")
                .arg(&at)
                .arg("true")
                .status()
                .unwrap()
                .success()
        };
        assert!(!prune());
        let mut writer = Repository::work_on(&at, "secret").unwrap();
        assert!(writer.clean().is_err());
        drop(reader);
        assert!(!prune());
        writer.clean().unwrap();
        drop(writer);
        assert!(prune());
    }

    #[test]
    fn a_reader_never_loses_a_sound_duplicate() {
        let root = crate::fake::Folder::new("duplicate");
        let at = root.join("history");
        let mut repo = Repository::create(&at, "secret").unwrap();
        let data = b"one good copy";
        let id = repo.add(Kind::Data, data).unwrap();
        repo.flush().unwrap();
        repo.known[Kind::Data as usize].remove(&id);
        repo.add(Kind::Data, data).unwrap();
        repo.flush().unwrap();
        repo.refresh().unwrap();
        let file = repo.pack(repo.known[Kind::Data as usize][&id].pack);
        let mut bytes = fs::read(&file).unwrap();
        bytes[0] ^= 1;
        fs::write(file, bytes).unwrap();
        repo.refresh().unwrap();
        assert_eq!(repo.piece(Kind::Data, &id).unwrap(), data);
    }

    #[test]
    fn a_disconnected_history_never_writes_to_the_empty_mountpoint() {
        let root = crate::fake::Folder::new("unplug");
        let at = root.join("history");
        let mut repo = Repository::create(&at, "secret").unwrap();
        repo.add(Kind::Data, b"changed").unwrap();
        fs::rename(&at, root.join("away")).unwrap();
        fs::create_dir(&at).unwrap();
        assert!(repo.flush().is_err());
        assert!(fs::read_dir(at).unwrap().next().is_none());
    }

    #[test]
    fn a_fresh_backup_replaces_a_corrupt_piece() {
        let root = crate::fake::Folder::new("damaged-piece");
        let at = root.join("history");
        let mut repo = Repository::create(&at, "secret").unwrap();
        let data = b"original";
        let id = repo.add(Kind::Data, data).unwrap();
        repo.flush().unwrap();
        let file = repo
            .pack(repo.known[Kind::Data as usize][&id].pack)
            .canonicalize()
            .unwrap();
        drop(repo);
        let mut bytes = fs::read(&file).unwrap();
        bytes[0] ^= 1;
        fs::write(file, bytes).unwrap();
        let mut repo = Repository::work_on(&at, "secret").unwrap();
        repo.add(Kind::Data, data).unwrap();
        repo.flush().unwrap();
        drop(repo);
        assert_eq!(
            Repository::open(&at, "secret").unwrap().piece(Kind::Data, &id).unwrap(),
            data
        );
    }
}
