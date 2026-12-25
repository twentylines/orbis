use super::*;
use crate::config::Config;
use crate::docker::Docker;
use crate::files::{self, locked};
use crate::json::Json;
use crate::power::{CORE, PROXY};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, TcpListener};
use std::path::PathBuf;
use std::sync::{
    Mutex,
    atomic::{AtomicUsize, Ordering},
};

const IDLE: Duration = Duration::from_secs(600);
const HANDSHAKE: Duration = Duration::from_secs(5);
const ENTRY: &[u8] = b"/.well-known/orbis-window";
const FAILED: &str = "The app window is unavailable. Reopen it in Orbis or use a browser tab.";

fn secret() -> io::Result<String> {
    Ok(crate::package::hex(crate::auth::random::<32>()?))
}

#[derive(Clone, PartialEq, Deserialize)]
struct Target {
    container: String,
    ip: Ipv4Addr,
    port: u16,
    secure: bool,
    dashboard: u16,
    https: bool,
    hostname: String,
    source: String,
    path: String,
}

fn published(info: &Value, ip: Ipv4Addr, port: u16, inside: Option<&str>) -> bool {
    info["State"]["Running"] == true
        && info["NetworkSettings"]["Ports"].as_object().is_some_and(|ports| {
            ports.iter().any(|(name, bindings)| {
                name.ends_with("/tcp")
                    && inside.is_none_or(|expected| name == expected)
                    && bindings.each().any(|entry| {
                        entry["HostPort"].text().parse::<u16>() == Ok(port)
                            && entry["HostIp"]
                                .text()
                                .parse::<Ipv4Addr>()
                                .is_ok_and(|address| address == ip || address.is_unspecified())
                    })
            })
        })
}

impl Target {
    fn scheme(&self) -> &str {
        if self.https { "https" } else { "http" }
    }
    fn parent(&self) -> String {
        let mut origin = format!("{}://{}", self.scheme(), self.hostname);
        if self.dashboard != if self.https { 443 } else { 80 } {
            origin.push_str(&format!(":{}", self.dashboard));
        }
        origin
    }
    fn valid_source(&self) -> bool {
        let (scheme, default) = if self.secure { ("https", 443) } else { ("http", 80) };
        let port = if self.port == default {
            String::new()
        } else {
            format!(":{}", self.port)
        };
        self.source == format!("{scheme}://{}{port}", self.ip)
            || self.source == format!("{scheme}://{}{port}", self.hostname)
    }
    fn available(&self, docker: &Docker) -> io::Result<bool> {
        let info = docker.inspect(&self.container)?;
        Ok(info["Id"] == self.container
            && !matches!(info["Name"].text(), "/runtipi" | "/runtipi-reverse-proxy")
            && published(&info, self.ip, self.port, None)
            && published(
                &docker.inspect(PROXY)?,
                self.ip,
                self.dashboard,
                Some(if self.https { "443/tcp" } else { "80/tcp" }),
            ))
    }
    fn authorized(&self, docker: &Docker, key: &str) -> io::Result<bool> {
        let docker = docker.within(Duration::from_secs(2));
        if !self.available(&docker)? {
            return Ok(false);
        }
        let core = docker.inspect(CORE)?;
        let addresses: Vec<_> = core["NetworkSettings"]["Networks"]
            .as_object()
            .into_iter()
            .flat_map(|items| items.values())
            .filter_map(|net| net["IPAddress"].text().parse::<Ipv4Addr>().ok())
            .map(|ip| SocketAddr::from((ip, 3000)))
            .collect();
        let mut stream = connect(&addresses)?;
        stream.set_read_timeout(Some(Duration::from_secs(2)))?;
        write!(
            stream,
            "GET /api/app-windows/access HTTP/1.1\r\nHost: runtipi:3000\r\nX-Orbis-Window-Key: {key}\r\nConnection: close\r\n\r\n"
        )?;
        let (reply, _) = read_head(&mut stream)?;
        Ok(reply.first.starts_with(b"HTTP/1.1 204 "))
    }
}

struct Permit {
    key: String,
    visitor: Option<IpAddr>,
    until: Instant,
}

#[derive(Clone, Copy, Default, Debug, PartialEq)]
enum Mode {
    #[default]
    Window,
    PublishedHttps,
    Published,
}

