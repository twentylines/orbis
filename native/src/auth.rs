//! Checks the operator without the dashboard or its database.
//!
//! Core keeps `recovery.json` in step with the accounts it stores. It holds the same password hashes and
//! encrypted two-factor secrets as the database, so it reveals nothing the database does not.

use std::collections::HashMap;
use std::io::{self, Read};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use argon2::{Argon2, PasswordHash, PasswordVerifier};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use ring::{hmac, pbkdf2};
use serde::Deserialize;
use sha2::Sha256;
use subtle::ConstantTimeEq;

use crate::files;
use crate::http::{invalid, refuse};
use crate::package::{hex, unhex};
use crate::passkey::{self, Answer, Passkey};

pub const LIFETIME: Duration = Duration::from_secs(600);
/// One address runs out long before everybody does, so a stranger's guesses do not keep the owner out.
const FREE: u32 = 5;
const ALL_ATTEMPTS: u32 = 30;
/// Nobody is locked out here for long: this is the way in when everything else failed.
const FIRST_PAUSE: Duration = Duration::from_secs(20);
const LONGEST_PAUSE: Duration = Duration::from_secs(300);
const FORGET: Duration = Duration::from_secs(900);
const CHALLENGES: usize = 64;
const CEREMONY: Duration = Duration::from_secs(300);
const WINDOW: Duration = Duration::from_secs(60);
const LIMIT: u64 = 256 * 1024;
/// As the dashboard writes it while there is no account.
const NOBODY: &[u8] = br#"{"version":1,"operators":[]}"#;

#[derive(Deserialize)]
struct Accounts {
    version: u32,
    operators: Vec<Operator>,
}

#[derive(Deserialize)]
struct Operator {
    id: u64,
    password: String,
    totp: Option<Totp>,
    #[serde(default)]
    passkeys: Vec<Passkey>,
    #[serde(default, rename = "codeAfterPasskey")]
    code_after_passkey: bool,
}

#[derive(Deserialize)]
struct Totp {
    secret: String,
    salt: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    Password,
    Code,
    TooMany(Duration),
    Unavailable,
}

struct Tries {
    count: u32,
    last: Instant,
    until: Instant,
}

/// One home usually has a whole IPv6 network of its own.
fn network(address: &str) -> String {
    match address.trim().parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V6(six)) if six.to_ipv4_mapped().is_none() => format!("{:x?}", &six.segments()[..4]),
        Ok(found) => found.to_canonical().to_string(),
        Err(_) => address.to_owned(),
    }
}

/// Twice as long each time, and never the same.
fn pause(over: u32) -> Duration {
    let usual = (FIRST_PAUSE * 2u32.pow(over.min(8))).min(LONGEST_PAUSE);
    let chance = random::<2>().map_or(0, u16::from_le_bytes);
    usual.mul_f64(0.6 + f64::from(chance) / f64::from(u16::MAX))
}

pub fn waiting(wait: Duration) -> String {
    let seconds = wait.as_secs() + 1;
    if seconds < 60 {
        format!("{seconds}\u{a0}s")
    } else {
        format!("{}\u{a0}min", seconds.div_ceil(60))
    }
}

struct Grant {
    account: u64,
    until: Instant,
    binding: Binding,
}

/// Who may open Sentinel for an installation, wherever its files are now.
#[derive(PartialEq, Eq)]
struct Access {
    accounts: PathBuf,
    earlier: PathBuf,
    /// Has the key for their two-factor secrets.
    environment: PathBuf,
}

/// Stands for exactly these accounts, with these passwords and codes.
pub type Binding = Vec<u8>;

pub struct Gate {
    own: Access,
    changes: PathBuf,
    grants: HashMap<String, Grant>,
    failures: HashMap<String, Tries>,
    everybody: (Instant, u32),
    challenges: HashMap<String, (Instant, String)>,
    used: HashMap<u64, u64>,
}

