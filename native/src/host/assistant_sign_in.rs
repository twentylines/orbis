//! The sign-in of an AI program. The program gets a copy of it and nothing else from the folder of its account. A sign-in
//! that the program renews is taken back, because the company accepts each one only once.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Map, Value};

use super::packages::refuse;
use crate::files;
use crate::json::Json;
use crate::tls::unbase64;

const MOST: u64 = 256 << 10;
/// Two answers of the same account may renew its sign-in at the same time.
static SAVING: Mutex<()> = Mutex::new(());

/// Which parts of the file are the sign-in, and which of them the company renews.
pub struct Kind {
    /// The path of the file in the home of an account.
    pub folder: &'static str,
    pub file: &'static str,
    parts: &'static [&'static str],
    within: &'static str,
    renewed: &'static [&'static str],
    same: &'static [&'static str],
    /// Grows with every renewal.
    age: &'static str,
}

pub const CLAUDE: Kind = Kind {
    folder: ".claude",
    file: ".credentials.json",
    parts: &["claudeAiOauth"],
    within: "/claudeAiOauth",
    renewed: &["accessToken", "refreshToken", "expiresAt", "refreshTokenExpiresAt"],
    same: &["accountUuid", "organizationUuid"],
    age: "/claudeAiOauth/expiresAt",
};
pub const CODEX: Kind = Kind {
    folder: ".codex",
    file: "auth.json",
    parts: &["auth_mode", "OPENAI_API_KEY", "tokens", "last_refresh"],
    within: "/tokens",
    renewed: &["id_token", "access_token", "refresh_token"],
    same: &["account_id"],
    age: "/last_refresh",
};

/// Does something with the files of an account as that account, so that nothing it put there leads anywhere else.
fn as_account<T: Send>(id: u32, group: u32, work: impl FnOnce() -> io::Result<T> + Send) -> io::Result<T> {
    if unsafe { libc::geteuid() } != 0 {
        return work();
    }
    std::thread::scope(|scope| {
        let thread = scope.spawn(|| {
            // Straight to the kernel: unlike the functions of the C library these change this thread alone.
            unsafe {
                libc::syscall(libc::SYS_setgroups, 0, std::ptr::null::<libc::gid_t>());
                libc::syscall(libc::SYS_setfsgid, group);
                libc::syscall(libc::SYS_setfsuid, id);
                if libc::syscall(libc::SYS_setfsuid, -1) != libc::c_long::from(id)
                    || libc::syscall(libc::SYS_setfsgid, -1) != libc::c_long::from(group)
                    || libc::getgroups(0, std::ptr::null_mut()) != 0
                {
                    return Err(refuse("The files of this account cannot be opened as this account."));
                }
            }
            work()
        });
        thread
            .join()
            .map_err(|_| refuse("The files of this account could not be read."))?
    })
}

fn parse(mut file: File) -> io::Result<Value> {
    let info = file.metadata()?;
    if !info.is_file() || info.len() > MOST {
        return Err(refuse("The sign-in of this program is not a normal file."));
    }
    let mut text = String::new();
    Read::by_ref(&mut file).take(MOST).read_to_string(&mut text)?;
    serde_json::from_str(&text).map_err(|_| refuse("The sign-in of this program cannot be read."))
}

fn plan(given: &Value) -> Option<String> {
    let name = if let Some(claude) = given.get("claudeAiOauth") {
        let kind = claude["subscriptionType"].as_str()?;
        let tier = claude["rateLimitTier"].text().trim_start_matches("default_claude_");
        if tier.starts_with(&format!("{kind}_")) {
            tier
        } else {
            kind
        }
        .to_owned()
    } else if let Some(token) = given["tokens"]["id_token"].as_str() {
        let claims: Value = serde_json::from_slice(&unbase64(token.split('.').nth(1)?)?).ok()?;
        claims["https://api.openai.com/auth"]["chatgpt_plan_type"]
            .as_str()?
            .to_owned()
    } else {
        given["OPENAI_API_KEY"].as_str()?;
        "api".to_owned()
    };
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    (!name.is_empty() && name.len() <= 40 && name.bytes().all(plain)).then_some(name)
}

