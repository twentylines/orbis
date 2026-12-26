//! The archive inside a backup: an ordinary tar file with every owner, permission, time and link.

use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt, symlink};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use crate::files;
use crate::http::invalid;

pub const BLOCK: usize = 512;
pub const DAMAGED: &str = "This backup file is damaged or not complete.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    File,
    Directory,
    Link,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub path: PathBuf,
    pub kind: Kind,
    pub size: u64,
    pub mode: u32,
    pub owner: u32,
    pub group: u32,
    pub changed: i64,
    pub target: PathBuf,
}

impl Entry {
    pub fn file(path: &str, size: u64) -> Self {
        Self {
            path: path.into(),
            kind: Kind::File,
            size,
            mode: 0o600,
            owner: 0,
            group: 0,
            changed: 0,
            target: PathBuf::new(),
        }
    }

    /// Sockets, pipes and devices belong to running programs and are left out.
    fn of(path: PathBuf, from: &Path, info: &fs::Metadata) -> io::Result<Option<Self>> {
        let kind = match info.file_type() {
            kind if kind.is_file() => Kind::File,
            kind if kind.is_dir() => Kind::Directory,
            kind if kind.is_symlink() => Kind::Link,
            _ => return Ok(None),
        };
        Ok(Some(Self {
            path,
            kind,
            size: if kind == Kind::File { info.len() } else { 0 },
            mode: info.mode() & 0o7777,
            owner: info.uid(),
            group: info.gid(),
            changed: info.mtime(),
            target: if kind == Kind::Link {
                fs::read_link(from)?
            } else {
                PathBuf::new()
            },
        }))
    }
}

pub fn padding(size: u64) -> usize {
    ((BLOCK as u64 - size % BLOCK as u64) % BLOCK as u64) as usize
}

