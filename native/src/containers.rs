//! Turning an existing container into the same container on another image.
//!
//! The owner's ports, mounts, networks, labels and variables stay. Whatever only came from the old image is left out, so
//! the new image can bring its own.

use std::collections::BTreeSet;
use std::io;

use serde_json::{Map, Value, json};

use crate::docker::Docker;
use crate::json::Json;

pub struct Definition {
    pub body: Value,
    /// Joined after the container exists, so every Docker version can do it.
    pub networks: Vec<(String, Value)>,
}

fn object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn list(value: &Value) -> Vec<String> {
    value.texts().map(str::to_owned).collect()
}

fn field<'a>(map: &'a Map<String, Value>, key: &str) -> &'a Value {
    map.get(key).unwrap_or(&Value::Null)
}

fn name(variable: &str) -> &str {
    variable.split('=').next().unwrap_or_default()
}

fn is_empty(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => text.is_empty(),
        Value::Array(items) => items.is_empty(),
        _ => false,
    }
}

/// `old_image` is null if Docker no longer has it. `set` wins over everything, and `None` removes a variable.
pub fn renew(container: &Value, old_image: &Value, image: &str, set: &[(&str, Option<String>)]) -> Definition {
    let mut body = object(&container["Config"]);
    let old = &old_image["Config"];
    let id = container["Id"].text();

    let inherited: BTreeSet<String> = list(&old["Env"]).into_iter().collect();
    let mut environment = list(field(&body, "Env"));
    environment.retain(|one| !inherited.contains(one));
    body.insert("Env".into(), json!(environment));

    let labels = object(&old["Labels"]);
    let mut own = object(field(&body, "Labels"));
    own.retain(|key, value| labels.get(key) != Some(value));
    body.insert("Labels".into(), json!(own));

    for key in ["ExposedPorts", "Volumes"] {
        let theirs = object(&old[key]);
        let mut own = object(field(&body, key));
        own.retain(|key, _| !theirs.contains_key(key));
        body.insert(key.into(), json!(own));
    }
    for key in [
        "Cmd",
        "Entrypoint",
        "WorkingDir",
        "User",
        "Healthcheck",
        "StopSignal",
        "Shell",
    ] {
        let own = field(&body, key);
        if old_image.is_null() || is_empty(own) || *own == old[key] {
            body.remove(key);
        }
    }
    // An entrypoint of one's own replaces the image's command too, so keep both or neither.
    if body.contains_key("Entrypoint") && !body.contains_key("Cmd") {
        body.insert("Cmd".into(), container["Config"]["Cmd"].clone());
    }
    for key in ["OnBuild", "MacAddress", "Image"] {
        body.remove(key);
    }
    if body
        .get("Hostname")
        .and_then(Value::as_str)
        .is_some_and(|name| id.starts_with(name))
    {
        body.remove("Hostname");
    }
    body.insert("Image".into(), json!(image));

    let mut host = object(&container["HostConfig"]);
    // Podman reports this on every container, then refuses to start one that has it.
    host.remove("MemorySwappiness");
    keep_unnamed_volumes(container, &mut host);
    let main = host
        .get("NetworkMode")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_owned();
    body.insert("HostConfig".into(), json!(host));

    let mut networks = Vec::new();
    for (network, settings) in object(&container["NetworkSettings"]["Networks"]) {
        if ["host", "none", "bridge", "default"].contains(&network.as_str()) {
            continue;
        }
        let mut endpoint = Map::new();
        for key in ["IPAMConfig", "Links", "DriverOpts", "GwPriority"] {
            if !settings[key].is_null() {
                endpoint.insert(key.into(), settings[key].clone());
            }
        }
        let aliases = list(&settings["Aliases"])
            .into_iter()
            .filter(|alias| !id.starts_with(alias.as_str()));
        endpoint.insert("Aliases".into(), json!(aliases.collect::<Vec<_>>()));
        if network == main {
            body.insert(
                "NetworkingConfig".into(),
                json!({ "EndpointsConfig": { network: endpoint } }),
            );
        } else {
            networks.push((network, json!(endpoint)));
        }
    }
    let mut new = Definition {
        body: Value::Object(body),
        networks,
    };
    new.set(set);
    new
}

