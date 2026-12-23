//! Fedora, Arch, openSUSE and others, through the PackageKit service those systems ship.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::{CHANGES, Checked, MOST, refuse};
use crate::host::dbus::{Body, Bus, Message};
use crate::json::Json;

const NAME: &str = "org.freedesktop.PackageKit";
const TRANSACTION: &str = "org.freedesktop.PackageKit.Transaction";
const INSTALLED: u64 = 1 << 2;
const NOT_INSTALLED: u64 = 1 << 3;
const TRUSTED: u64 = 1 << 1;
const SIMULATE: u64 = 1 << 2;

const SECURITY: u32 = 8;
const BLOCKED: u32 = 9;
const UPDATING: u32 = 11;
const INSTALLING: u32 = 12;
const REMOVING: u32 = 13;
const UNTRUSTED: u32 = 23;
const UNAVAILABLE: u32 = 25;

#[derive(Clone, Debug)]
struct Package {
    info: u32,
    id: String,
}

impl Package {
    fn part(&self, at: usize) -> &str {
        self.id.split(';').nth(at).unwrap_or_default()
    }

    fn name(&self) -> String {
        format!("{}:{}", self.part(0), self.part(2))
    }
}

#[derive(Default)]
struct Finished {
    packages: Vec<Package>,
    details: Vec<(String, String)>,
    restart: bool,
}

pub struct PackageKit<'a> {
    bus: Bus,
    log: Option<&'a mut dyn FnMut(&str)>,
}

fn known_name(name: &str) -> bool {
    name.len() <= 180
        && !name.starts_with(['-', '.'])
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.+-:".contains(&byte))
}

/// What a package is, without the repository address that can follow.
fn label(id: &str) -> Option<String> {
    let parts: Vec<&str> = id.splitn(4, ';').collect();
    (parts.len() == 4 && !parts[0].is_empty()).then(|| crate::host::sample::line(&parts[..3].join(" "), 200))
}

impl<'a> PackageKit<'a> {
    pub fn open(log: Option<&'a mut dyn FnMut(&str)>) -> io::Result<Self> {
        let bus = Bus::system().map_err(|_| refuse("The system message bus is not available."))?;
        Ok(Self { bus, log })
    }

    fn say(&mut self, line: &str) {
        if let Some(log) = &mut self.log {
            log(line);
        }
    }

    fn transaction(&mut self, method: &str, body: Body, limit: Duration) -> io::Result<Finished> {
        let short = Duration::from_secs(25);
        let created = self
            .bus
            .call(
                NAME,
                "/org/freedesktop/PackageKit",
                NAME,
                "CreateTransaction",
                Body::default(),
                short,
            )
            .map_err(|_| refuse("The PackageKit service on this server does not answer."))?;
        let path = created.values().text()?;
        self.bus.listen(&path)?;
        let hints = ["interactive=false", "background=false", "cache-age=4294967295"];
        let hints = Body::default().list(&hints);
        self.bus.call(NAME, &path, TRANSACTION, "SetHints", hints, short)?;
        self.bus.call(NAME, &path, TRANSACTION, method, body, short)?;
        let deadline = Instant::now() + limit;
        let mut result = Finished::default();
        let mut problem = None;
        let mut last = String::new();
        loop {
            let signal = self.bus.signal(deadline)?;
            if signal.path != path {
                continue;
            }
            if let Some(line) = self
                .take(&signal, &mut result, &mut problem)?
                .filter(|line| *line != last)
            {
                self.say(&line);
                last = line;
            }
            if signal.member == "Finished" {
                let success = signal.values().number()? == 1;
                return match problem {
                    None if success => Ok(result),
                    problem => {
                        let text = problem.unwrap_or_else(|| "PackageKit could not finish.".to_owned());
                        self.say(&format!("Error: {text}"));
                        Err(refuse(crate::host::sample::line(&text, 300)))
                    }
                };
            }
        }
    }

