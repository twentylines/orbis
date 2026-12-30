//! The code on the screen of a server that Orbis Setup made. Whoever types it stands in front of the server, so only they
//! can create the first account.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::files;

const CODE: &str = "/run/orbis-start/code";
const TRIES: u32 = 5;
const LONGEST: u64 = 3600;

#[derive(Default)]
struct Guesses {
    wrong: u32,
    rounds: u32,
    until: Option<Instant>,
}

pub struct Claim {
    file: PathBuf,
    offered: fn() -> bool,
    guesses: Mutex<Guesses>,
}

impl Default for Claim {
    fn default() -> Self {
        Self {
            file: CODE.into(),
            offered: super::ssh::made_by_setup,
            guesses: Mutex::default(),
        }
    }
}

fn other(than: &str) -> io::Result<String> {
    loop {
        let number = u32::from_le_bytes(crate::auth::random()?);
        // Leaves out the few numbers that would make some codes likelier than others.
        if number < u32::MAX - u32::MAX % 10_000 {
            let code = format!("{:04}", number % 10_000);
            if code != than {
                return Ok(code);
            }
        }
    }
}

impl Claim {
    fn code(&self) -> io::Result<String> {
        match files::read_trusted(&self.file, 16) {
            Ok(text) if text.len() == 4 && text.iter().all(u8::is_ascii_digit) => {
                Ok(String::from_utf8_lossy(&text).into_owned())
            }
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => self.renew(""),
        }
    }

    fn renew(&self, old: &str) -> io::Result<String> {
        let code = other(old)?;
        files::directory(self.file.parent().unwrap_or(Path::new("/")), 0o755)?;
        files::replace(&self.file, code.as_bytes(), 0o600)?;
        Ok(code)
    }

    pub fn read(&self) -> io::Result<Value> {
        let needed = (self.offered)();
        if needed {
            let _held = files::locked(&self.guesses);
            self.code()?;
        }
        Ok(json!({ "needed": needed }))
    }

    /// Too many wrong ones bring a new code and a pause that doubles each time.
    pub fn check(&self, said: &str) -> io::Result<Value> {
        if !(self.offered)() {
            return Ok(json!({ "accepted": true }));
        }
        let mut guesses = files::locked(&self.guesses);
        let waits = |guesses: &Guesses| {
            let left = guesses.until?.checked_duration_since(Instant::now())?;
            Some(left.as_secs() + 1)
        };
        if let Some(wait) = waits(&guesses) {
            return Ok(json!({ "accepted": false, "wait": wait }));
        }
        let code = self.code()?;
        if code == said {
            *guesses = Guesses::default();
            return Ok(json!({ "accepted": true }));
        }
        guesses.wrong += 1;
        if guesses.wrong < TRIES {
            return Ok(json!({ "accepted": false, "wait": 0 }));
        }
        self.renew(&code)?;
        let pause = (60u64 << guesses.rounds.min(6)).min(LONGEST);
        *guesses = Guesses {
            wrong: 0,
            rounds: guesses.rounds + 1,
            until: Some(Instant::now() + Duration::from_secs(pause)),
        };
        Ok(json!({ "accepted": false, "wait": pause }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claim(name: &str, offered: fn() -> bool) -> Claim {
        let folder = std::env::temp_dir().join(format!("orbis-claim-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        Claim {
            file: folder.join("code"),
            offered,
            guesses: Mutex::default(),
        }
    }

    fn wrong(code: &str) -> String {
        other(code).unwrap()
    }

    #[test]
    fn only_the_code_on_the_screen_opens_the_setup() {
        let claim = claim("open", || true);
        assert_eq!(claim.read().unwrap(), json!({ "needed": true }));
        let code = claim.code().unwrap();
        for said in ["", "48", &format!("{code}0"), &wrong(&code)] {
            assert_eq!(
                claim.check(said).unwrap(),
                json!({ "accepted": false, "wait": 0 }),
                "{said}"
            );
        }
        assert_eq!(claim.check(&code).unwrap(), json!({ "accepted": true }));
        assert_eq!(claim.code().unwrap(), code);
        std::fs::remove_dir_all(claim.file.parent().unwrap()).unwrap();
    }

    #[test]
    fn guessing_brings_a_new_code_and_longer_and_longer_pauses() {
        let claim = claim("guess", || true);
        for (round, pause) in [60, 120, 240, 480, 960, 1920, 3600, 3600].into_iter().enumerate() {
            let code = claim.code().unwrap();
            let last = (0..TRIES).map(|_| claim.check(&wrong(&code)).unwrap()).last().unwrap();
            assert_eq!(last, json!({ "accepted": false, "wait": pause }), "round {round}");
            let new = claim.code().unwrap();
            assert_ne!(new, code);
            assert_eq!(claim.check(&new).unwrap()["accepted"], false, "not during the pause");
            files::locked(&claim.guesses).until = None;
        }
        std::fs::remove_dir_all(claim.file.parent().unwrap()).unwrap();
    }

    #[test]
    fn an_ssh_service_alone_asks_nobody_for_a_code() {
        assert!(!Path::new("/var/lib/orbis-start/settings").exists());
        assert_eq!(Claim::default().read().unwrap(), json!({ "needed": false }));
    }

    #[test]
    fn other_servers_are_never_asked_for_a_code() {
        let claim = claim("other", || false);
        assert_eq!(claim.read().unwrap(), json!({ "needed": false }));
        assert_eq!(claim.check("").unwrap(), json!({ "accepted": true }));
        assert!(!claim.file.exists());
        std::fs::remove_dir_all(claim.file.parent().unwrap()).unwrap();
    }
}