fn load(path: &Path) -> io::Result<Value> {
    let flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
    parse(OpenOptions::new().read(true).custom_flags(flags).open(path)?)
}

impl Kind {
    fn share(&self, whole: &Value) -> Value {
        let part = |name: &&'static str| Some(((*name).to_owned(), whole.get(*name)?.clone()));
        Value::Object(self.parts.iter().filter_map(part).collect::<Map<_, _>>())
    }

    fn newer(&self, one: &Value, other: &Value) -> bool {
        match (one.pointer(self.age), other.pointer(self.age)) {
            (Some(Value::Number(one)), Some(Value::Number(other))) => one.as_f64() > other.as_f64(),
            (Some(Value::String(one)), Some(Value::String(other))) => one > other,
            (Some(_), None) => true,
            _ => false,
        }
    }

    /// The saved file with a renewed sign-in, or nothing if this is not simply a renewal of what was given out.
    fn renew(&self, saved: &Value, given: &Value, now: &Value) -> Option<Value> {
        let (before, after) = (given.pointer(self.within)?, now.pointer(self.within)?);
        let kept = |name: &&str| before.get(*name) == after.get(*name);
        // Whoever signed in or renewed it meanwhile has the better one.
        if self.share(saved) != *given || !self.same.iter().all(kept) || !self.newer(now, given) {
            return None;
        }
        let mut whole = saved.clone();
        for name in self.renewed {
            let (Some(old), new) = (before.get(*name), after.get(*name)) else {
                continue;
            };
            let good = match (old, new?) {
                (Value::String(_), Value::String(new)) => {
                    (16..64 << 10).contains(&new.len()) && new.bytes().all(|byte| byte.is_ascii_graphic())
                }
                (Value::Number(_), Value::Number(_)) => true,
                (old, new) => old == new,
            };
            if !good {
                return None;
            }
            whole.pointer_mut(self.within)?[*name] = new?.clone();
        }
        if !self.age.starts_with(self.within) {
            let age = now.pointer(self.age)?;
            if !age.text().bytes().all(|byte| byte.is_ascii_graphic()) || age.text().len() > 40 {
                return None;
            }
            *whole.pointer_mut(self.age)? = age.clone();
        }
        Some(whole)
    }
}

/// What one program was given, until it ends.
pub struct SignIn {
    kind: &'static Kind,
    /// The folder of the account that holds it, even if another one takes its name.
    home: File,
    id: u32,
    group: u32,
    given: Value,
    folder: Option<OwnedFd>,
    seen: Option<[i64; 7]>,
}

