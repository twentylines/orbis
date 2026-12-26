//! Copying a directory while it is in use, and later only what changed since.
//!
//! Nothing here trusts the source: an app can swap a directory for a link at any moment. Every directory of both sides is
//! therefore held open, and what is in it is only reached through that. In the copy only what this made is ever replaced
//! or removed. Both folders are the same ones from the first pass to the last, and no other disk is mounted in them.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{CString, OsStr, OsString};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt, lchown, symlink};
use std::path::{Path, PathBuf};

use crate::change;
use crate::files;
use crate::http::refuse;
use crate::partial::{self, Folder, MARKER, print};

/// Told how many bytes were just dealt with, also when there were none.
pub type News<'a> = dyn FnMut(u64) -> io::Result<()> + 'a;

const PIECE: u64 = 16 << 20;
const LABEL: &str = "security.selinux";
const FICLONE: u64 = 0x4004_9409;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Size {
    /// What it takes on the disk.
    pub bytes: u64,
    pub files: u64,
    /// Whether any file has attributes that not every disk can keep.
    pub attributes: bool,
}

/// Something that an app removed or replaced just now. The next pass sees what is there then.
fn vanished(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound
        || matches!(
            error.raw_os_error(),
            Some(libc::ENOTDIR | libc::ELOOP | libc::ESTALE | libc::ENXIO)
        )
}

fn c_path(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes()).map_err(Into::into)
}

fn done(result: libc::c_int) -> io::Result<()> {
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Reads something whose length has to be asked for first and can change meanwhile.
fn sized(ask: impl Fn(*mut libc::c_void, usize) -> isize) -> io::Result<Vec<u8>> {
    loop {
        let size = ask(std::ptr::null_mut(), 0);
        let mut data = vec![0u8; usize::try_from(size).map_err(|_| io::Error::last_os_error())?];
        if data.is_empty() {
            return Ok(data);
        }
        match usize::try_from(ask(data.as_mut_ptr().cast(), data.len())) {
            Ok(size) => {
                data.truncate(size);
                return Ok(data);
            }
            Err(_) => {
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::ERANGE) {
                    return Err(error);
                }
            }
        }
    }
}

/// Access lists, capabilities and what programs keep beside a file. Not what only belongs to one kind of disk.
fn attributes(path: &Path) -> io::Result<BTreeMap<CString, Vec<u8>>> {
    let path = c_path(path)?;
    let list = match sized(|to, size| unsafe { libc::llistxattr(path.as_ptr(), to.cast(), size) }) {
        Err(error) if matches!(error.raw_os_error(), Some(libc::ENOTSUP | libc::ENOSYS)) => return Ok(BTreeMap::new()),
        list => list?,
    };
    let mut all = BTreeMap::new();
    for name in list.split(|byte| *byte == 0).filter(|name| !name.is_empty()) {
        let known = ["user.", "trusted.", "security.", "system.posix_acl_"];
        if !known.iter().any(|start| name.starts_with(start.as_bytes())) {
            continue;
        }
        let name = CString::new(name)?;
        let value = sized(|to, size| unsafe { libc::lgetxattr(path.as_ptr(), name.as_ptr(), to, size) });
        match value {
            Err(error) if error.raw_os_error() == Some(libc::ENODATA) => {}
            value => drop(all.insert(name, value?)),
        }
    }
    Ok(all)
}

fn is_label(name: &CString) -> bool {
    name.as_bytes() == LABEL.as_bytes()
}

fn set_attribute(path: &Path, name: &CString, value: &[u8]) -> io::Result<()> {
    let path = c_path(path)?;
    done(unsafe { libc::lsetxattr(path.as_ptr(), name.as_ptr(), value.as_ptr().cast(), value.len(), 0) })
}

fn remove_attribute(path: &Path, name: &CString) -> io::Result<()> {
    let path = c_path(path)?;
    done(unsafe { libc::lremovexattr(path.as_ptr(), name.as_ptr()) })
}

/// Whether files in this directory can keep attributes.
pub fn keeps_attributes(folder: &Path) -> bool {
    let name = CString::new("user.orbis").unwrap_or_default();
    set_attribute(folder, &name, b"1")
        .and_then(|()| remove_attribute(folder, &name))
        .is_ok()
}