impl Gate {
    pub fn new(root: &Path, changes: &Path) -> Self {
        Self {
            own: Access {
                accounts: root.join("state/auth/recovery.json"),
                earlier: root.join("state/orbis-reset/earlier-accounts.json"),
                environment: root.join(".env"),
            },
            changes: changes.to_owned(),
            grants: HashMap::new(),
            failures: HashMap::new(),
            everybody: (Instant::now(), 0),
            challenges: HashMap::new(),
            used: HashMap::new(),
        }
    }

    fn restoring(&self) -> io::Result<Option<Access>> {
        let change = files::known(&self.changes.join(crate::change::FILE), 4 << 20)?;
        let Some(change) = change.filter(|change| crate::restore::is_restore(change) && !change.over()) else {
            return Ok(None);
        };
        let root = self.own.environment.parent().unwrap();
        let state = files::real(&root.join("state"));
        let accounts = state.join("auth/recovery.json");
        let earlier = state.join("orbis-reset/earlier-accounts.json");
        let environment = files::real(root).join(".env");
        let former = Access {
            accounts: change.former(&accounts).unwrap_or_default(),
            earlier: change.former(&earlier).unwrap_or_default(),
            environment: change.former(&environment).unwrap_or_default(),
        };
        Ok(
            (former.accounts != accounts || former.environment != environment || former.earlier != earlier)
                .then_some(former),
        )
    }

    pub fn needs_password(&self) -> io::Result<bool> {
        Ok(self.restoring()?.is_some())
    }

    fn load(&self) -> io::Result<(Accounts, Binding)> {
        for _ in 0..3 {
            let prior = self.restoring()?;
            let access = prior.as_ref().unwrap_or(&self.own);
            let result = Self::read(&access.accounts).or_else(|error| Self::read(&access.earlier).map_err(|_| error));
            if prior == self.restoring()? {
                return result;
            }
        }
        Err(io::ErrorKind::Interrupted.into())
    }

    fn read(path: &Path) -> io::Result<(Accounts, Binding)> {
        let text = files::read_trusted(path, LIMIT)?;
        let accounts: Accounts = serde_json::from_slice(&text).map_err(|_| invalid("Invalid recovery accounts"))?;
        if accounts.version != 1 || accounts.operators.is_empty() || accounts.operators.len() > 32 {
            return Err(invalid("Invalid recovery accounts"));
        }
        Ok((accounts, <Sha256 as sha2::Digest>::digest(&text).to_vec()))
    }

    pub fn accounts(&self) -> io::Result<Binding> {
        self.load().map(|(_, binding)| binding)
    }

    /// The accounts that somebody opened Sentinel with.
    pub fn opened_by(&self, token: &str) -> Option<Binding> {
        self.grants.get(token).map(|grant| grant.binding.clone())
    }

    /// Before the accounts are removed.
    pub fn keep_accounts(&self) -> io::Result<()> {
        if Self::read(&self.own.accounts).is_ok() {
            let text = files::read_trusted(&self.own.accounts, LIMIT)?;
            let directory = self.own.earlier.parent().unwrap();
            files::directory(directory, 0o700)?;
            files::certain(directory)?;
            files::replace(&self.own.earlier, &text, 0o600)?;
        }
        Ok(())
    }

    pub fn end_accounts(&self, accounts: &Binding) -> io::Result<()> {
        if Self::read(&self.own.accounts).is_ok_and(|(_, now)| now == *accounts) {
            files::replace(&self.own.accounts, NOBODY, 0o600)?;
        }
        Ok(())
    }

    pub fn requires_code(&self) -> io::Result<bool> {
        Ok(self.load()?.0.operators.iter().any(|operator| operator.totp.is_some()))
    }

    pub fn unlock(&mut self, from: &str, password: &str, code: Option<&str>) -> Result<String, Refusal> {
        let (account, binding) = self.guess(from, |gate| gate.verify(password, code))?;
        self.grant(account, binding)
    }

