//! What a server that Orbis Setup made shows on its own display.

use std::io;
use std::path::Path;

use orbis_screen::server::Server;
use orbis_screen::tty;
use serde_json::Value;

use crate::config::Config;
use crate::docker::Docker;
use crate::files;
use crate::host::ssh;
use crate::json::Json;

/// The owner is the first account that arranged a desktop.
fn preferences(root: &Path) -> Option<Value> {
    let mut all: Vec<(u64, std::path::PathBuf)> = std::fs::read_dir(root.join("state/desktop"))
        .ok()?
        .flatten()
        .filter_map(|item| {
            Some((
                item.file_name().to_str()?.strip_suffix(".json")?.parse().ok()?,
                item.path(),
            ))
        })
        .collect();
    all.sort_unstable();
    all.iter().find_map(|(_, path)| files::load(path, 1 << 20))
}

fn learn(config: &Config, docker: &Docker) -> Server {
    let mut server = Server {
        switch: ssh::offered(),
        ..tty::machine()
    };
    let Some(saved) = config.root.as_deref().and_then(preferences) else {
        return server;
    };
    server.look = saved["preset"].as_str().map(str::to_owned);
    let name = saved["serverName"].text().trim();
    server.name = Some(if name.is_empty() || name == "Server" {
        "Orbis".to_owned()
    } else {
        name.chars().filter(|letter| !letter.is_control()).take(60).collect()
    });
    server.apps = docker.list().ok().map(|containers| {
        let mut apps: Vec<&str> = containers
            .iter()
            .filter(|container| container.state == "running" && container.label("runtipi.managed") == Some("true"))
            .filter_map(|container| container.label("runtipi.appurn"))
            .collect();
        apps.sort_unstable();
        apps.dedup();
        apps.len()
    });
    server
}

pub fn work(arguments: &[String]) -> io::Result<()> {
    let has = |word: &str| arguments.iter().any(|value| value == word);
    if has("--check") {
        println!("{}", tty::SIGN);
        return Ok(());
    }
    let config = Config::load();
    let docker = Docker::context(&config.context);
    tty::run(has("--still"), has("--alone"), move || learn(&config, &docker))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_name_and_the_look_come_from_the_first_account() {
        let root = std::env::temp_dir().join(format!("orbis-screen-{}", std::process::id()));
        let folder = root.join("state/desktop");
        std::fs::create_dir_all(&folder).unwrap();
        let config = Config {
            root: Some(root.clone()),
            context: "default".into(),
            state: root.clone(),
            releases: None,
            denied: false,
        };
        let docker = Docker::at(root.join("no.sock"));
        assert_eq!(learn(&config, &docker).name, None);
        std::fs::write(folder.join("10.json"), r#"{"serverName":"Later"}"#).unwrap();
        std::fs::write(folder.join("2.json"), r#"{"serverName":"Attic","preset":"ocean"}"#).unwrap();
        std::fs::write(folder.join("shared.json"), "{}").unwrap();
        let server = learn(&config, &docker);
        assert_eq!(
            (server.name.as_deref(), server.look.as_deref()),
            (Some("Attic"), Some("ocean"))
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
