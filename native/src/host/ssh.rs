//! Remote sign-in on servers that Orbis Setup made. It brings the program that turns it on and off for private networks.

use std::io;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use serde_json::{Value, json};

use crate::http::refuse;
use crate::{command, files};

const PROGRAM: &str = "/usr/local/bin/orbis-ssh";
const SETTINGS: &str = "/var/lib/orbis-start/settings";
const SHOWN: &str = "/run/orbis-start/screen";

pub fn offered() -> bool {
    Path::new(PROGRAM).is_file() && Path::new(SETTINGS).is_file()
}

fn active() -> bool {
    Command::new("systemctl")
        .args(["is-active", "--quiet", "ssh.service"])
        .status()
        .is_ok_and(|status| status.success())
}

pub(super) fn read() -> Value {
    if !offered() {
        return json!({ "available": false });
    }
    json!({
        "available": true,
        "enabled": active(),
        "user": files::setting(Path::new(SETTINGS), "user"),
        "address": files::setting(Path::new(SHOWN), "address").filter(|address| !address.is_empty()),
    })
}

pub(super) fn choose(enabled: &Value) -> io::Result<Value> {
    let enabled = enabled.as_bool().ok_or_else(|| refuse("Choose on or off."))?;
    if !offered() {
        return Err(refuse("This server was not set up by Orbis Setup."));
    }
    let word = if enabled { "on" } else { "off" };
    command::output(PROGRAM, &[word], 16 << 10, Duration::from_secs(40))?.good("orbis-ssh")?;
    if active() != enabled {
        return Err(refuse("SSH did not change. Look at ssh.service on this server."));
    }
    Ok(read())
}
