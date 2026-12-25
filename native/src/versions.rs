//! The versions that can be installed instead of this one, as Sentinel offers them while the dashboard is down.

use std::cmp::Ordering;
use std::io;
use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::docker::{Docker, found};
use crate::files;
use crate::http::refuse;
use crate::install::Product;
use crate::package::{Package, hex};
use crate::place::Place;
use crate::releases::{Channel, Releases, Version, compare};

/// The first release that has a package.
const FIRST: &str = "0.9.15-beta.2";
const OFFLINE: &str = "The list of releases could not be loaded";

/// What a release says that accepts any name to sign in.
const ANY_NAME: &str = "orbis.account-identifier.v1";

/// What older releases accept as an email address.
fn is_address(name: &str) -> bool {
    let Some((user, host)) = name.rsplit_once('@') else {
        return false;
    };
    let fits = |text: &str, also: &[u8]| {
        !text.is_empty()
            && text
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || also.contains(&byte))
    };
    let end = host.rsplit_once('.').map_or("", |(_, end)| end);
    user.split('.').all(|part| fits(part, b"!#$%&'*+-/=?^_`{|}~"))
        && host.split('.').all(|part| fits(part, b"-"))
        && end.len() > 1
        && end.bytes().all(|byte| byte.is_ascii_alphabetic())
}

pub struct Versions<'a> {
    pub place: &'a Place,
    pub docker: &'a Docker,
    pub releases: &'a Releases,
    pub root: &'a Path,
}

/// The same rule as in the dashboard: a preview only goes back to previews of the same version.
pub fn operation(tag: &str, installed: &str, channel: Channel) -> Option<&'static str> {
    if !tag.starts_with('v') || !channel.offers(tag) {
        return None;
    }
    let numbers = |version: &str| {
        let version = version.trim_start_matches('v');
        version.split('-').next().unwrap_or_default().to_owned()
    };
    match compare(tag, installed)? {
        Ordering::Greater => Some("update"),
        Ordering::Less if compare(tag, FIRST) == Some(Ordering::Less) => None,
        Ordering::Less if Version::parse(tag)?.stable() || numbers(tag) == numbers(installed) => Some("downgrade"),
        _ => None,
    }
}