    pub fn confirm(&mut self, from: &str, password: &str, code: Option<&str>) -> Result<Binding, Refusal> {
        self.guess(from, |gate| gate.verify(password, code))
            .map(|(_, binding)| binding)
    }

    /// What a passkey for this address has to sign, if there is one.
    pub fn challenge(&mut self, host: &str) -> io::Result<Option<String>> {
        let (accounts, _) = self.load()?;
        if !accounts
            .operators
            .iter()
            .any(|operator| operator.passkeys.iter().any(|key| key.host == host))
        {
            return Ok(None);
        }
        let now = Instant::now();
        self.challenges.retain(|_, (until, _)| *until > now);
        if self.challenges.len() >= CHALLENGES {
            let oldest = self.challenges.iter().min_by_key(|(_, (until, _))| *until);
            if let Some(oldest) = oldest.map(|(text, _)| text.clone()) {
                self.challenges.remove(&oldest);
            }
        }
        let text = passkey::encode(&random::<32>()?);
        self.challenges.insert(text.clone(), (now + CEREMONY, host.to_owned()));
        Ok(Some(text))
    }

    /// Nobody can guess a signature, so failed passwords do not block this way in.
    pub fn unlock_with_passkey(&mut self, from: &str, answer: &Answer, code: Option<&str>) -> Result<String, Refusal> {
        let (accounts, binding) = self.load().map_err(|_| Refusal::Unavailable)?;
        let host = self
            .challenges
            .get(&answer.challenge)
            .filter(|(until, _)| *until > Instant::now())
            .map(|(_, host)| host.clone())
            .ok_or(Refusal::Password)?;
        let owner = accounts.operators.into_iter().find(|operator| {
            operator
                .passkeys
                .iter()
                .any(|key| key.id == answer.id && key.host == host && answer.is_by(key))
        });
        if let Some(operator) = &owner
            && operator.code_after_passkey
        {
            // The answer stays good for the code that was missing or mistyped.
            self.guess(from, |gate| gate.check_code(operator, code))?;
        }
        self.challenges.remove(&answer.challenge);
        let account = owner.ok_or(Refusal::Password)?.id;
        self.grant(account, binding)
    }

    fn guess<T>(&mut self, from: &str, check: impl FnOnce(&mut Self) -> Result<T, Refusal>) -> Result<T, Refusal> {
        let now = Instant::now();
        self.failures
            .retain(|_, tries| tries.until.max(tries.last + FORGET) > now);
        if self.everybody.0 + WINDOW <= now {
            self.everybody = (now, 0);
        }
        let from = network(from);
        let all = self.everybody.0 + WINDOW;
        let until = self.failures.get(&from).map_or(now, |tries| tries.until);
        let until = if self.everybody.1 >= ALL_ATTEMPTS {
            until.max(all)
        } else {
            until
        };
        if until > now {
            return Err(Refusal::TooMany(until - now));
        }
        let result = check(self);
        if !matches!(result, Err(Refusal::Password | Refusal::Code)) {
            return result;
        }
        self.everybody.1 += 1;
        let now = Instant::now();
        let tries = self.failures.entry(from).or_insert(Tries {
            count: 0,
            last: now,
            until: now,
        });
        tries.count += 1;
        tries.last = now;
        if tries.count < FREE {
            return result;
        }
        let wait = pause(tries.count - FREE);
        tries.until = now + wait;
        Err(Refusal::TooMany(wait))
    }

    fn grant(&mut self, account: u64, binding: Binding) -> Result<String, Refusal> {
        let now = Instant::now();
        self.grants.retain(|_, grant| grant.until > now);
        let token = hex(random::<32>().map_err(|_| Refusal::Unavailable)?);
        self.grants.insert(
            token.clone(),
            Grant {
                account,
                until: now + LIFETIME,
                binding,
            },
        );
        Ok(token)
    }

