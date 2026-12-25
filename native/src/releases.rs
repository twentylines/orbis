//! Which versions exist, and which of them this server wants.

use std::cmp::Ordering;
use std::io;
use std::path::Path;

use serde_json::{Value, json};

use crate::files;
use crate::package::{Manifest, publishers};
use crate::web::Web;

const HOME: &str = "https://github.com/twentylines/orbis";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Channel {
    Stable,
    Nightly,
}

impl Channel {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "stable" => Some(Self::Stable),
            "preview" | "nightly" => Some(Self::Nightly),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Nightly => "nightly",
        }
    }

    /// Installed servers know the preview channel by its old name.
    pub fn shown(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Nightly => "preview",
        }
    }

    pub fn offers(self, tag: &str) -> bool {
        Version::parse(tag).is_some_and(|version| self == Self::Nightly || version.stable())
    }
}

/// The parts of a version in order of weight. A release outranks its previews.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version([u64; 5]);

impl Version {
    pub fn parse(text: &str) -> Option<Self> {
        let text = text.strip_prefix('v').unwrap_or(text);
        let (core, preview) = text
            .split_once('-')
            .map_or((text, None), |(core, rest)| (core, Some(rest)));
        let number = |text: &str| {
            let plain = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
            text.parse::<u64>().ok().filter(|_| plain)
        };
        let mut parts = core.split('.').map(number);
        let mut next = || parts.next().flatten();
        let (major, minor, patch) = (next()?, next()?, next()?);
        if parts.next().is_some() {
            return None;
        }
        let (stage, step) = match preview.map(|preview| preview.split_once('.')) {
            None => (2, 0),
            Some(Some(("rc", step))) => (1, number(step)?),
            Some(Some(("beta", step))) => (0, number(step)?),
            Some(_) => return None,
        };
        Some(Self([major, minor, patch, stage, step]))
    }

    pub fn stable(self) -> bool {
        self.0[3] == 2
    }
}

/// A preview is numbered by its build. 0.9.15-beta.27010802 is the second one of 8 January 2027, shown as 270108b.
pub fn build(version: &str) -> Option<String> {
    let Version([.., stage, number]) = Version::parse(version)?;
    let (day, step) = (number / 100, number % 100);
    let sound = stage == 0
        && (100_000..=999_999).contains(&day)
        && (1..=12).contains(&(day / 100 % 100))
        && (1..=31).contains(&(day % 100))
        && (1..=26).contains(&step);
    let letter = (step > 1).then(|| char::from(b'`' + step as u8));
    sound.then(|| format!("{day}{}", letter.map(String::from).unwrap_or_default()))
}

/// How a version is written in a sentence.
pub fn label(version: &str) -> String {
    build(version).map_or_else(
        || version.trim_start_matches('v').to_owned(),
        |build| format!("build {build}"),
    )
}

pub fn compare(one: &str, other: &str) -> Option<Ordering> {
    Some(Version::parse(one)?.cmp(&Version::parse(other)?))
}

/// The channel the dashboard shows. A damaged file means stable, because an update must never depend on it.
pub fn channel(root: &Path) -> (Channel, String) {
    let state = root.join("state");
    for file in ["orbis-update-policy/channel.json", "orbis-release-channel.json"] {
        let saved: Value = files::load(&state.join(file), 4096).unwrap_or_default();
        if let (Some(channel), Some(revision)) = (
            saved["channel"].as_str().and_then(Channel::parse),
            saved["revision"].as_str(),
        ) {
            return (channel, revision.to_owned());
        }
    }
    (Channel::Stable, "initial".to_owned())
}

pub fn choose(root: &Path, channel: Channel) -> io::Result<()> {
    let folder = root.join("state/orbis-update-policy");
    files::directory(&folder, 0o700)?;
    let record = json!({ "version": 1, "channel": channel.name(), "revision": crate::guard::identifier() });
    files::save(&folder.join("channel.json"), &record)
}

pub struct Releases {
    home: String,
    pub keys: Vec<Vec<u8>>,
}

fn tags(feed: &str) -> impl Iterator<Item = &str> {
    feed.split("<id>tag:github.com,2008:Repository/")
        .skip(1)
        .filter_map(|entry| entry.split_once("</id>")?.0.split_once('/').map(|(_, tag)| tag))
}