struct Door {
    mode: Mutex<Mode>,
    private_cookies: Mutex<Vec<Vec<u8>>>,
    target: Target,
    port: u16,
    tls: Option<Arc<rustls::ServerConfig>>,
    permits: Mutex<HashMap<String, Permit>>,
}
impl Door {
    fn host(&self) -> String {
        format!("{}:{}", self.target.hostname, self.port)
    }
    fn cookie(&self) -> String {
        format!("orbis-window-{}", self.port)
    }
    fn probe(&self, mut check: impl FnMut(Mode) -> io::Result<&'static str>) -> io::Result<&'static str> {
        let current = *locked(&self.mode);
        let mut status = check(current)?;
        if !matches!(status, "403 Forbidden" | "421 Misdirected Request") {
            return Ok(status);
        }
        for mode in [Mode::Window, Mode::PublishedHttps, Mode::Published] {
            if mode == current || (mode == Mode::PublishedHttps && (!self.target.https || self.target.secure)) {
                continue;
            }
            status = check(mode)?;
            if status == "204 No Content" {
                *locked(&self.mode) = mode;
                break;
            }
            if !matches!(status, "403 Forbidden" | "421 Misdirected Request") {
                break;
            }
        }
        Ok(status)
    }
    fn learn_sessions(&self, head: &Head) {
        let names = head
            .lines
            .iter()
            .filter(|line| is(line, "set-cookie"))
            .filter_map(|line| {
                let mut parts = value(line).split(|b| *b == b';');
                let pair = parts.next()?;
                let end = pair.iter().position(|b| *b == b'=')?;
                parts
                    .any(|part| part.trim_ascii().eq_ignore_ascii_case(b"httponly"))
                    .then(|| pair[..end].trim_ascii().to_vec())
            });
        *locked(&self.private_cookies) = names.take(64).collect();
    }
    fn issue(&self, key: String) -> io::Result<Value> {
        let ticket = secret()?;
        let mut permits = locked(&self.permits);
        permits.retain(|_, p| p.until > Instant::now());
        if permits.len() >= 128 {
            return Err(invalid("Too many open windows"));
        }
        permits.insert(
            ticket.clone(),
            Permit {
                key,
                visitor: None,
                until: Instant::now() + Duration::from_secs(30),
            },
        );
        Ok(json!({"port":self.port,"ticket":ticket}))
    }
    fn redeem(&self, ticket: &str, ip: IpAddr) -> Option<(String, String)> {
        let mut permits = locked(&self.permits);
        if permits.get(ticket)?.visitor.is_some() {
            return None;
        }
        let mut permit = permits.remove(ticket)?;
        if permit.until <= Instant::now() {
            return None;
        }
        let token = secret().ok()?;
        permit.visitor = Some(ip);
        permit.until = Instant::now() + IDLE;
        let key = permit.key.clone();
        permits.insert(token.clone(), permit);
        Some((token, key))
    }
    fn lookup(&self, token: &str, ip: IpAddr) -> Option<String> {
        let mut permits = locked(&self.permits);
        let permit = permits.get_mut(token)?;
        if permit.visitor != Some(ip) || permit.until <= Instant::now() {
            return None;
        }
        permit.until = Instant::now() + IDLE;
        Some(permit.key.clone())
    }
}

pub struct Windows {
    root: Option<PathBuf>,
    file: PathBuf,
    docker: Docker,
    doors: Mutex<HashMap<u16, Arc<Door>>>,
    clients: AtomicUsize,
    tls: Arc<ClientConfig>,
}

impl Windows {
    pub fn new(config: &Config) -> Arc<Self> {
        Arc::new(Self {
            root: config.root.clone(),
            file: config.state.join("state/window-ports.json"),
            docker: Docker::context(&config.context),
            doors: Mutex::default(),
            clients: AtomicUsize::new(0),
            tls: trusting(),
        })
    }
    pub fn open(self: &Arc<Self>, body: &Value) -> io::Result<Value> {
        let target: Target = serde_json::from_value(body.clone())?;
        let key = body["key"].text();
        let hex = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
        if !hex(key)
            || !hex(&target.container)
            || target.ip.is_unspecified()
            || target.ip.is_loopback()
            || target.ip.is_multicast()
            || target.hostname.is_empty()
            || !target
                .hostname
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
            || !target.valid_source()
            || !target.path.starts_with('/')
            || target.path.starts_with("//")
            || target.path.bytes().any(|b| !b.is_ascii_graphic() || b == b'\\')
            || target.port == 0
            || target.dashboard == 0
            || target.port == target.dashboard
            || !target.available(&self.docker.within(Duration::from_secs(2)))?
        {
            return Err(invalid("No published app port"));
        }
        let mut doors = locked(&self.doors);
        if let Some(door) = doors.values().find(|door| door.target == target) {
            return door.issue(key.to_owned());
        }
        if doors.len() >= 32 {
            return Err(invalid("Too many open apps"));
        }
        let tls = if target.https {
            let root = self.root.as_ref().ok_or_else(|| invalid("Missing certificate"))?;
            Some(crate::tls::server(&crate::tls::collect(root))?)
        } else {
            None
        };
        // Never hand a previous app's service workers and storage to a different app.
        let mut ports: HashMap<String, u16> = files::known(&self.file, 1 << 20)?.unwrap_or_default();
        let id = format!(
            "{}:{}:{}:{}",
            target.container,
            target.port,
            target.parent(),
            target.source
        );
        let bind = |port| {
            if !(21000..=21999).contains(&port)
                || [target.port, target.dashboard].contains(&port)
                || doors.contains_key(&port)
            {
                return Err(invalid("Port in use"));
            }
            let listener = TcpListener::bind((target.ip, port))?;
            if self
                .docker
                .within(Duration::from_secs(1))
                .publisher(port, Some(target.ip.into()))
                .is_some()
            {
                return Err(invalid("Port in use"));
            }
            Ok(listener)
        };
        let listener = if let Some(&port) = ports.get(&id) {
            bind(port)?
        } else {
            let listener = (21000..=21999)
                .rev()
                .filter(|port| !ports.values().any(|used| used == port) && !doors.contains_key(port))
                .find_map(|port| bind(port).ok())
                .ok_or_else(|| invalid("No free window ports"))?;
            ports.insert(id, listener.local_addr()?.port());
            files::save(&self.file, &ports)?;
            listener
        };
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let door = Arc::new(Door {
            target,
            port,
            tls,
            permits: Mutex::default(),
            mode: Mutex::default(),
            private_cookies: Mutex::default(),
        });
        let result = door.issue(key.to_owned())?;
        let own = self.clone();
        let serving = door.clone();
        std::thread::Builder::new()
            .stack_size(256 << 10)
            .spawn(move || own.listen(listener, serving))?;
        doors.insert(port, door);
        Ok(result)
    }

