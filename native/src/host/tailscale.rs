//! Private access through Tailscale.

use std::collections::BTreeMap;
use std::fs::File;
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
use crate::entrance;
use crate::files::{self, locked};
use crate::http::{self, Reply, refuse};
use crate::install;
use crate::json::Json;
use crate::power::PROXY;
use crate::systemd::Units;
use crate::tailnet::{FILE, Names};
use crate::units::Ports;
use crate::web::Web;

#[cfg(not(test))]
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
/// What Orbis lets Tailscale pass on.
const WRITTEN: &str = "tailscale-forwards.json";
const LOCK: &str = "tailscale.lock";
const MOST_PEERS: usize = 200;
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

#[cfg(not(test))]
fn socket() -> PathBuf {
    SOCKET.into()
}

#[cfg(test)]
fn socket() -> PathBuf {
    tests::SOCKET.with_borrow(Clone::clone)
}

fn call(path: &str, change: Option<(&str, &Value)>, limit: Duration) -> io::Result<Reply> {
    call_for(1 << 20, path, change, limit)
}

fn call_for(size: usize, path: &str, change: Option<(&str, &Value)>, limit: Duration) -> io::Result<Reply> {
    let mut headers = vec![("Host", "local-tailscaled.sock")];
    headers.extend(change.map(|(version, _)| ("If-Match", version)));
    let method = if change.is_some() { "POST" } else { "GET" };
    let path = format!("/localapi/v0/{path}");
    let body = change.map(|(_, body)| body);
    let reply = http::call(&socket(), method, &path, &headers, body, size, limit)?;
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

    fn addresses(&self) -> Vec<&str> {
        self.status["Self"]["TailscaleIPs"].texts().collect()
    }

    fn ready(&self) -> Option<&str> {
        self.name
            .as_deref()
            .filter(|_| self.state == "connected" && self.secure)
    }
}

/// The other computers of this tailnet that could run Orbis and can be reached now. Those somebody else shared are left out.
fn others(node: &Node) -> Value {
    let network = |name: &str| name.split_once('.').map(|(_, network)| network.to_owned());
    let own = node.name.as_deref().and_then(network);
    let peers = node.status["Peer"].as_object();
    let peers = peers.into_iter().flat_map(|peers| peers.values()).filter_map(|peer| {
        let name = peer["DNSName"].text().trim_end_matches('.').to_ascii_lowercase();
        let name = Some(name).filter(|name| is_name(name));
        let ours = name.as_deref().and_then(network) == own && peer["ShareeNode"] != true;
        let there = peer["Online"] == true && peer["Expired"] != true && peer["OS"] == "linux";
        let address = peer["TailscaleIPs"].texts().find(|address| address.contains('.'))?;
        (ours && there).then(|| json!({ "name": name, "address": address }))
    });
    peers.take(MOST_PEERS).collect()
}