impl Releases {
    /// Somewhere else can be named in the settings, such as a private mirror. What it serves must still be signed.
    pub fn new(home: Option<String>) -> Self {
        Self {
            home: home.unwrap_or_else(|| HOME.to_owned()).trim_end_matches('/').to_owned(),
            keys: publishers(),
        }
    }

    pub fn file(&self, tag: &str) -> String {
        format!("{}/releases/download/{tag}/orbis.orbis", self.home)
    }

    pub fn latest(&self, channel: Channel) -> io::Result<String> {
        let web = Web::default();
        let newest = web
            .redirect(&format!("{}/releases/latest", self.home))
            .map(|to| to.and_then(|to| to.rsplit_once("/tag/").map(|(_, tag)| tag.to_owned())));
        let feed = if channel == Channel::Nightly || !matches!(newest, Ok(Some(_))) {
            web.text(&format!("{}/releases.atom", self.home), 1 << 20)
        } else {
            Ok(String::new())
        };
        let feed = match (feed, &newest) {
            (Err(error), Err(_)) => return Err(error),
            (feed, _) => feed.unwrap_or_default(),
        };
        let mut all: Vec<&str> = tags(&feed)
            .chain(newest.as_ref().ok().and_then(|tag| tag.as_deref()))
            .collect();
        all.retain(|tag| channel.offers(tag));
        all.sort_by_key(|tag| std::cmp::Reverse(Version::parse(tag)));
        all.dedup();
        // A release can be announced a little before its files are there.
        for tag in all.iter().take(5) {
            match self.manifest(tag) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
                Ok(_) => return Ok((*tag).to_owned()),
            }
        }
        Err(io::Error::new(io::ErrorKind::NotFound, "No release is available yet."))
    }

    /// Every release, and whether that is certain. The feed only ever shows a few at once.
    pub fn all(&self) -> io::Result<(Vec<String>, bool)> {
        let (web, feed) = (Web::default(), format!("{}/releases.atom", self.home));
        let mut all: Vec<String> = Vec::new();
        for page in 0..20 {
            let next = all.last().map(|last| format!("{feed}?after={last}"));
            let text = match web.text(next.as_ref().unwrap_or(&feed), 1 << 20) {
                Err(error) if page == 0 => return Err(error),
                Err(_) => return Ok((all, false)),
                Ok(text) => text,
            };
            let known = all.len();
            for tag in tags(&text) {
                if !all.iter().any(|one| one == tag) {
                    all.push(tag.to_owned());
                }
            }
            if all.len() == known {
                return Ok((all, true));
            }
        }
        Ok((all, false))
    }

    /// What the release says about the data it can read. It is not signed, so it only ever serves as advice.
    pub fn migrations(&self, tag: &str) -> io::Result<String> {
        let text = Web::default().text(
            &format!("{}/releases/download/{tag}/release-manifest.json", self.home),
            1 << 16,
        )?;
        let manifest: Value = serde_json::from_str(&text)?;
        let known = manifest["migrationFingerprint"].as_str();
        known.map(str::to_owned).ok_or_else(|| io::ErrorKind::NotFound.into())
    }

    /// The release somebody means by its version or by its build.
    pub fn named(&self, name: &str) -> io::Result<Option<String>> {
        if Version::parse(name).is_some() {
            return Ok(Some(format!("v{}", name.trim_start_matches('v'))));
        }
        if name.len() > 7 || !name.starts_with(|first: char| first.is_ascii_digit()) {
            return Ok(None);
        }
        let feed = Web::default().text(&format!("{}/releases.atom", self.home), 1 << 20)?;
        Ok(tags(&feed)
            .find(|tag| build(tag).as_deref() == Some(name))
            .map(str::to_owned))
    }

    /// Reads and checks only the start of a package, so a review costs almost nothing.
    pub fn manifest(&self, tag: &str) -> io::Result<(Manifest, String)> {
        let start = Web::default()
            .download(&self.file(tag), |_, _| {})
            .map_err(|error| unpublished(tag, error))?;
        let (manifest, identity) = crate::package::peek(start, &self.keys)?;
        same(tag, &manifest.version)?;
        manifest.program()?;
        Ok((manifest, identity))
    }
}