impl Versions<'_> {
    pub fn installed(&self) -> String {
        Package::open(&self.place.current())
            .map_or_else(|_| crate::cli::installed(self.root), |package| package.manifest.version)
    }

    /// Releases that are here with everything they need.
    fn here(&self) -> Vec<Package> {
        let complete = |package: &Package| {
            let product = Product::of(package)?;
            for image in product.images.values() {
                if found(self.docker.image(&image.reference))?.is_none() {
                    return Err(refuse("An image is missing."));
                }
            }
            Ok(())
        };
        files::items(self.place.releases())
            .filter(|item| !item.file_name().to_string_lossy().starts_with('.'))
            .filter_map(|item| Package::open(&item.path()).ok())
            .filter(|package| complete(package).is_ok())
            .collect()
    }

    /// Without the release server only what is on this server already.
    pub fn list(&self) -> Value {
        let installed = self.installed();
        let channel = crate::releases::channel(self.root).0;
        let (mut tags, complete, offline) = match self.releases.all() {
            Ok((tags, complete)) => (tags, complete, None),
            Err(error) => {
                let here = self.here().into_iter();
                let tags = here.map(|package| format!("v{}", package.manifest.version));
                (tags.collect(), false, Some(format!("{OFFLINE}. {error}")))
            }
        };
        tags.sort_by_key(|tag| std::cmp::Reverse(Version::parse(tag)));
        tags.dedup();
        let versions = tags.iter().filter_map(|tag| {
            let operation = operation(tag, &installed, channel)?;
            Some(json!({ "tag": tag, "operation": operation }))
        });
        json!({
            "installed": installed,
            "channel": channel.name(),
            "complete": complete,
            "offline": offline,
            "versions": versions.collect::<Vec<_>>(),
        })
    }

    pub fn allowed(&self, tag: &str) -> io::Result<&'static str> {
        let channel = crate::releases::channel(self.root).0;
        operation(tag, &self.installed(), channel)
            .ok_or_else(|| refuse("This version cannot be installed from the installed one. Refresh the list."))
    }

    /// Checks the signature of a release and says which package it is, and what somebody should know before.
    pub fn review(&self, tag: &str) -> io::Result<Value> {
        let operation = self.allowed(tag)?;
        let (manifest, identity) = self.releases.manifest(tag).or_else(|error| {
            let version = tag.trim_start_matches('v');
            let mut here = self.here().into_iter();
            let package = here.find(|package| package.manifest.version == version);
            let package = package.and_then(|package| package.verified().ok()).ok_or(error)?;
            Ok::<_, io::Error>((package.manifest.clone(), package.identity.clone()))
        })?;
        let mut warnings = Vec::new();
        if operation == "downgrade" {
            let current =
                Package::open(&self.place.current()).map(|package| package.manifest.product["runtipi"].clone());
            if current.is_ok_and(|current| current != manifest.product["runtipi"]) {
                warnings
                    .push("This release is built on another version of Runtipi. Installed apps may need attention.");
            }
            let theirs = self.releases.published(tag).unwrap_or_default();
            let mut unsure = false;
            match (theirs["migrationFingerprint"].as_str(), self.migrations()) {
                (Some(theirs), Ok(ours)) if theirs == ours => {}
                (Some(_), Ok(_)) => warnings.push(
                    "This release does not know the newest changes to your database. Some features may not work with it.",
                ),
                _ => unsure = true,
            }
            if theirs["accountIdentifierCompatibility"] != ANY_NAME {
                match self.names() {
                    Ok(names) if names.iter().all(|name| is_address(name)) => {}
                    Ok(_) => warnings.push(
                        "This release only accepts an email address to sign in, and an account here has another name. It could not sign in to the dashboard any more. Change its name in Settings > Security first.",
                    ),
                    Err(_) => unsure = true,
                }
            }
            if unsure {
                warnings.push(
                    "Orbis could not check whether this release can read your current data and accepts your sign-in names.",
                );
            }
            warnings.push("Automatic Orbis and system updates are paused for a downgrade. Your schedules and per-app rules are retained.");
        }
        Ok(json!({
            "targetTag": tag,
            "currentTag": self.installed(),
            "operation": operation,
            "identity": identity,
            "warnings": warnings,
        }))
    }

    fn names(&self) -> io::Result<Vec<String>> {
        let sql = r#"SELECT username FROM "user""#;
        let rows = crate::reset::ask(self.docker, self.root, sql, Duration::from_secs(20))?;
        let names = rows.lines().map(str::trim).filter(|name| !name.is_empty());
        Ok(names.map(str::to_owned).collect())
    }

    /// The changes made to the database so far, counted like in `scripts/release/migrations.sh`.
    fn migrations(&self) -> io::Result<String> {
        let sql = "SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY id";
        let rows = crate::reset::ask(self.docker, self.root, sql, Duration::from_secs(20))?;
        let rows: Vec<String> = rows
            .lines()
            .filter_map(|row| row.split_once('|'))
            .map(|(at, hash)| format!(r#"{{"createdAt":{at},"hash":"{hash}"}}"#))
            .collect();
        Ok(format!(
            "sha256:{}",
            hex(Sha256::digest(format!("[{}]", rows.join(","))))
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::is_address;

    #[test]
    fn a_name_is_only_an_address_if_older_releases_think_so() {
        for name in ["me@example.org", "a.b+c@mail.example.co"] {
            assert!(is_address(name), "{name}");
        }
        for name in [
            "",
            "me",
            "me@",
            "@example.org",
            "me@host",
            "a..b@example.org",
            "me you@example.org",
            "me@example.1",
        ] {
            assert!(!is_address(name), "{name}");
        }
    }
}
