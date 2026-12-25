//! Folders of Orbis on any disk, how to know them again, and how to delete one without touching anything else.
//!
//! A folder is only the right one if its disk, its number there and the marker in it all fit what was written down.

use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::change::{self, gone};
use crate::disk;
use crate::files;
use crate::http::refuse;

const FILE: &str = "unfinished-copy.json";
const LOCK: &str = "unfinished-copy.lock";
/// In the folder itself. No backup contains it, and restoring one does not remove it.
pub const MARKER: &str = ".orbis-app-data";

/// A directory that is held open. What is in it is only reached through that, so nobody can put a link in between.
pub struct Folder {
    pub held: File,
    pub path: PathBuf,
}

impl Folder {
    pub fn open(path: &Path) -> io::Result<Self> {
        let held = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(path)?;
        let path = PathBuf::from(format!("/proc/self/fd/{}", held.as_raw_fd()));
        Ok(Self { held, path })
    }

    /// A folder in this one, unless another disk is mounted there.
    pub fn below(&self, name: &OsStr) -> io::Result<Self> {
        let folder = Self::open(&self.path.join(name))?;
        if folder.is_mounted(self)? {
            return Err(refuse(format!(
                "another disk is mounted at {}. Unmount it first",
                name.to_string_lossy()
            )));
        }
        Ok(folder)
    }

    fn is_mounted(&self, above: &Self) -> io::Result<bool> {
        const MOUNT_ROOT: u64 = 0x2000;
        let mut info: libc::statx = unsafe { std::mem::zeroed() };
        let (file, name) = (self.held.as_raw_fd(), c"");
        if unsafe { libc::statx(file, name.as_ptr(), libc::AT_EMPTY_PATH, 0, &mut info) } == 0
            && info.stx_attributes_mask & MOUNT_ROOT != 0
        {
            return Ok(info.stx_attributes & MOUNT_ROOT != 0);
        }
        Ok(self.held.metadata()?.dev() != above.held.metadata()?.dev())
    }

    pub fn names(&self) -> io::Result<HashSet<OsString>> {
        fs::read_dir(&self.path)?.map(|item| Ok(item?.file_name())).collect()
    }

    /// Whether this is what is at that place now, and not something else by the same name.
    pub fn is_at(&self, path: &Path) -> bool {
        let same = || {
            let (held, now) = (self.held.metadata()?, fs::metadata(path)?);
            io::Result::Ok((held.dev(), held.ino()) == (now.dev(), now.ino()))
        };
        same().unwrap_or(false)
    }
}

/// Removes this name and everything below it, as far as it is known. The first thing that is not stays with everything
/// above it, and is returned.
pub fn sweep(folder: &Folder, name: &OsStr, known: Option<&mut HashMap<u64, u64>>) -> io::Result<Option<PathBuf>> {
    let mut known = known;
    let path = folder.path.join(name);
    let info = match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        info => info?,
    };
    if known.as_ref().is_some_and(|known| !known.contains_key(&info.ino())) {
        return Ok(Some(PathBuf::new()));
    }
    if info.is_dir() {
        let inner = folder.below(name)?;
        for name in inner.names()? {
            if let Some(strange) = sweep(&inner, &name, known.as_deref_mut())? {
                return Ok(Some(Path::new(&name).join(strange)));
            }
        }
        files::point()?;
        fs::remove_dir(&path)?;
    } else {
        files::point()?;
        fs::remove_file(&path)?;
    }
    if (info.is_dir() || info.nlink() == 1)
        && let Some(known) = known
    {
        known.remove(&info.ino());
    }
    Ok(None)
}

/// What makes a folder the one that was written down.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Mark {
    pub path: PathBuf,
    pub uuid: String,
    /// Its number on that disk.
    pub number: u64,
    pub marker: String,
}

pub fn marker(folder: &Path) -> Option<String> {
    let text = files::read_trusted(&folder.join(MARKER), 256).ok()?;
    let text = String::from_utf8(text).ok()?;
    Some(text.trim().to_owned()).filter(|text| !text.is_empty())
}

