//! Resetting Orbis without its dashboard: the same steps in the same order, written down in the same journal. If this is
//! cut short, the dashboard finishes it as soon as it runs, and so does the next reset from here.
//!
//! Apps and their data are never part of this. What belongs to an app is only known to the dashboard.

use std::collections::BTreeSet;
use std::ffi::CString;
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt, chown};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::docker::Docker;
use crate::files::{self, setting};
use crate::http::refuse;
use crate::power::{CORE, DATABASE, Orbis};

const JOURNAL: &str = "state/orbis-reset/active.json";
const DATA: &str = "data/postgres";
const LIMIT: u64 = 16 << 20;
/// What `cluster.json` holds of the servers this one is paired with.
const MEMBERSHIP: [&str; 11] = [
    "access",
    "admin",
    "confirming",
    "group",
    "invite",
    "pairingRequest",
    "receipts",
    "received",
    "replica",
    "rollout",
    "nonces",
];
const MINUTE: Duration = Duration::from_secs(60);

/// What the state folder holds of people and their choices. The dashboard resets by the same list.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Forgotten {
    always: Vec<String>,
    per_account: Vec<String>,
    with_accounts: Vec<String>,
}

impl Forgotten {
    fn list() -> io::Result<Self> {
        let list = include_str!("../../packages/backend/src/modules/system-reset/reset-files.json");
        Ok(serde_json::from_str(list)?)
    }

    /// The folder of files that carry the number of an account, and what stands around that number.
    fn owned(&self) -> impl Iterator<Item = (&str, &str)> {
        self.per_account.iter().filter_map(|name| name.split_once("/{id}"))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Accounts {
    Keep,
    Remove,
}

impl Accounts {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "keep" => Some(Self::Keep),
            "remove" => Some(Self::Remove),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Keep => "keep",
            Self::Remove => "remove",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Database {
    /// The accounts in it.
    Open(Vec<u64>),
    /// Why it cannot be read.
    Lost(String),
}

/// The database after the old one was put aside for it.
enum Renewed {
    Works,
    /// And the old one could not be put back.
    Fails(String),
}

/// What the database answers, one row in each line.
pub fn ask(docker: &Docker, root: &Path, sql: &str, limit: Duration) -> io::Result<String> {
    let value = |key: &str| setting(&root.join(".env"), key);
    let (user, name) = (value("POSTGRES_USERNAME"), value("POSTGRES_DBNAME"));
    let (user, name) = (user.as_deref().unwrap_or("tipi"), name.as_deref().unwrap_or("tipi"));
    let password = format!("PGPASSWORD={}", value("POSTGRES_PASSWORD").unwrap_or_default());
    let words = [
        "psql",
        "-X",
        "-qtA",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        user,
        "-d",
        name,
        "-c",
        sql,
    ];
    docker.output(DATABASE, &words, &[password], limit)
}

pub struct Reset<'a> {
    pub orbis: &'a Orbis<'a>,
    pub root: &'a Path,
}

impl Reset<'_> {
    // PostgreSQL initializes a new database on startup without a nonempty PG_VERSION.
    pub fn initialized(&self) -> bool {
        fs::metadata(self.root.join(DATA).join("PG_VERSION")).is_ok_and(|info| info.is_file() && info.len() > 0)
    }

    /// Fails only if Docker does not answer. That says nothing about the database, and neither does one that is stopped:
    /// it is only started with `wake`, for whoever has the power lock.
    pub fn look(&self, patience: Duration, wake: bool) -> io::Result<Option<Database>> {
        let stack = self.orbis.stack()?;
        let Some(database) = stack.iter().find(|item| item.is(DATABASE)) else {
            let hint = "Its container is missing. Restart Orbis first, which puts it back with your data.";
            return Ok(Some(Database::Lost(hint.to_owned())));
        };
        let docker = self.orbis.docker;
        let started = match (database.stopped(), wake) {
            (true, false) => return Ok(None),
            (true, true) if !self.initialized() => {
                return Ok(Some(Database::Lost(
                    "The database version file is missing, empty or unreadable.".into(),
                )));
            }
            (true, true) => docker.start(&database.id),
            (false, _) => Ok(()),
        };
        let accounts = started
            .and_then(|()| docker.wait_healthy(DATABASE, patience))
            .and_then(|()| self.accounts(patience));
        Ok(Some(match accounts {
            Ok(accounts) => Database::Open(accounts),
            Err(error) => {
                self.orbis.stack()?;
                Database::Lost(error.to_string())
            }
        }))
    }

    fn accounts(&self, patience: Duration) -> io::Result<Vec<u64>> {
        let rows = ask(
            self.orbis.docker,
            self.root,
            r#"SELECT id FROM "user" ORDER BY id"#,
            patience,
        )?;
        Ok(rows.lines().filter_map(|row| row.trim().parse().ok()).collect())
    }

    fn unfinished(&self) -> Option<Value> {
        files::load(&self.root.join(JOURNAL), LIMIT).filter(|journal: &Value| journal["phase"] != "complete")
    }

    /// A reset that did not get to its end, by what it does with the accounts.
    pub fn pending(&self) -> Option<Accounts> {
        Accounts::parse(self.unfinished()?["accounts"].as_str()?)
    }

    /// Apps that somebody already decided to erase. Only the dashboard can do that.
    pub fn erasing(&self) -> Option<Value> {
        let apps = self.unfinished()?["eraseApps"].take();
        apps.as_array().is_some_and(|apps| !apps.is_empty()).then_some(apps)
    }

    /// Why this choice is not there, if it is not.
    pub fn refusal(&self, accounts: Accounts, database: Option<&Database>) -> Option<&'static str> {
        if accounts == Accounts::Remove {
            return None;
        }
        if matches!(database, Some(Database::Lost(_))) {
            return Some(
                "The accounts cannot be kept, because they are in the database that cannot be opened. Restore a backup to get them back.",
            );
        }
        (self.pending() == Some(Accounts::Remove))
            .then_some("A reset that removes all accounts was already started. Finish that one.")
    }

