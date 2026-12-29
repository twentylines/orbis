//! Looking into a moment of the history, and taking single files out of it.

use std::fs::File;
use std::io::{self, BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::keeper::Moment;
use super::repository::{DAMAGED, Id, Kind, Repository};
use super::tree::{self, Node};
use crate::archive::Packer;
use crate::base64;
use crate::http::{invalid, refuse};
use crate::package::{hex, require_space};

/// More than this nobody reads, and a browser would take long to show it.
const MOST: usize = 5000;

/// Something in a moment. Without `app` it is part of Orbis itself.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub struct Spot {
    #[serde(alias = "id")]
    pub moment: String,
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default)]
    pub path: String,
}

fn is_open(app: bool, first: &str) -> bool {
    if app {
        first == "data" || first.starts_with("volume.")
    } else {
        first == "media"
    }
}

impl Spot {
    pub fn item(&self) -> io::Result<(&str, &str, &Path)> {
        let wrong = || refuse("Choose one file or folder inside the app’s data.");
        let app = self
            .app
            .as_deref()
            .filter(|urn| crate::backup::folder(urn).is_some())
            .ok_or_else(wrong)?;
        let (root, relative) = self.path.split_once('/').ok_or_else(wrong)?;
        if !is_open(self.app.is_some(), root)
            || self.path.len() > 4096
            || self.path.contains('\0')
            || relative
                .split('/')
                .any(|part| matches!(part, "" | "." | "..") || part.starts_with(".orbis-"))
        {
            return Err(wrong());
        }
        Ok((app, root, Path::new(relative)))
    }

    pub fn selected_size(&self, moment: &Moment) -> io::Result<u64> {
        let (app, _, _) = self.item()?;
        moment.require_complete(app)?;
        let mut pending = vec![self.find(moment)?];
        let mut bytes = 0u64;
        while let Some(next) = pending.pop() {
            next.name()?;
            match next.kind.as_str() {
                "file" => bytes = bytes.checked_add(next.size).ok_or_else(|| invalid(DAMAGED))?,
                "dir" => pending.extend(tree::list(&moment.repository, &next.subtree()?)?),
                _ => {
                    return Err(refuse(
                        "This selection includes a link or special file. Choose a regular file or folder.",
                    ));
                }
            }
        }
        Ok(bytes)
    }

    pub fn find(&self, moment: &Moment) -> io::Result<Node> {
        let gone = || refuse("This is not in the history. Go back and choose again.");
        let path = Path::new(&self.path);
        let mut parts = path.components();
        let first = parts.next().and_then(|part| part.as_os_str().to_str());
        if !first.is_some_and(|first| is_open(self.app.is_some(), first))
            || !path.components().all(|part| matches!(part, Component::Normal(_)))
        {
            return Err(gone());
        }
        tree::find(&moment.repository, moment.tree(self.app.as_deref())?, path)?.ok_or_else(gone)
    }
}

/// What is in this directory. Without a path these are the places that can be opened.
pub fn list(root: &Path, state: &Path, spot: &Spot) -> io::Result<Value> {
    let moment = Moment::open(root, state, &spot.moment)?;
    contents(&moment, spot)
}

pub(super) fn contents(moment: &Moment, spot: &Spot) -> io::Result<Value> {
    let nodes = if spot.path.is_empty() {
        let mut nodes = tree::list(&moment.repository, moment.tree(spot.app.as_deref())?)?;
        nodes.retain(|node| {
            node.name()
                .is_ok_and(|name| name.to_str().is_some_and(|name| is_open(spot.app.is_some(), name)))
        });
        nodes
    } else {
        let node = spot.find(moment)?;
        if node.kind != "dir" {
            return Err(refuse("This is a file."));
        }
        tree::list(&moment.repository, &node.subtree()?)?
    };
    let items = nodes.iter().take(MOST).map(|node| {
        Ok(json!({
            "name": node.name()?.to_string_lossy(),
            "kind": match node.kind.as_str() {
                "dir" => "folder",
                "symlink" => "link",
                other => other,
            },
            "size": node.size,
            "changed": node.changed() * 1000,
        }))
    });
    Ok(json!({ "items": items.collect::<io::Result<Vec<_>>>()?, "more": nodes.len() > MOST }))
}