fn is_taken(serve: &Value, port: u16) -> bool {
    let port = port.to_string();
    let uses = |config: &Value| config["TCP"].get(&port).is_some();
    let open = serve["Foreground"].as_object();
    uses(serve) || open.is_some_and(|open| open.values().any(uses))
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

fn without_forward(serve: &Value, port: u16) -> Value {
    let mut serve = serve.clone();
    if let Some(all) = serve.get_mut("TCP").and_then(Value::as_object_mut) {
        all.remove(&port.to_string());
    }
    serve
}

/// Passes connections on as they are, so the proxy still sees which name was asked for.
fn with_forward(serve: &Value, port: u16, target: &str) -> Value {
    let mut serve = if serve.is_object() { serve.clone() } else { json!({}) };
    serve["TCP"][port.to_string()] = json!({ "TCPForward": target });
    serve
}

/// What Orbis itself lets Tailscale pass on: each port, with every target it may have there. Written down before Tailscale
/// hears of it, so nothing of it is ever left behind or mistaken for somebody else's.
type Written = BTreeMap<u16, Vec<String>>;

fn written(state: &Path) -> io::Result<Written> {
    Ok(files::known(&state.join(WRITTEN), 1 << 16)?.unwrap_or_default())
}

/// Whether this port still looks exactly as Orbis left it.
fn is_ours(serve: &Value, port: u16, written: &Written) -> bool {
    let site = &serve["TCP"][port.to_string()];
    let known = written.get(&port).into_iter().flatten();
    known.into_iter().any(|target| *site == json!({ "TCPForward": target })) && !is_public(serve, port)
}

fn is_public(serve: &Value, port: u16) -> bool {
    let end = format!(":{port}");
    let all = serve["AllowFunnel"].as_object();
    all.is_some_and(|all| {
        all.iter()
            .any(|(address, open)| address.ends_with(&end) && *open == true)
    })
}

/// Tailscale refuses a change if somebody else was faster. Then this looks again.
fn change_serve(change: impl Fn(&Value) -> io::Result<Value>) -> io::Result<()> {
    files::retry(Duration::from_secs(3), 300, || {
        let reply = call("serve-config", None, Duration::from_secs(4))?;
        let version = reply.header("etag").unwrap_or_default().to_owned();
        let serve = reply.json()?;
        let wanted = change(&serve)?;
        if wanted != serve {
            call("serve-config", Some((&version, &wanted)), Duration::from_secs(10))?;
        }
        Ok(())
    })
}

/// Lets Tailscale pass one port of this name on to the proxy, and ends every other one that Orbis began.
fn pass_on(state: &Path, name: &str, detour: Option<&(u16, String)>) -> io::Result<()> {
    let mut known = written(state)?;
    if let Some((port, target)) = detour {
        let targets = known.entry(*port).or_default();
        if !targets.contains(target) {
            targets.push(target.clone());
            files::save(&state.join(WRITTEN), &known)?;
        }
        let taken = || refuse(format!("Port {port} of Tailscale Serve belongs to somebody else."));
        // Tailscale refuses to turn one kind of address into another.
        change_serve(|serve| {
            let old = old_address(serve, name).is_some_and(|(old, _)| old == *port);
            match is_ours(serve, *port, &known) || !is_taken(serve, *port) {
                true => Ok(serve.clone()),
                false if old => Ok(without(serve, name, *port)),
                false => Err(taken()),
            }
        })?;
        change_serve(|serve| match is_ours(serve, *port, &known) || !is_taken(serve, *port) {
            true => Ok(with_forward(serve, *port, target)),
            false => Err(taken()),
        })?;
    }
    let now: Written = detour
        .into_iter()
        .map(|(port, target)| (*port, vec![target.clone()]))
        .collect();
    if now != known {
        change_serve(|serve| {
            let ended = known
                .keys()
                .filter(|port| !now.contains_key(port) && is_ours(serve, **port, &known));
            Ok(ended.fold(serve.clone(), |serve, port| without_forward(&serve, *port)))
        })?;
        files::save(&state.join(WRITTEN), &now)?;
    }
    Ok(())
}

/// Earlier versions did not write down what they let Tailscale pass on. If it leads to the proxy, it was them.
pub fn recognise(docker: &Docker, state: &Path, root: &Path) -> io::Result<()> {
    if state.join(WRITTEN).exists() {
        return Ok(());
    }
    let Some(names) = Names::read(root) else { return Ok(()) };
    let mut known = Written::new();
    if let Some(port) = names.forward {
        let node = Node::read()?;
        let ports = install::ports(root, Some(&docker.inspect(PROXY)?));
        let target = reach(&ports.listen, ports.https, &node.addresses()).map(|(_, target)| target);
        known.insert(port, Vec::from_iter(target));
        if !is_ours(&read("serve-config")?, port, &known) {
            known.clear();
        }
    }
    files::save(&state.join(WRITTEN), &known)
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

/// The local HTTPS endpoint reached directly or through Tailscale's TCP forward.
fn open_target(serve: &Value, forward: Option<u16>, ports: &Ports, addresses: &[&str]) -> Option<SocketAddr> {
    let (direct, target) = reach(&ports.listen, ports.https, addresses)?;
    let open = match forward {
        Some(port) => serve["TCP"][port.to_string()]["TCPForward"] == target.as_str(),
        None => direct && !is_taken(serve, ports.https),
    };
    open.then(|| target.parse().ok()).flatten()
}

/// The port Tailscale has to pass on so that other devices reach a proxy that listens like this, and where to.
fn detour(state: &Path, saved: Option<&Names>, node: &Node, ports: &Ports) -> io::Result<Option<(u16, String)>> {
    let name = node.ready().ok_or(io::ErrorKind::NotConnected)?;
    let addresses = node.addresses();
    let (direct, target) =
        reach(&ports.listen, ports.https, &addresses).ok_or_else(|| refuse("The proxy has no HTTPS port."))?;

    let serve = read("serve-config")?;
    let known = written(state)?;
    let current = saved
        .filter(|names| names.host == name)
        .and_then(|names| names.forward)
        .filter(|port| is_ours(&serve, *port, &known) || !is_taken(&serve, *port));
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

/// The dashboard's own private address.
fn address(name: &str, forward: Option<u16>, ports: &Ports) -> String {
    match forward.unwrap_or(ports.https) {
        443 => format!("https://{name}/"),
        port => format!("https://{name}:{port}/"),
    }
}

/// Where other devices of the tailnet open the dashboard now, if they can.
pub fn open_at(docker: &Docker, root: &Path) -> Option<String> {
    forwarded_address(docker, root, &Names::read(root)?)
}

fn forwarded_address(docker: &Docker, root: &Path, names: &Names) -> Option<String> {
    let node = Node::read().ok()?;
    if node.ready() != Some(&names.host) {
        return None;
    }
    let ports = install::ports(root, Some(&docker.inspect(PROXY).ok()?));
    open_target(&read("serve-config").ok()?, names.forward, &ports, &node.addresses())?;
    Some(address(&names.host, names.forward, &ports))
}

/// Where they will open it once the proxy listens like this.
pub fn opens_at(state: &Path, root: &Path, ports: &Ports) -> Option<String> {
    let names = Names::read(root)?;
    let node = Node::read().ok()?;
    let forward = detour(state, Some(&names), &node, ports).ok()?.map(|(port, _)| port);
    node.ready().map(|name| address(name, forward, ports))
}

/// Lets Tailscale lead to the proxy wherever it listens now. Certificates and everything else that Tailscale serves stay
/// as they are.
pub fn follow_proxy(docker: &Docker, state: &Path, root: &Path) -> io::Result<()> {
    let Some(mut names) = Names::read(root) else {
        return Ok(());
    };
    let node = Node::read()?;
    let name = node.ready().filter(|name| *name == names.host);
    let name = name.ok_or(io::ErrorKind::NotConnected)?;
    let ports = install::ports(root, Some(&docker.inspect(PROXY)?));
    let _writing = writing(state)?;
    let detour = detour(state, Some(&names), &node, &ports)?;
    let forward = detour.as_ref().map(|(port, _)| *port);
    if forward != names.forward {
        names.forward = forward;
        files::replace(&root.join(FILE), names.text().as_bytes(), 0o600)?;
    }
    pass_on(state, name, detour.as_ref())
}

/// Host and whoever changes Orbis write the same files.
fn writing(state: &Path) -> io::Result<File> {
    let lock = files::lock_file(&state.join(LOCK))?;
    if !files::wait_lock(&lock, Duration::from_secs(20))? {
        return Err(io::ErrorKind::ResourceBusy.into());
    }
    Ok(lock)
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

    /// Where the proxy listens, or should while it is away.
    fn ports(&self) -> Ports {
        let proxy = Docker::context(&self.context).inspect(PROXY).ok();
        install::ports(self.root.as_deref().unwrap_or(Path::new("/")), proxy.as_ref())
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
        let ports = self.ports();
        let serve = read("serve-config").unwrap_or_default();
        let free = |port: u16| !is_taken(&serve, port);
        let forward = saved.as_ref().and_then(|saved| saved.forward);
        let target = open_target(&serve, forward, &ports, &node.addresses());
        if target.is_none() && !FORWARDS.into_iter().any(free) {
            value["dashboard"] = "conflict".into();
            return value;
        }
        let Some(saved) = saved else {
            return value;
        };
        if (saved.host != name || saved.apps != node.names || target.is_none()) && !self.changes() {
            let own = Arc::clone(self);
            std::thread::spawn(move || own.renew(AGAIN));
        }
        if saved.host == name {
            value["dashboard"] = "unavailable".into();
            if let Some(target) = target {
                let url = address(name, forward, &ports);
                if Web::default().verify_at(name, target).is_ok() {
                    value["dashboard"] = "ready".into();
                    value["dashboardUrl"] = url.into();
                } else {
                    value["appBaseUrl"] = url.into();
                }
                value["appNames"] = saved.apps.into();
            }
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
        let docker = Docker::context(&self.context);
        recognise(&docker, &self.state, root)?;
        let proxy = docker.inspect(PROXY)?;
        let ports = install::ports(root, Some(&proxy));
        let _writing = writing(&self.state)?;
        let detour = detour(&self.state, Names::read(root).as_ref(), &node, &ports)?;
        let names = Names {
            host: name.to_owned(),
            apps,
            forward: detour.as_ref().map(|(port, _)| *port),
            cert,
            key,
        };
        names.publish(&proxy, &self.state, root)?;
        // Sentinel only writes its routes when it opens its door, and that can be long before this name exists.
        if let Err(error) = entrance::write_routes(&proxy, root) {
            eprintln!("Sentinel has no address on Tailscale: {error}");
        }
        // The file above remembers what is still missing.
        pass_on(&self.state, name, detour.as_ref())
    }

    /// Orbis is being changed, and whoever does that takes care of Tailscale.
    fn changes(&self) -> bool {
        self.state.join(change::FILE).exists()
    }

    /// After anything else gave the proxy another port or address, or left something behind.
    fn keep_forward(&self) -> io::Result<()> {
        let (Some(root), Ok(_last), false) = (&self.root, self.certificates.try_lock(), self.changes()) else {
            return Ok(());
        };
        let Some(names) = Names::read(root) else {
            return Ok(());
        };
        let docker = Docker::context(&self.context);
        recognise(&docker, &self.state, root)?;
        let left = written(&self.state)?.keys().any(|port| Some(*port) != names.forward);
        if !left && forwarded_address(&docker, root, &names).is_some() {
            return Ok(());
        }
        follow_proxy(&docker, &self.state, root)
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
        match self.changes() || answers(behind) {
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

    /// The addresses of the containers that nobody installed through Orbis.
    pub fn containers(&self) -> io::Result<Value> {
        let node = Node::read()?;
        let name = node.ready().ok_or(io::ErrorKind::NotConnected)?;
        Ok(json!({ "version": 1, "containers": self.doors.containers(&read("serve-config")?, name) }))
    }

    /// This server in its tailnet, and the ones around it.
    pub fn peers() -> io::Result<Value> {
        let node = Node::new(call_for(16 << 20, "status", None, Duration::from_secs(4))?.json()?);
        if node.state != "connected" {
            return Err(io::ErrorKind::NotConnected.into());
        }
        let own =
            json!({ "name": node.name, "address": node.addresses().into_iter().find(|address| address.contains('.')) });
        Ok(json!({ "version": 1, "own": own, "peers": others(&node) }))
    }

    fn hang_doors(&self, name: &str) -> io::Result<()> {
        change_serve(|serve| Ok(self.doors.serve(serve, name)))
    }

    /// After the server started, or when something else changed what Tailscale serves.
    fn keep_doors(&self) -> io::Result<()> {
        let set_up = self.root.as_deref().and_then(Names::read).is_some();
        if set_up || self.doors.is_used() {
            let node = Node::read()?;
            let name = node.ready().ok_or(io::ErrorKind::NotConnected)?;
            if set_up {
                // Docker may be away for a moment. Then everything stays as it is.
                let _ = self.doors.look(&read("serve-config")?);
            }
            self.hang_doors(name)?;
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
                let _ = self.keep_forward();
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
    use std::cell::RefCell;

    thread_local! {
        pub static SOCKET: RefCell<PathBuf> = RefCell::new("/nonexistent".into());
    }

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
        let peer = |name: &str, change: Value| {
            let mut peer =
                json!({ "DNSName": name, "OS": "linux", "Online": true, "TailscaleIPs": ["100.64.0.9", "fd7a::9"] });
            peer.as_object_mut()
                .unwrap()
                .extend(change.as_object().unwrap().clone());
            peer
        };
        let around = node(|status| {
            status["Peer"] = json!({
                "a": peer("Attic.tail1234.ts.net.", json!({})),
                "b": peer("phone.tail1234.ts.net.", json!({ "OS": "iOS" })),
                "c": peer("off.tail1234.ts.net.", json!({ "Online": false })),
                "d": peer("friend.tail9999.ts.net.", json!({})),
                "e": peer("guest.tail1234.ts.net.", json!({ "ShareeNode": true })),
            });
        });
        assert_eq!(
            others(&around),
            json!([{ "name": "attic.tail1234.ts.net", "address": "100.64.0.9" }])
        );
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
        assert_eq!(new["TCP"]["443"], old["TCP"]["443"]);
        assert_eq!(new["Web"].as_object().unwrap().len(), 1);
        assert_eq!(with_forward(&new, 8443, "127.0.0.1:443"), new);
        assert_eq!(
            with_forward(&without(&Value::Null, name, 8443), 8443, "127.0.0.1:443"),
            json!({ "TCP": { "8443": { "TCPForward": "127.0.0.1:443" } } })
        );
    }

    /// Answers like Tailscale. The first change meets one that somebody else made meanwhile.
    fn tailscaled(path: &Path, serve: Value) -> Arc<Mutex<(u64, Value)>> {
        use std::io::{Read, Write};
        let listener = std::os::unix::net::UnixListener::bind(path).unwrap();
        let kept = Arc::new(Mutex::new((1, serve)));
        let all = Arc::clone(&kept);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let (mut bytes, mut piece) = (Vec::new(), [0; 4096]);
                let (head, body) = loop {
                    let count = stream.read(&mut piece).unwrap();
                    bytes.extend_from_slice(&piece[..count]);
                    let text = String::from_utf8_lossy(&bytes).into_owned();
                    let Some((head, body)) = text.split_once("\r\n\r\n") else {
                        continue;
                    };
                    let length = head.lines().find_map(|line| {
                        let (name, value) = line.split_once(": ")?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.parse::<usize>().unwrap())
                    });
                    if body.len() >= length.unwrap_or(0) {
                        break (head.to_owned(), body.to_owned());
                    }
                };
                let mut kept = all.lock().unwrap();
                let (mut status, mut answer) = ("200 OK", kept.1.to_string());
                if head.contains("/status") {
                    answer = node(|status| status["Self"]["TailscaleIPs"] = json!(["100.64.0.7"]))
                        .status
                        .to_string();
                } else if head.starts_with("POST") {
                    if kept.0 == 1 {
                        kept.0 = 2;
                        kept.1["TCP"]["21002"] = json!({ "HTTPS": true });
                    }
                    if head.contains(&format!("If-Match: {}\r\n", kept.0))
                        || head.ends_with(&format!("If-Match: {}", kept.0))
                    {
                        *kept = (kept.0 + 1, serde_json::from_str(&body).unwrap());
                    } else {
                        (status, answer) = ("412 Precondition Failed", "etag mismatch".to_owned());
                    }
                }
                let head = format!(
                    "HTTP/1.1 {status}\r\nEtag: {}\r\nContent-Length: {}\r\n\r\n",
                    kept.0,
                    answer.len()
                );
                stream.write_all((head + &answer).as_bytes()).unwrap();
            }
        });
        kept
    }

    #[test]
    fn follows_the_proxy_and_back_and_leaves_everything_else() {
        let root = crate::fake::Folder::new("follow");
        std::fs::create_dir_all(root.join("traefik/dynamic")).unwrap();
        let fake = crate::fake::Fake::whole(&root);
        let docker = fake.docker();
        let listens = |port: u16, address: &str| {
            let bound = json!([{ "HostIp": address, "HostPort": port.to_string() }]);
            let _ = docker.force_remove(PROXY);
            fake.add(
                PROXY,
                &json!({ "HostConfig": { "PortBindings": { "443/tcp": bound } } }),
            );
        };
        let names = |forward| Names {
            host: "home.tail1234.ts.net".into(),
            apps: false,
            forward,
            cert: "-----BEGIN CERTIFICATE-----\nA\n".into(),
            key: "K\n".into(),
        };
        let save = |forward| std::fs::write(root.join(FILE), names(forward).text()).unwrap();
        let others = json!({
            "TCP": { "9000": { "TCPForward": "127.0.0.1:22" }, "21001": { "HTTPS": true } },
            "Web": { "home.tail1234.ts.net:21001": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:989/orbis-1" } } } },
            "AllowFunnel": { "home.tail1234.ts.net:9000": true },
        });
        let kept = tailscaled(&root.join("tailscaled"), with_forward(&others, 8443, "127.0.0.1:443"));
        SOCKET.set(root.join("tailscaled"));
        let mut expected = others.clone();
        expected["TCP"]["21002"] = json!({ "HTTPS": true });
        let serves = |forward: Option<(u16, &str)>| {
            let wanted = forward.map_or_else(
                || expected.clone(),
                |(port, target)| with_forward(&expected, port, target),
            );
            assert_eq!(kept.lock().unwrap().1, wanted);
        };
        let state = root.join("state-of-host");
        std::fs::create_dir_all(state.join("state")).unwrap();
        let open = || open_at(&docker, &root);
        let follow = || follow_proxy(&docker, &state, &root);
        let forward = || Names::read(&root).unwrap().forward;
        let at = |port: u16| Some(format!("https://home.tail1234.ts.net:{port}/"));

        listens(443, "");
        save(Some(8443));
        recognise(&docker, &state, &root).unwrap();
        assert_eq!(open(), at(8443));
        listens(4443, "");
        assert_eq!(open(), None, "it still leads to the old port");
        follow().unwrap();
        assert_eq!(open(), at(8443));
        serves(Some((8443, "127.0.0.1:4443")));
        listens(443, "192.168.0.9");
        follow().unwrap();
        serves(Some((8443, "192.168.0.9:443")));

        listens(443, "");
        save(None);
        assert_eq!(open(), Some("https://home.tail1234.ts.net/".into()), "it needs no help");
        SOCKET.set(root.join("nobody"));
        assert!(follow().is_err());
        SOCKET.set(root.join("tailscaled"));
        serves(Some((8443, "192.168.0.9:443")));
        follow().unwrap();
        serves(None);

        let home = Ports {
            listen: vec!["192.168.0.9:443".into()],
            ..install::ports(&root, None)
        };
        assert_eq!(
            opens_at(&state, &root, &home),
            at(8443),
            "whoever is on 443 has to be told"
        );
        listens(443, "192.168.0.9");
        follow().unwrap();
        assert_eq!((forward(), open()), (Some(8443), at(8443)));
        serves(Some((8443, "192.168.0.9:443")));

        let theirs = json!({ "TCPForward": "127.0.0.1:22" });
        kept.lock().unwrap().1["TCP"]["8443"] = theirs.clone();
        follow().unwrap();
        assert_eq!((forward(), open()), (Some(10443), at(10443)));
        assert_eq!(kept.lock().unwrap().1["TCP"]["8443"], theirs);

        kept.lock().unwrap().1["AllowFunnel"]["home.tail1234.ts.net:10443"] = true.into();
        let public = kept.lock().unwrap().1["TCP"]["10443"].clone();
        listens(4443, "192.168.0.9");
        follow().unwrap();
        assert_eq!((forward(), open()), (Some(9443), at(9443)));
        let now = kept.lock().unwrap().1.clone();
        assert_eq!((&now["TCP"]["8443"], &now["TCP"]["10443"]), (&theirs, &public));
        assert_eq!(now["TCP"]["21001"], others["TCP"]["21001"]);
        assert_eq!(written(&state).unwrap().into_keys().collect::<Vec<_>>(), [9443]);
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
