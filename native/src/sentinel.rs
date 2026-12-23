//! The half of Sentinel people see. It has no privileges: it shows the recovery page, answers local status reads
//! and passes button presses to the guard, which checks the operator itself.

use std::io;
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::guard::problem;
use crate::http::{self, Deadline, Request, Response};
use crate::observer::Observer;
use crate::telemetry::Telemetry;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
const API: &str = "/sentinel/api/v1/";
const MAX_CONNECTIONS: usize = 64;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Entrance {
    /// The local socket that Host and the dashboard use.
    Inside,
    /// Behind the proxy, which sends everything here while the dashboard is gone.
    Proxy,
    /// Sentinel holds the server's own address because the proxy is down.
    Door,
}

pub struct Sentinel {
    pub guard: PathBuf,
    pub telemetry: Telemetry,
    pub observer: Observer,
    connections: AtomicUsize,
}

/// The page is part of the program and stays in its file-backed memory.
static PAGE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/page.gz"));
const POLICY: &str = include_str!(concat!(env!("OUT_DIR"), "/policy"));

impl Sentinel {
    pub fn new(guard: PathBuf, observer: Observer) -> Self {
        Self {
            guard,
            telemetry: Telemetry::new("/proc", "/sys"),
            observer,
            connections: AtomicUsize::new(0),
        }
    }

    fn page(status: u16) -> Response {
        Response::new(status, "text/html; charset=utf-8", PAGE.to_vec())
            .with("Content-Encoding", "gzip")
            .with("Content-Security-Policy", POLICY)
            .with("Referrer-Policy", "no-referrer")
            .with("X-Orbis-Console", "sentinel")
    }

    fn local(&self, name: &str) -> Response {
        let value = match name {
            "health" => json!({
                "schema": "orbis-sentinel.health.v1", "state": "ready", "version": VERSION, "protocolVersion": 1,
            }),
            "status" => json!({
                "schema": "orbis-sentinel.status.v1", "protocolVersion": 1,
                "components": {
                    "orbis": self.observer.orbis(),
                    "sentinel": { "installedVersion": VERSION, "availableVersion": null, "state": "healthy" },
                },
            }),
            "progress" => self.observer.progress(),
            "system-readings" => self.telemetry.readings(),
            _ => return Response::json(404, &json!({ "error": "request failed" })),
        };
        Response::json(200, &value)
    }

    fn act(&self, request: &Request, name: &str, from: &str) -> Response {
        let write = request.method == "POST";
        let known = matches!(name, "status" | "unlock") && !write
            || matches!(name, "unlock" | "session" | "lock" | "control" | "status" | "wake") && write;
        if !known {
            return problem(404, "Not found");
        }
        let foreign = request
            .header("sec-fetch-site")
            .is_some_and(|site| !matches!(site, "same-origin" | "none"));
        let kind = request.header("content-type").unwrap_or_default();
        if foreign || (write && !kind.starts_with("application/json")) {
            return problem(403, "Open Sentinel from this server.");
        }
        let Ok(body) = write.then(|| request.json()).transpose() else {
            return problem(400, "Send one request.");
        };
        let target = format!("/{name}");
        let timeout = Duration::from_secs(65);
        match http::call(
            &self.guard,
            &request.method,
            &target,
            &[(crate::guard::FROM, from)],
            body.as_ref(),
            1 << 20,
            timeout,
        ) {
            Ok(reply) if reply.status == 204 => Response::empty(204),
            Ok(reply) => Response {
                body: reply.body,
                ..Response::json(reply.status, &Value::Null)
            },
            Err(_) => problem(503, "Sentinel is starting. Try again in a moment."),
        }
    }