/// How the desktop of one person was arranged. Older files of Orbis have none of them.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Desk {
    pub moment: String,
    pub user: u32,
    /// Only their own wallpaper with this SHA-256, instead of everything else.
    #[serde(default)]
    pub picture: Option<String>,
}

/// A larger wallpaper is not worth the wait for a small picture of the past.
const PICTURE: u64 = 8 << 20;
const ARRANGEMENT: u64 = 1 << 20;

pub fn desk(root: &Path, state: &Path, wanted: &Desk) -> io::Result<Value> {
    arrangement(&Moment::open(root, state, &wanted.moment)?, wanted)
}

pub(super) fn arrangement(moment: &Moment, wanted: &Desk) -> io::Result<Value> {
    let (repository, orbis, user) = (&moment.repository, moment.tree(None)?, wanted.user);
    let file = |path: String, most: u64| -> io::Result<Option<Vec<u8>>> {
        let node = tree::find(repository, orbis, &Path::new("state").join(path))?;
        let Some(node) = node.filter(|node| node.kind == "file" && node.size <= most) else {
            return Ok(None);
        };
        let mut bytes = Vec::with_capacity(node.size as usize);
        tree::read(repository, &node, &mut bytes)?;
        Ok(Some(bytes))
    };
    if let Some(wanted) = &wanted.picture {
        for ending in ["", ".saved", ".web", ".web.saved"] {
            if let Some(bytes) = file(format!("wallpapers/{user}.image{ending}"), PICTURE)?
                && hex(Sha256::digest(&bytes)) == *wanted
            {
                return Ok(json!({ "picture": base64::encode(&bytes, base64::LETTERS, "=") }));
            }
        }
        return Ok(json!({ "picture": null }));
    }
    // A file that cannot be read says nothing. What the others say still counts.
    let text = |path: String| -> io::Result<Value> {
        let bytes = file(path, ARRANGEMENT)?;
        Ok(bytes
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default())
    };
    Ok(json!({
        "desktop": text(format!("desktop/{user}.json"))?,
        "extras": text(format!("desktop-extras/{user}.json"))?,
        "widgets": text(format!("widgets/places/{user}.json"))?,
    }))
}

pub fn search(root: &Path, state: &Path, request: &Value) -> io::Result<Value> {
    let until = Instant::now() + Duration::from_secs(5);
    let (query, limit) = query(request)?;
    let moment = Moment::open(root, state, request["moment"].as_str().unwrap_or_default())?;
    matches(&moment, request["app"].as_str(), &query, limit, until)
}

pub(super) fn query(request: &Value) -> io::Result<(String, usize)> {
    let limit = request["limit"]
        .as_u64()
        .filter(|value| (1..=100).contains(value))
        .ok_or_else(|| refuse("Choose between 1 and 100 results."))?;
    let query = request["name"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.len() <= 1024 && !name.contains('/'))
        .ok_or_else(|| refuse("Enter part of a file name."))?;
    Ok((query.to_lowercase(), limit as usize))
}

pub(crate) fn matches(
    moment: &Moment,
    only: Option<&str>,
    query: &str,
    limit: usize,
    until: Instant,
) -> io::Result<Value> {
    let mut items = Vec::new();
    for (app, tree) in moment.trees() {
        if only.is_some() && only != app {
            continue;
        }
        let mut dirs = vec![(PathBuf::new(), *tree)];
        while let Some((path, id)) = dirs.pop() {
            if Instant::now() >= until {
                return Err(refuse("The search took too long. Try a more specific name."));
            }
            for node in tree::list(&moment.repository, &id)? {
                if Instant::now() >= until {
                    return Err(refuse("The search took too long. Try a more specific name."));
                }
                let name = node.name()?;
                let Some(name) = name.to_str() else { continue };
                if path.as_os_str().is_empty() && !is_open(app.is_some(), name) {
                    continue;
                }
                let next = path.join(name);
                if next.as_os_str().len() > 4096 {
                    continue;
                }
                if node.kind == "dir" {
                    dirs.push((next, node.subtree()?));
                } else if node.kind == "file" && name.to_lowercase().contains(query) {
                    if items.len() == limit {
                        return Ok(json!({"items":items,"more":true}));
                    }
                    items.push(json!({"app":app,"path":next,"name":name,"kind":"file","size":node.size,"changed":node.changed()*1000}));
                }
            }
        }
    }
    Ok(json!({"items":items,"more":false}))
}

