//! The certificate that lets Tailscale devices open Orbis under a private name.
//!
//! Devices on the tailnet reach the proxy's normal port, or one that Tailscale passes on unopened. All the proxy needs is
//! a certificate for the server's own name, and for the names below it once the tailnet allows those.

use std::fs;
use std::path::Path;

use serde_json::{Value, json};

pub const FILE: &str = "traefik/dynamic/orbis-tailnet.yml";

pub struct Names {
    pub host: String,
    /// Whether `app.server.tailnet.ts.net` works too.
    pub apps: bool,
    /// The port Tailscale passes on, where the proxy's own one cannot be reached.
    pub forward: Option<u16>,
    pub cert: String,
    pub key: String,
}

impl Names {
    /// The proxy accepts nothing it does not know in this file, so the names go into a comment.
    pub fn text(&self) -> String {
        let pair = json!({ "certFile": self.cert, "keyFile": self.key });
        // Installations that began as Runtipi only answer to the names in their settings.
        let router = json!({
            "rule": format!("Host(`{}`)", self.host), "entryPoints": ["websecure"],
            "service": "dashboard@docker", "tls": {},
        });
        let settings = json!({
            "tls": { "certificates": [pair] }, "http": { "routers": { "orbis-tailnet": router } },
        });
        let kind = if self.apps { "apps" } else { "dashboard" };
        let forward = self.forward.map(|port| format!(" {port}")).unwrap_or_default();
        format!("# {} {kind}{forward}\n{settings}\n", self.host)
    }

    pub fn read(root: &Path) -> Option<Self> {
        let text = fs::read_to_string(root.join(FILE)).ok()?;
        let (names, settings) = text.strip_prefix("# ")?.split_once('\n')?;
        let mut names = names.split(' ');
        let (host, kind) = (names.next()?, names.next()?);
        let settings: Value = serde_json::from_str(settings).ok()?;
        let pair = &settings["tls"]["certificates"][0];
        Some(Self {
            host: host.to_owned(),
            apps: kind == "apps",
            forward: names.next().and_then(|port| port.parse().ok()),
            cert: pair["certFile"].as_str()?.to_owned(),
            key: pair["keyFile"].as_str()?.to_owned(),
        })
    }
}
