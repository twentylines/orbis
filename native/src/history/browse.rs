//! Looking into a moment of the history, and taking single files out of it.

use std::fs::File;
use std::io::{self, BufWriter, Read, Write};
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::keeper::Moment;
use super::repository::{DAMAGED, Id, Kind, Repository};
use super::tree::{self, Node};
use crate::archive::Packer;
use crate::http::{invalid, refuse};
use crate::package::require_space;

/// More than this nobody reads, and a browser would take long to show it.
const MOST: usize = 5000;

/// Something in a moment. Without `app` it is part of Orbis itself.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Spot {
    pub moment: String,
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default)]
    pub path: String,
}

impl Spot {
    /// The passwords and keys of Orbis are for a restore only.
    fn is_open(&self, first: &str) -> bool {
        match self.app {
            Some(_) => first == "data" || first.starts_with("volume."),
            None => first == "media",
        }
    }

    fn find(&self, moment: &Moment) -> io::Result<Node> {
        let gone = || refuse("This is not in the history. Go back and choose again.");
        let path = Path::new(&self.path);
        let mut parts = path.components();
        let first = parts.next().and_then(|part| part.as_os_str().to_str());
        if !first.is_some_and(|first| self.is_open(first))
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
    let nodes = if spot.path.is_empty() {
        let mut nodes = tree::list(&moment.repository, moment.tree(spot.app.as_deref())?)?;
        nodes.retain(|node| {
            node.name()
                .is_ok_and(|name| name.to_str().is_some_and(|name| spot.is_open(name)))
        });
        nodes
    } else {
        let node = spot.find(&moment)?;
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