struct Contents<'a> {
    repository: &'a Repository,
    left: std::vec::IntoIter<Id>,
    piece: io::Cursor<Vec<u8>>,
    progress: &'a mut dyn FnMut(u64) -> io::Result<()>,
}

impl<'a> Contents<'a> {
    fn of(
        repository: &'a Repository,
        node: &Node,
        progress: &'a mut dyn FnMut(u64) -> io::Result<()>,
    ) -> io::Result<Self> {
        Ok(Self {
            repository,
            left: node.pieces().collect::<io::Result<Vec<_>>>()?.into_iter(),
            piece: io::Cursor::default(),
            progress,
        })
    }
}

impl Read for Contents<'_> {
    fn read(&mut self, to: &mut [u8]) -> io::Result<usize> {
        loop {
            let count = self.piece.read(to)?;
            if count > 0 || to.is_empty() {
                return Ok(count);
            }
            let Some(next) = self.left.next() else { return Ok(0) };
            self.piece = io::Cursor::new(self.repository.piece(Kind::Data, &next)?);
            (self.progress)(self.piece.get_ref().len() as u64)?;
        }
    }
}

fn pack<W: Write>(
    repository: &Repository,
    node: &Node,
    path: &Path,
    packer: &mut Packer<W>,
    progress: &mut dyn FnMut(u64) -> io::Result<()>,
) -> io::Result<()> {
    let Some(entry) = node.entry(path.to_owned())? else {
        return Ok(());
    };
    packer.add(&entry, Contents::of(repository, node, progress)?)?;
    if node.kind == "dir" {
        for child in tree::list(repository, &node.subtree()?)? {
            pack(repository, &child, &path.join(child.name()?), packer, progress)?;
        }
    }
    Ok(())
}

/// Writes a file as it was, or a folder as one archive. Returns the name it should be saved under.
pub fn take(
    root: &Path,
    state: &Path,
    spot: &Spot,
    to: &Path,
    progress: &mut dyn FnMut(u64, u64) -> io::Result<()>,
) -> io::Result<String> {
    let moment = Moment::open(root, state, &spot.moment)?;
    let (node, repository) = (spot.find(&moment)?, &moment.repository);
    let total = match node.kind.as_str() {
        "dir" => tree::size(repository, &node.subtree()?)?,
        "file" => node.size,
        _ => return Err(refuse("This is only a link to something else.")),
    };
    require_space(to.parent().ok_or(io::ErrorKind::InvalidInput)?, total)?;
    let mut done = 0;
    let mut count = |bytes: u64| {
        done += bytes;
        progress(done, total)
    };
    let mut output = BufWriter::new(File::create_new(to)?);
    let app = spot.app.as_deref().and_then(|app| app.split(':').next());
    let name = match node.name()?.to_string_lossy() {
        name if name == "data" && !spot.path.contains('/') => app.unwrap_or("data").to_owned(),
        name => name.trim_start_matches("volume.").to_owned(),
    };
    let name = if node.kind == "dir" {
        let mut packer = Packer::new(output);
        pack(repository, &node, Path::new(&name), &mut packer, &mut count)?;
        output = packer.finish()?;
        format!("{name}.tar")
    } else {
        if io::copy(&mut Contents::of(repository, &node, &mut count)?, &mut output)? != node.size {
            return Err(invalid(DAMAGED));
        }
        name
    };
    output
        .into_inner()
        .map_err(io::IntoInnerError::into_error)?
        .sync_all()?;
    Ok(name)
}