/// Gives a copy the owner, attributes, rights and times of the original. In this order, because each of them can change
/// one that comes later.
fn dress(there: &Path, copy: &Path, info: &Metadata) -> io::Result<()> {
    lchown(copy, Some(info.uid()), Some(info.gid()))?;
    let (wanted, now) = (attributes(there)?, attributes(copy)?);
    for name in now.keys().filter(|name| !wanted.contains_key(*name) && !is_label(name)) {
        remove_attribute(copy, name)?;
    }
    for (name, value) in wanted.iter().filter(|(name, value)| now.get(*name) != Some(value)) {
        set_attribute(copy, name, value).map_err(|error| {
            let what = if is_label(name) { "SELinux label" } else { "attributes" };
            io::Error::new(error.kind(), format!("its {what} cannot be kept there: {error}"))
        })?;
    }
    if !info.is_symlink() {
        fs::set_permissions(copy, fs::Permissions::from_mode(info.mode() & 0o7777))?;
    }
    let times = [(info.atime(), info.atime_nsec()), (info.mtime(), info.mtime_nsec())].map(|(seconds, rest)| {
        let mut time: libc::timespec = unsafe { std::mem::zeroed() };
        time.tv_sec = seconds as _;
        time.tv_nsec = rest as _;
        time
    });
    let path = c_path(copy)?;
    done(unsafe { libc::utimensat(libc::AT_FDCWD, path.as_ptr(), times.as_ptr(), libc::AT_SYMLINK_NOFOLLOW) })
}

/// The next place with data or without, or nothing if there is none.
fn seek(file: &File, from: u64, what: libc::c_int) -> io::Result<Option<u64>> {
    let at = unsafe { libc::lseek(file.as_raw_fd(), from as libc::off_t, what) };
    match u64::try_from(at) {
        Ok(at) => Ok(Some(at)),
        Err(_) => match io::Error::last_os_error() {
            error if error.raw_os_error() == Some(libc::ENXIO) => Ok(None),
            // This disk does not know about gaps, so all of it is data.
            _ if what == libc::SEEK_DATA => Ok(Some(from)),
            _ => Ok(None),
        },
    }
}

fn open_file(path: &Path) -> io::Result<(File, Metadata)> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let info = file.metadata()?;
    if info.is_file() {
        return Ok((file, info));
    }
    Err(io::ErrorKind::NotFound.into())
}

/// Some disks only keep whole seconds.
fn same_time(one: &Metadata, copy: &Metadata) -> bool {
    one.mtime() == copy.mtime() && (one.mtime_nsec() == copy.mtime_nsec() || copy.mtime_nsec() == 0)
}

fn same_contents(one: &Path, copy: &Path, news: &mut News) -> io::Result<bool> {
    let ((one, _), (copy, _)) = (open_file(one)?, open_file(copy)?);
    // What is compared has to come from the disk and not from memory.
    unsafe { libc::posix_fadvise(copy.as_raw_fd(), 0, 0, libc::POSIX_FADV_DONTNEED) };
    let (mut left, mut right) = (vec![0u8; 1 << 20], vec![0u8; 1 << 20]);
    loop {
        let (mut got, mut other) = (0, 0);
        for (file, data, size) in [(&one, &mut left, &mut got), (&copy, &mut right, &mut other)] {
            while *size < data.len() {
                match (&mut &*file).read(&mut data[*size..]) {
                    Ok(0) => break,
                    Ok(more) => *size += more,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    Err(error) => return Err(error),
                }
            }
        }
        if left[..got] != right[..other] {
            return Ok(false);
        }
        news(got as u64)?;
        if got < left.len() {
            return Ok(true);
        }
    }
}

/// How much there is to copy.
pub fn measure(path: &Path, news: &mut News) -> io::Result<Size> {
    fn look(folder: &Folder, size: &mut Size, linked: &mut HashSet<(u64, u64)>, news: &mut News) -> io::Result<()> {
        for name in folder.names()? {
            news(0)?;
            let path = folder.path.join(&name);
            let result = (|| {
                let info = fs::symlink_metadata(&path)?;
                if info.nlink() > 1 && !info.is_dir() && !linked.insert((info.dev(), info.ino())) {
                    return Ok(());
                }
                size.files += 1;
                size.bytes += info.blocks() * 512;
                size.attributes = size.attributes || attributes(&path)?.keys().any(|name| !is_label(name));
                if info.is_dir() {
                    look(&folder.below(&name)?, size, linked, news)?;
                }
                Ok(())
            })();
            match result {
                Err(error) if vanished(&error) => {}
                result => result?,
            }
        }
        Ok(())
    }
    let mut size = Size::default();
    look(&Folder::open(path)?, &mut size, &mut HashSet::new(), news)?;
    Ok(size)
}

