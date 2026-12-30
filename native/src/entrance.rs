//! Sentinel's way in behind the proxy.
//!
//! The guard opens a listener on the loopback address of the proxy's own network and passes it to Sentinel. Only the
//! proxy can reach it, so there is no port, container or firewall rule to keep working. The routes live in a file, not
//! on the dashboard container, so they stay when the dashboard is gone.

use std::fs::File;
use std::io::{self, IoSlice, IoSliceMut};
use std::net::{Ipv4Addr, TcpListener};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

use crate::files;
use crate::http::refuse;
use crate::json::Json;

pub const ROUTES: &str = "traefik/dynamic/orbis-sentinel.yml";
const READ_BY_PROXY: &str = "/etc/traefik";
const PORT: u16 = 18_990;
const ACCEPTED: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
const SPACE: usize = unsafe { libc::CMSG_SPACE(size_of::<libc::c_int>() as u32) } as usize;

/// Where one of the proxy's own settings files is. Earlier versions gave some proxies a folder elsewhere, and what the
/// proxy does not read has no effect.
pub fn read_by_proxy(proxy: &Value, root: &Path, name: &str) -> PathBuf {
    let read = Path::new(READ_BY_PROXY).join(name);
    let mounts = proxy["Mounts"].each().filter_map(|mount| {
        let inside = read.strip_prefix(mount["Destination"].as_str()?).ok()?;
        Some((inside, Path::new(mount["Source"].as_str()?)))
    });
    let closest = mounts.min_by_key(|(inside, _)| inside.components().count());
    closest.map_or_else(
        || root.join("traefik").join(name),
        |(inside, source)| source.join(inside),
    )
}

pub fn routes_file(proxy: &Value, root: &Path) -> PathBuf {
    read_by_proxy(proxy, root, "dynamic/orbis-sentinel.yml")
}

/// Brings the routes in step with the names in the settings. The proxy notices by itself.
pub fn write_routes(proxy: &Value, root: &Path) -> io::Result<()> {
    let settings = root.join(".env");
    let host = |key| files::setting(&settings, key);
    let tailnet = crate::tailnet::Names::read(root).map(|names| names.host);
    let text = routes(
        host("DOMAIN").as_deref(),
        host("LOCAL_DOMAIN").as_deref(),
        tailnet.as_deref(),
    );
    let file = routes_file(proxy, root);
    if std::fs::read(&file).ok().as_deref() != Some(text.as_bytes()) {
        files::replace(&file, text.as_bytes(), 0o644)?;
    }
    Ok(())
}

/// Only a thread that is thrown away afterwards changes its network.
pub fn open(process: i64) -> io::Result<TcpListener> {
    let network = File::open(format!("/proc/{process}/ns/net"))?;
    std::thread::spawn(move || {
        if unsafe { libc::setns(network.as_raw_fd(), libc::CLONE_NEWNET) } != 0 {
            return Err(io::Error::last_os_error());
        }
        TcpListener::bind((Ipv4Addr::LOCALHOST, PORT))
    })
    .join()
    .map_err(|_| refuse("The proxy's network could not be opened"))?
}

fn message<'a>(data: &'a mut libc::iovec, control: &'a mut [u64; 4]) -> libc::msghdr {
    const { assert!(SPACE <= size_of::<[u64; 4]>()) };
    let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
    message.msg_iov = data;
    message.msg_iovlen = 1;
    message.msg_control = control.as_mut_ptr().cast();
    message.msg_controllen = SPACE as _;
    message
}

pub fn send(stream: &UnixStream, listener: &TcpListener) -> io::Result<()> {
    hand_over(stream, ACCEPTED, listener.as_fd())
}