fn keep_unnamed_volumes(container: &Value, host: &mut Map<String, Value>) {
    let mut binds = list(host.get("Binds").unwrap_or(&Value::Null));
    let mut known: BTreeSet<String> = binds
        .iter()
        .filter_map(|bind| bind.split(':').nth(1).map(str::to_owned))
        .collect();
    let mounts = host.get("Mounts").and_then(Value::as_array).into_iter().flatten();
    known.extend(mounts.filter_map(|mount| mount["Target"].as_str().map(str::to_owned)));
    for mount in container["Mounts"].each() {
        if let (Some("volume"), Some(volume), Some(target)) = (
            mount["Type"].as_str(),
            mount["Name"].as_str(),
            mount["Destination"].as_str(),
        ) && !known.contains(target)
        {
            let mode = if mount["RW"] == false { "ro" } else { "rw" };
            binds.push(format!("{volume}:{target}:{mode}"));
        }
    }
    host.insert("Binds".into(), json!(binds));
}

impl Definition {
    pub fn set(&mut self, values: &[(&str, Option<String>)]) {
        let mut environment = list(&self.body["Env"]);
        environment.retain(|one| !values.iter().any(|(key, _)| *key == name(one)));
        let new = values
            .iter()
            .filter_map(|(key, value)| Some(format!("{key}={}", value.as_ref()?)));
        environment.extend(new);
        self.body["Env"] = json!(environment);
    }

    /// Takes over every variable of another definition.
    pub fn adopt(&mut self, other: &Definition) {
        let values = list(&other.body["Env"]);
        let pairs = values.iter().filter_map(|one| one.split_once('='));
        self.set(
            &pairs
                .map(|(key, value)| (key, Some(value.to_owned())))
                .collect::<Vec<_>>(),
        );
    }

    pub fn writable_bind(&mut self, target: &str) {
        let host = &mut self.body["HostConfig"];
        for bind in host["Binds"].as_array_mut().into_iter().flatten() {
            if let Some((source, rest)) = bind.text().split_once(':')
                && source.starts_with('/')
                && let Some((inside, options)) = rest.split_once(':')
                && inside == target
            {
                let modes: Vec<_> = options
                    .split(',')
                    .map(|one| if one == "ro" { "rw" } else { one })
                    .collect();
                *bind = json!(format!("{source}:{target}:{}", modes.join(",")));
            }
        }
        for mount in host["Mounts"].as_array_mut().into_iter().flatten() {
            if mount["Type"] == "bind" && mount["Target"] == target && mount["ReadOnly"] == true {
                mount["ReadOnly"] = json!(false);
            }
        }
    }

    pub fn mount(&mut self, source: &str, target: &str, read_only: bool) {
        let host = &mut self.body["HostConfig"];
        let taken = list(&host["Binds"])
            .iter()
            .any(|bind| bind.split(':').nth(1) == Some(target))
            || host["Mounts"].each().any(|mount| mount["Target"] == target);
        if taken {
            return;
        }
        // Docker creates a missing directory for this kind of mount, so it can never keep Orbis from starting.
        let mut binds = list(&host["Binds"]);
        binds.push(format!("{source}:{target}:{}", if read_only { "ro" } else { "rw" }));
        host["Binds"] = json!(binds);
    }

    pub fn create(&self, docker: &Docker, name: &str) -> io::Result<String> {
        let mut body = self.body.clone();
        pace_checks(&mut body, docker.checks_slow_down());
        limit_logs(&mut body, || docker.log_driver());
        let id = docker.create(name, &body)?;
        for (network, endpoint) in &self.networks {
            docker.connect(network, &id, endpoint)?;
        }
        Ok(id)
    }
}

const SECOND: u64 = 1_000_000_000;
const CALM: u64 = 30 * SECOND;

/// Whether an existing container is checked so often that it is worth making it again.
pub fn is_restless(container: &Value) -> bool {
    container["Config"]["Healthcheck"]["Interval"]
        .as_u64()
        .is_some_and(|interval| interval < CALM)
}

/// Docker keeps every line of such a container until the disk is full.
pub fn logs_forever(container: &Value) -> bool {
    let logs = &container["HostConfig"]["LogConfig"];
    logs["Type"] == "json-file" && logs["Config"]["max-size"].is_null()
}