pub struct Mirror {
    from: PathBuf,
    to: PathBuf,
    source: Folder,
    copy: Folder,
    /// Where it is written down that something strange is in the copy.
    state: PathBuf,
    /// The number of everything that was made here, each with the [`print`] of what it was made from.
    own: HashMap<u64, u64>,
    /// The clock of the source is not the one of this server.
    remote: bool,
    /// Whatever changed since then is copied again.
    since: Option<i64>,
    /// The first name of every file that has several, in the copy, and its number there.
    links: HashMap<(u64, u64), (PathBuf, u64)>,
    /// What was copied last while apps still ran, and since they do not.
    fresh: HashSet<u64>,
    /// Whether any contents were really written, and not only shared by the disk.
    pub written: bool,
}

impl Mirror {
    /// Both folders stay open, so nothing can take their place without anybody noticing.
    pub fn new(from: &Path, to: &Path, copy: Folder, state: &Path, remote: bool) -> io::Result<Self> {
        Ok(Self {
            from: from.to_owned(),
            to: to.to_owned(),
            source: Folder::open(from)?,
            copy,
            state: state.to_owned(),
            own: HashMap::new(),
            remote,
            since: None,
            links: HashMap::new(),
            fresh: HashSet::new(),
            written: false,
        })
    }

    fn told(&self, inner: &Path, error: io::Error) -> io::Error {
        let path = self.from.join(inner);
        io::Error::new(error.kind(), format!("{} could not be copied: {error}", path.display()))
    }

    fn foreign(&self, inner: &Path) -> io::Error {
        if let Err(error) = partial::leave(&self.state) {
            return error;
        }
        refuse(format!(
            "Something that is not from Orbis was put at {} while the app data was copied. It was left alone. Move it away, then try again.",
            self.to.join(inner).display()
        ))
    }

    /// Remembers what was just made in the copy.
    fn made(&mut self, copy: &Path, print: u64) -> io::Result<u64> {
        let number = fs::symlink_metadata(copy)?.ino();
        self.own.insert(number, print);
        Ok(number)
    }

    fn remove(&mut self, folder: &Folder, name: &OsStr, inner: &Path) -> io::Result<()> {
        match partial::sweep(folder, name, Some(&mut self.own))? {
            Some(strange) => Err(self.foreign(&inner.join(strange))),
            None => Ok(()),
        }
    }

    /// Whether both are still what they were at the start, and not something else by the same name.
    fn in_place(&self) -> io::Result<()> {
        for (folder, path) in [(&self.source, &self.from), (&self.copy, &self.to)] {
            if !folder.is_at(path) {
                return Err(refuse(format!(
                    "{} is no longer the folder it was when the move began. Look whether its disk is still there, then try again.",
                    path.display()
                )));
            }
        }
        Ok(())
    }

    /// What is in a folder, except for what Orbis itself keeps in the outermost one.
    fn names(folder: &Folder, inner: &Path) -> io::Result<HashSet<OsString>> {
        let mut names = folder.names()?;
        if inner.as_os_str().is_empty() {
            names.remove(OsStr::new(MARKER));
        }
        Ok(names)
    }

    /// Brings the copy up to date. While apps still run (`live`) files may come and go meanwhile.
    pub fn pass(&mut self, live: bool, news: &mut News) -> io::Result<()> {
        // A program can write to a mapped file without any trace in its times until that reaches the disk. This makes it
        // do so, and two seconds cover the coarse clock of the kernel.
        let since = files::clock().as_secs() as i64 - 2;
        change::flush(&self.source.path.join("."))?;
        self.in_place()?;
        let before = self.since.replace(since).filter(|_| !self.remote);
        self.links.clear();
        if live {
            self.fresh.clear();
        }
        let root = Folder::open(&self.source.path.join(".")).map_err(|error| self.told(Path::new(""), error))?;
        let copy = Folder::open(&self.copy.path.join("."))?;
        self.folder(&root, &copy, Path::new(""), before, live, news)?;
        change::flush(&self.copy.path.join("."))?;
        self.in_place()
    }

