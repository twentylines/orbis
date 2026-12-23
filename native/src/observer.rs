//! Update progress published by Host and by the independent updater. Read on request, never polled.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::http;

const FRESH: Duration = Duration::from_millis(800);
const LIMIT: usize = 16 * 1024;

type Cached<T> = Mutex<Option<(Instant, T)>>;

#[derive(Default)]
pub struct Observer {
    pub host: Option<PathBuf>,
    pub upgrade: Option<PathBuf>,
    progress: Cached<Value>,
    component: Cached<Value>,
}

fn get(socket: &std::path::Path, path: &str) -> Option<Value> {
    let headers = [("X-Orbis-Progress", "components")];
    let reply = http::call(socket, "GET", path, &headers, None, LIMIT, Duration::from_secs(2)).ok()?;
    (reply.status == 200).then(|| reply.json().ok())?
}

/// `Some(Null)` means the source answered and no update is known.
fn job(socket: Option<&PathBuf>) -> Option<Value> {
    let socket = socket?;
    let value = get(socket, "/v2/core-operation/progress").or_else(|| get(socket, "/v1/core-operation/progress"))?;
    let object = value.as_object()?;
    if object.len() != 2 || object.get("version") != Some(&json!(1)) {
        return None;
    }
    let job = object.get("job")?;
    let valid = |key: &str| {
        job[key]
            .as_str()
            .is_some_and(|text| !text.is_empty() && text.len() <= 100)
    };
    (job.is_null() || ["id", "state", "targetTag"].into_iter().all(valid)).then(|| job.clone())
}

fn active(job: &Value) -> bool {
    matches!(
        job["state"].as_str(),
        Some("queued" | "running" | "recovering" | "interrupted")
    )
}

/// The updater outlives Host, so it wins unless the two describe different updates.
fn choose(host: Option<Value>, upgrade: Option<Value>) -> Option<Value> {
    let Some(upgrade) = upgrade.filter(|job| !job.is_null()) else {
        return host;
    };
    let Some(host) = host.filter(|job| !job.is_null()) else {
        return Some(upgrade);
    };
    if upgrade["id"] == host["id"] {
        return (upgrade["targetTag"] == host["targetTag"]).then_some(upgrade);
    }
    match (active(&host), active(&upgrade)) {
        (true, true) => None,
        (true, false) => Some(host),
        _ => Some(upgrade),
    }
}

fn cached<T: Clone>(cache: &Cached<T>, read: impl FnOnce() -> T) -> (T, u64) {
    let mut held = crate::files::locked(cache);
    if let Some((at, value)) = held.as_ref().filter(|(at, _)| at.elapsed() < FRESH) {
        return (value.clone(), at.elapsed().as_millis() as u64);
    }
    let value = read();
    *held = Some((Instant::now(), value.clone()));
    (value, 0)
}

impl Observer {
    pub fn new(host: Option<PathBuf>, upgrade: Option<PathBuf>) -> Self {
        Self {
            host,
            upgrade,
            ..Self::default()
        }
    }

    pub fn progress(&self) -> Value {
        let (value, age) = cached(&self.progress, || {
            choose(job(self.host.as_ref()), job(self.upgrade.as_ref()))
                .map_or(Value::Null, |job| json!({ "version": 1, "job": job }))
        });
        let available = !value.is_null();
        json!({
            "schema": "orbis-sentinel.progress.v1", "available": available, "progress": value,
            "ageMs": available.then_some(age), "sourceState": if available { "ready" } else { "unavailable" },
        })
    }

    pub fn orbis(&self) -> Value {
        cached(&self.component, || {
            self.host
                .as_ref()
                .and_then(|socket| get(socket, "/v3/orbis/status"))
                .filter(|value| {
                    value
                        .as_object()
                        .is_some_and(|fields| fields.len() == 3 && fields["availableVersion"].is_null())
                        && matches!(
                            value["state"].as_str(),
                            Some("unknown" | "healthy" | "unavailable" | "updating" | "recovering")
                        )
                })
                .unwrap_or_else(|| json!({ "installedVersion": null, "availableVersion": null, "state": "unknown" }))
        })
        .0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(id: &str, state: &str, tag: &str) -> Option<Value> {
        Some(json!({ "id": id, "state": state, "targetTag": tag, "phase": null }))
    }

    #[test]
    fn follows_the_right_update() {
        let (running, done) = (update("a", "running", "v1.0.0"), update("b", "complete", "v0.9.0"));
        assert_eq!(choose(None, None), None);
        assert_eq!(choose(Some(Value::Null), None), Some(Value::Null));
        assert_eq!(choose(None, running.clone()), running);
        assert_eq!(choose(done.clone(), running.clone()), running);
        assert_eq!(choose(running.clone(), done), running);
        assert_eq!(
            choose(running.clone(), update("a", "failed", "v1.0.0")),
            update("a", "failed", "v1.0.0")
        );
        assert_eq!(choose(running.clone(), update("a", "running", "v2.0.0")), None);
        assert_eq!(choose(running, update("c", "running", "v2.0.0")), None);
    }

    #[test]
    fn missing_sources_are_reported_not_invented() {
        let observer = Observer::new(Some("/nonexistent/orbis.sock".into()), None);
        assert_eq!(observer.progress()["available"], false);
        assert_eq!(observer.orbis()["state"], "unknown");
    }
}