    fn take(
        &mut self,
        signal: &Message,
        result: &mut Finished,
        problem: &mut Option<String>,
    ) -> io::Result<Option<String>> {
        let mut values = signal.values();
        Ok(match signal.member.as_str() {
            "Package" => {
                // Newer versions add how serious an update is above the first sixteen bits.
                let info = values.number()? & 0xffff;
                let id = values.text()?;
                let line = label(&id);
                result.packages.push(Package { info, id });
                line
            }
            "ItemProgress" => label(&values.text()?),
            "ErrorCode" => {
                values.number()?;
                *problem = Some(values.text()?);
                None
            }
            "RequireRestart" => {
                result.restart |= matches!(values.number()?, 4 | 6);
                None
            }
            "UpdateDetail" => {
                let id = values.text()?;
                for _ in 0..5 {
                    values.list()?;
                }
                values.number()?;
                let (about, changes) = (values.text()?, values.text()?);
                result
                    .details
                    .push((id, if changes.is_empty() { about } else { changes }));
                None
            }
            _ => None,
        })
    }

    fn resolve(&mut self, filter: u64, names: &[String]) -> io::Result<Vec<Package>> {
        if names.is_empty() {
            return Ok(Vec::new());
        }
        let body = Body::default().long(filter).list(names);
        Ok(self.transaction("Resolve", body, Duration::from_secs(60))?.packages)
    }

    /// Name and version of those that are installed.
    fn installed(&mut self, names: &[String]) -> io::Result<impl Iterator<Item = (String, String)> + use<>> {
        let found = self.resolve(INSTALLED, names)?;
        Ok(found.into_iter().map(|one| (one.name(), one.part(1).to_owned())))
    }

    pub fn list(&mut self, full: bool) -> io::Result<Vec<Value>> {
        let updates = self.transaction("GetUpdates", Body::default().long(0), Duration::from_secs(60))?;
        let mut names: Vec<String> = updates.packages.iter().map(|one| one.part(0).to_owned()).collect();
        names.sort_unstable();
        names.dedup();
        let installed: HashMap<String, String> = self.installed(&names)?.collect();
        let mut rows = BTreeMap::new();
        for one in &updates.packages {
            let name = one.name();
            // Some systems also list new dependencies here.
            let Some(now) = installed.get(&name).filter(|_| known_name(&name)) else {
                continue;
            };
            let ready = !matches!(one.info, BLOCKED | UNTRUSTED | UNAVAILABLE);
            let row = json!({
                "name": name, "installedVersion": now, "candidateVersion": one.part(1), "packageId": one.id,
                "downloadBytes": null, "security": one.info == SECURITY, "ready": ready,
                "sources": [{ "origin": one.part(3), "archive": null, "site": null, "trusted": true }],
            });
            rows.insert(name, row);
        }
        let mut rows: Vec<Value> = rows.into_values().collect();
        // These systems break when only part of them is updated.
        if full && (rows.len() > MOST || rows.iter().any(|row| row["ready"] != true)) {
            for row in &mut rows {
                row["ready"] = false.into();
            }
        }
        Ok(rows)
    }

    pub fn changes(&mut self, id: &str) -> io::Result<String> {
        let found = self.transaction("GetUpdateDetail", Body::default().list(&[id]), Duration::from_secs(20))?;
        let text = found
            .details
            .into_iter()
            .find(|(one, _)| one == id)
            .map(|(_, text)| text);
        Ok(text.unwrap_or_default().chars().take(CHANGES + 1).collect())
    }

    fn change(&mut self, method: &str, flags: u64, selected: &[Value]) -> io::Result<Finished> {
        let ids: Vec<&str> = selected.iter().filter_map(|row| row["packageId"].as_str()).collect();
        let limit = Duration::from_secs(if flags & SIMULATE == 0 { 6 * 3600 } else { 60 });
        self.transaction(method, Body::default().long(flags).list(&ids), limit)
    }