    fn folder(
        &mut self,
        folder: &Folder,
        copy: &Folder,
        inner: &Path,
        before: Option<i64>,
        live: bool,
        news: &mut News,
    ) -> io::Result<()> {
        let names = Self::names(folder, inner).map_err(|error| self.told(inner, error))?;
        for name in Self::names(copy, inner)?.difference(&names) {
            self.remove(copy, name, &inner.join(name))?;
        }
        for name in names {
            news(0)?;
            let (there, here, inner) = (folder.path.join(&name), copy.path.join(&name), inner.join(&name));
            let old = fs::symlink_metadata(&here).ok();
            if old.as_ref().is_some_and(|old| !self.own.contains_key(&old.ino())) {
                return Err(self.foreign(&inner));
            }
            let result = fs::symlink_metadata(&there).and_then(|info| {
                if !info.is_dir() {
                    return self
                        .leaf(&there, (copy, &name), &inner, &info, before, news)
                        .map(|()| None);
                }
                if !old.is_some_and(|old| old.is_dir()) {
                    self.remove(copy, &name, &inner)?;
                    files::point()?;
                    fs::create_dir(&here)?;
                    self.made(&here, 0)?;
                }
                Ok(Some((folder.below(&name)?, copy.below(&name)?)))
            });
            match result {
                Err(error) if live && vanished(&error) => {}
                Err(error) => return Err(self.told(&inner, error)),
                Ok(None) => {}
                Ok(Some((there, here))) => self.folder(&there, &here, &inner, before, live, news)?,
            }
        }
        if live && inner.as_os_str().is_empty() {
            // Until the end only root has a way into the copy.
            return Ok(());
        }
        let info = folder.held.metadata()?;
        dress(&folder.path.join("."), &copy.path.join("."), &info).map_err(|error| self.told(inner, error))
    }

    fn leaf(
        &mut self,
        there: &Path,
        (folder, name): (&Folder, &OsStr),
        inner: &Path,
        info: &Metadata,
        before: Option<i64>,
        news: &mut News,
    ) -> io::Result<()> {
        let copy = folder.path.join(name);
        let old = fs::symlink_metadata(&copy).ok();
        let key = (info.dev(), info.ino());
        if let Some((first, number)) = self.links.get(&key).filter(|_| info.nlink() > 1).cloned() {
            if !old.is_some_and(|old| old.ino() == number) {
                self.remove(folder, name, inner)?;
                files::point()?;
                fs::hard_link(self.copy.path.join(&first), &copy)?;
                if fs::symlink_metadata(&copy)?.ino() != number {
                    return Err(self.foreign(&first));
                }
            }
            return Ok(());
        }
        let unchanged = old.filter(|old| {
            old.file_type() == info.file_type()
                && old.len() == info.len()
                && same_time(info, old)
                && (old.nlink() == 1 || info.nlink() > 1)
                && self.own.get(&old.ino()) == Some(&print(info))
                && before.is_some_and(|before| info.ctime() < before)
        });
        let number = match unchanged {
            Some(old) => old.ino(),
            None => {
                // Never written into, because the old copy can have other names.
                self.remove(folder, name, inner)?;
                files::point()?;
                let info = if info.is_file() {
                    self.contents(there, &copy, news)?
                } else {
                    self.special(there, &copy, info)?;
                    info.clone()
                };
                dress(there, &copy, &info)?;
                let number = self.made(&copy, print(&info))?;
                self.fresh.insert(number);
                number
            }
        };
        if info.nlink() > 1 {
            self.links.insert(key, (inner.to_owned(), number));
        }
        Ok(())
    }

    fn special(&mut self, there: &Path, copy: &Path, info: &Metadata) -> io::Result<()> {
        if info.is_symlink() {
            let to = fs::read_link(there).map_err(|error| match error.kind() {
                // It is no link any more.
                io::ErrorKind::InvalidInput => io::ErrorKind::NotFound.into(),
                _ => error,
            })?;
            symlink(to, copy)?;
        } else {
            let kind = info.mode() & libc::S_IFMT;
            let path = c_path(copy)?;
            done(unsafe { libc::mknod(path.as_ptr(), kind | 0o600, info.rdev()) })?;
        }
        self.made(copy, 0).map(drop)
    }

    fn contents(&mut self, there: &Path, copy: &Path, news: &mut News) -> io::Result<Metadata> {
        let (source, info) = open_file(there)?;
        let target = OpenOptions::new().write(true).create_new(true).mode(0o600).open(copy)?;
        self.made(copy, 0)?;
        if unsafe { libc::ioctl(target.as_raw_fd(), FICLONE as _, source.as_raw_fd()) } == 0 {
            news(info.blocks() * 512)?;
            return Ok(info);
        }
        self.written |= info.len() > 0;
        let end = info.len();
        let mut at = 0;
        while at < end {
            let Some(start) = seek(&source, at, libc::SEEK_DATA)?.filter(|start| *start < end) else {
                break;
            };
            let stop = seek(&source, start, libc::SEEK_HOLE)?.unwrap_or(end).min(end);
            for mut file in [&source, &target] {
                file.seek(SeekFrom::Start(start))?;
            }
            at = start;
            while at < stop {
                let piece = io::copy(&mut (&source).take((stop - at).min(PIECE)), &mut &target)?;
                if piece == 0 {
                    // It became shorter just now.
                    return target.set_len(end).map(|()| info);
                }
                at += piece;
                news(piece)?;
            }
        }
        target.set_len(end)?;
        Ok(info)
    }

