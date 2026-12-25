//! Debian, Ubuntu and Raspberry Pi OS.

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

use serde_json::{Value, json};

use super::{Checked, refuse, words};
use crate::command::output;
use crate::host::sample;
use crate::json::Json;

const QUIET: Duration = Duration::from_secs(45);

/// Name, installed version and new version.
type Change = (String, Option<String>, String);

fn read(program: &str, arguments: &[&str], most: usize) -> io::Result<String> {
    let text = output(program, arguments, most, QUIET)?.good(program);
    let text = text.map_err(|error| {
        refuse(super::presentable(&format!(
            "APT cannot work out these packages. {error}"
        )))
    })?;
    Ok(String::from_utf8_lossy(&text).into_owned())
}

fn architecture() -> io::Result<String> {
    Ok(read("dpkg", &["--print-architecture"], 64)?.trim().to_owned())
}

/// APT leaves out the architecture when it is the server's own.
fn plain(name: &str, own: &str) -> String {
    name.strip_suffix(own)
        .and_then(|name| name.strip_suffix(':'))
        .unwrap_or(name)
        .to_owned()
}

fn valid(name: &str) -> bool {
    name.len() <= 180
        && name.starts_with(|first: char| first.is_ascii_lowercase() || first.is_ascii_digit())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"+.-:".contains(&byte))
}

/// Reads what APT says it would do. `Inst name [old] (new source [architecture])`.
fn planned(text: &str, own: &str) -> io::Result<Vec<Change>> {
    let mut changes = Vec::new();
    for line in text.lines() {
        if let Some(name) = line.strip_prefix("Remv ").or_else(|| line.strip_prefix("Purg ")) {
            let name = name.split(' ').next().unwrap_or_default();
            return Err(refuse(format!("This would remove {name}. Review it on the server.")));
        }
        let Some(rest) = line.strip_prefix("Inst ") else {
            continue;
        };
        let parsed = rest.split_once(' ').and_then(|(name, rest)| {
            let (old, rest) = match rest.strip_prefix('[') {
                Some(rest) => {
                    let (old, rest) = rest.split_once("] ")?;
                    (Some(old.to_owned()), rest)
                }
                None => (None, rest),
            };
            let new = rest.strip_prefix('(')?.split([' ', ')']).next()?;
            Some((plain(name, own), old, new.to_owned()))
        });
        changes.push(parsed.ok_or_else(|| refuse("APT described a change in an unknown way."))?);
    }
    Ok(changes)
}

fn simulate(arguments: &[&str], own: &str) -> io::Result<Vec<Change>> {
    let arguments = [&["--simulate", "--no-remove"], arguments].concat();
    planned(&read("apt-get", &arguments, 1 << 20)?, own)
}

/// Where each suite comes from, as `apt-cache policy` lists it.
fn origins(text: &str) -> HashMap<String, (String, String)> {
    let mut all = HashMap::new();
    let mut release: HashMap<&str, &str> = HashMap::new();
    for line in text.lines().map(str::trim) {
        if let Some(line) = line.strip_prefix("release ") {
            release = line.split(',').filter_map(|part| part.split_once('=')).collect();
        } else if let Some(site) = line.strip_prefix("origin ") {
            let origin = release.get("o").copied().unwrap_or_default();
            for suite in ["a", "n"].iter().filter_map(|key| release.get(key)) {
                all.entry((*suite).to_owned())
                    .or_insert_with(|| (origin.to_owned(), site.to_owned()));
            }
        }
    }
    all
}

/// `name/suite,suite version architecture [upgradable from: version]`
fn upgradable(line: &str, own: &str) -> Option<(Change, Vec<String>)> {
    let (name, rest) = line.split_once('/')?;
    let mut parts = rest.split(' ');
    let (suites, new, architecture) = (parts.next()?, parts.next()?, parts.next()?);
    let old = line.split_once(": ")?.1.strip_suffix(']')?;
    let own = architecture == own || architecture == "all";
    let name = if own {
        name.to_owned()
    } else {
        format!("{name}:{architecture}")
    };
    let suites = suites.split(',').filter(|suite| *suite != "now").map(str::to_owned);
    valid(&name).then(|| ((name, Some(old.to_owned()), new.to_owned()), suites.collect()))
}