    fn listen(self: Arc<Self>, listener: TcpListener, door: Arc<Door>) {
        loop {
            let mut fd = libc::pollfd {
                fd: listener.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            let ready = unsafe { libc::poll(&mut fd, 1, 5000) };
            {
                let mut doors = locked(&self.doors);
                let mut permits = locked(&door.permits);
                permits.retain(|_, p| p.until > Instant::now());
                if permits.is_empty() {
                    doors.remove(&door.port);
                    return;
                }
            }
            if ready <= 0 {
                continue;
            }
            let Ok((mut stream, addr)) = listener.accept() else {
                continue;
            };
            if self.clients.fetch_add(1, Ordering::Relaxed) >= 128 {
                self.clients.fetch_sub(1, Ordering::Relaxed);
                continue;
            }
            let own = self.clone();
            let door = door.clone();
            if std::thread::Builder::new()
                .stack_size(256 << 10)
                .spawn(move || {
                    let _ = own.serve(&mut stream, &door, addr.ip());
                    part(&mut stream);
                    own.clients.fetch_sub(1, Ordering::Relaxed);
                })
                .is_err()
            {
                self.clients.fetch_sub(1, Ordering::Relaxed);
            }
        }
    }
    fn serve(&self, socket: &mut TcpStream, door: &Door, ip: IpAddr) -> io::Result<()> {
        socket.set_read_timeout(Some(HANDSHAKE))?;
        socket.set_write_timeout(Some(HANDSHAKE))?;
        socket.set_nodelay(true)?;
        watch(socket);
        let tls = door
            .tls
            .clone()
            .map(rustls::ServerConnection::new)
            .transpose()
            .map_err(io::Error::other)?;
        let mut browser = Browser { socket, tls };
        let outcome = self.visit(&mut browser, door, ip);
        match outcome {
            Ok(true) => {}
            Ok(false) => reply(&mut browser, "403 Forbidden", "")?,
            Err(_) => reply(&mut browser, "502 Bad Gateway", "")?,
        }
        browser.socket.set_nonblocking(false)?;
        if let Some(tls) = &mut browser.tls {
            tls.send_close_notify();
        }
        browser.flush()
    }
    fn visit(&self, browser: &mut Browser<'_>, door: &Door, ip: IpAddr) -> io::Result<bool> {
        let (mut head, rest) = read_head(browser)?;
        let Some(length) = valid(&head, door) else {
            return Ok(false);
        };
        if rest.len() as u64 > length {
            return Ok(false);
        }
        let words: Vec<_> = head.first.split(|b| *b == b' ').collect();
        let [method, path, b"HTTP/1.1"] = words[..] else {
            return Ok(false);
        };
        if !method.iter().all(u8::is_ascii_uppercase)
            || method == b"CONNECT"
            || !path.starts_with(b"/")
            || path.starts_with(b"//")
            || path.iter().any(|b| !b.is_ascii_graphic() || *b == b'\\')
        {
            return Ok(false);
        }
        let target = &door.target;
        let origin = format!("{}://{}", target.scheme(), door.host());
        let parent = target.parent();
        let cors = format!("Access-Control-Allow-Origin: {parent}\r\nAccess-Control-Allow-Credentials: true\r\n");
        if path == ENTRY && head.find("origin") != Some(parent.as_bytes()) {
            return Ok(false);
        }
        if path == ENTRY && method == b"POST" && length == 64 {
            if !crate::host::on_lan(target.ip, ip)
                || head
                    .lines
                    .iter()
                    .any(|l| starts(name(l), "x-forwarded-") || is(l, "forwarded") || is(l, "x-real-ip"))
            {
                reply(browser, "403 Forbidden", &cors)?;
                return Ok(true);
            }
            let mut bytes = [0; 64];
            bytes[..rest.len()].copy_from_slice(&rest);
            browser.read_exact(&mut bytes[rest.len()..])?;
            let Some((token, key)) = std::str::from_utf8(&bytes)
                .ok()
                .and_then(|ticket| door.redeem(ticket, ip))
            else {
                return Ok(false);
            };
            if !target.authorized(&self.docker, &key)? {
                return Ok(false);
            }
            let secure = if target.https { "; Secure" } else { "" };
            reply(
                browser,
                "204 No Content",
                &format!(
                    "{cors}Set-Cookie: {}={token}; HttpOnly; SameSite=Strict; Path=/{secure}\r\n",
                    door.cookie()
                ),
            )?;
            return Ok(true);
        }
        let Some(token) = cookie(&head, &door.cookie()).map(str::to_owned) else {
            return Ok(false);
        };
        let renew = || {
            let Some(key) = door.lookup(&token, ip) else {
                return false;
            };
            let ok = target.authorized(&self.docker, &key).unwrap_or(false);
            if !ok {
                locked(&door.permits).remove(&token);
            }
            ok
        };
        if !renew() {
            return Ok(false);
        }
        let probe = path == ENTRY;
        if probe && method != b"HEAD" {
            return Ok(false);
        }
        if path == b"/.well-known/orbis-window/open" && method == b"GET" {
            reply(browser, "303 See Other", &format!("Location: {}\r\n", target.path))?;
            return Ok(true);
        }
        if !probe && head.find("origin").is_some_and(|o| o != origin.as_bytes())
            || head.find("sec-fetch-site") == Some(b"cross-site")
            || head.find("referer").is_some_and(|v| {
                ![&origin, &parent]
                    .iter()
                    .any(|s| v.starts_with(format!("{s}/").as_bytes()))
            })
        {
            return Ok(false);
        }
        let upgrading = head.upgrades();
        if upgrading
            && (method != b"GET"
                || length != 0
                || head.find("origin") != Some(origin.as_bytes())
                || !head
                    .find("upgrade")
                    .is_some_and(|v| v.eq_ignore_ascii_case(b"websocket")))
        {
            return Ok(false);
        }
        let path = if probe {
            head.drop(&["origin", "referer", "authorization"]);
            target.path.split('#').next().unwrap_or("/").as_bytes().to_vec()
        } else {
            path.to_vec()
        };
        head.lines.retain(|line| {
            !starts(name(line), "x-forwarded-")
                && !starts(name(line), "proxy-")
                && !is(line, "x-real-ip")
                && !is(line, "forwarded")
                && !is(line, "cf-connecting-ip")
                && !is(line, "true-client-ip")
        });
        head.add("X-Forwarded-For", ip.to_string().as_bytes());
        let way = Way {
            dashboard: None,
            port: door.port,
            addresses: vec![SocketAddr::from((target.ip, target.port))],
            secure: target.secure,
            sign_in: None,
        };
        let mut asked = ask(&mut head, &path, &way)?;
        head.drop(&["x-forwarded-proto"]);
        head.add("X-Forwarded-Proto", target.scheme().as_bytes());
        asked.frame = Some(parent);
        let local = Local {
            remaining: length - rest.len() as u64,
            source: target.source.clone(),
            origin,
            ip: target.ip,
            port: target.port,
        };
        if probe {
            let status = door
                .probe(|mode| {
                    let mut trial = Head {
                        first: head.first.clone(),
                        lines: head.lines.clone(),
                    };
                    if mode != Mode::Window {
                        trial.drop(&["cookie"]);
                    }
                    local.request(&mut trial, mode);
                    let mut app = App::connect(&way, &self.tls)?;
                    app.write_all(&trial.bytes())?;
                    let (answer, _) = read_head(&mut app)?;
                    let status = local.status(&answer);
                    if mode != Mode::Window && status == "204 No Content" {
                        door.learn_sessions(&answer);
                    }
                    Ok(status)
                })
                .unwrap_or("502 Bad Gateway");
            reply(browser, status, &cors)?;
            return Ok(true);
        }
        let mode = *locked(&door.mode);
        if mode != Mode::Window && !asked.cookies.shared.is_empty() {
            // A tab on the same hostname sends its session too. Never pair its keys with the window's.
            let private = locked(&door.private_cookies);
            asked.cookies.shared.retain(|(name, _)| !private.contains(name));
            head.drop(&["cookie"]);
            if let Some(cookies) = asked.cookies.line(false) {
                head.add("Cookie", &cookies);
            }
        }
        local.request(&mut head, mode);
        asked.local = Some(local);
        let mut app = App::connect(&way, &self.tls)?;
        watch(app.socket());
        let first = [head.bytes(), rest].concat();
        match exchange(browser, &mut app, first, &asked, &renew) {
            Ok(false) => {
                browser.socket.set_nonblocking(false)?;
                reply(browser, "502 Bad Gateway", "")?;
            }
            Err(_) => {
                let _ = browser.socket.shutdown(Shutdown::Both);
            }
            _ => {}
        }
        Ok(true)
    }
}

fn probe_status(answer: &Head) -> &'static str {
    match answer.first.get(9..12).unwrap_or_default() {
        b"400" | b"421" => "421 Misdirected Request",
        b"401" | b"403" => "403 Forbidden",
        b"204" | b"205" => "502 Bad Gateway",
        b"405" | b"501" | [b'2' | b'3', _, _] => "204 No Content",
        _ => "502 Bad Gateway",
    }
}

fn reply(browser: &mut Browser<'_>, status: &str, extra: &str) -> io::Result<()> {
    let body = if status.starts_with("204") || status.starts_with("303") {
        ""
    } else {
        FAILED
    };
    write!(
        browser,
        "HTTP/1.1 {status}\r\n{extra}Connection: close\r\nCache-Control: no-store\r\nContent-Type: text/plain\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )
}

fn cookie<'a>(head: &'a Head, wanted: &str) -> Option<&'a str> {
    let mut values = head
        .lines
        .iter()
        .filter(|l| is(l, "cookie"))
        .flat_map(|l| value(l).split(|b| *b == b';'))
        .filter_map(|pair| std::str::from_utf8(pair.trim_ascii()).ok()?.split_once('='))
        .filter(|(k, _)| *k == wanted);
    let (_, token) = values.next()?;
    (values.next().is_none() && token.len() == 64).then_some(token)
}