/// Releases from before packages existed can only be left, not installed.
pub fn unpublished(tag: &str, error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::NotFound {
        return io::Error::new(error.kind(), format!("There is no package for Orbis {}.", label(tag)));
    }
    error
}

pub fn same(tag: &str, version: &str) -> io::Result<()> {
    if tag.strip_prefix('v') == Some(version) {
        return Ok(());
    }
    Err(crate::http::invalid(format!(
        "The download for {tag} holds Orbis {} instead.",
        label(version)
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_previews_by_build() {
        for (tag, shown) in [
            ("v0.9.15-beta.26122401", "261224"),
            ("0.9.15-beta.26122402", "261224b"),
            ("v1.1.0-beta.27010826", "270108z"),
        ] {
            assert_eq!(build(tag).as_deref(), Some(shown));
        }
        for other in [
            "0.9.15-beta.1",
            "1.0.0",
            "0.9.15-rc.26122401",
            "0.9.15-beta.26122400",
            "0.9.15-beta.26122427",
            "0.9.15-beta.26130101",
        ] {
            assert_eq!(build(other), None, "{other}");
        }
        assert_eq!(label("v0.9.15-beta.26122402"), "build 261224b");
        assert_eq!(label("v1.0.0"), "1.0.0");
    }

    #[test]
    fn finds_a_release_by_its_build() {
        let feed = b"<id>tag:github.com,2008:Repository/1/v0.9.15-beta.26122402</id>\
            <id>tag:github.com,2008:Repository/1/v0.9.15-beta.26122401</id>";
        let releases = Releases::new(Some(crate::fake::serve(&[("/releases.atom", feed)])));
        let named = |name| releases.named(name).unwrap();
        assert_eq!(named("261224").as_deref(), Some("v0.9.15-beta.26122401"));
        assert_eq!(named("261224b").as_deref(), Some("v0.9.15-beta.26122402"));
        assert_eq!(named("1.0.0").as_deref(), Some("v1.0.0"));
        for unknown in ["261224c", "preview", ""] {
            assert_eq!(named(unknown), None, "{unknown}");
        }
    }

    #[test]
    fn orders_versions() {
        let sorted = [
            "v0.9.14",
            "0.9.15-beta.1",
            "v0.9.15-beta.10",
            "v0.9.15-beta.26122401",
            "v0.9.15-beta.26122402",
            "v0.9.15-beta.26123101",
            "v0.9.15-beta.27010801",
            "v0.9.15-rc.1",
            "v0.9.15",
            "v0.10.0-beta.1",
            "v1.0.0",
            "v1.0.1-beta.27060101",
        ];
        for pair in sorted.windows(2) {
            assert_eq!(compare(pair[0], pair[1]), Some(Ordering::Less), "{pair:?}");
        }
        for wrong in [
            "",
            "v1",
            "v1.2",
            "v1.2.3.4",
            "v1.2.x",
            "v1.2.3-alpha.1",
            "v1.2.3-beta",
            "v+1.2.3",
        ] {
            assert_eq!(Version::parse(wrong), None, "{wrong}");
        }
        assert!(Channel::Nightly.offers("v0.9.15-beta.2") && !Channel::Stable.offers("v0.9.15-beta.2"));
    }

    #[test]
    fn reads_the_feed() {
        let feed = "<feed><id>tag:github.com,2008:https://github.com/x/y/releases</id><entry>\
            <id>tag:github.com,2008:Repository/12/v0.9.15-beta.1</id></entry><entry>\
            <id>tag:github.com,2008:Repository/12/v0.9.14</id></entry></feed>";
        assert_eq!(tags(feed).collect::<Vec<_>>(), ["v0.9.15-beta.1", "v0.9.14"]);
    }

    #[test]
    fn remembers_the_channel() {
        let root = crate::fake::Folder::new("channel");
        assert_eq!(channel(&root), (Channel::Stable, "initial".to_owned()));
        choose(&root, Channel::Nightly).unwrap();
        let (saved, revision) = channel(&root);
        assert_eq!((saved, revision.len()), (Channel::Nightly, 36));
        std::fs::write(root.join("state/orbis-update-policy/channel.json"), "{").unwrap();
        assert_eq!(channel(&root).0, Channel::Stable);
    }
}