    pub fn review(&mut self, method: &str, selected: Vec<Value>) -> io::Result<Checked> {
        let planned = self.change(method, TRUSTED | SIMULATE, &selected)?.packages;
        let running = std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default();
        let mut missing: HashSet<&str> = selected.iter().filter_map(|row| row["packageId"].as_str()).collect();
        let mut operations = Vec::new();
        for one in &planned {
            let updates = missing.remove(one.id.as_str());
            match one.info {
                UPDATING | INSTALLING => {
                    let upgrade = one.info == UPDATING || (updates && method == "UpdatePackages");
                    operations.push(json!({
                        "name": one.name(), "candidateVersion": one.part(1), "packageId": one.id,
                        "action": if upgrade { "upgrade" } else { "install" },
                    }));
                }
                REMOVING => {
                    // Making room for a new kernel is normal. Removing the one in use, or anything else, is not.
                    let kernel = one.part(0) == "kernel" || one.part(0).starts_with("kernel-");
                    let replaced = planned
                        .iter()
                        .any(|new| new.info == INSTALLING && new.name() == one.name() && new.part(1) != one.part(1));
                    if !kernel || !replaced || running.trim().starts_with(one.part(1)) {
                        return Err(refuse(format!(
                            "This would remove {}. Review it on the server.",
                            one.part(0)
                        )));
                    }
                }
                _ => {}
            }
        }
        if !missing.is_empty() || operations.is_empty() {
            return Err(refuse("The selected packages changed. Check for updates again."));
        }
        operations.sort_by_cached_key(|row| row["packageId"].text().to_owned());
        Ok(Checked { selected, operations })
    }

    /// Finds a package that is not installed yet.
    pub fn available(&mut self, name: &str) -> io::Result<Vec<Value>> {
        let found = self.resolve(NOT_INSTALLED, &[name.to_owned()])?;
        let own = match std::env::consts::ARCH {
            "aarch64" => ["aarch64", "arm64"],
            _ => ["x86_64", "amd64"],
        };
        let best = found
            .iter()
            .rfind(|one| one.part(0) == name && own.contains(&one.part(2)));
        let best =
            best.ok_or_else(|| refuse(format!("This system does not offer {name}. Refresh its package lists.")))?;
        Ok(vec![json!({
            "name": best.name(), "installedVersion": null, "candidateVersion": best.part(1), "packageId": best.id,
        })])
    }

    pub fn refresh(&mut self) -> io::Result<()> {
        let body = Body::default().flag(true);
        self.transaction("RefreshCache", body, Duration::from_secs(600))
            .map(drop)
    }

    /// Returns whether the server should restart.
    pub fn apply(&mut self, method: &str, checked: &Checked) -> io::Result<bool> {
        let result = self.change(method, TRUSTED, &checked.selected);
        let names: Vec<String> = checked
            .operations
            .iter()
            .filter_map(|row| Some(row["name"].as_str()?.split(':').next()?.to_owned()))
            .collect();
        let installed: HashSet<(String, String)> = self.installed(&names)?.collect();
        let done = checked.operations.iter().all(|row| {
            let field = |key: &str| row[key].text().to_owned();
            installed.contains(&(field("name"), field("candidateVersion")))
        });
        // Only what is installed counts. Updating PackageKit itself can cut off its last answer.
        let restart = match result {
            Ok(result) if done => result.restart,
            Err(_) if done => false,
            Ok(_) => return Err(refuse("Some packages were not installed.")),
            Err(error) => return Err(error),
        };
        self.say("Installed versions confirmed.");
        let kernel = |name: &String| {
            (name.starts_with("kernel") || name == "linux" || name.starts_with("linux-"))
                && !["headers", "firmware", "docs"].iter().any(|other| name.contains(other))
        };
        Ok(restart || names.iter().any(kernel))
    }
}

pub fn present() -> bool {
    std::path::Path::new("/usr/share/dbus-1/system-services/org.freedesktop.PackageKit.service").is_file()
}
