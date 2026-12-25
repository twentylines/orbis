//! Private access through Tailscale.

use std::io;
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::doors::Doors;
use crate::change;
use crate::config::Config;
use crate::docker::Docker;
use crate::files::{self, locked};
use crate::http::{self, Reply, refuse};
use crate::install;
use crate::json::Json;
use crate::power::PROXY;
use crate::systemd::Units;
use crate::tailnet::{FILE, Names};
use crate::web::Web;

const SOCKET: &str = "/var/run/tailscale/tailscaled.sock";
const UNIT: &str = "tailscaled.service";
const INSTALLER: &str = "https://tailscale.com/install.sh";
const NAMES: &str = "dns-subdomain-resolve";
const RENEWAL: Duration = Duration::from_secs(12 * 3600);
/// Failed certificates count against a limit, so later attempts are further apart.
const LONGEST: Duration = Duration::from_secs(3600);
const AGAIN: Duration = Duration::from_secs(60);
/// Until the addresses of apps are looked at again.
const LOOK: Duration = Duration::from_secs(15);
/// While Tailscale starts or an update ends.
const SOON: Duration = Duration::from_secs(4);
/// Where Tailscale may pass connections on to the proxy. The first is the one earlier versions used.
const FORWARDS: [u16; 3] = [8443, 10443, 9443];
const TAKEN: &str = "Tailscale Serve already uses the ports Orbis needs.";

pub struct Tailscale {
    root: Option<PathBuf>,
    state: PathBuf,
    context: String,
    units: Box<dyn Units>,
    setup: Mutex<Value>,
    certificates: Mutex<Option<Instant>>,
    doors: Arc<Doors>,
}

fn program() -> Option<&'static str> {
    ["/usr/bin/tailscale", "/usr/sbin/tailscale", "/usr/local/bin/tailscale"]
        .into_iter()
        .find(|path| Path::new(path).exists())
}

fn call(path: &str, change: Option<(&str, &Value)>, limit: Duration) -> io::Result<Reply> {
    let mut headers = vec![("Host", "local-tailscaled.sock")];
    headers.extend(change.map(|(version, _)| ("If-Match", version)));
    let method = if change.is_some() { "POST" } else { "GET" };
    let path = format!("/localapi/v0/{path}");
    let body = change.map(|(_, body)| body);
    let reply = http::call(Path::new(SOCKET), method, &path, &headers, body, 1 << 20, limit)?;
    match reply.status {
        200 => Ok(reply),
        _ => Err(io::Error::other(format!(
            "Tailscale answered: {}",
            String::from_utf8_lossy(&reply.body).trim()
        ))),
    }
}

fn read(path: &str) -> io::Result<Value> {
    call(path, None, Duration::from_secs(4))?.json()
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

fn is_forward(serve: &Value, port: u16) -> bool {
    serve["TCP"][port.to_string()]["TCPForward"].is_string()
}

/// The address an earlier version published, and the port on this server behind it.
fn old_address(serve: &Value, name: &str) -> Option<(u16, u16)> {
    serve["Web"].as_object()?.iter().find_map(|(address, site)| {
        let port = address.strip_prefix(name)?.strip_prefix(':')?.parse().ok()?;
        let handlers = site["Handlers"].as_object()?;
        let behind = handlers.get("/")?["Proxy"].as_str()?;
        let behind = behind.strip_prefix("http://127.0.0.1:")?.parse().ok()?;
        let own = handlers.len() == 1 && (700..1024).contains(&behind) && serve["AllowFunnel"][address] != true;
        own.then_some((port, behind))
    })
}

fn answers(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_secs(1)).is_ok()
}

fn without(serve: &Value, name: &str, port: u16) -> Value {
    let mut serve = serve.clone();
    for (kind, key) in [("TCP", port.to_string()), ("Web", format!("{name}:{port}"))] {
        if let Some(all) = serve.get_mut(kind).and_then(Value::as_object_mut) {
            all.remove(&key);
        }
    }
    serve
}

/// Passes connections on as they are, so the proxy still sees which name was asked for.
fn with_forward(serve: &Value, port: u16, target: &str) -> Value {
    let mut serve = if serve.is_object() { serve.clone() } else { json!({}) };
    serve["TCP"][port.to_string()] = json!({ "TCPForward": target });
    serve
}