    /// Reads everything again that did not change since the latest pass, while apps still run.
    pub fn compare(&self, news: &mut News) -> io::Result<()> {
        self.check(
            (&self.source, &self.copy),
            Path::new(""),
            true,
            &mut HashMap::new(),
            news,
        )?;
        self.in_place()
    }

    /// Whether the copy is complete. Only right once nothing writes to the source any more.
    pub fn verify(&self, news: &mut News) -> io::Result<()> {
        self.in_place()?;
        self.check(
            (&self.source, &self.copy),
            Path::new(""),
            false,
            &mut HashMap::new(),
            news,
        )?;
        let [one, copy] = [&self.source, &self.copy].map(|folder| folder.path.join("."));
        if !self.alike(
            (&one, &fs::metadata(&one)?),
            (&copy, &fs::metadata(&copy)?),
            &mut HashMap::new(),
        )? {
            return Err(self.differs(Path::new("")));
        }
        self.in_place()
    }

    fn differs(&self, inner: &Path) -> io::Error {
        refuse(format!(
            "The copy of {} is not the same. Nothing was moved. Look for problems with the disks of this server, then try again.",
            self.from.join(inner).display()
        ))
    }

    fn check(
        &self,
        (folder, copy): (&Folder, &Folder),
        inner: &Path,
        live: bool,
        links: &mut HashMap<(u64, u64), (u64, u64)>,
        news: &mut News,
    ) -> io::Result<()> {
        let names = Self::names(folder, inner).map_err(|error| self.told(inner, error))?;
        if !live {
            let copied = Self::names(copy, inner)?;
            for name in copied.difference(&names) {
                let info = fs::symlink_metadata(copy.path.join(name))?;
                if !self.own.contains_key(&info.ino()) {
                    return Err(self.foreign(&inner.join(name)));
                }
            }
            if copied != names {
                return Err(self.differs(inner));
            }
        }
        for name in names {
            news(0)?;
            let (there, here, inner) = (folder.path.join(&name), copy.path.join(&name), inner.join(&name));
            let result = (|| {
                let info = fs::symlink_metadata(&there)?;
                let looked = if live {
                    info.is_dir() || self.unread(&there, &here, &info, links, news)?
                } else {
                    let looked = fs::symlink_metadata(&here)?;
                    let number = looked.ino();
                    self.alike((&there, &info), (&here, &looked), links)?
                        && (info.is_dir() || self.own.get(&number) == Some(&print(&info)))
                        && (!info.is_file() || !self.fresh.contains(&number) || same_contents(&there, &here, news)?)
                };
                let is_folder = looked && info.is_dir();
                let below = is_folder.then(|| io::Result::Ok((folder.below(&name)?, copy.below(&name)?)));
                Ok((looked, below.transpose()?))
            })();
            match result {
                Err(error) if live && vanished(&error) => {}
                Err(error) => return Err(self.told(&inner, error)),
                Ok((false, _)) => return Err(self.differs(&inner)),
                Ok((true, Some((there, copy)))) => self.check((&there, &copy), &inner, live, links, news)?,
                Ok((true, None)) => {}
            }
        }
        Ok(())
    }

    /// Whether the contents are the same, for a file that nobody touched since the latest pass.
    fn unread(
        &self,
        there: &Path,
        copy: &Path,
        info: &Metadata,
        links: &mut HashMap<(u64, u64), (u64, u64)>,
        news: &mut News,
    ) -> io::Result<bool> {
        let settled = |info: &Metadata| self.since.is_some_and(|since| info.ctime() < since);
        if !info.is_file() || !settled(info) {
            return Ok(true);
        }
        if info.nlink() > 1 && links.insert((info.dev(), info.ino()), (0, 0)).is_some() {
            return Ok(true);
        }
        Ok(same_contents(there, copy, news)? || !settled(&fs::symlink_metadata(there)?))
    }