impl SignIn {
    pub fn read(kind: &'static Kind, home: &Path, id: u32, group: u32) -> io::Result<Self> {
        let (home, saved) = as_account(id, group, || {
            let folder = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY)
                .open(home.join(kind.folder))?;
            let saved = load(&within(&folder, kind.file))?;
            Ok((folder, saved))
        })?;
        let given = kind.share(&saved);
        Ok(Self {
            kind,
            home,
            id,
            group,
            given,
            folder: None,
            seen: None,
        })
    }

    pub fn empty(kind: &'static Kind, home: &Path) -> io::Result<Self> {
        let folder = home.join(kind.folder);
        files::directory(&folder, 0o700)?;
        Ok(Self {
            kind,
            home: File::open(folder)?,
            id: 0,
            group: 0,
            given: Value::Null,
            folder: None,
            seen: None,
        })
    }

    pub fn accept(&self) -> io::Result<()> {
        let folder = self.folder.as_ref().ok_or(io::ErrorKind::NotConnected)?;
        let source = File::from(folder.try_clone()?);
        let credentials = self.kind.share(&load(&within(&source, self.kind.file))?);
        if !self.given.is_null() || credentials.pointer(self.kind.within).is_none() {
            return Err(refuse("No sign-in was saved. Start again."));
        }
        files::save(&within(&self.home, self.kind.file), &credentials)
    }

    pub fn given(&self) -> &Value {
        &self.given
    }

    /// The name of the subscription alone, nothing else about the person.
    pub fn plan(&self) -> Option<String> {
        plan(&self.given)
    }

    /// The folder in the locked file system that holds the copy. It stays there as long as it is open here.
    pub fn watch(&mut self, folder: OwnedFd) {
        self.seen = None;
        self.folder = Some(folder);
    }

    /// Saves the sign-in for the account if the program has renewed it.
    pub fn take_back(&mut self) -> io::Result<bool> {
        if self.given.is_null() {
            return Ok(false);
        }
        let Some(folder) = &self.folder else { return Ok(false) };
        let stamp = super::assistant::stamp(&within(folder, self.kind.file)).ok();
        if stamp.is_some() && stamp == self.seen {
            return Ok(false);
        }
        let name = std::ffi::CString::new(self.kind.file)?;
        let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
        let copy = unsafe { libc::openat(folder.as_raw_fd(), name.as_ptr(), flags) };
        if copy < 0 {
            return Ok(false);
        }
        // Read while the program is writing it, this is not complete yet.
        let Ok(now) = parse(unsafe { File::from_raw_fd(copy) }) else {
            return Ok(false);
        };
        let now = self.kind.share(&now);
        if now == self.given {
            self.seen = stamp;
            return Ok(false);
        }
        let _one = files::locked(&SAVING);
        let path = within(&self.home, self.kind.file);
        let saved = as_account(self.id, self.group, || {
            let before = load(&path)?;
            let Some(whole) = self.kind.renew(&before, &self.given, &now) else {
                return Ok(false);
            };
            let saved = replace(&path, &whole, || load(&path).is_ok_and(|now| now == before))?;
            if saved {
                self.home.sync_all()?;
            }
            Ok(saved)
        })?;
        if saved {
            self.given = now;
            self.seen = stamp;
        }
        Ok(saved)
    }
}

impl Drop for SignIn {
    fn drop(&mut self) {
        self.seen = None;
        if let Err(error) = self.take_back() {
            eprintln!("A renewed sign-in could not be saved: {error}");
        }
    }
}

/// A file in a folder that is open, wherever that folder is now.
fn within(folder: &impl AsRawFd, name: &str) -> PathBuf {
    Path::new("/proc/self/fd")
        .join(folder.as_raw_fd().to_string())
        .join(name)
}