fn change_serve(change: impl FnOnce(&Value) -> Value) -> io::Result<()> {
    let reply = call("serve-config", None, Duration::from_secs(4))?;
    let version = reply.header("etag").unwrap_or_default().to_owned();
    let serve = reply.json()?;
    let wanted = change(&serve);
    if wanted != serve {
        call("serve-config", Some((&version, &wanted)), Duration::from_secs(10))?;
    }
    Ok(())
}

/// Whether other devices reach the proxy by themselves, and where this server does.
fn reach(listen: &[String], port: u16, addresses: &[&str]) -> Option<(bool, String)> {
    let hosts: Vec<&str> = listen
        .iter()
        .filter_map(|one| match one.rsplit_once(':') {
            Some((host, number)) => (number == port.to_string()).then_some(host),
            None => (*one == port.to_string()).then_some(""),
        })
        .collect();
    let first = *hosts.first()?;
    let own = |host: &&str| host.is_empty() || addresses.contains(&host.trim_matches(['[', ']']));
    let local = hosts.iter().any(|host| host.is_empty() || *host == "127.0.0.1");
    let host = if local { "127.0.0.1" } else { first };
    Some((hosts.iter().any(own), format!("{host}:{port}")))
}

fn pair(domain: &str) -> io::Result<(String, String)> {
    let path = format!("cert/{domain}?type=pair&min_validity=336h");
    let text = String::from_utf8(call(&path, None, Duration::from_secs(180))?.body).map_err(io::Error::other)?;
    let split = text
        .find("-----BEGIN CERTIFICATE-----")
        .filter(|at| text[..*at].contains("PRIVATE KEY-----"));
    let at = split.ok_or_else(|| io::Error::other("Tailscale sent no certificate"))?;
    Ok((text[at..].to_owned(), text[..at].to_owned()))
}

