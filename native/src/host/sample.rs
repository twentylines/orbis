use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

/// The largest whole number every browser reads exactly.
pub const SAFE: u64 = (1 << 53) - 1;

pub fn read(path: &Path, limit: u64) -> io::Result<String> {
    let mut bytes = Vec::new();
    File::open(path)?.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(io::ErrorKind::FileTooLarge.into());
    }
    Ok(String::from_utf8(bytes).unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned()))
}

pub fn small(path: &Path) -> Option<String> {
    read(path, 128).ok().map(|text| text.trim().to_owned())
}

pub fn digits(text: &str) -> Option<u64> {
    (!text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

pub fn safe(value: u64) -> Option<u64> {
    (value <= SAFE).then_some(value)
}

pub fn printable(character: char) -> bool {
    !(character.is_control()
        || (character.is_whitespace() && character != ' ')
        || matches!(character, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}'
            | '\u{e000}'..='\u{f8ff}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}'))
}

/// One readable line, however odd the device's own name for itself is.
pub fn line(text: &str, limit: usize) -> String {
    let plain: String = text
        .chars()
        .map(|character| if printable(character) { character } else { ' ' })
        .collect();
    let words: Vec<&str> = plain.split_whitespace().collect();
    words.join(" ").chars().take(limit).collect()
}

/// UTC as `2026-01-31T23:59:59.000001Z`. Always the same length, so times also compare as text.
pub fn iso(time: SystemTime) -> String {
    let since = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let (days, seconds) = ((since.as_secs() / 86_400) as i64, since.as_secs() % 86_400);
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day = shifted.rem_euclid(146_097);
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let rest = day - (365 * year + year / 4 - year / 100);
    let month = (5 * rest + 2) / 153;
    let date = rest - (153 * month + 2) / 5 + 1;
    let month = if month < 10 { month + 3 } else { month - 9 };
    let year = year + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{date:02}T{:02}:{:02}:{:02}.{:06}Z",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60,
        since.subsec_micros()
    )
}

#[derive(Default)]
struct State {
    running: bool,
    attempted: Option<Instant>,
    taken: Option<(Arc<Value>, Instant)>,
    failed: bool,
}

/// The newest reading. Only someone looking at it causes a new one, and slow hardware never blocks an answer.
#[derive(Default)]
pub struct Sample {
    state: Mutex<State>,
    done: Condvar,
}

pub enum Latest {
    Collecting,
    Unavailable,
    Taken {
        value: Arc<Value>,
        age: Duration,
        failed: bool,
    },
}

impl Latest {
    /// As the dashboard gets it. A reading this many seconds old no longer counts as current.
    pub fn show(self, name: &str, old: u64) -> Value {
        let missing = |reason: String| json!({ "available": false, "reason": reason });
        match self {
            Self::Collecting => missing(format!("Collecting {} readings.", name.to_lowercase())),
            Self::Unavailable => missing(format!("{name} readings are unavailable.")),
            Self::Taken { value, age, failed } => with(&value, json!({ "stale": failed || age.as_secs() >= old })),
        }
    }
}

impl Sample {
    fn state(&self) -> MutexGuard<'_, State> {
        crate::files::locked(&self.state)
    }

    pub fn renew(self: &Arc<Self>, every: Duration, collect: impl FnOnce() -> io::Result<Value> + Send + 'static) {
        let mut state = self.state();
        if state.running || state.attempted.is_some_and(|at| at.elapsed() < every) {
            return;
        }
        state.running = true;
        state.attempted = Some(Instant::now());
        drop(state);
        let sample = Arc::clone(self);
        let work = move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(collect));
            let mut state = sample.state();
            state.failed = !matches!(result, Ok(Ok(_)));
            if let Ok(Ok(value)) = result {
                state.taken = Some((Arc::new(value), Instant::now()));
            }
            state.running = false;
            drop(state);
            sample.done.notify_all();
        };
        if std::thread::Builder::new().stack_size(256 << 10).spawn(work).is_err() {
            self.state().running = false;
        }
    }

    pub fn latest(&self, wait: Duration) -> Latest {
        let state = self.state();
        let (state, _) = self
            .done
            .wait_timeout_while(state, wait, |state| state.running)
            .unwrap_or_else(|error| error.into_inner());
        match &state.taken {
            Some((value, at)) => Latest::Taken {
                value: Arc::clone(value),
                age: at.elapsed(),
                failed: state.failed,
            },
            None if state.running => Latest::Collecting,
            None => Latest::Unavailable,
        }
    }

    /// The next look takes a new reading even if the last one is recent.
    pub fn expire(&self) {
        self.state().attempted = None;
    }
}

/// Adds fields to a reading that others may still hold.
pub fn with(value: &Value, extra: Value) -> Value {
    let mut value = value.clone();
    if let (Value::Object(all), Value::Object(extra)) = (&mut value, extra) {
        all.extend(extra);
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_dates() {
        let at = |seconds, micros| iso(UNIX_EPOCH + Duration::from_secs(seconds) + Duration::from_micros(micros));
        assert_eq!(at(0, 0), "1970-01-01T00:00:00.000000Z");
        assert_eq!(at(951_782_399, 5), "2000-02-28T23:59:59.000005Z");
        assert_eq!(at(951_782_400, 0), "2000-02-29T00:00:00.000000Z");
        assert_eq!(at(1_767_225_599, 999_999), "2025-12-31T23:59:59.999999Z");
        assert_eq!(at(4_107_542_400, 0), "2100-03-01T00:00:00.000000Z");
    }

    #[test]
    fn a_failed_reading_keeps_the_last_good_one() {
        let sample = Arc::new(Sample::default());
        let wait = Duration::from_secs(5);
        sample.renew(Duration::ZERO, || panic!("hardware"));
        assert!(matches!(sample.latest(wait), Latest::Unavailable));
        sample.renew(Duration::ZERO, || Ok(1.into()));
        assert!(matches!(sample.latest(wait), Latest::Taken { failed: false, .. }));
        sample.renew(Duration::ZERO, || Err(io::ErrorKind::Other.into()));
        assert!(matches!(sample.latest(wait), Latest::Taken { failed: true, value, .. } if *value == 1));
        sample.renew(wait, || Ok(2.into()));
        assert!(matches!(sample.latest(wait), Latest::Taken { value, .. } if *value == 1));
    }
}