/// Gives another process something that is open here, together with a few bytes.
pub fn hand_over(stream: &UnixStream, bytes: &[u8], open: BorrowedFd) -> io::Result<()> {
    let mut control = [0; 4];
    let mut data = IoSlice::new(bytes);
    let message = message(unsafe { &mut *(&raw mut data).cast() }, &mut control);
    let sent = unsafe {
        let header = libc::CMSG_FIRSTHDR(&message);
        (*header).cmsg_level = libc::SOL_SOCKET;
        (*header).cmsg_type = libc::SCM_RIGHTS;
        (*header).cmsg_len = libc::CMSG_LEN(size_of::<libc::c_int>() as u32) as _;
        libc::CMSG_DATA(header)
            .cast::<libc::c_int>()
            .write_unaligned(open.as_raw_fd());
        libc::sendmsg(stream.as_raw_fd(), &message, libc::MSG_NOSIGNAL)
    };
    if sent == bytes.len() as isize {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Asks the guard for the listener that belongs to the proxy running now.
pub fn request(guard: &Path) -> io::Result<TcpListener> {
    use std::io::Write;
    let mut stream = crate::http::connect(guard, std::time::Instant::now() + Duration::from_secs(10))?;
    stream.write_all(b"POST /entrance HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n")?;
    Ok(take_over(&stream, &mut [0; 1024])?.into())
}

/// Takes what another process hands over.
pub fn take_over(stream: &UnixStream, bytes: &mut [u8]) -> io::Result<OwnedFd> {
    let mut control = [0; 4];
    let mut data = IoSliceMut::new(bytes);
    let mut message = message(unsafe { &mut *(&raw mut data).cast() }, &mut control);
    let count = unsafe { libc::recvmsg(stream.as_raw_fd(), &mut message, libc::MSG_CMSG_CLOEXEC) };
    if count <= 0 {
        return Err(io::Error::last_os_error());
    }
    let header = unsafe { libc::CMSG_FIRSTHDR(&message) };
    if header.is_null() || unsafe { (*header).cmsg_type } != libc::SCM_RIGHTS {
        return Err(io::ErrorKind::NotConnected.into());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(libc::CMSG_DATA(header).cast::<libc::c_int>().read_unaligned()) })
}

pub fn is_host(name: &str) -> bool {
    !name.is_empty()
        && name.len() < 254
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
}

/// Asking for a certificate for a name nobody can own only uses up the certificate authority's limits.
fn is_certifiable(host: &str) -> bool {
    let private = ["lan", "local", "localdomain", "home.arpa", "internal"];
    let host = host.to_ascii_lowercase();
    is_host(&host)
        && host.contains('.')
        && !host.ends_with(|last: char| last.is_ascii_digit())
        && !is_placeholder(&host)
        && !private.iter().any(|name| host.ends_with(&format!(".{name}")))
}

fn rule_hosts(rule: &str) -> Vec<&str> {
    let mut hosts = Vec::new();
    let mut rest = rule;
    while let Some(pos) = rest.find("Host(") {
        if pos > 0 && rest.as_bytes()[pos - 1].is_ascii_alphanumeric() {
            rest = &rest[pos + 5..];
            continue;
        }
        let after = &rest[pos + 5..];
        let Some(end) = after.find(')') else { break };
        let mut parts = after[..end].split(['`', '"']).skip(1);
        while let Some(host) = parts.next() {
            if !host.is_empty() {
                hosts.push(host);
            }
            let _ = parts.next();
        }
        rest = &after[end + 1..];
    }
    hosts
}

/// Runtipi asks for one for the dashboard whatever its name is, and Traefik asks again with every change of a container.
pub fn without_hopeless_certificates(labels: &mut Value) {
    let Some(labels) = labels.as_object_mut() else { return };
    let routers: Vec<_> = labels
        .iter()
        .filter(|(key, value)| key.starts_with("traefik.http.routers.") && *value == "myresolver")
        .filter_map(|(key, _)| key.strip_suffix(".tls.certresolver").map(str::to_owned))
        .collect();
    for router in routers {
        let Some(rule) = labels.get(&format!("{router}.rule")).and_then(Value::as_str) else {
            continue;
        };
        let hosts = rule_hosts(rule);
        let mut names: Vec<_> = hosts
            .iter()
            .filter(|name| is_certifiable(name))
            .map(|name| name.to_string())
            .collect();
        let domains = format!("{router}.tls.domains[");
        if names.len() == hosts.len() || labels.keys().any(|key| key.starts_with(&domains)) {
            continue;
        }
        if names.is_empty() {
            labels.remove(&format!("{router}.tls.certresolver"));
            labels.insert(format!("{router}.tls"), json!("true"));
        } else {
            names.sort();
            names.dedup();
            for (index, name) in names.into_iter().enumerate() {
                labels.insert(format!("{domains}{index}].main"), json!(name));
            }
        }
    }
}

pub fn is_placeholder(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    [
        "invalid",
        "test",
        "example",
        "localhost",
        "example.com",
        "example.net",
        "example.org",
    ]
    .iter()
    .any(|name| host == *name || host.ends_with(&format!(".{name}")))
}

/// The dashboard's own rules are longer, so Traefik prefers them whenever the dashboard runs. The one exception is
/// `/recovery/`, which always belongs to Sentinel. Rules of apps are never shadowed.
///
/// Those rules can name an older domain, because only an update renews the dashboard. Its current names lead to it from
/// here, for as long as it runs.
pub fn routes(domain: Option<&str>, local: Option<&str>, tailnet: Option<&str>) -> String {
    let mut routers = String::new();
    let mut add = |name: &str, rule: &str, priority: u32, entry: &str, extra: &str| {
        let service = if name.ends_with("-dashboard") {
            "orbis-dashboard"
        } else {
            "orbis-sentinel"
        };
        routers.push_str(&format!(
            "    orbis-sentinel-{name}:\n      rule: '{rule}'\n      priority: {priority}\n      \
             entryPoints: [{entry}]\n      service: {service}\n{extra}"
        ));
    };
    add("page", "PathPrefix(`/recovery/`) || Path(`/recovery`)", 16, "web", "");
    add("standby", "PathPrefix(`/`)", 1, "web", "");
    let hosts = [
        ("domain", domain, "      tls:\n        certResolver: myresolver\n"),
        ("local", local, "      tls: {}\n"),
        ("tailnet", tailnet, "      tls: {}\n"),
    ];
    for (name, host, tls) in hosts {
        let Some(host) = host.filter(|host| is_host(host) && !is_placeholder(host)) else {
            continue;
        };
        let tls = if is_certifiable(host) { tls } else { "      tls: {}\n" };
        let page = format!("Host(`{host}`) && (PathPrefix(`/recovery/`) || Path(`/recovery`))");
        add(&format!("{name}-page"), &page, 1000, "websecure", tls);
        let any = format!("Host(`{host}`)");
        let priority = if name == "tailnet" { any.len() as u32 } else { 4 };
        add(&format!("{name}-dashboard"), &any, priority, "websecure", tls);
        let upgrade = "      middlewares: [orbis-sentinel-https]\n";
        add(&format!("{name}-upgrade"), &any, 3, "web", upgrade);
    }
    format!(
        "http:
  services:
    orbis-sentinel:
      loadBalancer:
        servers:
          - url: http://127.0.0.1:{PORT}
    orbis-core:
      loadBalancer:
        servers:
          - url: http://runtipi:3000
        healthCheck:
          path: /api/health
          interval: 5s
          timeout: 4s
    orbis-dashboard:
      failover:
        service: orbis-core
        fallback: orbis-sentinel
  middlewares:
    orbis-sentinel-https:
      redirectScheme:
        scheme: https
  routers:
{routers}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nobody_is_asked_for_a_certificate_that_cannot_exist() {
        let labels = |host: &str| {
            json!({
                "traefik.http.routers.dashboard-secure.rule": format!("Host(`{host}`) && PathPrefix(`/`)"),
                "traefik.http.routers.dashboard-secure.tls.certresolver": "myresolver",
                "traefik.http.routers.mine.tls.certresolver": "other",
            })
        };
        for host in [
            "example.com",
            "sub.example.com",
            "home.lan",
            "home.localdomain",
            "app.internal",
            "192.168.1.10",
            "192.168.1.10:8091",
            "[::1]",
            "[::ffff:192.168.0.10]",
            "orbis.some-family.net:8091",
            "server",
            "a.home.arpa",
        ] {
            let mut new = labels(host);
            without_hopeless_certificates(&mut new);
            assert_eq!(new["traefik.http.routers.dashboard-secure.tls"], "true", "{host}");
            assert!(new["traefik.http.routers.dashboard-secure.tls.certresolver"].is_null());
            assert_eq!(new["traefik.http.routers.mine.tls.certresolver"], "other");
            assert!(!routes(Some(host), None, None).contains("myresolver"));
        }
        let mut mixed = json!({
            "traefik.http.routers.dashboard-secure.rule": "Host(`orbis.some-family.net`, `192.168.0.10:8091`)",
            "traefik.http.routers.dashboard-secure.tls.certresolver": "myresolver",
        });
        without_hopeless_certificates(&mut mixed);
        assert_eq!(
            mixed["traefik.http.routers.dashboard-secure.tls.certresolver"],
            "myresolver"
        );
        assert_eq!(
            mixed["traefik.http.routers.dashboard-secure.tls.domains[0].main"],
            "orbis.some-family.net"
        );
        assert!(mixed["traefik.http.routers.dashboard-secure.tls.domains[1].main"].is_null());
        let mut owned = labels("home.lan");
        owned["traefik.http.routers.dashboard-secure.tls.domains[0].main"] = json!("mine.family.net");
        owned["traefik.http.routers.mine.rule"] = json!("Host(`home.lan`)");
        let before = owned.clone();
        without_hopeless_certificates(&mut owned);
        assert_eq!(owned, before);
        let mut new = labels("orbis.some-family.net");
        without_hopeless_certificates(&mut new);
        assert_eq!(new, labels("orbis.some-family.net"));
        assert!(routes(Some("orbis.some-family.net"), None, None).contains("myresolver"));
    }

    #[test]
    fn the_route_goes_where_the_proxy_reads_it() {
        let root = Path::new("/srv/orbis");
        let mount = |source: &str, target: &str| json!({ "Source": source, "Destination": target });
        let file = |mounts: Value| routes_file(&json!({ "Mounts": mounts }), root);
        let usual = root.join(ROUTES);
        assert_eq!(file(json!([])), usual);
        assert_eq!(
            file(json!([mount("/etc/traefik-backup", "/etc/traefik-backup")])),
            usual
        );
        assert_eq!(file(json!([mount("/srv/orbis/traefik", "/etc/traefik")])), usual);
        let mut mounts = json!([mount("/old/shared", "/shared"), mount("/old/config", "/etc/traefik")]);
        assert_eq!(
            file(mounts.clone()),
            Path::new("/old/config/dynamic/orbis-sentinel.yml")
        );
        mounts
            .as_array_mut()
            .unwrap()
            .push(mount("/new", "/etc/traefik/dynamic"));
        assert_eq!(file(mounts), Path::new("/new/orbis-sentinel.yml"));
    }

    #[test]
    fn passes_a_listener_between_processes() {
        let path = std::env::temp_dir().join(format!("orbis-entrance-{}", std::process::id()));
        let guard = std::os::unix::net::UnixListener::bind(&path).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let sender = std::thread::spawn(move || {
            let mut stream = guard.accept().unwrap().0;
            std::io::Read::read(&mut stream, &mut [0; 256]).unwrap();
            send(&stream, &listener).unwrap();
        });
        let received = request(&path).unwrap();
        sender.join().unwrap();
        assert_eq!(received.local_addr().unwrap(), address);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn every_dashboard_name_falls_back_to_sentinel_while_the_dashboard_is_away() {
        let text = routes(Some("home.orbis.dev"), Some("home.lan"), Some("home.tail.ts.net"));
        assert!(!text.contains("@docker"));
        assert!(text.contains("url: http://runtipi:3000"));
        assert!(text.contains("path: /api/health"));
        assert!(text.contains("failover:\n        service: orbis-core\n        fallback: orbis-sentinel"));
        for name in ["domain", "local", "tailnet"] {
            let route = |kind| {
                text.split_once(&format!("orbis-sentinel-{name}-{kind}:"))
                    .unwrap()
                    .1
                    .split("\n    orbis-")
                    .next()
                    .unwrap()
            };
            assert!(route("dashboard").contains("service: orbis-dashboard"));
            assert!(route("page").contains("service: orbis-sentinel"));
            assert!(route("page").contains("priority: 1000"));
        }
    }

    #[test]
    fn ignores_names_that_are_not_hosts() {
        let text = routes(Some("home.orbis.dev"), Some("x`) || PathPrefix(`/"), None);
        assert_eq!(text.matches("Host(`home.orbis.dev`)").count(), 3);
        assert_eq!(text.matches("Host(").count(), 3);
        assert_eq!(text.matches("service: orbis-dashboard").count(), 1);
        assert!(!routes(Some("orbis.invalid"), None, None).contains("myresolver"));
    }
}