    fn verify(&mut self, password: &str, code: Option<&str>) -> Result<(u64, Binding), Refusal> {
        let (accounts, binding) = self.load().map_err(|_| Refusal::Unavailable)?;
        let operator = accounts
            .operators
            .into_iter()
            .find(|operator| {
                PasswordHash::new(&operator.password)
                    .is_ok_and(|hash| Argon2::default().verify_password(password.as_bytes(), &hash).is_ok())
            })
            .ok_or(Refusal::Password)?;
        self.check_code(&operator, code)?;
        Ok((operator.id, binding))
    }

    fn check_code(&mut self, operator: &Operator, code: Option<&str>) -> Result<(), Refusal> {
        let Some(totp) = &operator.totp else { return Ok(()) };
        let prior = self.restoring().map_err(|_| Refusal::Unavailable)?;
        let key = files::setting(&prior.as_ref().unwrap_or(&self.own).environment, "JWT_SECRET")
            .ok_or(Refusal::Unavailable)?;
        let secret = decrypt(totp, &key).ok_or(Refusal::Unavailable)?;
        let now = files::clock().as_secs() / 30;
        let code = code.filter(|code| code.len() == 6).ok_or(Refusal::Code)?;
        let step = [now, now.wrapping_sub(1), now + 1]
            .into_iter()
            .find(|step| bool::from(one_time_code(&secret, *step).as_bytes().ct_eq(code.as_bytes())))
            .filter(|step| self.used.get(&operator.id).is_none_or(|used| step > used))
            .ok_or(Refusal::Code)?;
        self.used.insert(operator.id, step);
        Ok(())
    }

    /// A grant ends early when any account's password, two-factor code or role changes.
    pub fn granted(&mut self, token: &str) -> bool {
        let now = Instant::now();
        let Ok((_, binding)) = self.load() else { return false };
        let valid = self
            .grants
            .get(token)
            .is_some_and(|grant| grant.until > now && grant.binding == binding);
        if !valid {
            self.grants.remove(token);
        }
        valid
    }

    /// For whoever has the accounts that count now.
    #[cfg(test)]
    pub(crate) fn open(&mut self) -> String {
        let accounts = self.accounts().unwrap_or_default();
        self.grant(1, accounts).unwrap()
    }

    pub fn revoke(&mut self, token: &str) {
        self.grants.remove(token);
    }

    /// Whose password or passkey opened Sentinel.
    pub fn account(&self, token: &str) -> Option<u64> {
        self.grants.get(token).map(|grant| grant.account)
    }

    /// Whether ending this process would lock somebody out or forget failed attempts.
    pub fn idle(&self) -> bool {
        let now = Instant::now();
        self.grants.values().all(|grant| grant.until <= now)
            && self
                .failures
                .values()
                .all(|tries| tries.until.max(tries.last + FORGET) <= now)
            && self.challenges.values().all(|(until, _)| *until <= now)
    }
}

pub fn random<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut source| source.read_exact(&mut bytes))
        .map_err(|error| refuse(format!("The server has no random numbers: {error}")))?;
    Ok(bytes)
}

fn decrypt(totp: &Totp, secret: &str) -> Option<Vec<u8>> {
    let mut parts = totp.secret.split(':').map(unhex);
    let (nonce, mut data, tag) = (parts.next()??, parts.next()??, parts.next()??);
    if tag.len() != 16 || parts.next().is_some() {
        return None;
    }
    data.extend(tag);
    let mut key = [0; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        NonZeroU32::new(100_000)?,
        totp.salt.as_bytes(),
        secret.as_bytes(),
        &mut key,
    );
    let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key).ok()?);
    let text = key
        .open_in_place(Nonce::try_assume_unique_for_key(&nonce).ok()?, Aad::empty(), &mut data)
        .ok()?;
    base32(std::str::from_utf8(text).ok()?)
}

fn base32(text: &str) -> Option<Vec<u8>> {
    let text: String = text.split_ascii_whitespace().collect();
    files::unpack_bits(&text, 5, |byte| match byte.to_ascii_uppercase() {
        byte @ b'A'..=b'Z' => Some(byte - b'A'),
        byte @ b'2'..=b'7' => Some(byte - b'2' + 26),
        _ => None,
    })
}