    /// `lost` is what somebody was told about the database when they decided, and `decided` whether that still counts once
    /// the dashboard is down and nobody can change an account any more. The caller has the power lock, and starts Orbis
    /// afterwards however this ends. Returns whether the accounts are gone, which the dashboard may still have to do.
    pub fn run(
        &self,
        id: &str,
        accounts: Accounts,
        lost: bool,
        decided: impl FnOnce() -> io::Result<()>,
        mut step: impl FnMut(&str),
    ) -> io::Result<bool> {
        step("checking");
        let database = self.look(MINUTE, true)?.ok_or(io::ErrorKind::NotConnected)?;
        if lost != matches!(database, Database::Lost(_)) {
            return Err(refuse(match database {
                Database::Lost(reason) => {
                    format!("The database cannot be opened any more, so nothing was changed. {reason}")
                }
                Database::Open(_) => {
                    "The database can be opened after all, so nothing was changed. Choose again.".into()
                }
            }));
        }
        if let Some(reason) = self.refusal(accounts, Some(&database)) {
            return Err(refuse(reason));
        }
        let docker = self.orbis.docker;
        for core in self.orbis.stack()?.iter().filter(|item| item.is(CORE)) {
            self.orbis.part(|| docker.halt(&core.id, self.orbis.grace))?;
        }
        let mut users = if lost {
            self.owners()?
        } else {
            BTreeSet::from_iter(self.accounts(MINUTE)?)
        };
        decided()?;
        // Accounts that an unfinished reset removed already can still have files here.
        let earlier = self.unfinished().unwrap_or_default();
        users.extend(
            earlier["users"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_u64),
        );
        let users = Vec::from_iter(users);
        let erasing = self.erasing().filter(|_| !lost);
        let file = self.root.join(JOURNAL);
        files::directory(file.parent().unwrap_or(self.root), 0o700)?;
        let created = files::clock().as_millis() as u64;
        let write = |phase: &str| {
            let mut journal = json!({ "version": 1, "id": id, "accounts": accounts.name(), "users": users,
                "phase": phase, "createdAt": created });
            if let Some(apps) = &erasing {
                journal["eraseApps"] = apps.clone();
            }
            files::save(&file, &journal)
        };
        let before = fs::read(&file).ok();
        if accounts == Accounts::Remove && erasing.is_none() {
            let cache = self.root.join("cache");
            if cache.try_exists()? {
                for suffix in ["", "-wal", "-shm", "-journal"] {
                    files::point()?;
                    remove(&cache.join(format!("cache.sqlite{suffix}")))?;
                }
                files::certain(&cache.join("cache.sqlite"))?;
            }
        }
        write("prepared")?;
        let database = if lost { self.renew(id) } else { Ok(Renewed::Works) };
        let database = database.inspect_err(|_| {
            let _ = match before {
                Some(before) => files::replace(&file, &before, 0o600),
                None => fs::remove_file(&file),
            };
        })?;

        step("settings");
        self.forget_choices()?;
        if erasing.is_some() {
            // The dashboard erases the apps and then the accounts. Should it fail again, somebody still has to sign in.
            return Ok(false);
        }
        write("preferences")?;
        self.forget_files(accounts, &users)?;
        write("accounts")?;
        if let Renewed::Fails(reason) = database {
            // The old accounts are out of reach, so nothing of them may be there for the first new one.
            return Err(refuse(reason));
        }
        if !lost && !users.is_empty() {
            step("accounts");
            let these: Vec<String> = users.iter().map(u64::to_string).collect();
            let these = these.join(",");
            let accounts = match accounts {
                Accounts::Remove => format!(r#"DELETE FROM "user" WHERE id IN ({these})"#),
                Accounts::Keep => {
                    format!(r#"UPDATE "user" SET has_seen_welcome = false, locale = 'en' WHERE id IN ({these})"#)
                }
            };
            let sql = format!("BEGIN; DELETE FROM link WHERE user_id IN ({these}); {accounts}; COMMIT;");
            ask(docker, self.root, &sql, MINUTE)?;
        }
        write("complete")?;
        Ok(accounts == Accounts::Remove)
    }

    fn state(&self) -> PathBuf {
        self.root.join("state")
    }

    /// Accounts that left files here. Without the database nobody else knows them.
    fn owners(&self) -> io::Result<BTreeSet<u64>> {
        let mut all = BTreeSet::new();
        for (folder, end) in Forgotten::list()?.owned() {
            for item in files::items(self.state().join(folder)) {
                let name = item.file_name().to_string_lossy().into_owned();
                all.extend(name.strip_suffix(end).and_then(|id| id.parse::<u64>().ok()));
            }
        }
        let keys: Value = files::load(&self.state().join("auth/passkeys.json"), LIMIT).unwrap_or_default();
        let named = keys["users"].as_object().into_iter().flatten();
        all.extend(named.filter_map(|(id, _)| id.parse::<u64>().ok()));
        all.remove(&0);
        Ok(all)
    }

    /// Changes what is there. What is missing or damaged says nothing that could be reset.
    fn edit(&self, name: &str, change: impl FnOnce(&mut Value)) -> io::Result<()> {
        let path = self.state().join(name);
        let Some(mut value) = files::load::<Value>(&path, LIMIT).filter(Value::is_object) else {
            return Ok(());
        };
        change(&mut value);
        files::replace(&path, &serde_json::to_vec(&value)?, fs::metadata(&path)?.mode() & 0o777)
    }

    /// What holds for the whole server.
    fn forget_choices(&self) -> io::Result<()> {
        crate::schedules::forget(self.root)?;
        self.edit("cluster.json", |cluster| {
            if let Some(cluster) = cluster.as_object_mut() {
                cluster.retain(|key, _| !MEMBERSHIP.contains(&key.as_str()));
            }
            cluster["role"] = json!("standalone");
            cluster["peers"] = json!([]);
            cluster["nonces"] = json!([]);
        })?;
        let next = |value: &Value| json!(value.as_u64().unwrap_or(0) + 1);
        self.edit("cluster-sync/settings.json", |sync| {
            sync["revision"] = next(&sync["revision"]);
            sync["receiving"] = json!({ "revision": next(&sync["receiving"]["revision"]), "userId": null,
                "categories": [], "trustRevision": null });
            sync["plans"] = json!([]);
            sync["receipts"] = json!({});
        })?;
        let settings = self.state().join("settings.json");
        let whole = files::load::<Value>(&settings, LIMIT).is_some_and(|value| value.is_object());
        if settings.exists() && !whole {
            // The dashboard may be down because of it.
            files::rename(&settings, &self.state().join("settings.json.damaged"))?;
            files::replace(&settings, b"{}", 0o600)?;
        }
        self.edit("settings.json", |settings| {
            settings["advancedSettings"] = json!(false);
            settings["allowAutoThemes"] = json!(true);
            settings["guestDashboard"] = json!(false);
            settings["themeBase"] = json!("light");
            settings["themeColor"] = json!("blue");
        })
    }

    /// What holds for one account, and with the accounts also how they sign in.
    fn forget_files(&self, accounts: Accounts, users: &[u64]) -> io::Result<()> {
        let state = self.state();
        let list = Forgotten::list()?;
        let mut gone = vec![self.root.join(".orbis-onboarding-origin.json")];
        gone.extend(list.always.iter().map(|name| state.join(name)));
        for (folder, end) in list.owned() {
            gone.extend(users.iter().map(|id| state.join(folder).join(format!("{id}{end}"))));
        }
        if accounts == Accounts::Remove {
            gone.push(self.orbis.state.join("assistant"));
            gone.extend(list.with_accounts.iter().map(|name| state.join(name)));
        }
        for path in gone {
            remove(&path)?;
        }
        if accounts == Accounts::Remove {
            self.edit("auth/passkeys.json", |keys| {
                if let Some(all) = keys["users"].as_object_mut() {
                    all.retain(|id, _| id.parse().map_or(true, |id: u64| !users.contains(&id)));
                }
            })?;
        }
        Ok(())
    }

    /// Starts with an empty database. The old one is only moved, and comes back if the new one does not work. A failure
    /// means that nothing was changed.
    fn renew(&self, id: &str) -> io::Result<Renewed> {
        let unchanged = |error: io::Error| {
            refuse(format!(
                "The database could not be replaced, so nothing was changed. {error}"
            ))
        };
        let docker = self.orbis.docker;
        let data = files::real(&self.root.join(DATA));
        let kept = data.with_file_name(format!("postgres-before-reset-{}", id.get(..8).unwrap_or(id)));
        let database = self.put_aside(&data, &kept).map_err(unchanged)?;
        let Some(database) = database else {
            return Ok(Renewed::Works);
        };
        let ready = docker
            .start(&database)
            .and_then(|()| docker.wait_healthy(DATABASE, Duration::from_secs(120)))
            // While PostgreSQL sets itself up it restarts once more.
            .and_then(|()| {
                let limit = Duration::from_secs(if cfg!(test) { 1 } else { 60 });
                files::retry(limit, 500, || ask(docker, self.root, "SELECT 1", MINUTE))
            })
            // The entrypoint appends Core's access rule to pg_hba.conf after initdb has synced its files.
            .and_then(|_| crate::change::flush(&data));
        let Err(error) = ready else {
            return Ok(Renewed::Works);
        };
        let back = docker.halt(&database, 60).and_then(|()| exchange(&data, &kept));
        if let Err(back) = back {
            return Ok(Renewed::Fails(format!(
                "The new database does not work, and the old one could not be put back. It is in {}. {back}",
                kept.display()
            )));
        }
        let _ = fs::remove_dir_all(&kept);
        Err(unchanged(error))
    }

    /// Leaves an empty directory in place of the database, and says which container uses it.
    fn put_aside(&self, data: &Path, kept: &Path) -> io::Result<Option<String>> {
        let database = self.orbis.stack()?.into_iter().find(|item| item.is(DATABASE));
        if let Some(database) = &database {
            self.orbis.docker.halt(&database.id, 60)?;
        }
        fs::create_dir_all(data)?;
        fs::create_dir(kept)?;
        let info = fs::metadata(data)?;
        let swapped = fs::set_permissions(kept, fs::Permissions::from_mode(info.mode() & 0o7777))
            .and_then(|()| chown(kept, Some(info.uid()), Some(info.gid())))
            .and_then(|()| exchange(data, kept));
        if let Err(error) = swapped {
            let _ = fs::remove_dir(kept);
            return Err(error);
        }
        Ok(database.map(|database| database.id))
    }
}

fn remove(path: &Path) -> io::Result<()> {
    let result = match fs::symlink_metadata(path) {
        Ok(info) if info.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) => Err(error),
    };
    match result {
        Err(error) if error.kind() != io::ErrorKind::NotFound => {
            Err(refuse(format!("{} could not be removed: {error}", path.display())))
        }
        _ => Ok(()),
    }
}

/// Swaps two directories in one step, so there is a database at any moment.
fn exchange(one: &Path, other: &Path) -> io::Result<()> {
    files::point()?;
    let text = |path: &Path| CString::new(path.as_os_str().as_bytes());
    let (from, to) = (text(one)?, text(other)?);
    let here = libc::AT_FDCWD;
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            here,
            from.as_ptr(),
            here,
            to.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    };
    if result != 0 {
        let error = io::Error::last_os_error();
        if !matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS)) {
            return Err(error);
        }
        let between = other.with_extension("moving");
        fs::rename(other, &between)?;
        fs::rename(one, other)?;
        fs::rename(&between, one)?;
    }
    // Both are there under one name or the other, so nothing is wrong if this is not certain yet.
    let _ = files::certain(one);
    Ok(())
}