    pub fn respond(&self, request: &Request, entrance: Entrance, peer: Option<IpAddr>) -> Response {
        let read = matches!(request.method.as_str(), "GET" | "HEAD");
        if let Some(name) = request.path.strip_prefix("/recovery/api/") {
            return self.act(request, name, &visitor(request, entrance, peer));
        }
        if let Some(name) = request.path.strip_prefix(API).filter(|_| entrance == Entrance::Inside) {
            return if read { self.local(name) } else { Response::empty(405) };
        }
        if matches!(request.path.as_str(), "/recovery" | "/recovery/") {
            return if read { Self::page(200) } else { Response::empty(405) };
        }
        if entrance != Entrance::Inside {
            let page = request
                .header("accept")
                .is_none_or(|kinds| kinds.contains("text/html") || kinds == "*/*");
            if read && page && !request.path.starts_with("/api/") {
                return Self::page(503);
            }
            let away = problem(503, "Orbis is not running.").with("X-Orbis-Console", "sentinel");
            // Open dashboards leave for the wake page instead of reporting an outage.
            return if std::path::Path::new(crate::power::ASLEEP).exists() {
                away.with("X-Orbis-Suspended", "1")
            } else {
                away
            };
        }
        Response::json(404, &json!({ "error": "request failed" }))
    }

    fn serve(&self, stream: &mut impl Deadline, entrance: Entrance, peer: Option<IpAddr>) {
        let read = Request::read(stream, 8192, Instant::now() + Duration::from_secs(5));
        let deadline = || Instant::now() + Duration::from_secs(20);
        let _ = match read {
            Ok(request) => {
                let response = self.respond(&request, entrance, peer);
                response.write(stream, request.method == "HEAD", deadline())
            }
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                Response::json(400, &json!({ "error": "request failed" })).write(stream, false, deadline())
            }
            Err(_) => Ok(()),
        };
    }

    /// Runs one connection on its own thread, refusing more than the server can comfortably hold.
    fn spawn(self: &Arc<Self>, open: impl FnOnce(&Self) + Send + 'static) {
        struct Slot(Arc<Sentinel>);
        impl Drop for Slot {
            fn drop(&mut self) {
                self.0.connections.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let slot = Slot(Arc::clone(self));
        if self.connections.fetch_add(1, Ordering::SeqCst) < MAX_CONNECTIONS {
            let _ = std::thread::Builder::new()
                .stack_size(256 * 1024)
                .spawn(move || open(&slot.0));
        }
    }

    pub fn inside(self: &Arc<Self>, listener: std::os::unix::net::UnixListener) -> io::Result<()> {
        loop {
            match listener.accept() {
                Ok((mut stream, _)) => self.spawn(move |sentinel| sentinel.serve(&mut stream, Entrance::Inside, None)),
                Err(error) => retry(error)?,
            }
        }
    }

    pub fn outside(
        self: &Arc<Self>,
        listener: &std::net::TcpListener,
        tls: Option<Arc<rustls::ServerConfig>>,
        entrance: Entrance,
    ) -> io::Result<()> {
        loop {
            match listener.accept() {
                Ok((stream, peer)) => {
                    let (tls, peer) = (tls.clone(), Some(peer.ip()));
                    self.spawn(move |sentinel| match tls.map(rustls::ServerConnection::new) {
                        None => sentinel.serve(&mut { stream }, entrance, peer),
                        Some(Ok(connection)) => {
                            sentinel.serve(
                                &mut Secure(rustls::StreamOwned::new(connection, stream)),
                                entrance,
                                peer,
                            );
                        }
                        Some(Err(_)) => {}
                    });
                }
                Err(error) => retry(error)?,
            }
        }
    }
    /// Every new proxy has a new network, so the listener from the previous one is replaced.
    fn enter(self: &Arc<Self>, current: &mut Option<std::net::TcpListener>) {
        let Ok(listener) = crate::entrance::request(&self.guard) else {
            return;
        };
        let Ok(own) = listener.try_clone() else { return };
        if let Some(old) = current.replace(own) {
            // Wakes the thread that still waits on it.
            unsafe { libc::shutdown(std::os::fd::AsRawFd::as_raw_fd(&old), libc::SHUT_RDWR) };
        }
        let sentinel = Arc::clone(self);
        std::thread::spawn(move || sentinel.outside(&listener, None, Entrance::Proxy));
    }

    /// Watches the proxy by holding one quiet connection to it. The kernel wakes this thread the moment it dies.
    pub fn watch_proxy(self: &Arc<Self>, address: SocketAddr) -> ! {
        let mut entrance = None;
        const FIRST_RETRY: Duration = Duration::from_secs(60);
        let ask = |hung: bool| {
            let body = json!({ "hung": hung });
            let limit = Duration::from_secs(60);
            http::call(&self.guard, "POST", "/door", &[], Some(&body), 65536, limit)
                .is_ok_and(|reply| reply.json().is_ok_and(|value| value["open"] == true))
        };
        let (mut refused, mut silent) = (0, 0);
        // While Sentinel stands in, the proxy gets another chance now and then without anyone pressing a button.
        let mut standing_in: Option<(Instant, Duration)> = None;
        loop {
            if let Some((_, pause)) = standing_in.filter(|(since, pause)| since.elapsed() >= *pause) {
                standing_in = ask(false).then(|| (Instant::now(), (pause * 2).min(Duration::from_secs(900))));
            }
            match hold(address, || self.enter(&mut entrance)) {
                Proxy::Answered => {
                    (refused, silent) = (0, 0);
                    continue;
                }
                // A closed port is certain. Silence may only be a slow server, so it gets longer.
                Proxy::Refused => {
                    (refused, silent) = (refused + 1, 0);
                    std::thread::sleep(Duration::from_millis(100));
                }
                Proxy::Silent => {
                    (refused, silent) = (0, silent + 1);
                    std::thread::sleep(Duration::from_secs(1));
                }
            }
            if refused < 3 && silent < 2 {
                continue;
            }
            if ask(silent >= 3) {
                standing_in.get_or_insert((Instant::now(), FIRST_RETRY));
                (refused, silent) = (0, 0);
            } else {
                std::thread::sleep(Duration::from_millis(500));
            }
        }
    }
}

/// Whose guesses count together. Only the proxy may speak for somebody else, and it adds the address it saw last.
fn visitor(request: &Request, entrance: Entrance, peer: Option<IpAddr>) -> String {
    let told = (entrance != Entrance::Door)
        .then(|| {
            request
                .header("x-forwarded-for")?
                .rsplit(',')
                .next()?
                .trim()
                .parse()
                .ok()
        })
        .flatten();
    match told.or(peer) {
        // One customer of a provider has at least a whole /64.
        Some(IpAddr::V6(address)) if address.to_ipv4_mapped().is_none() => {
            let parts = address.segments();
            format!("{:x}:{:x}:{:x}:{:x}", parts[0], parts[1], parts[2], parts[3])
        }
        Some(address) => address.to_canonical().to_string(),
        None => String::new(),
    }
}

struct Secure(rustls::StreamOwned<rustls::ServerConnection, TcpStream>);

impl io::Read for Secure {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.0.read(buffer)
    }
}

