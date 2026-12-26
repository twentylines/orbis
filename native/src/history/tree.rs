//! Files and directories on their way into the history and back.

use std::collections::{BTreeSet, HashMap};
use std::ffi::{CString, OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Seek, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::chunks::Chunker;
use super::moment;
use super::repository::{DAMAGED, Id, Kind, Repository, id};
use crate::archive::{self, Entry};
use crate::base64;
use crate::files;
use crate::http::invalid;
use crate::package::hex;
use crate::tls::unbase64;

/// Go keeps the kind of a file and its special permissions in other bits than Linux.
const DIRECTORY: u32 = 1 << 31;
const LINK: u32 = 1 << 27;
const SPECIAL: [(u32, u32); 3] = [(0o4000, 1 << 23), (0o2000, 1 << 22), (0o1000, 1 << 20)];
/// The clock of a file system can lag behind the real one.
const LAG: i64 = 2;
const MOST_PROBLEMS: usize = 100;
/// Zeros of at least this size become a hole.
const HOLE: usize = 64 << 10;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Attribute {
    name: String,
    #[serde(default)]
    value: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct Node {
    name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    mode: u32,
    #[serde(default)]
    pub mtime: String,
    #[serde(default)]
    atime: String,
    #[serde(default)]
    ctime: String,
    #[serde(default)]
    uid: u32,
    #[serde(default)]
    gid: u32,
    #[serde(default)]
    inode: u64,
    #[serde(default)]
    device_id: u64,
    #[serde(default, skip_serializing_if = "none")]
    pub size: u64,
    #[serde(default, skip_serializing_if = "none")]
    links: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    linktarget: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    linktarget_raw: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    extended_attributes: Vec<Attribute>,
    #[serde(default)]
    content: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subtree: Option<String>,
}

fn none(value: &u64) -> bool {
    *value == 0
}

#[derive(Default, Deserialize, Serialize)]
struct Tree {
    #[serde(default)]
    nodes: Vec<Node>,
}

/// Names are written like strings in Go, because not every name is text.
fn quote(name: &OsStr) -> String {
    let mut text = String::new();
    for part in name.as_bytes().utf8_chunks() {
        for letter in part.valid().chars() {
            match letter {
                '\\' | '"' => text.extend(['\\', letter]),
                _ if letter.is_ascii_control() => text.push_str(&format!("\\x{:02x}", u32::from(letter))),
                _ => text.push(letter),
            }
        }
        for byte in part.invalid() {
            text.push_str(&format!("\\x{byte:02x}"));
        }
    }
    text
}

fn unquote(text: &str) -> Option<OsString> {
    let mut name = Vec::new();
    let mut letters = text.chars();
    while let Some(letter) = letters.next() {
        if letter != '\\' {
            name.extend(letter.encode_utf8(&mut [0; 4]).bytes());
            continue;
        }
        let kind = letters.next()?;
        let mut number = |digits: usize| {
            let text: String = letters.by_ref().take(digits).collect();
            (text.len() == digits).then(|| u32::from_str_radix(&text, 16).ok())?
        };
        match kind {
            'x' => name.push(number(2)? as u8),
            'u' => name.extend(char::from_u32(number(4)?)?.encode_utf8(&mut [0; 4]).bytes()),
            'U' => name.extend(char::from_u32(number(8)?)?.encode_utf8(&mut [0; 4]).bytes()),
            'a' => name.push(7),
            'b' => name.push(8),
            't' => name.push(9),
            'n' => name.push(10),
            'v' => name.push(11),
            'f' => name.push(12),
            'r' => name.push(13),
            '\\' | '"' | '\'' => name.push(kind as u8),
            _ => return None,
        }
    }
    Some(OsString::from_vec(name))
}

impl Node {
    /// Its name, unless that would lead somewhere else.
    pub fn name(&self) -> io::Result<OsString> {
        unquote(&self.name)
            .filter(|name| !matches!(name.as_bytes(), b"" | b"." | b"..") && !name.as_bytes().contains(&b'/'))
            .filter(|name| !name.as_bytes().contains(&0))
            .ok_or_else(|| invalid(DAMAGED))
    }

    pub fn subtree(&self) -> io::Result<Id> {
        id(self.subtree.as_deref().unwrap_or_default())
    }

    pub fn pieces(&self) -> impl Iterator<Item = io::Result<Id>> {
        self.content.iter().flatten().map(|piece| id(piece))
    }

    /// Its permissions as Linux writes them.
    fn permissions(&self) -> u32 {
        let special = SPECIAL.iter().filter(|(_, go)| self.mode & go != 0);
        self.mode & 0o777 | special.map(|(linux, _)| linux).sum::<u32>()
    }

    /// When it was changed last, in seconds.
    pub fn changed(&self) -> i64 {
        moment::read(&self.mtime).unwrap_or_default().0
    }

    fn target(&self) -> io::Result<OsString> {
        Ok(match &self.linktarget_raw {
            Some(raw) => OsString::from_vec(unbase64(raw).ok_or_else(|| invalid(DAMAGED))?),
            None => OsString::from(&self.linktarget),
        })
    }

    /// As a part of an archive. Nothing for what archives do not hold.
    pub fn entry(&self, path: PathBuf) -> io::Result<Option<Entry>> {
        let (kind, size, target) = match self.kind.as_str() {
            "dir" => (archive::Kind::Directory, 0, PathBuf::new()),
            "file" => (archive::Kind::File, self.size, PathBuf::new()),
            "symlink" => (archive::Kind::Link, 0, self.target()?.into()),
            _ => return Ok(None),
        };
        Ok(Some(Entry {
            path,
            kind,
            size,
            mode: self.permissions(),
            owner: self.uid,
            group: self.gid,
            changed: self.changed(),
            target,
        }))
    }

    fn of(name: &OsStr, info: &fs::Metadata) -> Self {
        let special = SPECIAL.iter().filter(|(linux, _)| info.mode() & linux != 0);
        let changed = moment::write(info.mtime(), info.mtime_nsec() as u32);
        Self {
            name: quote(name),
            mode: info.mode() & 0o777 | special.map(|(_, go)| go).sum::<u32>(),
            // Reading a file changes this time, and nobody needs it back.
            atime: changed.clone(),
            mtime: changed,
            ctime: moment::write(info.ctime(), info.ctime_nsec() as u32),
            uid: info.uid(),
            gid: info.gid(),
            inode: info.ino(),
            device_id: info.dev(),
            ..Self::default()
        }
    }

    fn same(&self, new: &Self) -> bool {
        self.kind == new.kind
            && self.content.is_some()
            && (self.size, self.inode, &self.mtime, &self.ctime) == (new.size, new.inode, &new.mtime, &new.ctime)
    }
}

fn path_text(path: &Path) -> io::Result<CString> {
    Ok(CString::new(path.as_os_str().as_bytes())?)
}

fn answer(size: isize) -> io::Result<usize> {
    usize::try_from(size).map_err(|_| io::Error::last_os_error())
}

/// Asks for the size first, and again if it grew in between.
fn grown(mut ask: impl FnMut(*mut u8, usize) -> isize) -> io::Result<Vec<u8>> {
    loop {
        let mut value = vec![0; answer(ask(std::ptr::null_mut(), 0))?];
        if value.is_empty() {
            return Ok(value);
        }
        match answer(ask(value.as_mut_ptr(), value.len())) {
            Err(error) if error.raw_os_error() == Some(libc::ERANGE) => {}
            size => {
                value.truncate(size?);
                return Ok(value);
            }
        }
    }
}

fn attributes(path: &Path) -> io::Result<Vec<Attribute>> {
    let path = path_text(path)?;
    let list = match grown(|to, size| unsafe { libc::llistxattr(path.as_ptr(), to.cast(), size) }) {
        Err(error) if error.raw_os_error() == Some(libc::ENOTSUP) => return Ok(Vec::new()),
        list => list?,
    };
    let mut found = Vec::new();
    for name in list.split(|byte| *byte == 0).filter(|name| !name.is_empty()) {
        let key = CString::new(name)?;
        let value = grown(|to, size| unsafe { libc::lgetxattr(path.as_ptr(), key.as_ptr(), to.cast(), size) });
        // Some disappear, and some are not for everybody.
        if let (Ok(value), Ok(name)) = (value, std::str::from_utf8(name)) {
            found.push(Attribute {
                name: name.to_owned(),
                value: Some(base64::encode(&value, base64::LETTERS, "=")),
            });
        }
    }
    found.sort_by(|one, other| one.name.cmp(&other.name));
    Ok(found)
}

/// Writes out what programs changed in memory, so that every later change gets a new time.
fn settle(path: &Path) -> io::Result<()> {
    let directory = File::open(path)?;
    match unsafe { libc::syncfs(directory.as_raw_fd()) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// What goes into a snapshot, by the name it has there.
pub enum Root<'a> {
    /// A directory or a file, also if a link leads there.
    Path(&'a Path),
    Text(&'a [u8]),
}

/// An earlier reading of the same places.
#[derive(Clone, Copy, Debug)]
pub struct Before {
    pub tree: Id,
    /// When it began, in seconds. What changed since then is read again.
    pub since: i64,
}

pub struct Saver<'a> {
    pub repository: &'a mut Repository,
    /// Leaves this out.
    pub skip: &'a dyn Fn(&Path) -> bool,
    /// Hears how many bytes are done, and can stop the work.
    pub progress: &'a mut dyn FnMut(u64) -> io::Result<()>,
    pub chunker: Chunker,
    pub since: i64,
    pub bytes: u64,
    /// The file systems that were written out. None if no program writes there.
    settled: Option<BTreeSet<u64>>,
    /// One of them could not be, so the times of its files prove nothing.
    unsettled: bool,
    /// Directories that links lead to. Only the links themselves were kept.
    pub linked: BTreeSet<PathBuf>,
    /// What could not be read, and why.
    pub problems: Vec<String>,
    pub unread: usize,
}

impl<'a> Saver<'a> {
    pub fn new(
        repository: &'a mut Repository,
        skip: &'a dyn Fn(&Path) -> bool,
        progress: &'a mut dyn FnMut(u64) -> io::Result<()>,
    ) -> Self {
        Self {
            chunker: repository.chunker(),
            repository,
            skip,
            progress,
            since: 0,
            bytes: 0,
            settled: None,
            unsettled: false,
            linked: BTreeSet::new(),
            problems: Vec::new(),
            unread: 0,
        }
    }

    /// One unreadable file must not cost all the others.
    fn problem(&mut self, path: &Path, error: &io::Error) {
        self.unread += 1;
        if self.problems.len() < MOST_PROBLEMS {
            self.problems.push(format!("{}: {error}", path.display()));
        }
    }

    /// Reads everything that is not known from `before`. The result can be the `before` of the next reading.
    /// `running` is for places where programs still write.
    pub fn save(&mut self, roots: &[(&str, Root)], before: Option<Before>, running: bool) -> io::Result<Before> {
        for (_, root) in roots.iter().filter(|_| running) {
            if let Root::Path(path) = root
                && let Err(error) = settle(path)
                && error.kind() != io::ErrorKind::NotFound
            {
                return Err(error);
            }
        }
        self.settled = running.then(BTreeSet::new);
        self.unsettled = false;
        let began = files::clock().as_secs() as i64;
        self.since = before.map_or(i64::MIN, |before| before.since - LAG);
        let mut old = match before {
            Some(before) => self.nodes(&before.tree),
            None => HashMap::new(),
        };
        let mut nodes = Vec::new();
        for (name, root) in roots {
            let old = old.remove(&quote(OsStr::new(name)));
            match root {
                Root::Path(path) => nodes.extend(self.node(&files::real(path), OsStr::new(name), old)?),
                Root::Text(text) => {
                    let piece = self.repository.add(Kind::Data, text)?;
                    nodes.push(Node {
                        name: quote(OsStr::new(name)),
                        kind: "file".to_owned(),
                        mode: 0o600,
                        mtime: moment::write(began, 0),
                        atime: moment::write(began, 0),
                        ctime: moment::write(began, 0),
                        size: text.len() as u64,
                        links: 1,
                        content: Some(vec![hex(piece)]),
                        ..Node::default()
                    });
                }
            }
        }
        nodes.sort_by_cached_key(|node| unquote(&node.name));
        let tree = self.tree(nodes)?;
        let since = if self.unsettled { i64::MIN + LAG } else { began };
        Ok(Before { tree, since })
    }

    fn tree(&mut self, nodes: Vec<Node>) -> io::Result<Id> {
        let mut text = serde_json::to_vec(&Tree { nodes })?;
        text.push(b'\n');
        self.repository.add(Kind::Tree, &text)
    }

    /// An earlier tree only saves time, so it does not matter if it is damaged.
    fn nodes(&self, tree: &Id) -> HashMap<String, Node> {
        let nodes = list(self.repository, tree).unwrap_or_default();
        nodes.into_iter().map(|node| (node.name.clone(), node)).collect()
    }

    fn node(&mut self, path: &Path, name: &OsStr, old: Option<Node>) -> io::Result<Option<Node>> {
        let looked = fs::symlink_metadata(path).and_then(|info| Ok((attributes(path)?, info)));
        let (extended, info) = match looked {
            Ok(found) => found,
            Err(error) => {
                self.problem(path, &error);
                return Ok(None);
            }
        };
        if (info.dev(), info.ino()) == self.repository.identity {
            return Ok(None);
        }
        let mut node = Node::of(name, &info);
        node.extended_attributes = extended;
        let kind = info.file_type();
        // Another drive can be mounted anywhere below, also as a single file, and writing out the first one leaves it alone.
        if (kind.is_dir() || kind.is_file())
            && self.settled.as_mut().is_some_and(|known| known.insert(info.dev()))
            && settle(path).is_err()
        {
            self.unsettled = true;
        }
        if kind.is_dir() {
            node.kind = "dir".to_owned();
            node.mode |= DIRECTORY;
            let mut names = match fs::read_dir(path).and_then(|items| {
                items
                    .map(|item| item.map(|item| item.file_name()))
                    .collect::<io::Result<Vec<_>>>()
            }) {
                Ok(names) => names,
                Err(error) => {
                    self.problem(path, &error);
                    return Ok(None);
                }
            };
            names.sort_unstable();
            let mut known = match old.and_then(|old| old.subtree().ok()) {
                Some(tree) => self.nodes(&tree),
                None => HashMap::new(),
            };
            let mut nodes = Vec::with_capacity(names.len());
            for name in names {
                let path = path.join(&name);
                if !(self.skip)(&path) {
                    nodes.extend(self.node(&path, &name, known.remove(&quote(&name)))?);
                }
            }
            node.subtree = Some(hex(self.tree(nodes)?));
        } else if kind.is_symlink() {
            node.kind = "symlink".to_owned();
            node.mode |= LINK;
            node.links = info.nlink();
            let target = match fs::read_link(path) {
                Ok(target) => target,
                Err(error) => {
                    self.problem(path, &error);
                    return Ok(None);
                }
            };
            node.linktarget = target.to_string_lossy().into_owned();
            if target.to_str().is_none() {
                let raw = base64::encode(target.as_os_str().as_bytes(), base64::LETTERS, "=");
                node.linktarget_raw = Some(raw);
            }
            if let Ok(target) = path.canonicalize()
                && target.is_dir()
            {
                self.linked.insert(target);
            }
        } else if kind.is_file() {
            node.kind = "file".to_owned();
            node.links = info.nlink();
            node.size = info.len();
            let known = old.filter(|old| old.same(&node) && info.ctime() < self.since);
            let known = known.filter(|old| {
                let has = |piece: io::Result<Id>| piece.is_ok_and(|piece| self.repository.reusable(&piece));
                old.pieces().all(has)
            });
            if let Some(known) = known {
                node.content = known.content;
                self.bytes += node.size;
            } else {
                match self.contents(path)? {
                    Ok((pieces, size)) => {
                        node.content = Some(pieces);
                        node.size = size;
                    }
                    Err(error) => {
                        self.problem(path, &error);
                        return Ok(None);
                    }
                }
            }
            (self.progress)(self.bytes)?;
            self.repository.alive()?;
        } else {
            // Sockets, pipes and devices belong to running programs.
            return Ok(None);
        }
        Ok(Some(node))
    }

    fn contents(&mut self, path: &Path) -> io::Result<io::Result<(Vec<String>, u64)>> {
        let flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
        let file = match OpenOptions::new().read(true).custom_flags(flags).open(path) {
            Ok(file) => file,
            Err(error) => return Ok(Err(error)),
        };
        let mut pieces = Vec::new();
        let (repository, progress, bytes) = (&mut *self.repository, &mut *self.progress, &mut self.bytes);
        let result = self.chunker.each(file, |piece| {
            pieces.push(hex(repository.add(Kind::Data, piece)?));
            *bytes += piece.len() as u64;
            progress(*bytes)
        })?;
        Ok(result.map(|size| (pieces, size)))
    }
}

pub fn list(repository: &Repository, tree: &Id) -> io::Result<Vec<Node>> {
    let text = repository.piece(Kind::Tree, tree)?;
    let tree: Tree = serde_json::from_slice(&text).map_err(|_| invalid(DAMAGED))?;
    Ok(tree.nodes)
}

/// What is at this path.
pub fn find(repository: &Repository, tree: &Id, path: &Path) -> io::Result<Option<Node>> {
    let mut parts = path.iter().peekable();
    let mut tree = *tree;
    while let Some(part) = parts.next() {
        let name = quote(part);
        let found = list(repository, &tree)?
            .into_iter()
            .find(|node| node.name == name || node.name().is_ok_and(|other| other == part));
        match found {
            Some(node) if parts.peek().is_none() => return Ok(Some(node)),
            Some(node) if node.kind == "dir" => tree = node.subtree()?,
            _ => return Ok(None),
        }
    }
    Ok(None)
}

/// The contents of one file.
pub fn read(repository: &Repository, node: &Node, mut out: impl Write) -> io::Result<()> {
    for piece in node.pieces() {
        out.write_all(&repository.piece(Kind::Data, &piece?)?)?;
    }
    Ok(())
}

/// Whether more than empty directories is below this.
pub fn holds(repository: &Repository, tree: &Id) -> io::Result<bool> {
    for node in list(repository, tree)? {
        if node.kind != "dir" || holds(repository, &node.subtree()?)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// How much all files below this hold.
pub fn size(repository: &Repository, tree: &Id) -> io::Result<u64> {
    let mut bytes = 0;
    for node in list(repository, tree)? {
        bytes += match node.kind.as_str() {
            "dir" => size(repository, &node.subtree()?)?,
            _ => node.size,
        };
    }
    Ok(bytes)
}

pub struct Restorer<'a> {
    pub repository: &'a Repository,
    pub progress: &'a mut dyn FnMut(u64) -> io::Result<()>,
    pub bytes: u64,
    /// Attributes this disk does not know, for example.
    pub problems: Vec<String>,
    names: HashMap<(u64, u64, String), PathBuf>,
}

impl<'a> Restorer<'a> {
    pub fn new(repository: &'a Repository, progress: &'a mut dyn FnMut(u64) -> io::Result<()>) -> Self {
        Self {
            repository,
            progress,
            bytes: 0,
            problems: Vec::new(),
            names: HashMap::new(),
        }
    }

    /// Puts it there under the given name. Nothing may be there yet, and only root may reach the directory.
    pub fn place(&mut self, node: &Node, to: &Path) -> io::Result<()> {
        match node.kind.as_str() {
            "dir" => {
                fs::create_dir(to)?;
                fs::set_permissions(to, fs::Permissions::from_mode(0o700))?;
                for child in list(self.repository, &node.subtree()?)? {
                    self.place(&child, &to.join(child.name()?))?;
                }
            }
            "symlink" => {
                symlink(node.target()?, to)?;
            }
            "file" => {
                // The number of a deleted file is used again, so its time has to be the same as well.
                let key = (node.device_id, node.inode, node.ctime.clone());
                if node.links > 1 {
                    if let Some(first) = self.names.get(&key)
                        && fs::hard_link(first, to).is_ok()
                    {
                        return Ok(());
                    }
                    self.names.insert(key, to.to_owned());
                }
                self.file(node, to)?;
            }
            _ => return Ok(()),
        }
        self.finish(node, to)
    }

    fn file(&mut self, node: &Node, to: &Path) -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(to)?;
        let mut size = 0;
        for piece in node.pieces() {
            let piece = self.repository.piece(Kind::Data, &piece?)?;
            for part in piece.chunks(HOLE) {
                if part.len() == HOLE && part.iter().all(|byte| *byte == 0) {
                    file.seek_relative(HOLE as i64)?;
                } else {
                    file.write_all(part)?;
                }
            }
            size += piece.len() as u64;
            self.bytes += piece.len() as u64;
            (self.progress)(self.bytes)?;
        }
        if size != node.size {
            return Err(invalid(DAMAGED));
        }
        file.set_len(size)
    }

    /// Directories come after what is in them, because filling them changes their time.
    fn finish(&mut self, node: &Node, to: &Path) -> io::Result<()> {
        let path = path_text(to)?;
        let checked = |code: i32| match code {
            0 => Ok(()),
            _ => Err(io::Error::last_os_error()),
        };
        // Changing the owner clears special permissions, so those follow.
        std::os::unix::fs::lchown(to, Some(node.uid), Some(node.gid))?;
        for attribute in &node.extended_attributes {
            let name = CString::new(attribute.name.as_str())?;
            let value = attribute.value.as_deref().map_or(Some(Vec::new()), unbase64);
            let value = value.ok_or_else(|| invalid(DAMAGED))?;
            let done = checked(unsafe {
                libc::lsetxattr(path.as_ptr(), name.as_ptr(), value.as_ptr().cast(), value.len(), 0)
            });
            if let Err(error) = done
                && self.problems.len() < MOST_PROBLEMS
            {
                self.problems
                    .push(format!("{}: {}: {error}", to.display(), attribute.name));
            }
        }
        if node.kind != "symlink" {
            fs::set_permissions(to, fs::Permissions::from_mode(node.permissions()))?;
        }
        let (seconds, nanos) = moment::read(&node.mtime).ok_or_else(|| invalid(DAMAGED))?;
        let mut time: libc::timespec = unsafe { std::mem::zeroed() };
        time.tv_sec = seconds as _;
        time.tv_nsec = nanos as _;
        checked(unsafe {
            libc::utimensat(
                libc::AT_FDCWD,
                path.as_ptr(),
                [time, time].as_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        })
    }
}
