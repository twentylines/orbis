//! Automatic updates of Orbis and the system, switched off while the dashboard cannot do it itself.
//!
//! The dashboard keeps the settings twice: what somebody chose, and a policy that names the revision of each. Two that do
//! not fit together make it pause and ask, so nothing here can start an update, however far it came.

use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::files;

const FOLDER: &str = "state/automatic-updates";
const LIMIT: u64 = 256 * 1024;

/// A part of a file that somebody may have damaged.
fn part<'a>(value: &'a mut Value, key: &str) -> &'a mut Value {
    if !value[key].is_object() {
        value[key] = json!({});
    }
    &mut value[key]
}

fn change(root: &Path, time: Option<&str>, edit: impl FnOnce(&mut Value, &mut Value)) -> io::Result<()> {
    let folder = root.join(FOLDER);
    let load = |name: &str| files::load::<Value>(&folder.join(name), LIMIT).filter(Value::is_object);
    // Without its settings the dashboard updates nothing by itself.
    let Some(mut orbis) = load("settings.json") else {
        return Ok(());
    };
    let mut system = load("system.json").unwrap_or(json!({
        "version": 1, "revision": 0, "enabled": false, "phase": null, "settingsRevision": null,
        "policyRevision": null, "attempt": null, "pauseReason": null,
    }));
    part(&mut orbis, "settings");
    edit(&mut orbis, &mut system);
    part(&mut orbis["settings"], "orbis")["enabled"] = json!(false);
    system["enabled"] = json!(false);
    for one in [&mut orbis, &mut system] {
        one["revision"] = json!(one["revision"].as_u64().unwrap_or(0) + 1);
    }
    let policy = load("schedule-policy.json");
    files::save(&folder.join("settings.json"), &orbis)?;
    files::save(&folder.join("system.json"), &system)?;
    if let Some(mut policy) = policy {
        for (name, state) in [("orbis", &orbis), ("system", &system)] {
            let policy = part(&mut policy, name);
            policy["enabled"] = json!(false);
            policy["revision"] = state["revision"].clone();
        }
        if let Some(time) = time {
            policy["orbis"]["time"] = json!(time);
        }
        files::save(&folder.join("schedule-policy.json"), &policy)?;
    }
    Ok(())
}

/// Everything that is changed here.
pub fn files(root: &Path) -> [PathBuf; 3] {
    ["settings.json", "system.json", "schedule-policy.json"].map(|name| root.join(FOLDER).join(name))
}

/// Otherwise the release somebody left on purpose would come back by itself at night.
pub fn pause(root: &Path) -> io::Result<()> {
    let policy: Value = files::load(&root.join(FOLDER).join("schedule-policy.json"), LIMIT).unwrap_or_default();
    let on = |part: &str| policy[part]["enabled"] == true;
    if !on("orbis") && !on("system") {
        return Ok(());
    }
    change(root, None, |orbis, system| {
        let told = |what: &str| {
            json!(format!(
                "Automatic {what} updates were paused for a downgrade. Enable them again when you are ready."
            ))
        };
        if on("orbis") {
            orbis["pauseReason"] = told("Orbis");
        }
        if on("system") {
            system["pauseReason"] = told("system");
        }
    })
}

/// As they were before anybody chose something. The rules of single apps stay.
pub fn forget(root: &Path) -> io::Result<()> {
    change(root, Some("03:00"), |orbis, system| {
        orbis["settings"]["orbis"] = json!({ "enabled": false, "mode": "idle" });
        for key in ["attempt", "phase", "settingsRevision", "policyRevision"] {
            system[key] = Value::Null;
        }
        orbis["orbis"] = Value::Null;
        orbis["pauseReason"] = Value::Null;
        system["pauseReason"] = Value::Null;
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Folder;
    use crate::json::Json;

    #[test]
    fn what_was_on_is_off_afterwards_and_fits_together() {
        let root = Folder::new("schedules");
        pause(&root).unwrap();
        forget(&root).unwrap();
        assert!(!root.join(FOLDER).exists(), "there was nothing to switch off");
        let folder = root.join(FOLDER);
        files::directory(&folder, 0o700).unwrap();
        let save = |name: &str, value: Value| files::save(&folder.join(name), &value).unwrap();
        let read = |name: &str| files::load::<Value>(&folder.join(name), LIMIT).unwrap();
        let settings = json!({ "version": 1, "revision": 4, "rules": { "a:b": { "mode": "global" } }, "apps": {},
            "settings": { "orbis": { "enabled": false, "mode": "scheduled" }, "schedule": { "time": "04:00", "timezone": "UTC" } },
            "orbis": { "state": "complete" }, "pauseReason": null });
        let system = json!({ "version": 1, "revision": 2, "enabled": false, "phase": null, "settingsRevision": 4,
            "policyRevision": 2, "attempt": { "state": "accepted" }, "pauseReason": null });
        let policy = |on: bool| {
            json!({ "version": 1, "orbis": { "revision": 4, "enabled": on, "time": "05:00" },
                "system": { "revision": 2, "enabled": false, "time": null } })
        };
        save("settings.json", settings.clone());
        save("system.json", system);
        save("schedule-policy.json", policy(false));
        pause(&root).unwrap();
        assert_eq!(read("settings.json"), settings, "nothing was on");
        save("schedule-policy.json", policy(true));
        pause(&root).unwrap();
        let (orbis, system, kept) = (read("settings.json"), read("system.json"), read("schedule-policy.json"));
        assert!(orbis["pauseReason"].text().contains("downgrade") && system["pauseReason"].is_null());
        assert_eq!(orbis["settings"]["orbis"]["mode"], "scheduled");
        assert_eq!(
            kept["orbis"],
            json!({ "revision": 5, "enabled": false, "time": "05:00" })
        );
        assert_eq!(kept["system"]["revision"], system["revision"]);
        forget(&root).unwrap();
        let (orbis, system, kept) = (read("settings.json"), read("system.json"), read("schedule-policy.json"));
        assert_eq!(orbis["settings"]["orbis"], json!({ "enabled": false, "mode": "idle" }));
        assert!(orbis["pauseReason"].is_null() && orbis["orbis"].is_null() && system["attempt"].is_null());
        assert_eq!(orbis["rules"], settings["rules"], "apps keep theirs");
        assert_eq!(
            kept["orbis"],
            json!({ "revision": 6, "enabled": false, "time": "03:00" })
        );
        assert_eq!(kept["system"]["revision"], system["revision"]);

        for damaged in [
            json!({ "settings": [] }),
            json!({ "settings": { "orbis": "on" }, "revision": "x" }),
            json!({ "settings": null, "orbis": 5, "system": [] }),
            json!({}),
        ] {
            for name in ["settings.json", "system.json", "schedule-policy.json"] {
                save(name, damaged.clone());
            }
            forget(&root).unwrap();
            pause(&root).unwrap();
            assert_eq!(read("settings.json")["settings"]["orbis"]["enabled"], false);
            assert_eq!(read("schedule-policy.json")["orbis"]["enabled"], false);
        }
    }
}
