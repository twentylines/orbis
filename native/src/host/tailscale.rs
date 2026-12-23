//! Private access through Tailscale.

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::files::{self, locked};
use crate::http;
use crate::json::Json;
use crate::systemd::Units;
use crate::tailnet::{FILE, Names};
use crate::web::Web;

const SOCKET: &str = "/var/run/tailscale/tailscaled.sock";
const UNIT: &str = "tailscaled.service";
const INSTALLER: &str = "https://tailscale.com/install.sh";
const NAMES: &str = "dns-subdomain-resolve";
const RENEWAL: Duration = Duration::from_secs(12 * 3600);
const AGAIN: Duration = Duration::from_secs(60);

pub struct Tailscale {
    root: Option<PathBuf>,
    state: PathBuf,
    units: Box<dyn Units>,
    setup: Mutex<Value>,
    certificates: Mutex<Option<Instant>>,
}

fn program() -> Option<&'static str> {
    ["/usr/bin/tailscale", "/usr/sbin/tailscale", "/usr/local/bin/tailscale"]
        .into_iter()
        .find(|path| Path::new(path).exists())
}

fn ask(path: &str, limit: Duration) -> io::Result<Vec<u8>> {
    let headers = [("Host", "local-tailscaled.sock")];
    let path = format!("/localapi/v0/{path}");
    let reply = http::call(Path::new(SOCKET), "GET", &path, &headers, None, 1 << 20, limit)?;
    match reply.status {
        200 => Ok(reply.body),
        _ => Err(io::Error::other(format!(
            "Tailscale answered: {}",
            String::from_utf8_lossy(&reply.body).trim()
        ))),
    }
}

fn read(path: &str) -> io::Result<Value> {
    Ok(serde_json::from_slice(&ask(path, Duration::from_secs(4))?)?)
}

fn is_name(name: &str) -> bool {
    name.ends_with(".ts.net")
        && name.split('.').count() >= 4
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"-.".contains(&byte))
}

struct Node {
    state: &'static str,
    name: Option<String>,
    /// Certificates need one switch in the tailnet's settings.
    secure: bool,
    /// Names for apps need one more.
    names: bool,
    status: Value,
}

impl Node {
    fn new(status: Value) -> Self {
        let own = &status["Self"];
        let name = own["DNSName"]
            .as_str()
            .map(|name| name.trim_end_matches('.').to_ascii_lowercase());
        let name = name.filter(|name| is_name(name));
        let expired = own["Expired"] == true;
        let state = match status["BackendState"].text() {
            "NeedsLogin" if expired => "key-expired",
            "NeedsLogin" => "needs-login",
            "NeedsMachineAuth" => "needs-approval",
            "Stopped" => "disconnected",
            "Running" if expired => "key-expired",
            "Running" => "connected",
            _ => "connecting",
        };
        let listed = |name: &str| status["CertDomains"].texts().any(|domain| domain == name);
        Self {
            state,
            secure: name.as_deref().is_some_and(listed),
            names: own["CapMap"].get(NAMES).is_some(),
            name,
            status,
        }
    }

    fn read() -> io::Result<Self> {
        read("status?peers=false").map(Self::new)
    }

    fn ready(&self) -> Option<&str> {
        self.name
            .as_deref()
            .filter(|_| self.state == "connected" && self.secure)
    }
}

fn is_taken(serve: &Value, port: u16) -> bool {
    let port = port.to_string();
    let uses = |config: &Value| config["TCP"].get(&port).is_some();
    let open = serve["Foreground"].as_object();
    uses(serve) || open.is_some_and(|open| open.values().any(uses))
}

fn pair(domain: &str) -> io::Result<(String, String)> {
    let path = format!("cert/{domain}?type=pair&min_validity=336h");
    let text = String::from_utf8(ask(&path, Duration::from_secs(180))?).map_err(io::Error::other)?;
    let split = text
        .find("-----BEGIN CERTIFICATE-----")
        .filter(|at| text[..*at].contains("PRIVATE KEY-----"));
    let at = split.ok_or_else(|| io::Error::other("Tailscale sent no certificate"))?;
    Ok((text[at..].to_owned(), text[..at].to_owned()))
}

impl Tailscale {
    pub fn new(root: Option<PathBuf>, state: &Path, units: Box<dyn Units>) -> Arc<Self> {
        Arc::new(Self {
            root,
            state: state.to_owned(),
            units,
            setup: Mutex::new(json!({ "phase": "idle" })),
            certificates: Mutex::default(),
        })
    }