impl Mark {
    /// Of the folder that is here now. It gets a marker unless it has one.
    pub fn make(path: &Path) -> io::Result<Self> {
        let folder = Folder::open(path)?;
        let marker = marker(&folder.path.join(".")).map_or_else(
            || {
                let marker = crate::guard::identifier();
                files::replace(&folder.path.join(MARKER), marker.as_bytes(), 0o600).map(|()| marker)
            },
            Ok,
        )?;
        Ok(Self {
            path: path.to_owned(),
            uuid: disk::number(path),
            number: folder.held.metadata()?.ino(),
            marker,
        })
    }

    /// Whether this folder is the one, wherever it is now.
    pub fn fits(&self, path: &Path) -> bool {
        let fits = |folder: Folder| {
            let same = folder.held.metadata().is_ok_and(|info| info.ino() == self.number);
            same && marker(&folder.path.join(".")).as_ref() == Some(&self.marker) && folder.is_at(path)
        };
        let known = || {
            let now = disk::number(path);
            now.is_empty() || self.uuid.is_empty() || now == self.uuid
        };
        Folder::open(path).is_ok_and(fits) && known()
    }

    pub fn is_here(&self) -> bool {
        self.fits(&self.path)
    }

    /// Deletes this folder at that place, and nothing if it is another one.
    pub fn delete(&self, path: &Path) -> io::Result<()> {
        let above = Folder::open(path.parent().ok_or(io::ErrorKind::InvalidFilename)?)?;
        let name = path.file_name().ok_or(io::ErrorKind::InvalidFilename)?;
        let folder = above.below(name)?;
        if !self.fits(path) || !folder.is_at(path) {
            return Err(refuse(format!(
                "{} is not the folder that Orbis left there, so it was not removed.",
                path.display()
            )));
        }
        for name in folder.names()?.iter().filter(|name| *name != MARKER) {
            sweep(&folder, name, None)?;
        }
        gone(fs::remove_file(folder.path.join(MARKER)))?;
        if !folder.is_at(path) {
            return Ok(());
        }
        fs::remove_dir(above.path.join(name))
    }
}

/// The copy that a move is making. Until it is complete it has a name that nobody else would use.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Unfinished {
    change: String,
    /// First where it is made, then where it belongs.
    places: Vec<PathBuf>,
    mark: Option<Mark>,
    /// Folders above it that did not exist, the innermost first.
    above: Vec<PathBuf>,
    /// Somebody put something into it, so it stays.
    #[serde(default)]
    foreign: bool,
    #[serde(default)]
    told: bool,
}

fn load(state: &Path) -> io::Result<Option<Unfinished>> {
    files::known(&state.join(FILE), 1 << 20)
}

/// Creates the folder for a copy. Nobody but root can put anything into it until it is complete.
pub fn begin(state: &Path, id: &str, place: &Path, later: &Path) -> io::Result<(Folder, Mark)> {
    let base = place.parent().ok_or(io::ErrorKind::InvalidFilename)?;
    let missing = base.ancestors().take_while(|path| !path.exists());
    let mut one = Unfinished {
        change: id.to_owned(),
        places: vec![place.to_owned(), later.to_owned()],
        mark: None,
        above: missing.map(Path::to_owned).collect(),
        foreign: false,
        told: false,
    };
    files::save(&state.join(FILE), &one)?;
    fs::create_dir_all(base)?;
    files::point()?;
    DirBuilder::new().mode(0o700).create(place)?;
    let mark = Mark::make(place)?;
    let folder = Folder::open(place)?;
    one.mark = Some(mark.clone());
    files::save(&state.join(FILE), &one)?;
    Ok((folder, mark))
}

/// Somebody else's file is in the copy, so nothing may delete it.
pub fn leave(state: &Path) -> io::Result<()> {
    let Some(mut one) = load(state)? else { return Ok(()) };
    one.foreign = true;
    files::save(&state.join(FILE), &one)
}

/// The copy is what counts from here on, so nothing may remove it any more.
pub fn keep(state: &Path, id: &str) -> io::Result<()> {
    match load(state)?.filter(|one| one.change == id) {
        Some(_) => change::remove(&state.join(FILE)),
        None => Ok(()),
    }
}