pub fn list() -> io::Result<Vec<Value>> {
    let own = architecture()?;
    let listed = read("apt", &["list", "--upgradable"], 4 << 20)?;
    let mut rows: Vec<(Change, Vec<String>)> = listed.lines().filter_map(|line| upgradable(line, &own)).collect();
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    rows.sort_unstable();
    rows.dedup_by(|one, other| one.0.0 == other.0.0);
    // This leaves out what the distribution or the owner holds back. Every new kernel is a new package.
    let ready: HashSet<Change> = simulate(&["--with-new-pkgs", "upgrade"], &own)?.into_iter().collect();
    let places = origins(&read("apt-cache", &["policy"], 1 << 20).unwrap_or_default());
    let wanted: Vec<String> = rows.iter().map(|((name, _, new), _)| format!("{name}={new}")).collect();
    let mut arguments = vec!["show", "--"];
    arguments.extend(wanted.iter().map(String::as_str));
    let about = read("apt-cache", &arguments, 32 << 20).unwrap_or_default();
    let sizes: HashMap<(&str, &str), u64> = about
        .split("\n\n")
        .filter_map(|one| {
            let field = |key: &str| one.lines().find_map(|line| line.strip_prefix(key)?.strip_prefix(": "));
            Some(((field("Package")?, field("Version")?), sample::digits(field("Size")?)?))
        })
        .collect();
    Ok(rows
        .into_iter()
        .map(|(change, suites)| {
            let sources: Vec<Value> = suites
                .iter()
                .take(3)
                .map(|suite| {
                    let (origin, site) = places.get(suite).cloned().unzip();
                    json!({ "origin": origin, "archive": suite, "site": site, "trusted": true })
                })
                .collect();
            let base = change.0.split(':').next().unwrap_or_default();
            json!({
                "ready": ready.contains(&change), "security": suites.iter().any(|suite| suite.ends_with("-security")),
                "downloadBytes": sizes.get(&(base, change.2.as_str())), "sources": sources,
                "name": change.0, "installedVersion": change.1, "candidateVersion": change.2,
            })
        })
        .collect())
}

pub fn changes(name: &str, version: &str) -> io::Result<String> {
    if !valid(name) {
        return Err(refuse("Choose one package."));
    }
    let target = format!("{name}={version}");
    let limit = Duration::from_secs(20);
    let answer = output("apt-get", &["-qq", "changelog", &target], 8 << 20, limit)?;
    Ok(String::from_utf8_lossy(&answer.good("apt-get").unwrap_or_default()).into_owned())
}

fn install(selected: &[Value]) -> Vec<String> {
    let field = |row: &Value, key: &str| row[key].text().to_owned();
    selected
        .iter()
        .map(|row| format!("{}={}", field(row, "name"), field(row, "candidateVersion")))
        .collect()
}

pub fn review(selected: Vec<Value>, new: bool) -> io::Result<Checked> {
    let own = architecture()?;
    let targets = install(&selected);
    let mut arguments = vec!["--no-install-recommends", "install"];
    if !new {
        arguments.push("--only-upgrade");
    }
    arguments.push("--");
    arguments.extend(targets.iter().map(String::as_str));
    let changes = simulate(&arguments, &own)?;
    let included = |row: &Value| {
        changes
            .iter()
            .any(|(name, _, version)| row["name"] == name.as_str() && row["candidateVersion"] == version.as_str())
    };
    if changes.is_empty() || !selected.iter().all(included) {
        return Err(refuse("The selected packages changed. Try again."));
    }
    let operations = changes
        .into_iter()
        .map(|(name, old, version)| {
            let action = if old.is_some() { "upgrade" } else { "install" };
            json!({ "name": name, "installedVersion": old, "candidateVersion": version, "action": action })
        })
        .collect();
    Ok(Checked { selected, operations })
}