impl io::Write for Secure {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.0.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

impl Deadline for Secure {
    fn limit(&self, remaining: Duration) -> io::Result<()> {
        self.0.sock.limit(remaining)
    }
}

impl Drop for Secure {
    fn drop(&mut self) {
        self.0.conn.send_close_notify();
        let _ = self.0.conn.write_tls(&mut self.0.sock);
    }
}

fn retry(error: io::Error) -> io::Result<()> {
    match error.raw_os_error() {
        Some(libc::EMFILE | libc::ENFILE | libc::ENOBUFS | libc::ENOMEM) => {
            std::thread::sleep(Duration::from_millis(200));
            Ok(())
        }
        Some(libc::ECONNABORTED | libc::EINTR | libc::EPROTO) => Ok(()),
        _ => Err(error),
    }
}

#[derive(PartialEq, Eq)]
enum Proxy {
    Answered,
    Refused,
    Silent,
}

fn hold(address: SocketAddr, connected: impl FnOnce()) -> Proxy {
    use std::io::{Read, Write};
    let mut stream = match TcpStream::connect_timeout(&address, Duration::from_secs(2)) {
        Ok(stream) => stream,
        Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => return Proxy::Refused,
        Err(_) => return Proxy::Silent,
    };
    // Traefik answers this itself, so a stuck dashboard behind it never looks like a stuck proxy.
    let answers = |stream: &mut TcpStream| {
        let mut buffer = [0; 2048];
        let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
        let asked = stream.write_all(b"OPTIONS * HTTP/1.1\r\nHost: localhost\r\n\r\n");
        asked.and_then(|()| stream.read(&mut buffer))
    };
    match answers(&mut stream) {
        Ok(1..) => {}
        // The port is still forwarded, but whatever was behind it is gone.
        Ok(0) => return Proxy::Refused,
        Err(error) if error.kind() == io::ErrorKind::ConnectionReset => return Proxy::Refused,
        Err(_) => return Proxy::Silent,
    }
    connected();
    let started = Instant::now();
    loop {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
        match stream.read(&mut [0; 2048]) {
            Ok(1..) => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                if !answers(&mut stream).is_ok_and(|count| count > 0) {
                    return Proxy::Answered;
                }
            }
            _ => break,
        }
    }
    if started.elapsed() < Duration::from_millis(500) && TcpStream::connect(address).is_ok() {
        // This server closes every connection, so ask again only now and then.
        std::thread::sleep(Duration::from_secs(3));
    }
    Proxy::Answered
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::unix::net::UnixStream;