/// How much finished work the proxy piles up before it clears it away, in percent of what it needs. It would wait for
/// as much again.
pub const PROXY_PILE: (&str, &str) = ("GOGC", "25");

pub fn has_setting(container: &Value, key: &str) -> bool {
    container["Config"]["Env"].texts().any(|one| name(one) == key)
}

fn limit_logs(body: &mut Value, usual: impl FnOnce() -> Option<String>) {
    if body["HostConfig"]["LogConfig"]["Type"]
        .as_str()
        .is_none_or(str::is_empty)
    {
        let Some(driver) = usual() else { return };
        body["HostConfig"]["LogConfig"] = json!({ "Type": driver });
    }
    if logs_forever(body) {
        let mut limits = object(&body["HostConfig"]["LogConfig"]["Config"]);
        limits.insert("max-size".into(), json!("10m"));
        limits.entry("max-file").or_insert(json!("3"));
        body["HostConfig"]["LogConfig"]["Config"] = json!(limits);
    }
}

/// The proxy only sends people to a healthy container, so a slow first check is time Orbis is away. Later on every
/// check is a new process, and one every few seconds is most of what an idle Orbis would use.
fn pace_checks(body: &mut Value, slow_down: bool) {
    let Some(check) = body.get_mut("Healthcheck").and_then(Value::as_object_mut) else {
        return;
    };
    if !slow_down {
        check.insert("Interval".into(), json!(3 * SECOND));
        check.insert("Retries".into(), json!(60));
        return;
    }
    let start = check.get("StartPeriod").and_then(Value::as_u64).unwrap_or(0);
    check.insert("StartPeriod".into(), json!(start.max(60 * SECOND)));
    check.insert("StartInterval".into(), json!(SECOND / 4));
    check.insert("Interval".into(), json!(CALM));
    check.insert("Retries".into(), json!(6));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_are_quick_at_first_and_rare_later() {
        let old = json!({ "Healthcheck": { "Test": ["CMD", "true"], "Interval": 5 * SECOND, "Retries": 20 } });
        let mut new = old.clone();
        pace_checks(&mut new, true);
        assert_eq!(new["Healthcheck"]["StartInterval"], SECOND / 4);
        assert!(is_restless(&json!({ "Config": old })) && !is_restless(&json!({ "Config": new })));
        assert!(!is_restless(&json!({ "Config": {} })));

        let mut old_docker = old.clone();
        pace_checks(&mut old_docker, false);
        assert_eq!(old_docker["Healthcheck"]["Interval"], 3 * SECOND);
        assert!(old_docker["Healthcheck"]["StartInterval"].is_null());
    }

    #[test]
    fn logs_never_fill_the_disk_and_the_owner_can_choose_how() {
        let limited = |logs: Value, usual: Option<&str>| {
            let mut body = json!({ "HostConfig": { "LogConfig": logs } });
            limit_logs(&mut body, || usual.map(str::to_owned));
            assert!(!logs_forever(&body));
            body["HostConfig"]["LogConfig"].take()
        };
        let ours = json!({ "Type": "json-file", "Config": { "max-size": "10m", "max-file": "3" } });
        assert_eq!(limited(json!({ "Type": "json-file", "Config": {} }), None), ours);
        assert_eq!(limited(Value::Null, Some("json-file")), ours);
        assert_eq!(limited(Value::Null, Some("journald")), json!({ "Type": "journald" }));
        assert_eq!(limited(Value::Null, None), Value::Null);
        for chosen in [
            json!({ "Type": "local", "Config": {} }),
            json!({ "Type": "json-file", "Config": { "max-size": "1g" } }),
        ] {
            assert_eq!(limited(chosen.clone(), Some("json-file")), chosen);
        }
    }

    #[test]
    fn copes_with_fields_that_are_not_there() {
        let new = renew(&json!({ "Id": "a" }), &Value::Null, "new", &[]);
        assert_eq!(new.body["Image"], "new");
    }

    #[test]
    fn only_the_dashboard_proxy_bind_becomes_writable() {
        let mut new = renew(
            &json!({"HostConfig": {
                "Binds": ["/old:/data/traefik:Z,ro,rprivate", "/keys:/data/traefik/keys:ro", "volume:/data/traefik:ro"],
                "Mounts": [{"Type":"bind", "Source":"/old", "Target":"/data/traefik", "ReadOnly":true, "BindOptions":{"Propagation":"rslave"}},
                           {"Type":"bind", "Target":"/etc/traefik", "ReadOnly":true}],
            }}),
            &Value::Null,
            "new",
            &[],
        );
        let mut expected = new.body.clone();
        expected["HostConfig"]["Binds"][0] = json!("/old:/data/traefik:Z,rw,rprivate");
        expected["HostConfig"]["Mounts"][0]["ReadOnly"] = json!(false);
        new.writable_bind("/data/traefik");
        assert_eq!(new.body, expected);
    }

    #[test]
    fn keeps_what_the_owner_set_and_drops_what_the_image_set() {
        let image = json!({"Config": {
            "Env": ["PATH=/bin", "NODE_ENV=production", "OLD_DEFAULT=1"], "Cmd": ["node", "old.mjs"],
            "Entrypoint": null, "WorkingDir": "/app", "User": "", "ExposedPorts": {"3000/tcp": {}},
            "Volumes": {"/data": {}}, "Labels": {"version": "1"},
        }});
        let container = json!({
            "Id": "0123456789abcdef", "Name": "/runtipi",
            "Config": {
                "Hostname": "0123456789ab", "Image": "old:1", "Cmd": ["node", "old.mjs"], "Entrypoint": [],
                "WorkingDir": "/app", "User": "1000",
                "Env": ["PATH=/bin", "NODE_ENV=production", "OLD_DEFAULT=2", "MINE=yes", "ORBIS_VERSION=1", "GONE=1"],
                "ExposedPorts": {"3000/tcp": {}, "9000/tcp": {}}, "Volumes": {"/data": {}},
                "Labels": {"version": "1", "mine": "yes"},
            },
            "HostConfig": {
                "MemorySwappiness": 0,
                "NetworkMode": "main", "Binds": ["/srv/a:/a:ro"], "PortBindings": {"80/tcp": [{"HostPort": "8080"}]},
                "Mounts": [{"Type": "bind", "Source": "/srv/b", "Target": "/b"}],
            },
            "Mounts": [
                {"Type": "bind", "Source": "/srv/a", "Destination": "/a", "RW": false},
                {"Type": "volume", "Name": "abc", "Destination": "/data", "RW": true},
            ],
            "NetworkSettings": {"Networks": {
                "main": {"Aliases": ["runtipi", "0123456789ab"], "IPAddress": "172.18.0.2", "IPAMConfig": null},
                "other": {"Aliases": null, "IPAMConfig": {"IPv4Address": "10.0.0.9"}},
            }},
        });
        let mut new = renew(
            &container,
            &image,
            "new:2",
            &[("ORBIS_VERSION", Some("2".into())), ("GONE", None)],
        );
        let body = &new.body;
        assert_eq!(body["Image"], "new:2");
        assert_eq!(body["Env"], json!(["OLD_DEFAULT=2", "MINE=yes", "ORBIS_VERSION=2"]));
        assert_eq!(body["Labels"], json!({"mine": "yes"}));
        assert_eq!(body["ExposedPorts"], json!({"9000/tcp": {}}));
        assert_eq!(body["User"], "1000");
        for key in ["Cmd", "Entrypoint", "WorkingDir", "Hostname"] {
            assert!(body.get(key).is_none(), "{key}");
        }
        assert_eq!(body["HostConfig"]["Binds"], json!(["/srv/a:/a:ro", "abc:/data:rw"]));
        assert!(body["HostConfig"].get("MemorySwappiness").is_none());
        assert_eq!(body["HostConfig"]["PortBindings"]["80/tcp"][0]["HostPort"], "8080");
        assert_eq!(
            body["NetworkingConfig"]["EndpointsConfig"],
            json!({"main": {"Aliases": ["runtipi"]}})
        );
        assert_eq!(new.networks[0].0, "other");
        assert_eq!(new.networks[0].1["IPAMConfig"]["IPv4Address"], "10.0.0.9");
        new.mount("/elsewhere", "/b", true);
        new.mount("/run/orbis", "/run/orbis", true);
        assert_eq!(new.body["HostConfig"]["Binds"][2], "/run/orbis:/run/orbis:ro");
        assert_eq!(new.body["HostConfig"]["Mounts"].as_array().unwrap().len(), 1);
    }
}