fn one_time_code(secret: &[u8], step: u64) -> String {
    let tag = hmac::sign(
        &hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret),
        &step.to_be_bytes(),
    );
    let digest = tag.as_ref();
    let at = usize::from(digest[19] & 15);
    let value = u32::from_be_bytes([digest[at] & 0x7f, digest[at + 1], digest[at + 2], digest[at + 3]]);
    format!("{:06}", value % 1_000_000)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    // Written by Core's own password and encryption services. See tests/fixtures.
    const ACCOUNTS: &str = include_str!("../tests/fixtures/recovery.json");
    const SECRET: &str = "JBSWY3DPEHPK3PXP";

    struct Lab(crate::fake::Folder);

    impl Lab {
        fn new(name: &str) -> (Self, Gate) {
            let root = crate::fake::Folder::new(name);
            fs::create_dir_all(root.join("state/auth")).unwrap();
            fs::write(root.join(".env"), "JWT_SECRET=fixture-jwt-secret\n").unwrap();
            let lab = Self(root);
            lab.write(ACCOUNTS);
            let gate = Gate::new(&lab.0, &lab.0);
            (lab, gate)
        }

        fn write(&self, text: &str) {
            let path = self.0.join("state/auth/recovery.json");
            fs::write(&path, text).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
        }
    }

    /// Somebody else, whose password is this.
    pub(crate) fn accounts(password: &str) -> String {
        use argon2::password_hash::{PasswordHasher, SaltString};
        let salt = SaltString::from_b64("gtFl4H4LKbMdeKK5BOO6Rg").unwrap();
        let hash = Argon2::default().hash_password(password.as_bytes(), &salt).unwrap();
        serde_json::json!({ "version": 1, "operators": [{ "id": 1, "password": hash.to_string() }] }).to_string()
    }

    pub(crate) fn code() -> String {
        let step = files::clock().as_secs() / 30;
        one_time_code(&base32(SECRET).unwrap(), step)
    }

    #[test]
    fn matches_the_published_code_vectors() {
        assert_eq!(one_time_code(b"12345678901234567890", 1), "287082");
        assert_eq!(one_time_code(b"12345678901234567890", 1_111_111_109 / 30), "081804");
    }

    #[test]
    fn accepts_accounts_written_by_core() {
        let (_lab, mut gate) = Lab::new("core");
        assert!(gate.requires_code().unwrap());
        assert_eq!(gate.unlock("a", "wrong", Some(&code())), Err(Refusal::Password));
        assert_eq!(gate.unlock("a", "fixture password", None), Err(Refusal::Code));
        let once = code();
        let token = gate.unlock("a", "fixture password", Some(&once)).unwrap();
        assert!(gate.granted(&token) && !gate.granted("other") && !gate.idle());
        assert_eq!(
            gate.unlock("a", "fixture password", Some(&once)),
            Err(Refusal::Code),
            "a code works once"
        );
        assert_eq!((gate.account(&token), gate.account("other")), (Some(1), None));
        gate.revoke(&token);
        assert!(!gate.granted(&token) && gate.account(&token).is_none());
    }

    /// Guesses until a pause begins, and says how long it is.
    fn exhaust(gate: &mut Gate, from: &str) -> Duration {
        for _ in 0..40 {
            if let Err(Refusal::TooMany(wait)) = gate.unlock(from, "wrong", None) {
                return wait;
            }
        }
        panic!("nobody was slowed down");
    }

    fn end_pause(gate: &mut Gate) {
        gate.everybody.1 = 0;
        gate.failures
            .values_mut()
            .for_each(|tries| tries.until = Instant::now());
    }

    #[test]
    fn slows_guessing_and_ends_grants_when_accounts_change() {
        let (lab, mut gate) = Lab::new("limit");
        let token = gate.unlock("a", "fixture password", Some(&code())).unwrap();
        lab.write(&format!("{ACCOUNTS}\n "));
        assert!(!gate.granted(&token));
        for _ in 1..FREE {
            assert_eq!(gate.unlock("a", "wrong", None), Err(Refusal::Password));
        }
        let first = exhaust(&mut gate, "a");
        assert!(matches!(
            gate.unlock("a", "fixture password", Some(&code())),
            Err(Refusal::TooMany(left)) if left <= first
        ));
        assert!(!gate.idle(), "ending now would forget it");
    }

    #[test]
    fn pauses_grow_have_no_pattern_and_end() {
        let (_lab, mut gate) = Lab::new("pauses");
        let pauses: Vec<Duration> = (0..7)
            .map(|_| {
                let wait = exhaust(&mut gate, "a");
                end_pause(&mut gate);
                wait
            })
            .collect();
        assert!(pauses[0] <= Duration::from_secs(32) && pauses[6] > pauses[0]);
        assert!(pauses.iter().all(|wait| *wait <= LONGEST_PAUSE.mul_f64(1.6)));
        assert!(pauses[4..].windows(2).any(|pair| pair[0] != pair[1]));
        assert!(gate.unlock("a", "fixture password", Some(&code())).is_ok());
    }

    #[test]
    fn a_stranger_cannot_keep_the_owner_out() {
        let (_lab, mut gate) = Lab::new("stranger");
        exhaust(&mut gate, "2001:db8:1:2::1");
        assert!(
            matches!(
                gate.unlock("2001:db8:1:2:ffff::9", "wrong", None),
                Err(Refusal::TooMany(_))
            ),
            "one network is one visitor"
        );
        assert!(gate.unlock("192.168.1.5", "fixture password", Some(&code())).is_ok());
    }

    #[test]
    fn a_passkey_opens_once_and_only_where_it_belongs() {
        let device = crate::passkey::tests::Device::make();
        let (lab, mut gate) = Lab::new("passkey");
        let mut accounts: serde_json::Value = serde_json::from_str(ACCOUNTS).unwrap();
        accounts["operators"][0]["passkeys"] = serde_json::json!([device.stored("orbis.test")]);
        lab.write(&accounts.to_string());
        assert_eq!(gate.challenge("other.test").unwrap(), None);
        let challenge = gate.challenge("orbis.test").unwrap().unwrap();
        assert!(!gate.idle());
        let answer =
            |challenge: &str| Answer::read(&device.answer(challenge, "https://orbis.test", "orbis.test", 5)).unwrap();
        assert_eq!(
            gate.unlock_with_passkey("a", &answer("made-up"), None),
            Err(Refusal::Password)
        );
        exhaust(&mut gate, "a");
        let token = gate.unlock_with_passkey("a", &answer(&challenge), None).unwrap();
        assert!(gate.granted(&token));
        assert_eq!(
            gate.unlock_with_passkey("a", &answer(&challenge), None),
            Err(Refusal::Password),
            "an answer works once"
        );

        accounts["operators"][0]["codeAfterPasskey"] = true.into();
        lab.write(&accounts.to_string());
        let challenge = gate.challenge("orbis.test").unwrap().unwrap();
        assert_eq!(
            gate.unlock_with_passkey("b", &answer(&challenge), None),
            Err(Refusal::Code)
        );
        assert!(
            gate.unlock_with_passkey("b", &answer(&challenge), Some(&code()))
                .is_ok()
        );
    }

    #[test]
    fn refuses_unprotected_or_damaged_accounts() {
        let (lab, mut gate) = Lab::new("damage");
        lab.write("{");
        assert_eq!(gate.unlock("a", "fixture password", None), Err(Refusal::Unavailable));
        lab.write(ACCOUNTS);
        fs::set_permissions(
            lab.0.join("state/auth/recovery.json"),
            fs::Permissions::from_mode(0o622),
        )
        .unwrap();
        assert_eq!(gate.unlock("a", "fixture password", None), Err(Refusal::Unavailable));
    }
}