    fn sentinel() -> Sentinel {
        Sentinel::new("/nonexistent/guard.sock".into(), Observer::default())
    }

    fn request(raw: &str) -> Request {
        let (mut client, mut server) = UnixStream::pair().unwrap();
        client.write_all(raw.as_bytes()).unwrap();
        Request::read(&mut server, 8192, Instant::now() + Duration::from_secs(1)).unwrap()
    }

    fn ask(raw: &str, entrance: Entrance) -> Response {
        sentinel().respond(&request(raw), entrance, None)
    }

    #[test]
    fn guesses_belong_to_the_address_the_proxy_saw() {
        let request = request("GET / HTTP/1.1\r\nX-Forwarded-For: 9.9.9.9, 192.0.2.4\r\n\r\n");
        let peer = Some("198.51.100.7".parse().unwrap());
        assert_eq!(visitor(&request, Entrance::Proxy, peer), "192.0.2.4");
        assert_eq!(visitor(&request, Entrance::Door, peer), "198.51.100.7");
        let one = visitor(&request, Entrance::Door, Some("2001:db8:1:2:3::4".parse().unwrap()));
        let other = visitor(&request, Entrance::Door, Some("2001:db8:1:2:ffff::9".parse().unwrap()));
        assert_eq!((one.as_str(), &one), ("2001:db8:1:2", &other));
        assert_eq!(
            visitor(&request, Entrance::Door, Some("::ffff:192.0.2.4".parse().unwrap())),
            "192.0.2.4"
        );
    }

    #[test]
    fn carries_its_own_page() {
        assert_eq!(PAGE[..2], [0x1f, 0x8b]);
        assert!(POLICY.contains("script-src 'sha256-"));
    }

    #[test]
    fn keeps_local_reads_off_the_network() {
        let read = "GET /sentinel/api/v1/status HTTP/1.1\r\nHost: x\r\n\r\n";
        assert_eq!(ask(read, Entrance::Inside).status, 200);
        assert_eq!(ask(read, Entrance::Door).status, 503);
        assert_eq!(ask("GET / HTTP/1.1\r\n\r\n", Entrance::Inside).status, 404);
    }

    #[test]
    fn the_door_always_leads_to_recovery() {
        let door = Entrance::Door;
        assert_eq!(ask("GET /apps HTTP/1.1\r\nAccept: text/html\r\n\r\n", door).status, 503);
        assert_eq!(ask("GET /recovery/ HTTP/1.1\r\n\r\n", door).status, 200);
        let health = ask("GET /api/health HTTP/1.1\r\n\r\n", door);
        assert_eq!((health.status, health.body.starts_with(b"{")), (503, true));
    }

    #[test]
    fn refuses_requests_from_other_sites() {
        let post = |extra: &str, entrance| {
            ask(
                &format!("POST /recovery/api/unlock HTTP/1.1\r\n{extra}Content-Length: 2\r\n\r\n{{}}"),
                entrance,
            )
            .status
        };
        let json = "Content-Type: application/json\r\n";
        assert_eq!(
            post(json, Entrance::Inside),
            503,
            "allowed, but there is no guard in this test"
        );
        assert_eq!(post("Content-Type: text/plain\r\n", Entrance::Inside), 403);
        assert_eq!(
            post(&format!("{json}Sec-Fetch-Site: cross-site\r\n"), Entrance::Inside),
            403
        );
        assert_eq!(
            ask("GET /recovery/api/door HTTP/1.1\r\n\r\n", Entrance::Inside).status,
            404
        );
    }
}