    fn port(&self) -> u16 {
        let root = self.root.as_deref();
        let port = root.and_then(|root| files::setting(&root.join(".env"), "NGINX_PORT_SSL"));
        port.and_then(|port| port.parse().ok()).unwrap_or(443)
    }

    pub fn status(self: &Arc<Self>) -> Value {
        let mut value =
            json!({ "version": 1, "dashboard": "not-configured", "dashboardUrl": null, "keyExpiresAt": null });
        let node = match Node::read() {
            Ok(node) => node,
            Err(_) if program().is_some() => {
                value["state"] = "unavailable".into();
                value["nativeInstalled"] = true.into();
                return value;
            }
            Err(_) => {
                value["state"] = "not-installed".into();
                return value;
            }
        };
        let own = &node.status["Self"];
        value["state"] = node.state.into();
        if own["KeyExpiry"].as_str().is_some_and(|time| !time.starts_with("0001")) {
            value["keyExpiresAt"] = own["KeyExpiry"].clone();
        }
        if node.state != "connected" {
            return value;
        }
        let version = node.status["Version"].as_str().map(|version| version.split('-').next());
        value["nativeNode"] = json!({ "hostname": node.name, "version": version, "addresses": own["TailscaleIPs"] });
        let saved = self.root.as_deref().and_then(Names::read);
        let Some(name) = node.ready() else {
            value["dashboard"] = "unavailable".into();
            value["dashboardSetup"] = "enable-https".into();
            return value;
        };
        let port = self.port();
        if read("serve-config").is_ok_and(|serve| is_taken(&serve, port)) {
            value["dashboard"] = "conflict".into();
            return value;
        }
        let Some(saved) = saved else {
            return value;
        };
        if saved.host != name || saved.apps != node.names {
            let own = Arc::clone(self);
            std::thread::spawn(move || own.renew(AGAIN));
        }
        if saved.host == name {
            let end = if port == 443 { String::new() } else { format!(":{port}") };
            value["dashboard"] = "ready".into();
            value["dashboardUrl"] = format!("https://{name}{end}/").into();
            value["appNames"] = saved.apps.into();
        }
        value
    }

    /// Gets the current certificate and hands it to the proxy.
    fn certify(&self) -> io::Result<()> {
        let root = self.root.as_deref().ok_or(io::ErrorKind::NotFound)?;
        let node = Node::read()?;
        let name = node.ready().ok_or(io::ErrorKind::NotConnected)?;
        let every = node.names.then(|| pair(&format!("*.{name}"))).and_then(|pair| {
            pair.inspect_err(|error| eprintln!("App names on Tailscale are not ready: {error}"))
                .ok()
        });
        let apps = every.is_some();
        let (cert, key) = every.map_or_else(|| pair(name), Ok)?;
        let names = Names {
            host: name.to_owned(),
            apps,
            cert,
            key,
        };
        let (file, text) = (root.join(FILE), names.text());
        if std::fs::read_to_string(&file).ok().as_ref() != Some(&text) {
            files::replace(&file, text.as_bytes(), 0o600)?;
        }
        Ok(())
    }

    fn renew(&self, pause: Duration) {
        let Ok(mut last) = self.certificates.try_lock() else {
            return;
        };
        if last.is_some_and(|last| last.elapsed() < pause) {
            return;
        }
        if let Err(error) = self.certify() {
            eprintln!("The Tailscale certificate was not renewed: {error}");
        }
        *last = Some(Instant::now());
    }

    pub fn keep(self: Arc<Self>) {
        loop {
            if self.root.as_deref().and_then(Names::read).is_some() {
                self.renew(Duration::ZERO);
            }
            std::thread::sleep(RENEWAL);
        }
    }

    pub fn progress(&self) -> Value {
        locked(&self.setup).clone()
    }

    pub fn set_up(self: &Arc<Self>) -> io::Result<Value> {
        let mut setup = locked(&self.setup);
        if !matches!(setup["phase"].as_str(), Some("idle" | "ready" | "retry")) {
            return Ok(setup.clone());
        }
        let own = Arc::clone(self);
        std::thread::Builder::new().spawn(move || {
            let phase = match own.connect() {
                Ok(()) => "ready",
                Err(error) => {
                    eprintln!("Tailscale is not set up: {error}");
                    "retry"
                }
            };
            *locked(&own.setup) = json!({ "phase": phase });
        })?;
        *setup = json!({ "phase": "starting" });
        Ok(setup.clone())
    }