/// Says whether it was replaced. `same` is asked last, just before.
fn replace(path: &Path, whole: &Value, same: impl Fn() -> bool) -> io::Result<bool> {
    let mode = fs::symlink_metadata(path)?.permissions().mode() & 0o700;
    let fresh = path.with_file_name(format!(".orbis-{}", crate::guard::identifier()));
    let written = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode | 0o600)
            .open(&fresh)?;
        file.write_all(whole.to_string().as_bytes())?;
        file.sync_all()?;
        if same() {
            fs::rename(&fresh, path)?;
            return Ok(true);
        }
        Ok(false)
    })();
    if !matches!(written, Ok(true)) {
        let _ = fs::remove_file(&fresh);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Folder;
    use serde_json::json;

    fn token(letter: &str) -> String {
        letter.repeat(24)
    }

    fn claude(letter: &str, expires: u64) -> Value {
        json!({ "claudeAiOauth": {
            "accessToken": token(letter), "refreshToken": token(letter), "expiresAt": expires,
            "scopes": ["user"], "accountUuid": "anna",
        } })
    }

    fn sign_in(root: &Path, kind: &'static Kind, saved: &Value) -> (SignIn, PathBuf, PathBuf) {
        let path = root.join(kind.folder).join(kind.file);
        let copy = root.join("locked");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::create_dir_all(&copy).unwrap();
        fs::write(&path, saved.to_string()).unwrap();
        let mut one = SignIn::read(kind, root, 1000, 1000).unwrap();
        one.watch(File::open(&copy).unwrap().into());
        let copy = copy.join(kind.file);
        fs::write(&copy, one.given().to_string()).unwrap();
        (one, path, copy)
    }

    fn at(path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn names_only_the_subscription() {
        let of = |given: Value| plan(&given);
        let claude = |kind: &str, tier: &str| {
            of(json!({ "claudeAiOauth": { "subscriptionType": kind, "rateLimitTier": tier } }))
        };
        assert_eq!(claude("max", "default_claude_max_5x").unwrap(), "max_5x");
        assert_eq!(claude("team", "default_claude_max_5x").unwrap(), "team");
        assert_eq!(claude("pro", "").unwrap(), "pro");
        assert_eq!(claude("pro\nanna@example.com", ""), None);
        assert_eq!(of(json!({ "claudeAiOauth": {} })), None);
        // {"email":"anna@example.com","https://api.openai.com/auth":{"chatgpt_plan_type":"plus"}}
        let signed = "e30.eyJlbWFpbCI6ImFubmFAZXhhbXBsZS5jb20iLCJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9wbGFuX3R5cGUiOiJwbHVzIn19.x";
        assert_eq!(of(json!({ "tokens": { "id_token": signed } })).unwrap(), "plus");
        assert_eq!(of(json!({ "tokens": { "id_token": "broken" } })), None);
        assert_eq!(
            of(json!({ "OPENAI_API_KEY": "secret", "tokens": null })).unwrap(),
            "api"
        );
        assert_eq!(of(Value::Null), None);
    }

    #[test]
    fn only_the_sign_in_is_given_and_only_its_renewal_comes_back() {
        let root = Folder::new("sign-in");
        let mut saved = claude("a", 10);
        saved["mcpOAuth"] = json!({ "gmail": "private" });
        let (mut one, path, copy) = sign_in(&root, &CLAUDE, &saved);
        assert_eq!(one.given(), &claude("a", 10));
        assert!(!one.take_back().unwrap(), "nothing changed");

        let mut other = claude("b", 20);
        other["claudeAiOauth"]["accountUuid"] = json!("ben");
        let mut broken = claude("b", 20);
        broken["claudeAiOauth"]["refreshToken"] = json!("two words, not a token at all");
        let mut missing = claude("b", 20);
        missing["claudeAiOauth"].as_object_mut().unwrap().remove("refreshToken");
        for wrong in [claude("b", 5), other, broken, missing, json!({}), json!("text")] {
            fs::write(&copy, wrong.to_string()).unwrap();
            assert!(!one.take_back().unwrap(), "{wrong}");
        }
        fs::write(&copy, "{\"claudeAiOauth\": {").unwrap();
        assert!(!one.take_back().unwrap());
        assert_eq!(at(&path), saved);

        let mut renewed = claude("b", 20);
        renewed["claudeAiOauth"]["scopes"] = json!(["everything"]);
        renewed["mcpOAuth"] = json!({ "gmail": "replaced" });
        fs::write(&copy, renewed.to_string()).unwrap();
        assert!(one.take_back().unwrap());
        let mut wanted = claude("b", 20);
        wanted["mcpOAuth"] = json!({ "gmail": "private" });
        assert_eq!(at(&path), wanted);
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);

        fs::write(&copy, claude("c", 30).to_string()).unwrap();
        fs::write(&path, claude("d", 40).to_string()).unwrap();
        drop(one);
        assert_eq!(at(&path), claude("d", 40), "the account renewed it itself meanwhile");
    }

    #[test]
    fn a_replaced_copy_is_read_again_and_the_last_check_is_unconditional() {
        let root = Folder::new("sign-in-changed");
        let (mut one, path, copy) = sign_in(&root, &CLAUDE, &claude("a", 10));
        assert!(!one.take_back().unwrap());
        assert!(one.seen.is_some());
        let replacement = root.join("new");
        fs::write(&replacement, claude("b", 20).to_string()).unwrap();
        fs::rename(&replacement, &copy).unwrap();
        assert!(one.take_back().unwrap());
        assert_eq!(at(&path), claude("b", 20));
        fs::write(&copy, claude("c", 30).to_string()).unwrap();
        one.seen = super::super::assistant::stamp(&copy).ok();
        assert!(!one.take_back().unwrap());
        drop(one);
        assert_eq!(at(&path), claude("c", 30));
    }

    #[test]
    fn a_renewal_is_saved_even_if_the_program_was_ended() {
        let root = Folder::new("sign-in-codex");
        let codex = |letter: &str, day: u8| {
            json!({
                "auth_mode": "chatgpt", "OPENAI_API_KEY": null, "last_refresh": format!("2026-12-{day}T10:00:00.5Z"),
                "tokens": {
                    "id_token": token(letter), "access_token": token(letter), "refresh_token": token(letter),
                    "account_id": "anna",
                },
            })
        };
        let (one, path, copy) = sign_in(&root, &CODEX, &codex("a", 24));
        fs::write(&copy, codex("b", 25).to_string()).unwrap();
        drop(one);
        assert_eq!(at(&path), codex("b", 25));
    }

    #[test]
    fn of_two_renewals_at_once_the_first_one_stays() {
        let root = Folder::new("sign-in-two");
        for round in 0..20 {
            let (mut one, path, copy) = sign_in(&root, &CLAUDE, &claude("a", 10));
            let mut other = SignIn::read(&CLAUDE, &root, 1000, 1000).unwrap();
            let second = root.join("locked-too");
            fs::create_dir_all(&second).unwrap();
            other.watch(File::open(&second).unwrap().into());
            fs::write(&copy, claude("b", 20).to_string()).unwrap();
            fs::write(second.join(CLAUDE.file), claude("c", 30).to_string()).unwrap();
            let (first, last) = std::thread::scope(|scope| {
                let first = scope.spawn(|| one.take_back().unwrap());
                let last = other.take_back().unwrap();
                (first.join().unwrap(), last)
            });
            assert!(first != last, "round {round}");
            assert_eq!(at(&path), if first { claude("b", 20) } else { claude("c", 30) });
            assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        }
    }

    #[test]
    fn a_sign_in_of_somebody_else_meanwhile_stays() {
        let root = Folder::new("sign-in-other");
        let mut plain = claude("a", 10);
        plain["claudeAiOauth"].as_object_mut().unwrap().remove("accountUuid");
        let (mut one, path, copy) = sign_in(&root, &CLAUDE, &plain);
        let mut other = plain.clone();
        other["claudeAiOauth"]["refreshToken"] = json!(token("z"));
        fs::write(&path, other.to_string()).unwrap();
        let mut renewed = plain.clone();
        renewed["claudeAiOauth"]["accessToken"] = json!(token("b"));
        renewed["claudeAiOauth"]["expiresAt"] = json!(20);
        fs::write(&copy, renewed.to_string()).unwrap();
        assert!(!one.take_back().unwrap());
        assert_eq!(at(&path), other);
    }

    #[test]
    fn a_link_in_the_place_of_the_sign_in_is_not_followed() {
        let root = Folder::new("sign-in-link");
        fs::create_dir_all(root.join(".claude")).unwrap();
        fs::write(root.join("other"), "{\"claudeAiOauth\":{}}").unwrap();
        std::os::unix::fs::symlink(root.join("other"), root.join(".claude/.credentials.json")).unwrap();
        assert!(SignIn::read(&CLAUDE, &root, 1000, 1000).is_err());
    }
}