pub fn block(entry: &Entry, kind: u8, size: u64) -> [u8; BLOCK] {
    let mut block = [0; BLOCK];
    let mut put = |at: usize, text: &[u8]| block[at..at + text.len()].copy_from_slice(text);
    let octal = |value: u64, width: usize| format!("{value:0width$o}\0").into_bytes();
    let short = |path: &Path, limit: usize| {
        let bytes = path.as_os_str().as_bytes();
        bytes[..bytes.len().min(limit)].to_vec()
    };
    put(0, &short(&entry.path, 100));
    put(100, &octal(u64::from(entry.mode), 7));
    put(108, &octal(u64::from(entry.owner) & 0o7777777, 7));
    put(116, &octal(u64::from(entry.group) & 0o7777777, 7));
    put(124, &octal(size & 0o77777777777, 11));
    put(136, &octal(entry.changed.clamp(0, 0o77777777777) as u64, 11));
    put(148, b"        ");
    put(156, &[kind]);
    put(157, &short(&entry.target, 100));
    put(257, b"ustar\x0000");
    let sum: u64 = block.iter().map(|byte| u64::from(*byte)).sum();
    block[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    block
}

/// `length key=value\n`, where the length counts itself.
fn note(key: &str, value: &[u8]) -> Vec<u8> {
    let rest = key.len() + value.len() + 3;
    let mut length = rest + 1;
    while length != rest + length.to_string().len() {
        length = rest + length.to_string().len();
    }
    [format!("{length} {key}=").as_bytes(), value, b"\n"].concat()
}

pub fn read_error(path: &Path, error: io::Error) -> io::Error {
    io::Error::new(
        error.kind(),
        format!(
            "Cannot read {}. Check the disk and permissions, then try again. {error}",
            path.display()
        ),
    )
}

fn entries<T>(path: &Path, items: impl Iterator<Item = io::Result<T>>) -> io::Result<Vec<T>> {
    items
        .collect::<io::Result<_>>()
        .map_err(|error| read_error(path, error))
}

pub fn directory(path: &Path) -> io::Result<Vec<fs::DirEntry>> {
    entries(path, fs::read_dir(path).map_err(|error| read_error(path, error))?)
}

pub struct Packer<W: Write> {
    output: W,
    pub bytes: u64,
    /// Directories that links lead to. Only the links themselves were added.
    pub linked: BTreeSet<PathBuf>,
    pub uncovered: BTreeSet<PathBuf>,
    pub exclude: Option<(u64, u64)>,
}

impl<W: Write> Packer<W> {
    pub fn new(output: W) -> Self {
        Self {
            output,
            bytes: 0,
            linked: BTreeSet::new(),
            uncovered: BTreeSet::new(),
            exclude: None,
        }
    }

    fn head(&mut self, entry: &Entry) -> io::Result<()> {
        let mut notes = Vec::new();
        let (path, target) = (entry.path.as_os_str().as_bytes(), entry.target.as_os_str().as_bytes());
        if path.len() > 100 {
            notes.extend(note("path", path));
        }
        if target.len() > 100 {
            notes.extend(note("linkpath", target));
        }
        for (key, value, limit) in [
            ("size", entry.size, 0o77777777777),
            ("uid", u64::from(entry.owner), 0o7777777),
            ("gid", u64::from(entry.group), 0o7777777),
        ] {
            if value > limit {
                notes.extend(note(key, value.to_string().as_bytes()));
            }
        }
        if !notes.is_empty() {
            self.output
                .write_all(&block(&Entry::file("note", 0), b'x', notes.len() as u64))?;
            self.output.write_all(&notes)?;
            self.output.write_all(&[0; BLOCK][..padding(notes.len() as u64)])?;
        }
        let kind = match entry.kind {
            Kind::File => b'0',
            Kind::Directory => b'5',
            Kind::Link => b'2',
        };
        self.output.write_all(&block(entry, kind, entry.size))
    }

    /// A file that shrinks or grows meanwhile keeps the size it was announced with.
    pub fn add(&mut self, entry: &Entry, source: impl Read) -> io::Result<()> {
        self.head(entry)?;
        let copied = io::copy(&mut source.take(entry.size), &mut self.output)?;
        io::copy(&mut io::repeat(0).take(entry.size - copied), &mut self.output)?;
        self.output.write_all(&[0; BLOCK][..padding(entry.size)])?;
        if entry.kind == Kind::File && !self.uncovered.is_empty() {
            for path in entry.path.ancestors() {
                self.uncovered.remove(path);
            }
        }
        self.bytes += entry.size;
        Ok(())
    }

    /// Adds a file or everything below a directory, also if a link leads there. What disappears meanwhile is left out.
    pub fn tree(
        &mut self,
        from: &Path,
        to: &Path,
        skip: &dyn Fn(&Path) -> bool,
        progress: &mut dyn FnMut(u64),
    ) -> io::Result<()> {
        self.branch(&files::real(from), to, skip, progress)
    }

    fn branch(
        &mut self,
        from: &Path,
        to: &Path,
        skip: &dyn Fn(&Path) -> bool,
        progress: &mut dyn FnMut(u64),
    ) -> io::Result<()> {
        let gone = |error: &io::Error| error.kind() == io::ErrorKind::NotFound;
        let info = match fs::symlink_metadata(from) {
            Ok(info) => info,
            Err(error) if gone(&error) => return Ok(()),
            Err(error) => return Err(read_error(from, error)),
        };
        if self.exclude == Some((info.dev(), info.ino())) {
            return Ok(());
        }
        let mut entry = match Entry::of(to.to_owned(), from, &info) {
            Ok(Some(entry)) => entry,
            Ok(None) => return Ok(()),
            Err(error) if gone(&error) => return Ok(()),
            Err(error) => return Err(read_error(from, error)),
        };
        if entry.kind != Kind::File {
            self.add(&entry, io::empty())?;
        }
        if entry.kind == Kind::Link
            && let Ok(target) = from.canonicalize()
            && target.is_dir()
        {
            self.linked.insert(target);
        }
        if entry.kind == Kind::File {
            let flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
            let file = match OpenOptions::new().read(true).custom_flags(flags).open(from) {
                Ok(file) => file,
                Err(error) if gone(&error) => return Ok(()),
                Err(error) => return Err(read_error(from, error)),
            };
            entry.size = file.metadata().map_err(|error| read_error(from, error))?.len();
            self.add(&entry, file)
                .map_err(|error| io::Error::new(error.kind(), format!("{}: {error}", from.display())))?;
            progress(self.bytes);
        }
        if entry.kind == Kind::Directory {
            let mut items = directory(from)?;
            items.sort_by_cached_key(|item| item.file_name());
            for item in items {
                let name = item.file_name();
                let next = from.join(&name);
                if !skip(&next) {
                    self.branch(&next, &to.join(&name), skip, progress)?;
                }
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<W> {
        self.output.write_all(&[0; BLOCK * 2])?;
        Ok(self.output)
    }
}

pub fn number(field: &[u8]) -> io::Result<u64> {
    if field[0] & 0x80 != 0 {
        let (top, rest) = (u64::from(field[0] & 0x7f), &field[1..]);
        return rest
            .iter()
            .try_fold(top, |sum, byte| Some(sum.checked_mul(256)? + u64::from(*byte)))
            .ok_or_else(|| invalid(DAMAGED));
    }
    let text = std::str::from_utf8(field).map_err(|_| invalid(DAMAGED))?;
    let text = text.trim_matches(['\0', ' ']);
    if text.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(text, 8).map_err(|_| invalid(DAMAGED))
}

pub fn words(field: &[u8]) -> Vec<u8> {
    field.split(|byte| *byte == 0).next().unwrap_or_default().to_vec()
}

fn cut(bytes: &[u8], mark: u8) -> Option<(&[u8], &[u8])> {
    let at = bytes.iter().position(|byte| *byte == mark)?;
    Some((&bytes[..at], &bytes[at + 1..]))
}

fn decimal(text: &[u8]) -> Option<u64> {
    std::str::from_utf8(text).ok()?.parse().ok()
}

/// The first of the notes as key and value, and the notes after it.
fn read_note(notes: &[u8]) -> Option<(&[u8], &[u8], &[u8])> {
    let digits = cut(notes, b' ')?.0;
    let length = usize::try_from(decimal(digits)?).ok()?;
    let rest = notes.get(length..)?;
    let (key, value) = cut(notes.get(digits.len() + 1..length.checked_sub(1)?)?, b'=')?;
    Some((key, value, rest))
}

/// Only plain names below the archive. Nothing in a backup can point anywhere else.
fn plain(path: Vec<u8>) -> io::Result<PathBuf> {
    let path = PathBuf::from(std::ffi::OsString::from_vec(path));
    let mut clean = PathBuf::new();
    for part in path.components() {
        match part {
            Component::Normal(name) => clean.push(name),
            Component::CurDir => {}
            _ => return Err(invalid(DAMAGED)),
        }
    }
    Ok(clean)
}

pub struct Unpacker<R: Read> {
    source: R,
    left: u64,
    pad: usize,
}

/// Whether the header of a member adds up.
pub fn intact(block: &[u8; BLOCK]) -> bool {
    let sum = |(at, byte): (usize, &u8)| if (148..156).contains(&at) { 32 } else { u64::from(*byte) };
    number(&block[148..156]).is_ok_and(|expected| expected == block.iter().enumerate().map(sum).sum::<u64>())
}

impl<R: Read> Unpacker<R> {
    pub fn new(source: R) -> Self {
        Self {
            source,
            left: 0,
            pad: 0,
        }
    }

    fn exact(&mut self, size: u64) -> io::Result<Vec<u8>> {
        if size > 1 << 20 {
            return Err(invalid(DAMAGED));
        }
        let mut data = vec![0; size as usize + padding(size)];
        self.source.read_exact(&mut data)?;
        data.truncate(size as usize);
        Ok(data)
    }

    /// The next entry, whose content can then be read from this. Reads to the very end, where the seal is checked.
    pub fn advance(&mut self) -> io::Result<Option<Entry>> {
        let rest = self.left + self.pad as u64;
        if io::copy(&mut (&mut self.source).take(rest), &mut io::sink())? != rest {
            return Err(invalid(DAMAGED));
        }
        (self.left, self.pad) = (0, 0);
        let (mut path, mut target, mut sizes) = (None, None, [None; 3]);
        loop {
            let mut block = [0; BLOCK];
            self.source.read_exact(&mut block)?;
            if block.iter().all(|byte| *byte == 0) {
                io::copy(&mut self.source, &mut io::sink())?;
                return Ok(None);
            }
            if !intact(&block) {
                return Err(invalid(DAMAGED));
            }
            let size = number(&block[124..136])?;
            let kind = match block[156] {
                b'x' => {
                    let notes = self.exact(size)?;
                    let mut notes = &notes[..];
                    while !notes.is_empty() {
                        let (key, value, rest) = read_note(notes).ok_or_else(|| invalid(DAMAGED))?;
                        match key {
                            b"path" => path = Some(value.to_vec()),
                            b"linkpath" => target = Some(value.to_vec()),
                            b"size" => sizes[0] = decimal(value),
                            b"uid" => sizes[1] = decimal(value),
                            b"gid" => sizes[2] = decimal(value),
                            _ => {}
                        }
                        notes = rest;
                    }
                    continue;
                }
                b'L' => {
                    path = Some(words(&self.exact(size)?));
                    continue;
                }
                b'K' => {
                    target = Some(words(&self.exact(size)?));
                    continue;
                }
                b'g' => {
                    self.exact(size)?;
                    continue;
                }
                b'0' | 0 | b'7' => Kind::File,
                b'5' => Kind::Directory,
                b'2' => Kind::Link,
                _ => return Err(invalid(DAMAGED)),
            };
            let size = if kind == Kind::File {
                sizes[0].unwrap_or(size)
            } else {
                0
            };
            (self.left, self.pad) = (size, padding(size));
            let name = path.unwrap_or_else(|| match words(&block[345..500]) {
                prefix if prefix.is_empty() || &block[257..262] != b"ustar" => words(&block[..100]),
                prefix => [&prefix[..], b"/", &words(&block[..100])].concat(),
            });
            let whole = |value: u64| u32::try_from(value).map_err(|_| invalid(DAMAGED));
            return Ok(Some(Entry {
                path: plain(name)?,
                kind,
                size,
                mode: whole(number(&block[100..108])? & 0o7777)?,
                owner: whole(sizes[1].unwrap_or(number(&block[108..116])?))?,
                group: whole(sizes[2].unwrap_or(number(&block[116..124])?))?,
                changed: number(&block[136..148])? as i64,
                target: PathBuf::from(std::ffi::OsString::from_vec(
                    target.unwrap_or_else(|| words(&block[157..257])),
                )),
            }));
        }
    }

    /// Writes the current entry below a new directory that only root can reach.
    pub fn place(&mut self, entry: &Entry, below: &Path) -> io::Result<()> {
        let path = below.join(&entry.path);
        if let Some(parent) = path.parent() {
            // An earlier link in the archive must not lead out of the directory.
            let mut now = below.to_owned();
            for part in entry.path.parent().into_iter().flat_map(Path::components) {
                now.push(part);
                match fs::symlink_metadata(&now) {
                    Ok(info) if info.is_dir() => {}
                    Ok(_) => return Err(invalid(DAMAGED)),
                    Err(_) => break,
                }
            }
            fs::create_dir_all(parent)?;
        }
        match entry.kind {
            Kind::Directory => {
                if let Err(error) = fs::create_dir(&path)
                    && !fs::symlink_metadata(&path).is_ok_and(|info| info.is_dir())
                {
                    return Err(error);
                }
            }
            Kind::Link => symlink(&entry.target, &path)?,
            Kind::File => {
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&path)?;
                if io::copy(self, &mut file)? != entry.size {
                    return Err(invalid(DAMAGED));
                }
            }
        }
        Ok(())
    }
}

/// Gives a restored path its owner, permissions and time. Directories come last, because filling them changes their time.
pub fn finish(entry: &Entry, path: &Path) -> io::Result<()> {
    // Changing the owner clears special permissions, so those follow.
    std::os::unix::fs::lchown(path, Some(entry.owner), Some(entry.group))?;
    if entry.kind == Kind::Link {
        return Ok(());
    }
    fs::set_permissions(path, fs::Permissions::from_mode(entry.mode))?;
    let time = UNIX_EPOCH + Duration::from_secs(entry.changed.max(0) as u64);
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    File::set_modified(&file, time)
}

impl<R: Read> Read for Unpacker<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        let limit = out.len().min(usize::try_from(self.left).unwrap_or(usize::MAX));
        if limit == 0 {
            return Ok(0);
        }
        let count = self.source.read(&mut out[..limit])?;
        if count == 0 {
            return Err(invalid(DAMAGED));
        }
        self.left -= count as u64;
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Folder;

    fn lab(name: &str) -> Folder {
        let root = Folder::new(name);
        fs::create_dir_all(root.join("from")).unwrap();
        fs::create_dir_all(root.join("to")).unwrap();
        root
    }

    #[test]
    fn an_unreadable_directory_or_entry_names_its_folder() {
        let root = lab("read");
        let path = root.join("from/file");
        fs::write(&path, "x").unwrap();
        let items = [Ok(1), Err(io::Error::from_raw_os_error(libc::EIO)), Ok(2)];
        for error in [
            directory(&path).unwrap_err(),
            entries(&path, items.into_iter()).unwrap_err(),
        ] {
            assert!(error.to_string().contains(path.to_str().unwrap()));
        }
    }

    #[test]
    fn a_file_can_disappear_between_listing_and_opening() {
        let root = lab("vanishing");
        let from = root.join("from");
        fs::write(from.join("a"), "one").unwrap();
        fs::write(from.join("b"), "two").unwrap();
        let mut packer = Packer::new(Vec::new());
        packer
            .tree(&from, Path::new("data"), &|_| false, &mut |_| {
                fs::remove_file(from.join("b")).unwrap()
            })
            .unwrap();
        assert_eq!(packer.bytes, 3);
    }

    #[test]
    fn a_tree_comes_back_as_it_was() {
        let root = lab("tree");
        let from = root.join("from");
        let long = "a".repeat(90);
        fs::create_dir_all(from.join(&long).join(&long)).unwrap();
        fs::write(from.join(&long).join(&long).join("deep"), "deep").unwrap();
        fs::write(from.join("empty"), "").unwrap();
        fs::write(from.join("skipped"), "no").unwrap();
        fs::write(from.join("run"), vec![5; 1000]).unwrap();
        fs::set_permissions(from.join("run"), fs::Permissions::from_mode(0o4751)).unwrap();
        fs::set_permissions(from.join(&long), fs::Permissions::from_mode(0o700)).unwrap();
        symlink("../outside", from.join("link")).unwrap();
        symlink("b".repeat(200), from.join("long-link")).unwrap();
        std::os::unix::net::UnixListener::bind(from.join("socket")).unwrap();
        let time = UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        File::open(from.join("run")).unwrap().set_modified(time).unwrap();

        let mut packer = Packer::new(Vec::new());
        let skip = |path: &Path| path.ends_with("skipped");
        packer.tree(&from, Path::new("data"), &skip, &mut |_| {}).unwrap();
        assert_eq!(packer.bytes, 1004);
        let data = packer.finish().unwrap();
        fs::write(root.join("made.tar"), &data).unwrap();
        let listed = crate::systemd::run(
            "tar",
            &["-tf", root.join("made.tar").to_str().unwrap()],
            Duration::from_secs(5),
        );
        assert_eq!(listed.unwrap().lines().count(), 8, "other programs can read it");

        let mut unpacker = Unpacker::new(&data[..]);
        let mut all = Vec::new();
        while let Some(entry) = unpacker.advance().unwrap() {
            unpacker.place(&entry, &root.join("to")).unwrap();
            all.push(entry);
        }
        assert_eq!(all.iter().filter(|entry| entry.kind != Kind::Directory).count(), 5);
        for entry in all.iter().rev() {
            finish(entry, &root.join("to").join(&entry.path)).unwrap();
        }
        let to = root.join("to/data");
        assert_eq!(fs::read(to.join("run")).unwrap(), vec![5; 1000]);
        let info = fs::metadata(to.join("run")).unwrap();
        assert_eq!((info.mode() & 0o7777, info.modified().unwrap()), (0o4751, time));
        assert_eq!(fs::metadata(to.join(&long)).unwrap().mode() & 0o7777, 0o700);
        assert_eq!(
            fs::read_to_string(to.join(&long).join(&long).join("deep")).unwrap(),
            "deep"
        );
        assert_eq!(fs::read_link(to.join("link")).unwrap(), Path::new("../outside"));
        assert_eq!(fs::read_link(to.join("long-link")).unwrap().as_os_str().len(), 200);
        assert!(!to.join("skipped").exists() && !to.join("socket").exists());
    }

    #[test]
    fn reads_what_other_programs_pack() {
        let root = lab("other");
        let long = format!("{}/{}", "c".repeat(120), "d".repeat(120));
        fs::create_dir_all(root.join("from").join(&long)).unwrap();
        fs::write(root.join("from").join(&long).join("file"), "x").unwrap();
        for format in ["gnu", "pax", "posix"] {
            let file = root.join("other.tar");
            let from = root.join("from");
            let format = format!("--format={format}");
            let arguments = [
                &format,
                "-cf",
                file.to_str().unwrap(),
                "-C",
                from.to_str().unwrap(),
                ".",
            ];
            crate::systemd::run("tar", &arguments, Duration::from_secs(5)).unwrap();
            let data = fs::read(&file).unwrap();
            let mut unpacker = Unpacker::new(&data[..]);
            let mut found = false;
            while let Some(entry) = unpacker.advance().unwrap() {
                found |= entry.path == Path::new(&long).join("file") && entry.size == 1;
            }
            assert!(found, "{format}");
        }
    }

    #[test]
    fn nothing_leaves_its_directory() {
        let root = lab("leave");
        let mut link = Entry::file("way", 0);
        link.kind = Kind::Link;
        link.target = root.join("outside");
        fs::create_dir(root.join("outside")).unwrap();
        for second in ["way/file", "../file", "/file"] {
            let mut packer = Packer::new(Vec::new());
            packer.add(&link, io::empty()).unwrap();
            packer.add(&Entry::file(second, 1), &b"x"[..]).unwrap();
            let data = packer.finish().unwrap();
            let to = root.join("to").join(second.replace('/', "-"));
            fs::create_dir(&to).unwrap();
            let mut unpacker = Unpacker::new(&data[..]);
            let result = (|| {
                while let Some(entry) = unpacker.advance()? {
                    unpacker.place(&entry, &to)?;
                }
                io::Result::Ok(())
            })();
            assert!(result.is_err(), "{second}");
        }
        assert_eq!(fs::read_dir(root.join("outside")).unwrap().count(), 0);
        let mut packer = Packer::new(Vec::new());
        packer.add(&Entry::file("cut", 900), &[1; 900][..]).unwrap();
        let data = packer.finish().unwrap();
        let mut unpacker = Unpacker::new(&data[..1000]);
        let entry = unpacker.advance().unwrap().unwrap();
        assert!(unpacker.place(&entry, &root.join("to")).is_err());
    }
}