    fn install(&self) -> io::Result<()> {
        let script = Web::default().text(INSTALLER, 1 << 20)?;
        let file = self.state.join("tailscale-install.sh");
        files::replace(&file, script.as_bytes(), 0o600)?;
        // On its own, because a package manager that is stopped half way breaks a server.
        let unit = format!("orbis-package-{}.service", crate::guard::identifier());
        let done = self
            .units
            .detach(&unit, &["/bin/sh".to_owned(), file.display().to_string()])
            .and_then(|()| {
                while !self.units.active(&unit)?.is_empty() {
                    std::thread::sleep(Duration::from_secs(1));
                }
                Ok(())
            });
        let _ = std::fs::remove_file(file);
        done
    }

    fn connect(&self) -> io::Result<()> {
        let phase = |phase: &str| locked(&self.setup)["phase"] = phase.into();
        if program().is_none() {
            phase("installing");
            self.install()?;
        }
        let program = program().ok_or_else(|| io::Error::other("Tailscale could not be installed"))?;
        phase("connecting");
        if Node::read().is_err() {
            let unit = [UNIT.to_owned()];
            let _ = self.units.manage("enable", &unit);
            self.units.start(&unit)?;
        }
        self.sign_in(program)?;
        phase("connecting");
        let start = Instant::now();
        while Node::read()?.state == "connecting" && start.elapsed() < Duration::from_secs(30) {
            std::thread::sleep(Duration::from_millis(500));
        }
        let mut last = locked(&self.certificates);
        *last = Some(Instant::now());
        self.certify()
    }

    fn sign_in(&self, program: &str) -> io::Result<()> {
        let node = files::retry(Duration::from_secs(20), 500, Node::read)?;
        if matches!(node.state, "connected" | "needs-approval") {
            return Ok(());
        }
        let mut client = Command::new(program)
            .args(["up", "--timeout=10m"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        loop {
            if client.try_wait()?.is_some() {
                return Ok(());
            }
            let node = Node::read().ok();
            let url = node.as_ref().and_then(|node| node.status["AuthURL"].as_str());
            if let Some(url) = url.filter(|url| url.starts_with("https://")) {
                *locked(&self.setup) = json!({ "phase": "sign-in", "url": url });
            }
            if node.as_ref().is_some_and(|node| node.state == "needs-approval") {
                let _ = client.kill();
                let _ = client.wait();
                return Ok(());
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(change: impl FnOnce(&mut Value)) -> Node {
        let mut status = json!({
            "BackendState": "Running", "CertDomains": ["home.tail1234.ts.net"],
            "Self": { "DNSName": "home.tail1234.ts.net.", "CapMap": { "dns-subdomain-resolve": null } },
        });
        change(&mut status);
        Node::new(status)
    }

    #[test]
    fn knows_when_a_private_address_can_work() {
        let ready = node(|_| {});
        assert_eq!((ready.ready(), ready.names), (Some("home.tail1234.ts.net"), true));
        assert_eq!(node(|status| status["CertDomains"] = Value::Null).ready(), None);
        assert!(!node(|status| status["Self"]["CapMap"] = Value::Null).names);
        assert_eq!(
            node(|status| status["Self"]["DNSName"] = "home`).ts.net".into()).ready(),
            None
        );
        let expired = node(|status| status["Self"]["Expired"] = true.into());
        assert_eq!((expired.state, expired.ready()), ("key-expired", None));
        assert!(is_taken(&json!({ "TCP": { "443": { "HTTPS": true } } }), 443));
        assert!(is_taken(
            &json!({ "Foreground": { "a": { "TCP": { "443": {} } } } }),
            443
        ));
        assert!(!is_taken(&json!({ "TCP": { "8443": {} } }), 443) && !is_taken(&Value::Null, 443));
    }

    #[test]
    fn the_proxy_and_sentinel_read_the_same_file() {
        let root = crate::fake::Folder::new("tailnet");
        std::fs::create_dir_all(root.join("traefik/dynamic")).unwrap();
        let names = Names {
            host: "home.tail1234.ts.net".into(),
            apps: true,
            cert: "-----BEGIN CERTIFICATE-----\nA\n".into(),
            key: "K\n".into(),
        };
        std::fs::write(root.join(FILE), names.text()).unwrap();
        let read = Names::read(&root).unwrap();
        assert_eq!(
            (read.host, read.apps, read.cert, read.key),
            (names.host, true, names.cert, names.key)
        );
        let pairs = crate::tls::collect(&root);
        assert_eq!(
            pairs[0]["names"],
            json!(["home.tail1234.ts.net", "*.home.tail1234.ts.net"])
        );
    }
}
