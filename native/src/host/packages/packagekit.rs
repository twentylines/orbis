//! Fedora, Arch, openSUSE and others, through the PackageKit service those systems ship.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io;
use std::process::Command;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::{ARCH, CHANGES, Checked, INSTALL_IDLE, System, presentable, refuse};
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

fn is_kernel(one: &Package) -> bool {
    one.part(0) == "kernel" || one.part(0).starts_with("kernel-")
}

/// These systems keep a few kernels. A new one takes the place of the oldest, with every driver built for that one.
fn makes_room(one: &Package, planned: &[Package], running: &str) -> bool {
    planned.iter().any(|old| {
        let version = old.part(1);
        let belongs = if is_kernel(one) {
            one.part(1) == version
        } else {
            one.part(0).contains(version)
        };
        let replaced = |new: &Package| new.info == INSTALLING && new.name() == old.name() && new.part(1) != version;
        belongs
            && old.info == REMOVING
            && is_kernel(old)
            && !version.is_empty()
            && !running.starts_with(version)
            && planned.iter().any(replaced)
    })
}

/// Orders versions the way people read them, so 7.3.10 is newer than 7.3.9.
fn age(version: &str) -> Vec<(u64, &str)> {
    version
        .split(|one: char| !one.is_ascii_alphanumeric())
        .map(|part| (part.parse().unwrap_or(0), part))
        .collect()
}

/// What a package is, without the repository address that can follow.
fn label(id: &str) -> Option<String> {
    let parts: Vec<&str> = id.splitn(4, ';').collect();
    (parts.len() == 4 && !parts[0].is_empty()).then(|| crate::host::sample::line(&parts[..3].join(" "), 200))
}

/// The package database itself. PackageKit answers from memory, which is old after a change that ended with an error.
fn recorded(names: &[String]) -> Option<HashSet<(String, String)>> {
    let format = "%{NAME}:%{ARCH} %|EPOCH?{%{EPOCH}:}:{}|%{VERSION}-%{RELEASE}\n";
    let mut rpm = Command::new("/usr/bin/rpm");
    let found = rpm.env("LC_ALL", "C").args(["-q", "--qf", format, "--"]).args(names);
    let answer = found.output().ok()?;
    if !answer.status.success() {
        return None;
    }
    let text = answer.stdout;
    let pair = |line: &str| {
        line.split_once(' ')
            .map(|(name, version)| (name.to_owned(), version.to_owned()))
    };
    Some(String::from_utf8_lossy(&text).lines().filter_map(pair).collect())
}

fn all_there(operations: &[Value], installed: &HashSet<(String, String)>) -> bool {
    let field = |row: &Value, key: &str| row[key].text().to_owned();
    let mut rows = operations.iter();
    rows.all(|row| installed.contains(&(field(row, "name"), field(row, "candidateVersion"))))
}