pub fn available(name: &str) -> io::Result<Vec<Value>> {
    let own = architecture()?;
    let changes = simulate(&["--no-install-recommends", "install", "--", name], &own)?;
    let found = changes.into_iter().find(|(one, old, _)| one == name && old.is_none());
    let (name, _, version) =
        found.ok_or_else(|| refuse(format!("This system does not offer {name}. Refresh its package lists.")))?;
    Ok(vec![
        json!({ "name": name, "installedVersion": null, "candidateVersion": version }),
    ])
}

pub fn commands(checked: &Checked) -> Vec<Vec<String>> {
    let mut install_all = words(
        "/usr/bin/apt-get -y -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef \
         -o Dpkg::Options::=--force-confold --no-remove --no-install-recommends install --",
    );
    install_all.extend(install(&checked.selected));
    // Finishes whatever an earlier power cut or crash left half installed. Does nothing otherwise.
    let repair = words("/usr/bin/dpkg --force-confdef --force-confold --configure -a");
    vec![repair, install_all]
}

pub fn refresh() -> Vec<String> {
    words(
        "/usr/bin/apt-get --error-on=any -o DPkg::Lock::Timeout=60 -o Acquire::Retries=2 \
         -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update",
    )
}

pub fn refreshed() -> Option<String> {
    let entries = std::fs::read_dir(Path::new("/var/lib/apt/lists")).ok()?;
    let newest = entries
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with("Release"))
        .filter_map(|entry| entry.metadata().ok()?.modified().ok())
        .max()?;
    (newest > UNIX_EPOCH).then(|| sample::iso(newest))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn understands_what_apt_plans() {
        let text = "NOTE: This is only a simulation!\n\
            Inst libc6 [2.36-9] (2.36-10 Debian:12/stable, Debian-Security:12/stable-security [amd64]) [libc-bin:amd64 on libc6:amd64]\n\
            Inst zlib1g:i386 [1] (2 Debian:12/stable [i386]) []\n\
            Inst new-one:amd64 (1.0 Ubuntu:24.04/noble [all])\n\
            Conf libc6 (2.36-10 Debian:12/stable [amd64])\n";
        let all = planned(text, "amd64").unwrap();
        assert_eq!(all[0], ("libc6".into(), Some("2.36-9".into()), "2.36-10".into()));
        assert_eq!(all[1].0, "zlib1g:i386");
        assert_eq!(all[2], ("new-one".into(), None, "1.0".into()));
        let error = planned("Remv docker-ce [5]\n", "amd64").unwrap_err();
        assert!(error.to_string().contains("remove docker-ce"));
        assert!(planned("Inst strange\n", "amd64").is_err());
    }

    #[test]
    fn reads_upgradable_packages() {
        let line = "openssl/noble-updates,noble-security,now 3.0-2 amd64 [upgradable from: 3.0-1]";
        let (change, suites) = upgradable(line, "amd64").unwrap();
        assert_eq!(change, ("openssl".into(), Some("3.0-1".into()), "3.0-2".into()));
        assert_eq!(suites, ["noble-updates", "noble-security"]);
        assert_eq!(
            upgradable(&line.replace(" amd64", " i386"), "amd64").unwrap().0.0,
            "openssl:i386"
        );
        assert!(upgradable("Listing...", "amd64").is_none());
        let policy = " 500 http://a.example/ubuntu noble-updates/main amd64 Packages\n     \
            release v=24.04,o=Ubuntu,a=noble-updates,n=noble,l=Ubuntu,c=main,b=amd64\n     origin a.example\n";
        assert_eq!(origins(policy)["noble-updates"], ("Ubuntu".into(), "a.example".into()));
    }
}