impl Tailscale {
    pub fn new(config: &Config, units: Box<dyn Units>) -> Arc<Self> {
        Arc::new(Self {
            root: config.root.clone(),
            state: config.state.clone(),
            context: config.context.clone(),
            units,
            setup: Mutex::new(json!({ "phase": "idle" })),
            certificates: Mutex::default(),
            doors: Doors::new(&config.state, Docker::context(&config.context)),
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
        let serve = read("serve-config").unwrap_or_default();
        let free = |port: u16| !is_taken(&serve, port);
        let forward = saved.as_ref().and_then(|saved| saved.forward);
        let open = forward.map_or_else(|| free(port), |port| is_forward(&serve, port));
        if !open && !FORWARDS.into_iter().any(free) {
            value["dashboard"] = "conflict".into();
            return value;
        }
        let Some(saved) = saved else {
            return value;
        };
        if saved.host != name || saved.apps != node.names || !open {
            let own = Arc::clone(self);
            std::thread::spawn(move || own.renew(AGAIN));
        }
        let port = forward.unwrap_or(port);
        if saved.host == name && !open {
            value["dashboard"] = "unavailable".into();
        } else if saved.host == name {
            let end = if port == 443 { String::new() } else { format!(":{port}") };
            value["dashboard"] = "ready".into();
            value["dashboardUrl"] = format!("https://{name}{end}/").into();
            value["appNames"] = saved.apps.into();
        }
        value
    }

    /// The port Tailscale has to pass on so that other devices reach the proxy, and where to.
    fn detour(&self, root: &Path, node: &Node, name: &str) -> io::Result<Option<(u16, String)>> {
        let proxy = Docker::context(&self.context).inspect(PROXY)?;
        let ports = install::ports(root, Some(&proxy));
        let addresses: Vec<&str> = node.status["Self"]["TailscaleIPs"].texts().collect();
        let (direct, target) =
            reach(&ports.listen, ports.https, &addresses).ok_or_else(|| refuse("The proxy has no HTTPS port."))?;

        let serve = read("serve-config")?;
        let saved = Names::read(root).filter(|names| names.host == name);
        let current = saved
            .and_then(|names| names.forward)
            .filter(|port| is_forward(&serve, *port) || !is_taken(&serve, *port));
        let old = old_address(&serve, name).filter(|(_, behind)| !answers(*behind));
        let known = current.or(old.map(|(port, _)| port));
        if known.is_none() && direct && !is_taken(&serve, ports.https) {
            return Ok(None);
        }
        let used = |port: u16| {
            let mut own = addresses.iter().filter_map(|address| address.parse::<IpAddr>().ok());
            own.any(|address| {
                TcpListener::bind((address, port)).is_err_and(|error| error.kind() == io::ErrorKind::AddrInUse)
            })
        };
        let port = known.or_else(|| {
            FORWARDS
                .into_iter()
                .find(|port| !is_taken(&serve, *port) && !used(*port))
        });
        let port = port.ok_or_else(|| refuse(TAKEN))?;
        Ok(Some((port, target)))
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
        let detour = self.detour(root, &node, name)?;
        let names = Names {
            host: name.to_owned(),
            apps,
            forward: detour.as_ref().map(|(port, _)| *port),
            cert,
            key,
        };
        let (file, text) = (root.join(FILE), names.text());
        if std::fs::read_to_string(&file).ok().as_ref() != Some(&text) {
            files::replace(&file, text.as_bytes(), 0o600)?;
        }
        let Some((port, target)) = detour else { return Ok(()) };
        // Tailscale refuses to turn one kind of address into another. The file above remembers what is still missing.
        change_serve(|serve| {
            if is_forward(serve, port) {
                serve.clone()
            } else {
                without(serve, name, port)
            }
        })?;
        change_serve(|serve| with_forward(serve, port, &target))
    }

    fn renew(&self, pause: Duration) -> bool {
        let Ok(mut last) = self.certificates.try_lock() else {
            return false;
        };
        if last.is_some_and(|last| last.elapsed() < pause) {
            return false;
        }
        let result = self.certify();
        if let Err(error) = &result {
            eprintln!("Private access through Tailscale is not ready: {error}");
        }
        *last = Some(Instant::now());
        result.is_ok()
    }

    /// Whether there is an address to look after. One from an earlier version waits until the update is over.
    fn is_set_up(&self) -> io::Result<bool> {
        let saved = self.root.as_deref().and_then(Names::read).is_some();
        if !saved && program().is_none() {
            return Ok(false);
        }
        let node = Node::read()?;
        let name = node.ready().ok_or(io::ErrorKind::NotConnected)?;
        if saved {
            return Ok(true);
        }
        let Some((_, behind)) = old_address(&read("serve-config")?, name) else {
            return Ok(false);
        };
        match self.state.join(change::FILE).exists() || answers(behind) {
            true => Err(io::ErrorKind::ResourceBusy.into()),
            false => Ok(true),
        }
    }

    /// Gives apps an address of their own. Host remembers them, so they stay while the dashboard is away.
    pub fn open(&self, body: &Value) -> io::Result<Value> {
        let node = Node::read().ok();
        let serve = node.as_ref().and_then(|_| read("serve-config").ok());
        self.doors.choose(body, serve.as_ref())?;
        let name = node.as_ref().and_then(Node::ready);
        let Some(name) = name.filter(|_| serve.is_some()) else {
            return Ok(json!({ "version": 1, "apps": {} }));
        };
        self.hang_doors(name)?;
        Ok(json!({ "version": 1, "apps": self.doors.addresses(&read("serve-config")?, name) }))
    }

    fn hang_doors(&self, name: &str) -> io::Result<()> {
        change_serve(|serve| self.doors.serve(serve, name))
    }

    /// After the server started, or when something else changed what Tailscale serves.
    fn keep_doors(&self) -> io::Result<()> {
        if self.doors.is_used() {
            let node = Node::read()?;
            self.hang_doors(node.ready().ok_or(io::ErrorKind::NotConnected)?)?;
        }
        Ok(())
    }

    pub fn keep(self: Arc<Self>) {
        if let Err(error) = self.doors.listen() {
            eprintln!("Private app addresses are not available: {error}");
        }
        let (mut pause, mut wait) = (AGAIN, SOON);
        loop {
            let _ = self.keep_doors();
            let next = match self.is_set_up() {
                Ok(true) if !self.renew(Duration::ZERO) => {
                    let next = pause;
                    pause = (pause * 4).min(LONGEST);
                    next
                }
                Ok(_) => {
                    pause = AGAIN;
                    RENEWAL
                }
                Err(_) => {
                    let next = wait;
                    wait = (wait * 2).min(AGAIN);
                    next
                }
            };
            // Somebody can reset what Tailscale serves. This looks often, but asks for certificates only when it is time.
            let start = Instant::now();
            while let Some(left) = next.checked_sub(start.elapsed()).filter(|left| !left.is_zero()) {
                std::thread::sleep(left.min(LOOK));
                let _ = self.keep_doors();
            }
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
        let file = self.state.join("state/tailscale-install.sh");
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
    fn a_proxy_that_only_listens_at_home_needs_help() {
        let address = ["100.64.0.7", "fd7a:115c:a1e0::7"];
        let reach = |listen: &[&str]| {
            let listen: Vec<String> = listen.iter().map(|one| (*one).to_owned()).collect();
            reach(&listen, 443, &address)
        };
        assert_eq!(reach(&["80", "443"]), Some((true, "127.0.0.1:443".into())));
        assert_eq!(
            reach(&["192.168.0.10:443", "127.0.0.1:443", "443x"]),
            Some((false, "127.0.0.1:443".into()))
        );
        assert_eq!(reach(&["192.168.0.10:443"]), Some((false, "192.168.0.10:443".into())));
        assert_eq!(reach(&["100.64.0.7:443"]), Some((true, "100.64.0.7:443".into())));
        assert!(reach(&["[fd7a:115c:a1e0::7]:443"]).unwrap().0);
        assert_eq!(reach(&["80", "8443"]), None);
    }

    #[test]
    fn replaces_only_what_an_earlier_version_published() {
        let name = "home.tail1234.ts.net";
        let serve = |target: &str| {
            json!({
                "TCP": { "443": { "HTTPS": true }, "8443": { "HTTPS": true } },
                "Web": {
                    "home.tail1234.ts.net:443": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:3000" } } },
                    "home.tail1234.ts.net:8443": { "Handlers": { "/": { "Proxy": target } } },
                },
            })
        };
        let old = serve("http://127.0.0.1:989");
        assert_eq!(old_address(&old, name), Some((8443, 989)));
        assert_eq!(old_address(&old, "home.tail12.ts.net"), None);
        assert_eq!(old_address(&serve("http://127.0.0.1:8080"), name), None);
        assert_eq!(old_address(&Value::Null, name), None);
        let mut public = old.clone();
        public["AllowFunnel"] = json!({ "home.tail1234.ts.net:8443": true });
        assert_eq!(old_address(&public, name), None);

        let new = with_forward(&without(&old, name, 8443), 8443, "127.0.0.1:443");
        assert!(is_forward(&new, 8443) && !is_forward(&old, 8443));
        assert_eq!(new["TCP"]["443"], old["TCP"]["443"]);
        assert_eq!(new["Web"].as_object().unwrap().len(), 1);
        assert_eq!(with_forward(&new, 8443, "127.0.0.1:443"), new);
        assert_eq!(
            with_forward(&without(&Value::Null, name, 8443), 8443, "127.0.0.1:443"),
            json!({ "TCP": { "8443": { "TCPForward": "127.0.0.1:443" } } })
        );
    }

    #[test]
    fn the_proxy_and_sentinel_read_the_same_file() {
        let root = crate::fake::Folder::new("tailnet");
        std::fs::create_dir_all(root.join("traefik/dynamic")).unwrap();
        let names = Names {
            host: "home.tail1234.ts.net".into(),
            apps: true,
            forward: Some(8443),
            cert: "-----BEGIN CERTIFICATE-----\nA\n".into(),
            key: "K\n".into(),
        };
        std::fs::write(root.join(FILE), names.text()).unwrap();
        let read = Names::read(&root).unwrap();
        assert_eq!(
            (read.host, read.apps, read.forward, read.cert, read.key),
            (names.host, true, Some(8443), names.cert, names.key)
        );
        let pairs = crate::tls::collect(&root);
        assert_eq!(
            pairs[0]["names"],
            json!(["home.tail1234.ts.net", "*.home.tail1234.ts.net"])
        );
    }
}