fn valid(head: &Head, door: &Door) -> Option<u64> {
    let count = |key| head.lines.iter().filter(|l| is(l, key)).count();
    if head.find("host") != Some(door.host().as_bytes())
        || ["host", "content-length", "origin", "referer", "upgrade", "connection"]
            .iter()
            .any(|key| count(key) > 1)
        || head.lines.iter().any(|line| {
            name(line).is_empty()
                || !name(line).iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-')
                || value(line).iter().any(|b| b.is_ascii_control() && *b != b'\t')
                || is(line, "transfer-encoding")
                || is(line, "trailer")
                || (is(line, "authorization") && starts(value(line), "OrbisSession"))
        })
    {
        return None;
    }
    match head.find("content-length") {
        Some(v) if v.iter().all(u8::is_ascii_digit) => std::str::from_utf8(v).ok()?.parse().ok(),
        Some(_) => None,
        None => Some(0),
    }
}

pub(super) struct Local {
    pub remaining: u64,
    source: String,
    origin: String,
    ip: Ipv4Addr,
    port: u16,
}

impl Local {
    fn request(&self, head: &mut Head, mode: Mode) {
        if mode == Mode::Window {
            return;
        }
        head.lines.retain(|l| !starts(name(l), "x-forwarded-"));
        head.drop(&["host", "forwarded", "x-real-ip"]);
        head.add("Host", self.source.split_once("://").unwrap().1.as_bytes());
        if mode == Mode::PublishedHttps {
            head.add("X-Forwarded-Proto", b"https");
        }
        head.lines.retain_mut(|line| {
            if is(line, "origin") || is(line, "referer") {
                let Some(rest) = value(line).strip_prefix(self.origin.as_bytes()) else {
                    return false;
                };
                *line = [name(line), b": ", self.source.as_bytes(), rest].concat();
            }
            true
        });
    }