    fn alike(
        &self,
        (there, info): (&Path, &Metadata),
        (copy, looked): (&Path, &Metadata),
        links: &mut HashMap<(u64, u64), (u64, u64)>,
    ) -> io::Result<bool> {
        let what = |info: &Metadata| (info.uid(), info.gid(), info.mode(), info.file_type().is_socket());
        // Only the system itself gives files a label that the original does not have.
        let (wanted, mut now) = (attributes(there)?, attributes(copy)?);
        now.retain(|name, _| !is_label(name) || wanted.contains_key(name));
        let ids = |info: &Metadata| (info.dev(), info.ino());
        let together = if info.is_dir() {
            true
        } else if info.nlink() > 1 {
            *links.entry(ids(info)).or_insert(ids(looked)) == ids(looked)
        } else {
            looked.nlink() == 1
        };
        Ok(together
            && what(info) == what(looked)
            && (!info.is_file() || info.len() == looked.len())
            && (!info.is_symlink() || fs::read_link(there)? == fs::read_link(copy)?)
            && info.rdev() == looked.rdev()
            && wanted == now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Folder as Place;
    use std::io::Write;

    fn quiet(_: u64) -> io::Result<()> {
        Ok(())
    }

    /// Files as they were written a while ago, so nothing about them looks like it just changed.
    struct Lab {
        root: Place,
        from: PathBuf,
        to: PathBuf,
        mirror: Mirror,
    }

    impl Lab {
        fn new(name: &str) -> Self {
            let root = Place::new(name);
            let (from, to) = (root.join("old"), root.join("new"));
            for path in [&from, &to, &from.join("app/cache")] {
                fs::create_dir_all(path).unwrap();
            }
            fs::write(from.join("app/one"), "one").unwrap();
            fs::write(from.join("app/two"), "two").unwrap();
            fs::hard_link(from.join("app/one"), from.join("app/same")).unwrap();
            symlink("one", from.join("app/link")).unwrap();
            symlink("/etc/nowhere", from.join("app/away")).unwrap();
            let pipe = c_path(&from.join("app/pipe")).unwrap();
            done(unsafe { libc::mkfifo(pipe.as_ptr(), 0o620) }).unwrap();
            fs::set_permissions(from.join("app/two"), fs::Permissions::from_mode(0o4750)).unwrap();
            fs::set_permissions(from.join("app/cache"), fs::Permissions::from_mode(0o1700)).unwrap();
            let gaps = File::create(from.join("app/gaps")).unwrap();
            gaps.set_len(64 << 20).unwrap();
            (&gaps).seek(SeekFrom::Start(40 << 20)).unwrap();
            (&gaps).write_all(b"middle").unwrap();
            fs::remove_dir(&to).unwrap();
            let state = root.join("state");
            fs::create_dir(&state).unwrap();
            let (copy, _) = partial::begin(&state, "a", &to, &root.join("later")).unwrap();
            let mirror = Mirror::new(&from, &to, copy, &state, false).unwrap();
            Self { root, from, to, mirror }
        }

        fn pass(&mut self) {
            self.mirror.pass(true, &mut quiet).unwrap();
        }

        fn last(&mut self) {
            self.mirror.pass(false, &mut quiet).unwrap();
            self.mirror.verify(&mut quiet).unwrap();
        }

        fn number(&self, name: &str) -> u64 {
            fs::symlink_metadata(self.to.join(name)).unwrap().ino()
        }
    }

    #[test]
    fn a_copy_has_everything_and_later_only_what_changed() {
        let mut lab = Lab::new("mirror");
        let name = CString::new("user.note").unwrap();
        let attributes_work = set_attribute(&lab.from.join("app/two"), &name, b"kept").is_ok();
        lab.pass();
        lab.mirror.verify(&mut quiet).unwrap_err();
        lab.last();
        lab.mirror.compare(&mut quiet).unwrap();
        assert_eq!(lab.number("app/one"), lab.number("app/same"));
        assert!(
            fs::metadata(lab.to.join("app/gaps")).unwrap().blocks() < 4096,
            "gaps stay gaps"
        );
        assert_eq!(fs::metadata(lab.to.join("app/two")).unwrap().mode() & 0o7777, 0o4750);
        let size = measure(&lab.from, &mut quiet).unwrap();
        assert_eq!(
            (size.files, size.attributes),
            (8, attributes_work),
            "two names of one file count once"
        );

        std::thread::sleep(std::time::Duration::from_millis(3100));
        lab.pass();
        let (two, one) = (lab.number("app/two"), lab.number("app/one"));
        fs::write(lab.from.join("app/three"), "three").unwrap();
        fs::write(lab.from.join("app/one"), "ONE").unwrap();
        fs::remove_file(lab.from.join("app/same")).unwrap();
        fs::write(lab.from.join("app/same"), "own").unwrap();
        fs::remove_dir(lab.from.join("app/cache")).unwrap();
        fs::write(lab.from.join("app/cache"), "a file now").unwrap();
        assert!(lab.mirror.verify(&mut quiet).is_err());
        let _number_stays_taken = File::open(lab.to.join("app/one")).unwrap();
        lab.pass();
        lab.last();
        assert_eq!(lab.number("app/two"), two, "what did not change is not copied again");
        assert_ne!(lab.number("app/one"), one);
        let read = |name: &str| fs::read_to_string(lab.to.join("app").join(name)).unwrap();
        assert_eq!(
            (read("one"), read("same"), read("cache")),
            ("ONE".into(), "own".into(), "a file now".into())
        );
    }

    #[test]
    fn damage_and_every_other_difference_is_found() {
        let mut lab = Lab::new("damage");
        std::thread::sleep(std::time::Duration::from_millis(3100));
        lab.pass();
        let two = lab.to.join("app/two");
        let times = fs::metadata(&two).unwrap().modified().unwrap();
        fs::write(&two, "twO").unwrap();
        File::open(&two).unwrap().set_modified(times).unwrap();
        fs::set_permissions(&two, fs::Permissions::from_mode(0o4750)).unwrap();
        let error = lab.mirror.compare(&mut quiet).unwrap_err().to_string();
        assert!(error.contains("app/two is not the same"), "{error}");
        fs::write(&two, "two").unwrap();
        lab.mirror.compare(&mut quiet).unwrap();

        lab.mirror.verify(&mut quiet).unwrap_err();
        fs::set_permissions(&two, fs::Permissions::from_mode(0o4750)).unwrap();
        lab.last();
        let changes: [fn(&Path); 4] = [
            |app| fs::write(app.join("extra"), "").unwrap(),
            |app| {
                fs::remove_file(app.join("extra")).unwrap();
                fs::remove_file(app.join("same")).unwrap();
                fs::write(app.join("same"), "one").unwrap();
            },
            |app| {
                fs::remove_file(app.join("same")).unwrap();
                fs::hard_link(app.join("one"), app.join("same")).unwrap();
                fs::remove_file(app.join("link")).unwrap();
                symlink("two", app.join("link")).unwrap();
            },
            |app| {
                fs::remove_file(app.join("link")).unwrap();
                symlink("one", app.join("link")).unwrap();
                fs::set_permissions(app.join("cache"), fs::Permissions::from_mode(0o700)).unwrap();
            },
        ];
        for change in changes {
            change(&lab.to.join("app"));
            lab.mirror.verify(&mut quiet).unwrap_err();
        }
    }

    #[test]
    fn a_folder_put_in_place_of_another_is_copied_even_if_its_files_look_the_same() {
        let mut lab = Lab::new("renamed");
        let app = lab.from.join("app");
        fs::create_dir(app.join("set")).unwrap();
        fs::create_dir(app.join("next")).unwrap();
        let time = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1000);
        for (path, text) in [("set/file", "old"), ("next/file", "new")] {
            fs::write(app.join(path), text).unwrap();
            File::open(app.join(path)).unwrap().set_modified(time).unwrap();
        }
        std::thread::sleep(std::time::Duration::from_millis(3100));
        lab.pass();
        fs::remove_dir_all(app.join("set")).unwrap();
        fs::rename(app.join("next"), app.join("set")).unwrap();
        lab.mirror.verify(&mut quiet).unwrap_err();
        lab.mirror.pass(false, &mut quiet).unwrap();
        lab.mirror.verify(&mut quiet).unwrap();
        assert_eq!(fs::read_to_string(lab.to.join("app/set/file")).unwrap(), "new");
    }

    #[test]
    fn what_somebody_else_puts_into_the_copy_stops_it_and_stays() {
        for place in ["mine", "app/mine", "app/cache/mine"] {
            let mut lab = Lab::new("foreign");
            lab.pass();
            fs::write(lab.to.join(place), "mine").unwrap();
            for error in [
                lab.mirror.verify(&mut quiet).unwrap_err(),
                lab.mirror.pass(true, &mut quiet).unwrap_err(),
            ] {
                assert!(error.to_string().contains(place), "{error}");
            }
            // Also at a name that the source has by now, and in a folder that the source has no more.
            fs::write(lab.from.join(place), "app").unwrap();
            assert!(
                lab.mirror
                    .pass(true, &mut quiet)
                    .unwrap_err()
                    .to_string()
                    .contains(place)
            );
            fs::remove_file(lab.from.join(place)).unwrap();
            fs::remove_dir_all(lab.from.join("app")).unwrap();
            lab.mirror.pass(true, &mut quiet).unwrap_err();
            assert_eq!(fs::read_to_string(lab.to.join(place)).unwrap(), "mine");
            partial::clear(&lab.root.join("state")).unwrap();
            let left = fs::read_to_string(lab.to.join(place)).unwrap();
            assert_eq!(left, "mine", "going back leaves it as well");
            assert!(!partial::is_due(&lab.root.join("state")));
        }
    }

    #[test]
    fn a_source_that_is_replaced_does_not_empty_the_copy() {
        let mut lab = Lab::new("source");
        lab.pass();
        fs::rename(&lab.from, lab.root.join("unplugged")).unwrap();
        for there in [false, true] {
            if there {
                fs::create_dir(&lab.from).unwrap();
            }
            let error = lab.mirror.pass(false, &mut quiet).unwrap_err().to_string();
            assert!(error.contains("no longer the folder"), "{error}");
            lab.mirror.verify(&mut quiet).unwrap_err();
        }
        assert_eq!(fs::read_to_string(lab.to.join("app/one")).unwrap(), "one");
    }

    #[test]
    fn a_copy_never_goes_to_another_folder_by_the_same_name() {
        let mut lab = Lab::new("swapped");
        lab.pass();
        let other = lab.root.join("other");
        fs::create_dir(&other).unwrap();
        fs::write(other.join("keep"), "mine").unwrap();
        fs::rename(&lab.to, lab.root.join("away")).unwrap();
        symlink(&other, &lab.to).unwrap();
        for result in [lab.mirror.pass(true, &mut quiet), lab.mirror.verify(&mut quiet)] {
            assert!(
                result
                    .as_ref()
                    .unwrap_err()
                    .to_string()
                    .contains("no longer the folder"),
                "{result:?}"
            );
        }
        partial::clear(&lab.root.join("state")).unwrap();
        fs::remove_file(&lab.to).unwrap();
        fs::rename(&other, &lab.to).unwrap();
        assert_eq!(fs::read_to_string(lab.to.join("keep")).unwrap(), "mine");
        assert_eq!(fs::read_dir(&lab.to).unwrap().count(), 1);
    }

    #[test]
    fn an_unfinished_copy_waits_for_its_disk_and_nothing_else_is_removed_for_it() {
        let mut lab = Lab::new("unplugged");
        lab.pass();
        let (state, base, gone) = (lab.root.join("state"), lab.root.join("mnt"), lab.root.join("gone"));
        // The same with a folder above, which stands for the place of a disk.
        partial::clear(&state).unwrap();
        assert!(!lab.to.exists());
        fs::create_dir(&base).unwrap();
        let to = base.join("copy");
        let (copy, _) = partial::begin(&state, "a", &to, &base.join("app-data")).unwrap();
        let mut mirror = Mirror::new(&lab.from, &to, copy, &state, false).unwrap();
        mirror.pass(true, &mut quiet).unwrap();
        fs::rename(&base, &gone).unwrap();
        fs::create_dir_all(to.join("app")).unwrap();
        fs::write(to.join("app/one"), "of the system").unwrap();
        for round in 0..2 {
            assert_eq!(partial::is_due(&state), round == 0, "it is only said once");
            partial::clear(&state).unwrap();
            assert_eq!(fs::read_to_string(to.join("app/one")).unwrap(), "of the system");
        }
        fs::remove_dir_all(&base).unwrap();
        fs::rename(&gone, &base).unwrap();
        // Also where it only got its last name.
        fs::rename(&to, base.join("app-data")).unwrap();
        assert!(partial::is_due(&state));
        partial::clear(&state).unwrap();
        assert!(!partial::is_due(&state));
        assert_eq!(fs::read_dir(&base).unwrap().count(), 0);
    }

    #[test]
    fn files_that_come_and_go_do_not_stop_it() {
        let mut lab = Lab::new("busy");
        let (over, app) = (std::sync::atomic::AtomicBool::new(false), lab.from.join("app"));
        std::thread::scope(|scope| {
            scope.spawn(|| {
                for number in 0u32.. {
                    if over.load(std::sync::atomic::Ordering::SeqCst) {
                        return;
                    }
                    let (here, there) = (app.join("turn"), app.join("away"));
                    let _ = fs::create_dir(&here);
                    let _ = fs::write(here.join("file"), number.to_string());
                    let _ = fs::remove_file(&there);
                    let _ = fs::remove_dir_all(&here);
                    let _ = symlink("/etc", &here);
                    let _ = fs::remove_file(&here);
                }
            });
            let results: Vec<_> = (0..200).map(|_| lab.mirror.pass(true, &mut quiet)).collect();
            over.store(true, std::sync::atomic::Ordering::SeqCst);
            results.into_iter().for_each(Result::unwrap);
        });
        let turn = lab.to.join("app/turn");
        let is_folder = fs::symlink_metadata(&turn).is_ok_and(|info| info.is_dir());
        assert!(
            !is_folder || !turn.join("passwd").exists(),
            "it never goes through a link"
        );
        lab.mirror.pass(false, &mut quiet).unwrap();
        lab.mirror.verify(&mut quiet).unwrap();
    }
}