fn confirmed(result: io::Result<Finished>, installed: io::Result<bool>) -> io::Result<bool> {
    match (result, installed) {
        (Ok(result), Ok(true)) => Ok(result.restart),
        (Err(_), Ok(true)) => Ok(false),
        (Err(error), _) | (_, Err(error)) => Err(error),
        (Ok(_), Ok(false)) => Err(refuse("Some packages were not installed. Check for updates again.")),
    }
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
        let mut deadline = Instant::now() + limit;
        let mut result = Finished::default();
        let mut problem = None;
        let mut said = HashSet::new();
        loop {
            let signal = match self.bus.signal(deadline) {
                Ok(signal) => signal,
                Err(error) => {
                    if let Some(reason) = problem {
                        return Err(refuse(reason));
                    }
                    if error.kind() == io::ErrorKind::TimedOut {
                        return Err(refuse("PackageKit took too long to answer. Check for updates again."));
                    }
                    return Err(error);
                }
            };
            if signal.path != path {
                continue;
            }
            if limit == INSTALL_IDLE {
                deadline = Instant::now() + limit;
            }
            if let Some(line) = self
                .take(&signal, &mut result, &mut problem)?
                .filter(|line| said.insert(line.clone()))
            {
                self.say(&line);
            }
            if signal.member == "Finished" {
                let success = signal.values().number()? == 1;
                return match problem {
                    None if success => Ok(result),
                    problem => {
                        let text = problem.unwrap_or_else(|| "PackageKit could not finish.".to_owned());
                        self.say(&format!("Error: {text}"));
                        Err(refuse(text))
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
                let detail = presentable(&values.text()?);
                if !detail.trim().is_empty() {
                    *problem = Some(crate::command::last_words(detail.as_bytes()));
                }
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
        let mut installed: HashMap<String, String> = HashMap::new();
        for (name, version) in self.installed(&names)? {
            // Several kernels are installed at once.
            let newest = installed.entry(name).or_default();
            if age(&version) > age(newest) {
                *newest = version;
            }
        }
        let mut rows = BTreeMap::new();
        for one in &updates.packages {
            let name = one.name();
            // Some systems also list new dependencies here.
            let Some(now) = installed.get(&name) else {
                continue;
            };
            let known = known_name(&name);
            if !known && !full {
                continue;
            }
            let ready = known && !matches!(one.info, BLOCKED | UNTRUSTED | UNAVAILABLE);
            let row = json!({
                "name": name, "installedVersion": now, "candidateVersion": one.part(1), "packageId": one.id,
                "downloadBytes": null, "security": one.info == SECURITY, "ready": ready,
                "sources": [{ "origin": one.part(3), "archive": null, "site": null, "trusted": true }],
            });
            rows.insert(name, row);
        }
        Ok(rows.into_values().collect())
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
        let limit = if flags & SIMULATE == 0 {
            INSTALL_IDLE
        } else {
            Duration::from_secs(90)
        };
        self.transaction(method, Body::default().long(flags).list(&ids), limit)
    }

    pub fn review(&mut self, method: &str, selected: Vec<Value>) -> io::Result<Checked> {
        let planned = self.change(method, TRUSTED | SIMULATE, &selected)?.packages;
        let running = std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default();
        let mut missing: HashSet<&str> = selected.iter().filter_map(|row| row["packageId"].as_str()).collect();
        let mut operations = Vec::new();
        for one in &planned {
            match one.info {
                UPDATING | INSTALLING => {
                    let updates = missing.remove(one.id.as_str());
                    let upgrade = one.info == UPDATING || (updates && method == "UpdatePackages");
                    operations.push(json!({
                        "name": one.name(), "candidateVersion": one.part(1), "packageId": one.id,
                        "action": if upgrade { "upgrade" } else { "install" },
                    }));
                }
                REMOVING if !makes_room(one, &planned, running.trim()) => {
                    return Err(refuse(format!(
                        "This would remove {}. Review it on the server.",
                        one.part(0)
                    )));
                }
                _ => {}
            }
        }
        if !missing.is_empty() || operations.is_empty() {
            return Err(refuse("The selected packages changed. Try again."));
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
    pub fn apply(&mut self, system: &System, method: &str, checked: &Checked) -> io::Result<bool> {
        let result = self.change(method, TRUSTED, &checked.selected);
        let names: Vec<String> = checked
            .operations
            .iter()
            .filter_map(|row| Some(row["name"].as_str()?.split(':').next()?.to_owned()))
            .collect();
        // Only what is installed counts. Updating PackageKit itself can cut off its last answer,
        // and a driver that is built for a new kernel can lock the package database at the end.
        let versions = if system.is(&ARCH) { None } else { recorded(&names) };
        let installed = match versions {
            Some(installed) => Ok(all_there(&checked.operations, &installed)),
            None => self
                .installed(&names)
                .map(|found| all_there(&checked.operations, &found.collect())),
        };
        let restart = confirmed(result, installed)?;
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

/// Some owners turn the service off on purpose. Nothing can start it then.
pub fn turned_off(root: &std::path::Path) -> bool {
    ["etc", "run"].iter().any(|place| {
        let unit = root.join(place).join("systemd/system/packagekit.service");
        std::fs::read_link(unit).is_ok_and(|to| to == std::path::Path::new("/dev/null"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notices_a_service_that_was_turned_off() {
        let root = crate::fake::Folder::new("packagekit");
        let units = root.join("etc/systemd/system");
        std::fs::create_dir_all(&units).unwrap();
        assert!(!turned_off(&root));
        std::os::unix::fs::symlink("/dev/null", units.join("packagekit.service")).unwrap();
        assert!(turned_off(&root));
    }

    fn plan(rows: &[(u32, &str)]) -> Vec<Package> {
        let package = |(info, id): &(u32, &str)| Package {
            info: *info,
            id: (*id).to_owned(),
        };
        rows.iter().map(package).collect()
    }

    fn refused(planned: &[Package], running: &str) -> Vec<String> {
        let removed = planned.iter().filter(|one| one.info == REMOVING);
        removed
            .filter(|one| !makes_room(one, planned, running))
            .map(Package::name)
            .collect()
    }

    #[test]
    fn a_new_kernel_may_replace_the_oldest_one_and_its_drivers() {
        let planned = plan(&[
            (INSTALLING, "kernel-core;7.3.11-300.fc45;x86_64;updates"),
            (UPDATING, "kernel-tools;7.3.11-300.fc45;x86_64;updates"),
            (REMOVING, "kernel;7.3.8-300.fc45;x86_64;installed"),
            (REMOVING, "kernel-core;7.3.8-300.fc45;x86_64;installed"),
            (REMOVING, "kernel-modules-extra;7.3.8-300.fc45;x86_64;installed"),
            (
                REMOVING,
                "kmod-nvidia-7.3.8-300.fc45.x86_64;3:620.85.02-1.fc45;x86_64;installed",
            ),
        ]);
        assert!(refused(&planned, "7.3.10-300.fc45.x86_64").is_empty());
        assert_eq!(refused(&planned, "7.3.8-300.fc45.x86_64").len(), 4);
    }

    #[test]
    fn nothing_else_may_be_removed() {
        let planned = plan(&[
            (INSTALLING, "kernel-core;7.3.11-300.fc45;x86_64;updates"),
            (REMOVING, "kernel-core;7.3.8-300.fc45;x86_64;installed"),
            (REMOVING, "kernel-modules;7.3.9-300.fc45;x86_64;installed"),
            (REMOVING, "kmod-nvidia-7.3.9-300.fc45.x86_64;1;x86_64;installed"),
            (REMOVING, "moby-engine;29.1-1.fc45;x86_64;installed"),
        ]);
        assert_eq!(refused(&planned, "7.3.10-300.fc45.x86_64").len(), 3);
        let planned = plan(&[
            (UPDATING, "kernel-tools;7.3.11-300.fc45;x86_64;updates"),
            (REMOVING, "kernel-core;7.3.8-300.fc45;x86_64;installed"),
        ]);
        assert_eq!(refused(&planned, "7.3.10-300.fc45.x86_64").len(), 1);
    }

    #[test]
    fn an_update_counts_once_every_version_is_there() {
        let operations = [
            json!({ "name": "git:x86_64", "candidateVersion": "2.98.0-1.fc45" }),
            json!({ "name": "hplip:x86_64", "candidateVersion": "1:3.26.10-1.fc45" }),
        ];
        let pair = |name: &str, version: &str| (name.to_owned(), version.to_owned());
        let mut installed = HashSet::from([
            pair("git:x86_64", "2.98.0-1.fc45"),
            pair("hplip:x86_64", "3.26.10-1.fc45"),
        ]);
        assert!(!all_there(&operations, &installed));
        installed.insert(pair("hplip:x86_64", "1:3.26.10-1.fc45"));
        assert!(all_there(&operations, &installed));
    }

    #[test]
    fn a_lost_reply_needs_every_installed_version_and_a_failed_check_keeps_the_original_reason() {
        let operations: Vec<_> = (0..750)
            .map(|n| json!({ "name": format!("pkg{n}:x86_64"), "candidateVersion": "2" }))
            .collect();
        let mut installed: HashSet<_> = (0..750).map(|n| (format!("pkg{n}:x86_64"), "2".to_owned())).collect();
        let timeout = || Err(io::Error::from(io::ErrorKind::TimedOut));
        assert!(confirmed(timeout(), Ok(all_there(&operations, &installed))).is_ok());
        installed.remove(&("pkg749:x86_64".to_owned(), "2".to_owned()));
        assert!(confirmed(Ok(Finished::default()), Ok(all_there(&operations, &installed))).is_err());
        assert!(confirmed(timeout(), Ok(false)).is_err());
        let detail = "There is no space left in /boot.";
        let error = confirmed(Err(refuse(detail)), Err(refuse("Resolve timed out."))).unwrap_err();
        assert_eq!(error.to_string(), detail);
    }

    #[test]
    fn a_later_kernel_is_newer() {
        assert!(age("7.3.10-300.fc45") > age("7.3.9-300.fc45"));
        assert!(age("7.3.9-300.fc45") > age(""));
    }
}