    fn destination(line: &[u8]) -> Option<(&[u8], bool)> {
        let mut url = value(line);
        let mut quoted = false;
        if is(line, "refresh") {
            let separator = url.iter().position(|b| *b == b';')?;
            url = url[separator + 1..].trim_ascii_start();
            if starts(url, "url") {
                url = url[3..].trim_ascii_start().strip_prefix(b"=")?.trim_ascii_start();
            }
            if matches!(url.first(), Some(b'\'' | b'"')) {
                quoted = url.len() > 1 && url.first() == url.last();
                url = &url[1..];
            }
        } else if !is(line, "location") && !is(line, "content-location") {
            return None;
        }
        Some((url, quoted))
    }

    fn mapped_path<'a>(&self, url: &'a [u8], quoted: bool) -> Option<&'a [u8]> {
        let host = self.origin.split_once("://").unwrap().1;
        let name = host.split_once(':').unwrap().0;
        let source = self.source.split_once("://").unwrap().1;
        let authority = if starts(url, "http://") {
            &url[7..]
        } else if starts(url, "https://") {
            &url[8..]
        } else {
            url.strip_prefix(b"//")?
        };
        let end = authority
            .iter()
            .position(|b| b"/?#".contains(b))
            .unwrap_or(authority.len() - usize::from(quoted));
        let address = &authority[..end];
        [
            host,
            source,
            &format!("{}:{}", self.ip, self.port),
            &format!("{name}:{}", self.port),
        ]
        .iter()
        .any(|candidate| address.eq_ignore_ascii_case(candidate.as_bytes()))
        .then_some(&authority[end..])
    }

    fn status(&self, answer: &Head) -> &'static str {
        let status = probe_status(answer);
        if status == "204 No Content"
            && self.origin.starts_with("https://")
            && answer.lines.iter().any(|line| {
                !is(line, "content-location")
                    && Self::destination(line)
                        .is_some_and(|(url, quoted)| starts(url, "http:") && self.mapped_path(url, quoted).is_none())
            })
        {
            return "422 Unprocessable Content";
        }
        status
    }

    pub fn redirect(&self, line: Vec<u8>) -> Vec<u8> {
        if let Some((url, quoted)) = Self::destination(&line)
            && let Some(rest) = self.mapped_path(url, quoted)
        {
            let offset = line.trim_ascii_end().len() - url.len();
            return [&line[..offset], self.origin.as_bytes(), rest].concat();
        }
        line
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::{Fake, Folder};
    use std::thread;

    #[test]
    fn never_send_an_unverified_origin_in_a_host_header() {
        let mut target = door(21001, 8080).target;
        assert!(target.valid_source());
        for wrong in [
            "https://127.0.0.1:8080",
            "http://127.0.0.1:8090",
            "http://other.test:8080",
            "http://127.0.0.1:8080\r\nHost: other.test",
        ] {
            target.source = wrong.into();
            assert!(!target.valid_source());
        }
    }

    #[test]
    fn send_only_the_accepted_scheme_hint_and_reject_unmapped_http_redirects() {
        let local = Local {
            remaining: 0,
            source: "http://10.1.2.3:8080".into(),
            origin: "https://home.lan:21000".into(),
            ip: "10.1.2.3".parse().unwrap(),
            port: 8080,
        };
        let mut head = Head::parse(b"GET / HTTP/1.1\r\nHost: home.lan:21000\r\nReferer: https://home.lan/\r\nX-Forwarded-For: forged\r\nX-Forwarded-Proto: http\r\nX-Real-IP: forged\r\n").unwrap();
        local.request(&mut head, Mode::PublishedHttps);
        assert_eq!(head.find("host"), Some(&b"10.1.2.3:8080"[..]));
        assert_eq!(head.find("x-forwarded-proto"), Some(&b"https"[..]));
        assert_eq!(head.lines.len(), 2);
        for (line, status) in [
            ("Location: http://10.1.2.3:8080/home", "204"),
            ("Location: https://login.test/home", "204"),
            ("Location: http://login.test/home", "422"),
            ("Refresh: 0; URL='http://other.test/'", "422"),
        ] {
            let response = Head::parse(format!("HTTP/1.1 302 Found\r\n{line}\r\n\r\n").as_bytes()).unwrap();
            assert!(local.status(&response).starts_with(status));
        }
    }

    #[test]
    fn retry_only_a_refused_address_and_remember_only_an_accepted_mode() {
        let mut door = door(21001, 8080);
        door.target.https = true;
        let run = |codes: &[u16], expected: &[Mode], result: &str| {
            let mut seen = Vec::new();
            let status = door
                .probe(|mode| {
                    let code = codes[seen.len()];
                    seen.push(mode);
                    Head::parse(format!("HTTP/1.1 {code} Response\r\n\r\n").as_bytes()).map(|head| probe_status(&head))
                })
                .unwrap();
            assert!(status.starts_with(result));
            assert_eq!(seen, expected);
        };
        use Mode::*;
        run(&[200], &[Window], "204");
        run(&[500], &[Window], "502");
        run(&[403, 403, 401], &[Window, PublishedHttps, Published], "403");
        run(&[400, 302], &[Window, PublishedHttps], "204");
        run(&[200], &[PublishedHttps], "204");
        run(&[400, 421, 200], &[PublishedHttps, Window, Published], "204");
        run(&[200], &[Published], "204");
        run(&[400, 200], &[Published, Window], "204");
    }

    #[test]
    fn translate_only_the_published_authority_in_redirects_and_refresh() {
        let local = Local {
            remaining: 0,
            source: "http://10.1.2.3:8080".into(),
            origin: "https://home.lan:21000".into(),
            ip: "10.1.2.3".parse().unwrap(),
            port: 8080,
        };
        for (line, expected) in [
            (
                "Location: http://10.1.2.3:8080/login",
                "Location: https://home.lan:21000/login",
            ),
            (
                "Content-Location: //10.1.2.3:8080/a",
                "Content-Location: https://home.lan:21000/a",
            ),
            (
                "Location: HTTPS://10.1.2.3:8080?b",
                "Location: https://home.lan:21000?b",
            ),
            (
                "Refresh: 5; Url = 'http://10.1.2.3:8080/start?q=x'",
                "Refresh: 5; Url = 'https://home.lan:21000/start?q=x'",
            ),
            (
                "Refresh: 0;url=//home.lan:8080#p",
                "Refresh: 0;url=https://home.lan:21000#p",
            ),
        ] {
            assert_eq!(local.redirect(line.as_bytes().to_vec()), expected.as_bytes());
        }
        for untouched in [
            "Location: http://10.1.2.3:8080@outside.test/",
            "Refresh: 0;url=https://other.test/?http://10.1.2.3:8080",
            "Location: /login",
            "Location: http://10.1.2.3:80801/",
            "Link: http://10.1.2.3:8080/",
        ] {
            assert_eq!(local.redirect(untouched.as_bytes().to_vec()), untouched.as_bytes());
        }
    }

    #[test]
    fn tab_mode_preserves_the_login_origin_for_websockets_and_drops_proxy_identity() {
        let root = Folder::new("window-fallback");
        let app = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = app.local_addr().unwrap().port();
        let core = TcpListener::bind("127.93.52.175:3000").unwrap();
        let (_fake, windows) = fixture(&root, port, "127.93.52.175");
        let entrance = TcpListener::bind("127.0.0.1:0").unwrap();
        let at = entrance.local_addr().unwrap();
        let door = Arc::new(door(at.port(), port));
        let ticket = door.issue(secret().unwrap()).unwrap()["ticket"].text().to_string();
        let (token, _) = door.redeem(&ticket, at.ip()).unwrap();
        let gate = format!("{}={token}", door.cookie());
        thread::spawn(move || windows.listen(entrance, door));
        let check = thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = core.accept().unwrap();
                read_head(&mut stream).unwrap();
                write!(stream, "HTTP/1.1 204 OK\r\nConnection: close\r\n\r\n").unwrap();
            }
        });
        let upstream = thread::spawn(move || {
            let receive = || {
                let (mut stream, _) = app.accept().unwrap();
                let (head, _) = read_head(&mut stream).unwrap();
                (stream, head)
            };
            let (mut first, head) = receive();
            assert_eq!(head.find("host"), Some(at.to_string().as_bytes()));
            assert!(head.find("x-forwarded-for").is_some());
            write!(first, "HTTP/1.1 400 Bad Request\r\n\r\n").unwrap();
            for index in 0..3 {
                let (mut stream, head) = receive();
                assert_eq!(head.find("host"), Some(format!("127.0.0.1:{port}").as_bytes()));
                assert!(
                    !head
                        .lines
                        .iter()
                        .any(|l| starts(name(l), "x-forwarded-") || is(l, "forwarded") || is(l, "x-real-ip"))
                );
                if index == 0 {
                    assert!(head.first.starts_with(b"HEAD / "));
                    assert_eq!(head.find("cookie"), None);
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nSet-Cookie: sid=probe; HttpOnly; Path=/\r\nSet-Cookie: colour=blue\r\n\r\n"
                    )
                    .unwrap();
                } else {
                    assert_eq!(head.find("origin"), Some(format!("http://127.0.0.1:{port}").as_bytes()));
                    assert_eq!(
                        head.find("referer"),
                        Some(format!("http://127.0.0.1:{port}/app?q=1").as_bytes())
                    );
                    if index == 1 {
                        assert!(head.first.starts_with(b"POST /login "));
                        assert_eq!(head.find("cookie"), Some(&b"colour=gold"[..]));
                        write!(stream, "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/home\r\nSet-Cookie: sid=yes; Domain=outside.test; HttpOnly; SameSite=Strict\r\n\r\n").unwrap();
                    } else {
                        assert!(head.upgrades());
                        assert_eq!(head.find("cookie"), Some(&b"sid=yes"[..]));
                        write!(
                            stream,
                            "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nhello"
                        )
                        .unwrap();
                    }
                }
            }
        });
        let call = |request: &str| {
            let mut stream = TcpStream::connect(at).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            write!(stream, "{request}\r\nHost: {at}\r\nCookie: {gate}\r\nX-Forwarded-For: forged\r\nForwarded: forged\r\nX-Real-IP: forged\r\nX-Forwarded-Bad: forged\r\n\r\n").unwrap();
            let mut text = String::new();
            stream.read_to_string(&mut text).unwrap();
            text
        };
        assert!(
            call("HEAD /.well-known/orbis-window HTTP/1.1\r\nCookie: sid=direct\r\nOrigin: http://127.0.0.1:35557")
                .starts_with("HTTP/1.1 204")
        );
        let headers = format!("Origin: http://{at}\r\nReferer: http://{at}/app?q=1");
        let response = call(&format!(
            "POST /login HTTP/1.1\r\n{headers}\r\nCookie: sid=direct; colour=gold\r\nContent-Length: 0"
        ));
        assert!(response.contains(&format!("Location: http://{at}/home")));
        assert!(response.contains(&format!("sid~{}=yes; HttpOnly; SameSite=Strict", at.port())));
        assert!(!response.contains("outside.test"));
        let response = call(&format!(
            "GET /socket HTTP/1.1\r\n{headers}\r\nCookie: sid~{}=yes\r\nUpgrade: websocket\r\nConnection: Upgrade",
            at.port()
        ));
        assert!(
            response.starts_with("HTTP/1.1 101") && response.ends_with("hello"),
            "{response}"
        );
        check.join().unwrap();
        upstream.join().unwrap();
    }

    fn door(port: u16, app: u16) -> Door {
        Door {
            port,
            tls: None,
            permits: Mutex::default(),
            mode: Mutex::default(),
            private_cookies: Mutex::default(),
            target: Target {
                container: "a".repeat(64),
                ip: Ipv4Addr::LOCALHOST,
                port: app,
                secure: false,
                dashboard: 35557,
                https: false,
                hostname: "127.0.0.1".into(),
                source: format!("http://127.0.0.1:{app}"),
                path: "/".into(),
            },
        }
    }

    #[test]
    fn a_rejected_window_address_never_looks_ready() {
        for (code, expected) in [
            (400, "421"),
            (401, "403"),
            (403, "403"),
            (421, "421"),
            (502, "502"),
            (200, "204"),
            (302, "204"),
            (405, "204"),
        ] {
            let head = Head::parse(format!("HTTP/1.1 {code} Response\r\n\r\n").as_bytes()).unwrap();
            assert!(probe_status(&head).starts_with(expected));
        }
    }

    #[test]
    fn neither_tickets_nor_cookies_travel_between_apps_or_devices() {
        let (a, b) = (door(21001, 8080), door(21002, 8081));
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let key = secret().unwrap();
        let ticket = a.issue(key.clone()).unwrap()["ticket"].text().to_owned();
        assert!(b.redeem(&ticket, ip).is_none());
        let (token, _) = a.redeem(&ticket, ip).unwrap();
        assert!(a.redeem(&ticket, ip).is_none());
        assert!(a.redeem(&token, ip).is_none());
        assert!(b.lookup(&token, ip).is_none());
        assert!(a.lookup(&token, "10.1.1.2".parse().unwrap()).is_none());
        assert_eq!(a.lookup(&token, ip), Some(key.clone()));
        let expired = a.issue(key).unwrap()["ticket"].text().to_owned();
        for permit in locked(&a.permits).values_mut() {
            permit.until = Instant::now();
        }
        assert!(a.redeem(&expired, ip).is_none());
        assert!(a.lookup(&token, ip).is_none());
    }

    #[test]
    fn require_a_published_tcp_binding_at_this_interface() {
        let ip = "10.1.2.3".parse().unwrap();
        for (address, expected) in [
            ("127.0.0.1", false),
            ("10.1.2.4", false),
            ("::", false),
            ("0.0.0.0", true),
            ("10.1.2.3", true),
        ] {
            let mut info = json!({"State":{"Running":true},"NetworkSettings":{"Ports":{"8080/tcp":[{"HostIp":address,"HostPort":"8096"}]}}});
            assert_eq!(published(&info, ip, 8096, None), expected);
            assert!(!published(&info, ip, 8097, None));
            assert!(!published(&info, ip, 8096, Some("80/tcp")));
            info["State"]["Running"] = false.into();
            assert!(!published(&info, ip, 8096, None));
        }
    }

    fn details(port: u16) -> Value {
        json!({"Id":"a".repeat(64),"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"0.0.0.0","HostPort":port.to_string()}]}}})
    }
    fn fixture(root: &Folder, app: u16, core: &str) -> (Fake, Arc<Windows>) {
        let id = "a".repeat(64);
        let fake = Fake::new(root, &[CORE, PROXY, &id]);
        locked(&fake.details).insert(id, details(app));
        locked(&fake.details).insert(PROXY.into(), details(35557));
        locked(&fake.details).insert(
            CORE.into(),
            json!({"NetworkSettings":{"Networks":{"main":{"IPAddress":core}}}}),
        );
        let windows = Windows {
            root: None,
            file: root.join("ports.json"),
            docker: fake.docker(),
            doors: Mutex::default(),
            clients: AtomicUsize::new(0),
            tls: trusting(),
        };
        (fake, Arc::new(windows))
    }

    #[test]
    fn authorizes_before_connecting_and_follows_sign_out_and_removal() {
        let root = Folder::new("local-window");
        let app = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = app.local_addr().unwrap().port();
        let core = TcpListener::bind("127.93.52.174:3000").unwrap();
        let (fake, windows) = fixture(&root, port, "127.93.52.174");
        let entrance = TcpListener::bind("127.0.0.1:0").unwrap();
        let at = entrance.local_addr().unwrap();
        let door = Arc::new(door(at.port(), port));
        let ticket = door.issue(secret().unwrap()).unwrap()["ticket"].text().to_string();
        let other = door.issue(secret().unwrap()).unwrap()["ticket"].text().to_string();
        let (token, _) = door.redeem(&other, at.ip()).unwrap();
        let other_gate = format!("{}={token}", door.cookie());
        thread::spawn(move || windows.listen(entrance, door));
        let call = |request: String| {
            let mut client = TcpStream::connect(at).unwrap();
            client.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            client.write_all(request.as_bytes()).unwrap();
            let mut text = String::new();
            client.read_to_string(&mut text).unwrap();
            text
        };
        let request = |extra: &str| call(format!("GET / HTTP/1.1\r\nHost: {at}\r\n{extra}\r\n"));
        assert!(request("").starts_with("HTTP/1.1 403"));
        let check = thread::spawn(move || {
            for status in ["204 OK", "204 OK", "403 Forbidden"] {
                let (mut stream, _) = core.accept().unwrap();
                let (head, _) = read_head(&mut stream).unwrap();
                assert!(head.find("x-orbis-window-key").is_some());
                write!(stream, "HTTP/1.1 {status}\r\nConnection: close\r\n\r\n").unwrap();
            }
        });
        let exchange = || {
            call(format!(
                "POST /.well-known/orbis-window HTTP/1.1\r\nHost: {at}\r\nOrigin: http://127.0.0.1:35557\r\nContent-Length: 64\r\n\r\n{ticket}"
            ))
        };
        let proxied = call(format!(
            "POST /.well-known/orbis-window HTTP/1.1\r\nHost: {at}\r\nOrigin: http://127.0.0.1:35557\r\nForwarded: for=10.0.0.9\r\nContent-Length: 64\r\n\r\n{ticket}"
        ));
        assert!(proxied.starts_with("HTTP/1.1 403"));
        assert!(proxied.contains("Access-Control-Allow-Origin: http://127.0.0.1:35557"));
        let answer = exchange();
        assert!(answer.contains("HttpOnly; SameSite=Strict"), "{answer}");
        let gate = answer.split_once("Set-Cookie: ").unwrap().1.split(';').next().unwrap();
        assert!(exchange().starts_with("HTTP/1.1 403"));
        for extra in [
            "Host: bad",
            "X_Forwarded_For: bad",
            "Transfer-Encoding: chunked",
            "Content-Length: 0\r\nContent-Length: 2",
            "Host : bad",
        ] {
            assert!(request(&format!("Cookie: {gate}\r\n{extra}\r\n")).starts_with("HTTP/1.1 403"));
        }
        app.set_nonblocking(true).unwrap();
        assert!(app.accept().is_err());
        app.set_nonblocking(false).unwrap();
        let upstream = thread::spawn(move || {
            let (mut stream, _) = app.accept().unwrap();
            let (head, _) = read_head(&mut stream).unwrap();
            assert_eq!(head.find("cookie"), Some(&b"plain=ok"[..]));
            assert_eq!(head.find("host"), Some(at.to_string().as_bytes()));
            assert_eq!(head.find("x-forwarded-for"), Some(&b"127.0.0.1"[..]));
            assert_eq!(head.find("x-forwarded-proto"), Some(&b"http"[..]));
            assert_eq!(head.find("x-forwarded-host"), Some(at.to_string().as_bytes()));
            assert!(!String::from_utf8(head.bytes()).unwrap().contains("forged"));
            write!(stream,"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/sign-in\r\nX-Frame-Options: DENY\r\nSet-Cookie: runtipi-sid=wrong\r\nSet-Cookie: orbis-window-123=wrong\r\nSet-Cookie: login=ok; HttpOnly; Domain=example.test\r\n\r\n").unwrap();
        });
        let answer = request(&format!(
            "Cookie: {gate}; orbis-window-123=secret; runtipi-sid=secret; plain=ok\r\nX-Forwarded-For: forged\r\nX-Forwarded-Host: forged\r\nX-Real-IP: forged\r\nForwarded: forged\r\n"
        ));
        assert!(answer.contains(&format!("Location: http://{at}/sign-in")), "{answer}");
        assert!(answer.contains("frame-ancestors http://127.0.0.1:35557"));
        assert!(answer.contains(&format!("login~{}=ok", at.port())));
        assert!(!answer.contains("wrong") && !answer.contains("DENY") && !answer.contains("example.test"));
        upstream.join().unwrap();
        assert!(request(&format!("Cookie: {gate}\r\n")).starts_with("HTTP/1.1 403"));
        check.join().unwrap();
        locked(&fake.running).clear();
        assert!(request(&format!("Cookie: {other_gate}\r\n")).starts_with("HTTP/1.1 403"));
    }
}
