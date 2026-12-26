use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{Repository, keeper, repository};
use crate::{backup::now, files, guard, http::refuse, json::Json, package::hex};

fn locate(folder: &Path) -> Option<PathBuf> {
    if !folder.is_absolute() {
        return None;
    }
    [
        folder.join("orbis-history"),
        folder.join("backups/history"),
        folder.to_owned(),
    ]
    .into_iter()
    .find(|at| Repository::exists(at) && at.join("snapshots").is_dir() && at.join("keys").is_dir())
    .and_then(|at| at.canonicalize().ok())
}

pub fn find(folder: Option<&str>) -> io::Result<Value> {
    let mut folders = match folder {
        Some(folder) => vec![locate(Path::new(folder)).ok_or_else(|| refuse(repository::ABSENT))?],
        None => files::mounts()?
            .iter()
            .filter(|path| !["/sys", "/proc"].iter().any(|base| path.starts_with(base)))
            .filter_map(|root| locate(root))
            .take(64)
            .collect(),
    };
    folders.sort();
    folders.dedup();
    Ok(json!({ "folders": folders }))
}

pub fn seal<'a>(parts: impl Iterator<Item = &'a str>) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part);
    }
    hex(hash.finalize())
}

#[derive(Serialize, Deserialize)]
pub struct Selection {
    at: PathBuf,
    key: String,
    repository: String,
    seal: String,
}

impl Selection {
    pub fn open(&self, id: &str) -> io::Result<keeper::Moment> {
        if !Repository::exists(&self.at) {
            return Err(refuse("Reconnect the disk with the selected history."));
        }
        let repository = Repository::open(&self.at, &self.key)?;
        if self.repository != repository.id {
            return Err(refuse("The disk holds another history. Open the right one."));
        }
        keeper::Moment::from_repository(repository, id, Some(&self.seal))
    }
}

pub struct Session {
    pub owner: u64,
    pub until: u64,
    pub checked: Option<String>,
    at: PathBuf,
    key: String,
    repository: String,
    moments: HashMap<String, String>,
}

impl Session {
    pub fn new(owner: u64, folder: &str, key: &str) -> io::Result<(Self, Value)> {
        let at = locate(Path::new(folder)).ok_or_else(|| refuse(repository::ABSENT))?;
        let key = key.split_whitespace().collect::<String>().to_uppercase();
        let repository = Repository::enter(&at, &key)?;
        let list = keeper::list(&repository)?;
        let moments = list
            .each()
            .filter(|one| one["whole"] == true && guard::is_identifier(one["id"].text()))
            .map(|one| {
                (
                    one["id"].text().to_owned(),
                    seal(one["parts"].each().map(|p| p["id"].text())),
                )
            })
            .collect();
        let until = now() + 3_600_000;
        let reply = json!({ "history": guard::identifier(), "until": until, "moments": list });
        Ok((
            Self {
                owner,
                until,
                checked: None,
                at,
                key,
                repository: repository.id.clone(),
                moments,
            },
            reply,
        ))
    }

    pub fn valid(&self) -> bool {
        self.until > now()
    }

    pub fn select(&mut self, id: &str, restore: bool) -> io::Result<Selection> {
        let seal = self
            .moments
            .get(id)
            .ok_or_else(|| refuse("Choose a complete server backup from this history."))?;
        if restore && self.checked.take().as_deref() != Some(id) {
            return Err(refuse("Check what would be replaced first."));
        }
        Ok(Selection {
            at: self.at.clone(),
            key: self.key.clone(),
            repository: self.repository.clone(),
            seal: seal.clone(),
        })
    }
}