impl Unfinished {
    fn place(&self) -> Option<(&Mark, &PathBuf)> {
        let mark = self.mark.as_ref()?;
        Some((mark, self.places.iter().find(|path| mark.fits(path))?))
    }
}

/// Whether there is anything for [`clear`] to do.
pub fn is_due(state: &Path) -> bool {
    let left = load(state).ok().flatten();
    left.is_some_and(|one| {
        let goes_on = change::read(state).map_or(true, |change| change.is_some_and(|change| change.id == one.change));
        !goes_on && (!one.told || one.place().is_some())
    })
}

/// Removes the copy of a move that did not work, unless that move goes on.
pub fn clear(state: &Path) -> io::Result<()> {
    let Some(mut one) = load(state)? else { return Ok(()) };
    let lock = files::lock_file(&state.join(LOCK))?;
    if !files::try_lock(&lock)? || change::read(state)?.is_some_and(|change| change.id == one.change) {
        return Ok(());
    }
    if let Some((mark, path)) = one.place() {
        if one.foreign {
            tell(
                state,
                &one,
                format!(
                    "The unfinished copy in {} was not removed, because something in it is not from Orbis. Take that out, then remove the folder yourself.",
                    path.display()
                ),
            );
            return change::remove(&state.join(FILE));
        }
        mark.delete(path)?;
    } else if one.mark.is_some() {
        if !one.told {
            tell(
                state,
                &one,
                format!(
                    "The unfinished copy in {} could not be removed, because its disk is not here now. That happens by itself once it is back.",
                    one.places[0].display()
                ),
            );
            one.told = true;
            files::save(&state.join(FILE), &one)?;
        }
        return Ok(());
    } else {
        // It was only just made, so this is all there can be. Anything else in it keeps it there.
        let place = &one.places[0];
        files::clear_leftovers(&place.join(MARKER));
        let _ = fs::remove_file(place.join(MARKER));
        let _ = fs::remove_dir(place);
    }
    for path in &one.above {
        let _ = fs::remove_dir(path);
    }
    change::remove(&state.join(FILE))
}

fn tell(state: &Path, one: &Unfinished, note: String) {
    if let Err(error) = change::add_note(state, &one.change, &note) {
        eprintln!("{note} {error}");
    }
}

/// What a copy was made from. Another file at the same place never has the same, not even with the same size and time.
pub fn print(info: &Metadata) -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    let times = (info.ctime(), info.ctime_nsec(), info.mtime(), info.mtime_nsec());
    (info.dev(), info.ino(), info.len(), times).hash(&mut hasher);
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Folder as Place;

    #[test]
    fn only_the_very_folder_that_was_written_down_is_deleted() {
        let root = Place::new("mark");
        let (folder, away) = (root.join("data"), root.join("away"));
        fs::create_dir_all(folder.join("app/inner")).unwrap();
        fs::write(folder.join("app/inner/file"), "x").unwrap();
        let mark = Mark::make(&folder).unwrap();
        assert_eq!(Mark::make(&folder).unwrap(), mark, "it has one marker for good");
        fs::rename(&folder, &away).unwrap();
        assert!(!mark.is_here() && mark.fits(&away));

        // Another disk by the same name, even with a copy of everything, is another folder.
        fs::create_dir_all(folder.join("app")).unwrap();
        fs::write(folder.join("app/mine"), "x").unwrap();
        fs::copy(away.join(MARKER), folder.join(MARKER)).unwrap();
        assert!(!mark.is_here());
        mark.delete(&folder).unwrap_err();
        assert!(folder.join("app/mine").exists());
        fs::remove_dir_all(&folder).unwrap();
        std::os::unix::fs::symlink(&away, &folder).unwrap();
        mark.delete(&folder).unwrap_err();
        fs::remove_file(&folder).unwrap();
        fs::rename(&away, &folder).unwrap();
        mark.delete(&folder).unwrap();
        assert!(!folder.exists());
    }
}
