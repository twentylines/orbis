//! Lets Orbis servers on the same network find each other.
//!
//! This speaks a small part of multicast DNS. What it hears is only a hint, so every server found is still checked
//! by the dashboard before anything is sent to it.

use std::collections::{HashMap, HashSet};
use std::ffi::CStr;
use std::fs;
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::os::fd::{AsRawFd, FromRawFd};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};

use super::packages::refuse;
use super::sample::{iso, small};
use crate::auth::random;
use crate::files::locked;
use crate::json::Json;

const GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
const PORT: u16 = 5353;
const SERVICE: &str = "_orbis._tcp.local";
const PACKET: usize = 1232;
const MOST: usize = 16;
/// The dashboard renews this every minute, so a server that went away disappears by itself.
const LEASE: Duration = Duration::from_secs(180);
const SEARCH: Duration = Duration::from_secs(5);
const POINTER: u16 = 12;
const SERVER: u16 = 33;
const TEXT: u16 = 16;
const ADDRESS: u16 = 1;

#[derive(Clone, Debug, PartialEq)]
struct Interface {
    name: String,
    index: u32,
    address: Ipv4Addr,
    prefix: u32,
    preferred: bool,
}

impl Interface {
    fn on_lan(&self, server: Ipv4Addr, visitor: Ipv4Addr) -> bool {
        self.address == server && visitor.is_private() && self.holds(visitor)
    }

    fn holds(&self, address: Ipv4Addr) -> bool {
        let mask = u32::MAX << (32 - self.prefix);
        let (own, other) = (self.address.to_bits(), address.to_bits());
        own & mask == other & mask && other != own && other & !mask != 0 && other | mask != u32::MAX
    }
}

fn is_local_network(name: &str) -> bool {
    let folder = Path::new("/sys/class/net").join(name);
    let kind = small(&folder.join("uevent")).unwrap_or_default();
    let ethernet = small(&folder.join("type")).is_some_and(|kind| kind.trim() == "1");
    let made_by_software = ["docker", "veth", "br-", "virbr", "tun", "tap", "wg", "tailscale"]
        .iter()
        .any(|start| name.starts_with(start));
    ethernet
        && !made_by_software
        && (folder.join("device").exists() || kind.lines().any(|line| matches!(line, "DEVTYPE=vlan" | "DEVTYPE=bond")))
}

/// The interface that leads to the router, when there is exactly one best route.
fn preferred(routes: &str, all: &[Interface]) -> Option<String> {
    if let [only] = all {
        return Some(only.name.clone());
    }
    let mut best: Option<(u32, HashSet<Option<&str>>)> = None;
    for line in routes.lines().skip(1) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        let [name, "00000000", gateway, _, _, _, metric, "00000000", ..] = fields[..] else {
            continue;
        };
        let (Ok(gateway), Ok(metric)) = (u32::from_str_radix(gateway, 16), metric.parse()) else {
            return None;
        };
        let gateway = Ipv4Addr::from(gateway.to_ne_bytes());
        let found = all
            .iter()
            .find(|interface| interface.name == name && interface.holds(gateway))
            .map(|interface| interface.name.as_str());
        match &mut best {
            Some((least, _)) if *least < metric => {}
            Some((least, names)) if *least == metric => drop(names.insert(found)),
            _ => best = Some((metric, HashSet::from([found]))),
        }
    }
    let names = best?.1;
    let mut names = names.into_iter();
    let first = names.next()??;
    names.next().is_none().then(|| first.to_owned())
}

fn interfaces() -> io::Result<Vec<Interface>> {
    const FLAGS: u32 = (libc::IFF_UP | libc::IFF_MULTICAST) as u32;
    let mut list = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut list) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut found: Vec<Interface> = Vec::new();
    let mut several = HashSet::new();
    let mut next = list;
    while let Some(entry) = unsafe { next.as_ref() } {
        next = entry.ifa_next;
        let family = unsafe { entry.ifa_addr.as_ref() }.map(|address| i32::from(address.sa_family));
        if family != Some(libc::AF_INET) || entry.ifa_netmask.is_null() || entry.ifa_flags & FLAGS != FLAGS {
            continue;
        }
        let read = |address: *mut libc::sockaddr| {
            let address = unsafe { address.cast::<libc::sockaddr_in>().read_unaligned() };
            Ipv4Addr::from(address.sin_addr.s_addr.to_ne_bytes())
        };
        let name = unsafe { CStr::from_ptr(entry.ifa_name) };
        let index = unsafe { libc::if_nametoindex(name.as_ptr()) };
        let name = name.to_string_lossy().into_owned();
        let (address, prefix) = (read(entry.ifa_addr), read(entry.ifa_netmask).to_bits().count_ones());
        if found.iter().any(|other| other.name == name) {
            several.insert(name);
        } else if address.is_private() && (8..=30).contains(&prefix) && is_local_network(&name) {
            found.push(Interface {
                name,
                index,
                address,
                prefix,
                preferred: false,
            });
        }
    }
    unsafe { libc::freeifaddrs(list) };
    found.retain(|interface| !several.contains(&interface.name));
    let routes = small(Path::new("/proc/net/route")).unwrap_or_default();
    let best = preferred(&routes, &found);
    for interface in &mut found {
        interface.preferred = best.as_ref() == Some(&interface.name);
    }
    Ok(found)
}

pub(crate) fn on_lan(server: Ipv4Addr, visitor: IpAddr) -> bool {
    let IpAddr::V4(visitor) = visitor else { return false };
    visitor == server || interfaces().is_ok_and(|all| all.iter().any(|lan| lan.on_lan(server, visitor)))
}

fn select(name: &str) -> io::Result<Interface> {
    let mut all = interfaces()?.into_iter();
    all.find(|interface| interface.name == name)
        .ok_or_else(|| refuse("That network connection is not available."))
}

fn socket(interface: &Interface, port: u16) -> io::Result<UdpSocket> {
    let raw = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0) };
    if raw < 0 {
        return Err(io::Error::last_os_error());
    }
    let socket = unsafe { UdpSocket::from_raw_fd(raw) };
    let set = |level, option, value: &[u8]| match unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            level,
            option,
            value.as_ptr().cast(),
            value.len() as _,
        )
    } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    };
    set(libc::SOL_SOCKET, libc::SO_BINDTODEVICE, interface.name.as_bytes())?;
    set(libc::IPPROTO_IP, libc::IP_MULTICAST_IF, &interface.address.octets())?;
    set(libc::SOL_SOCKET, libc::SO_RCVBUF, &(32i32 << 10).to_ne_bytes())?;
    let mut address: libc::sockaddr_in = unsafe { std::mem::zeroed() };
    address.sin_family = libc::AF_INET as _;
    address.sin_port = port.to_be();
    if port == 0 {
        address.sin_addr.s_addr = u32::from_ne_bytes(interface.address.octets());
    } else {
        // Other programs may be answering on this port too.
        set(libc::SOL_SOCKET, libc::SO_REUSEADDR, &1i32.to_ne_bytes())?;
        set(libc::IPPROTO_IP, libc::IP_MULTICAST_ALL, &0i32.to_ne_bytes())?;
    }
    if unsafe { libc::bind(raw, (&raw const address).cast(), size_of_val(&address) as _) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if port != 0 {
        socket.join_multicast_v4(&GROUP, &interface.address)?;
    }
    socket.set_ttl(255)?;
    socket.set_multicast_ttl_v4(255)?;
    socket.set_multicast_loop_v4(false)?;
    Ok(socket)
}

#[derive(Debug, PartialEq)]
enum Data {
    Name(String),
    Server(String, u16),
    Address(Ipv4Addr),
    Text(HashMap<String, String>),
    Other,
}

#[derive(Debug)]
struct Record {
    name: String,
    kind: u16,
    ttl: u32,
    data: Data,
}

#[derive(Debug)]
struct Packet {
    id: u16,
    answer: bool,
    questions: Vec<(String, u16)>,
    records: Vec<Record>,
}

struct Reader<'a> {
    data: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn take(&mut self, count: usize) -> Option<&[u8]> {
        let part = self.data.get(self.at..self.at.checked_add(count)?)?;
        self.at += count;
        Some(part)
    }

    fn short(&mut self) -> Option<u16> {
        self.take(2).map(|part| u16::from_be_bytes([part[0], part[1]]))
    }

    fn name(&mut self) -> Option<String> {
        let mut name = String::new();
        let (mut at, mut after) = (self.at, None);
        loop {
            let length = usize::from(*self.data.get(at)?);
            if length & 0xC0 == 0xC0 {
                let target = (length & 63) << 8 | usize::from(*self.data.get(at + 1)?);
                after.get_or_insert(at + 2);
                // Always going backwards means this always ends.
                at = (target < at).then_some(target)?;
                continue;
            }
            if length > 63 {
                return None;
            }
            at += 1;
            if length == 0 {
                self.at = after.unwrap_or(at);
                return Some(name);
            }
            let label = self.data.get(at..at + length)?;
            if !label
                .iter()
                .all(|byte| byte.is_ascii_graphic() && !b".\\".contains(byte))
            {
                return None;
            }
            if !name.is_empty() {
                name.push('.');
            }
            name.extend(label.iter().map(|byte| char::from(byte.to_ascii_lowercase())));
            at += length;
            if name.len() > 253 {
                return None;
            }
        }
    }

    fn record(&mut self) -> Option<Record> {
        let (name, kind) = (self.name()?, self.short()?);
        self.short()?;
        let ttl = u32::from(self.short()?) << 16 | u32::from(self.short()?);
        let length = usize::from(self.short()?);
        let end = self.at + length;
        let data = match kind {
            POINTER => Data::Name(self.name()?),
            SERVER => {
                self.take(4)?;
                let port = self.short()?;
                Data::Server(self.name()?, port)
            }
            ADDRESS => Data::Address(Ipv4Addr::from(<[u8; 4]>::try_from(self.take(4)?).ok()?)),
            TEXT => {
                let mut fields = HashMap::new();
                while self.at < end {
                    let size = usize::from(self.take(1)?[0]);
                    let field = std::str::from_utf8(self.take(size)?).ok()?;
                    let (key, value) = field.split_once('=')?;
                    fields.insert(key.to_owned(), value.to_owned());
                }
                Data::Text(fields)
            }
            _ => {
                self.take(length)?;
                Data::Other
            }
        };
        (self.at == end).then_some(Record { name, kind, ttl, data })
    }

    fn packet(data: &[u8]) -> Option<Packet> {
        let mut own = Reader { data, at: 0 };
        let (id, flags) = (own.short()?, own.short()?);
        let questions = own.short()?;
        let records = own.short()? + own.short()?.min(64) + own.short()?.min(64);
        if questions > 4 || records > 32 {
            return None;
        }
        let questions = (0..questions).map(|_| {
            let question = (own.name()?, own.short()?);
            own.short().map(|_| question)
        });
        let questions = questions.collect::<Option<_>>()?;
        let records = (0..records).map(|_| own.record()).collect::<Option<_>>()?;
        Some(Packet {
            id,
            answer: flags & 0x8000 != 0,
            questions,
            records,
        })
    }
}

fn put_name(out: &mut Vec<u8>, name: &str) {
    for label in name.split('.') {
        out.push(label.len() as u8);
        out.extend(label.as_bytes());
    }
    out.push(0);
}

fn header(id: u16, flags: u16, counts: [u16; 4]) -> Vec<u8> {
    let all = [id, flags].into_iter().chain(counts);
    all.flat_map(u16::to_be_bytes).collect()
}

fn put_question(out: &mut Vec<u8>) {
    put_name(out, SERVICE);
    out.extend([0, POINTER as u8, 0, 1]);
}

fn query(id: u16) -> Vec<u8> {
    let mut out = header(id, 0, [1, 0, 0, 0]);
    put_question(&mut out);
    out
}

fn is_query(packet: &Packet) -> bool {
    packet.questions == [(SERVICE.to_owned(), POINTER)]
}

/// Answers sent straight back repeat the question. Answers to everyone do not.
fn answer(id: u16, sharing: &Sharing, direct: bool) -> Vec<u8> {
    let version = if sharing.origin.is_some() { "proto=1" } else { "proto=2" };
    let mut text = vec!["product=orbis".to_owned(), version.to_owned()];
    text.extend(sharing.origin.iter().map(|origin| format!("origin={origin}")));
    text.push(format!("id={}", sharing.id));
    let text = text.iter().fold(Vec::new(), |mut out, field| {
        out.push(field.len() as u8);
        out.extend(field.as_bytes());
        out
    });
    let instance = format!("orbis-{}.{SERVICE}", sharing.id);
    let host = format!("orbis-{}.local", sharing.id);
    let named = |start: &[u8], name: &str| {
        let mut out = start.to_vec();
        put_name(&mut out, name);
        out
    };
    let [high, low] = sharing.port.to_be_bytes();
    let records = [
        (SERVICE, POINTER, named(&[], &instance)),
        (&*instance, SERVER, named(&[0, 0, 0, 0, high, low], &host)),
        (&*instance, TEXT, text),
        (&*host, ADDRESS, sharing.interface.address.octets().to_vec()),
    ];
    let mut out = header(if direct { id } else { 0 }, 0x8400, [direct.into(), 1, 0, 3]);
    if direct {
        put_question(&mut out);
    }
    for (name, kind, data) in records {
        put_name(&mut out, name);
        out.extend(kind.to_be_bytes());
        out.extend([0, 1, 0, 0, 0, if direct { 10 } else { 30 }]);
        out.extend((data.len() as u16).to_be_bytes());
        out.extend(data);
    }
    out
}

fn is_identifier(text: &str) -> bool {
    text.len() == 32 && text.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn origin_parts(origin: &str) -> Option<(&str, u16)> {
    let place = origin.strip_prefix("https://")?;
    let (host, port) = match place.split_once(':') {
        Some((host, port)) => (host, port.parse().ok().filter(|port| *port > 0)?),
        None => (place, 443),
    };
    let named = host.contains('.') && !host.starts_with('.') && !host.ends_with('.') && !host.contains("..");
    let plain = host
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b".-".contains(&byte));
    (origin.len() <= 240 && named && plain).then_some((host, port))
}

fn found(packet: &Packet, source: Ipv4Addr) -> Option<Value> {
    let only = |name: &str, kind: u16| {
        let mut all = packet
            .records
            .iter()
            .filter(|record| record.kind == kind && record.name == name && record.ttl > 0);
        all.next().filter(|_| all.next().is_none())
    };
    let pointer = only(SERVICE, POINTER)?;
    let Data::Name(instance) = &pointer.data else {
        return None;
    };
    let (server, text) = (only(instance, SERVER)?, only(instance, TEXT)?);
    let (Data::Server(host, port), Data::Text(fields)) = (&server.data, &text.data) else {
        return None;
    };
    let id = fields.get("id").filter(|id| is_identifier(id))?;
    let address = only(host, ADDRESS)?;
    if *instance != format!("orbis-{id}.{SERVICE}")
        || fields.get("product").is_none_or(|product| product != "orbis")
        || *port == 0
        || address.data != Data::Address(source)
    {
        return None;
    }
    let ttl = [pointer, server, text, address]
        .map(|record| record.ttl)
        .into_iter()
        .min()?
        .min(10);
    let expires = iso(SystemTime::now() + Duration::from_secs(ttl.into()));
    let mut result = json!({ "id": id, "address": source, "port": port, "expiresAt": expires, "verified": false });
    match fields.get("proto")?.as_str() {
        "1" => {
            let origin = fields.get("origin")?.trim_end_matches('/').to_ascii_lowercase();
            let (host, own) = origin_parts(&origin)?;
            if own != *port || host.parse::<IpAddr>().is_ok_and(|address| address != source) {
                return None;
            }
            result["origin"] = origin.into();
        }
        "2" => result["kind"] = "address".into(),
        _ => return None,
    }
    Some(result)
}

struct Sharing {
    id: String,
    origin: Option<String>,
    port: u16,
    interface: Interface,
    until: Mutex<(Instant, SystemTime)>,
    ended: AtomicBool,
}

impl Sharing {
    fn new(id: String, origin: Option<&str>, port: u16, interface: Interface) -> Self {
        Self {
            id,
            origin: origin.map(str::to_owned),
            port,
            interface,
            until: Mutex::new((Instant::now() + LEASE, SystemTime::now() + LEASE)),
            ended: AtomicBool::new(false),
        }
    }

    fn left(&self) -> Option<Duration> {
        let until = locked(&self.until).0.checked_duration_since(Instant::now());
        until.filter(|left| !left.is_zero() && !self.ended.load(Ordering::Relaxed))
    }

    fn renew(&self) {
        *locked(&self.until) = (Instant::now() + LEASE, SystemTime::now() + LEASE);
    }

    fn describe(&self) -> Value {
        let expires = iso(locked(&self.until).1);
        let mut value = json!({ "id": self.id, "interface": self.interface.name, "expiresAt": expires });
        if let Some(origin) = &self.origin {
            value["origin"] = origin.as_str().into();
        } else {
            value["kind"] = "address".into();
            value["address"] = self.interface.address.to_string().into();
            value["port"] = self.port.into();
        }
        value
    }

    fn serve(&self, socket: &UdpSocket) {
        let mut bytes = [0; PACKET + 1];
        let mut second = Instant::now();
        let (mut heard, mut answered) = (0, Vec::new());
        while let Some(left) = self.left() {
            let _ = socket.set_read_timeout(Some(left));
            let received = socket.recv_from(&mut bytes);
            if self.left().is_none() {
                return;
            }
            let (count, peer) = match received {
                Ok((count, SocketAddr::V4(peer))) => (count, peer),
                Err(error) if error.kind() != io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_secs(1));
                    continue;
                }
                _ => continue,
            };
            if second.elapsed() >= Duration::from_secs(1) {
                (second, heard) = (Instant::now(), 0);
                answered.clear();
            }
            heard += 1;
            if heard > 128 {
                std::thread::sleep(Duration::from_secs(1).saturating_sub(second.elapsed()));
                continue;
            }
            let packet = Reader::packet(&bytes[..count.min(PACKET)]).filter(|_| count <= PACKET);
            let asked = packet.filter(|packet| !packet.answer && is_query(packet));
            let known = self.interface.holds(*peer.ip()) && peer.port() >= 1024;
            let Some(asked) = asked.filter(|_| known && answered.len() < 8 && !answered.contains(peer.ip())) else {
                continue;
            };
            answered.push(*peer.ip());
            let direct = peer.port() != PORT;
            let to = if direct { peer } else { SocketAddrV4::new(GROUP, PORT) };
            let _ = socket.send_to(&answer(asked.id, self, direct), to);
        }
    }
}

pub struct Nearby {
    policy: PathBuf,
    sharing: Mutex<Option<Arc<Sharing>>>,
    searching: Mutex<()>,
}

impl Nearby {
    pub fn new(state: &Path) -> Self {
        Self {
            policy: state.join("discovery-policy.json"),
            sharing: Mutex::default(),
            searching: Mutex::default(),
        }
    }

    fn enabled(&self) -> bool {
        let saved = fs::read(&self.policy).ok();
        let saved: Option<Value> = saved.and_then(|text| serde_json::from_slice(&text).ok());
        saved.is_none_or(|saved| saved["enabled"] != false)
    }

    pub fn status(&self) -> Value {
        let enabled = self.enabled();
        let sharing = locked(&self.sharing);
        let sharing = sharing.as_ref().filter(|sharing| enabled && sharing.left().is_some());
        json!({
            "available": true, "policyVersion": 1, "hintVersion": 2, "enabled": enabled,
            "sharing": sharing.map(|sharing| sharing.describe()),
        })
    }

    pub fn interfaces() -> io::Result<Value> {
        let all = interfaces()?.into_iter().take(32).map(|interface| {
            json!({
                "id": interface.name, "index": interface.index, "address": interface.address,
                "prefixLength": interface.prefix, "preferred": interface.preferred,
            })
        });
        Ok(json!({ "available": true, "interfaces": all.collect::<Vec<_>>() }))
    }

    pub fn stop(&self) -> Value {
        if let Some(old) = locked(&self.sharing).take() {
            old.ended.store(true, Ordering::Relaxed);
        }
        self.status()
    }

    fn share(&self, wanted: &Value) -> io::Result<()> {
        let interface = select(wanted["interface"].text())?;
        let origin = wanted["origin"].as_str();
        let port = match origin {
            Some(origin) if wanted["address"] == interface.address.to_string() => {
                origin_parts(origin).map(|(_, port)| port)
            }
            Some(_) => None,
            None if interface.preferred => {
                let port = wanted["port"].as_u64().and_then(|port| u16::try_from(port).ok());
                port.filter(|port| *port > 0)
            }
            None => None,
        };
        let port = port.ok_or_else(|| refuse("This server's address on the local network changed."))?;
        let mut sharing = locked(&self.sharing);
        if let Some(old) = &*sharing {
            if old.left().is_some() && (old.origin.as_deref(), old.port, &old.interface) == (origin, port, &interface) {
                old.renew();
                return Ok(());
            }
            old.ended.store(true, Ordering::Relaxed);
        }
        *sharing = None;
        let socket = socket(&interface, PORT)?;
        let id = crate::package::hex(random::<16>()?);
        let new = Arc::new(Sharing::new(id, origin, port, interface));
        let own = Arc::clone(&new);
        std::thread::Builder::new()
            .stack_size(128 << 10)
            .spawn(move || own.serve(&socket))?;
        *sharing = Some(new);
        Ok(())
    }

    pub fn configure(&self, wanted: &Value) -> io::Result<Value> {
        if !self.enabled() {
            return Ok(self.stop());
        }
        if let Err(error) = self.share(wanted) {
            self.stop();
            return Err(error);
        }
        Ok(self.status())
    }

    pub fn choose(&self, enabled: bool, wanted: &Value) -> io::Result<Value> {
        if enabled {
            self.share(wanted)?;
        } else {
            self.stop();
        }
        let saved = json!({ "version": 1, "enabled": enabled });
        crate::files::replace(&self.policy, saved.to_string().as_bytes(), 0o600)?;
        Ok(self.status())
    }

    pub fn search(&self, name: &str) -> io::Result<Value> {
        let _only = self
            .searching
            .try_lock()
            .map_err(|_| refuse("A search is already running."))?;
        let interface = select(name)?;
        let socket = socket(&interface, 0)?;
        let id = u16::from_ne_bytes(random()?).max(1);
        let ask = || socket.send_to(&query(id), (GROUP, PORT));
        ask()?;
        let (start, mut repeated) = (Instant::now(), false);
        let mut bytes = [0; PACKET + 1];
        let mut servers = HashMap::new();
        while start.elapsed() < SEARCH && servers.len() < MOST {
            let next = if repeated { SEARCH } else { Duration::from_secs(1) };
            let left = next.saturating_sub(start.elapsed()).max(Duration::from_millis(1));
            socket.set_read_timeout(Some(left))?;
            if let Ok((count, SocketAddr::V4(peer))) = socket.recv_from(&mut bytes)
                && count <= PACKET
                && peer.port() == PORT
                && interface.holds(*peer.ip())
                && let Some(packet) = Reader::packet(&bytes[..count])
                && (packet.id, packet.answer, is_query(&packet)) == (id, true, true)
                && let Some(server) = found(&packet, *peer.ip())
            {
                servers.insert(server["id"].text().to_owned(), server);
            }
            if !repeated && start.elapsed() >= Duration::from_secs(1) {
                repeated = true;
                ask()?;
            }
        }
        Ok(json!({ "available": true, "candidates": servers.into_values().collect::<Vec<_>>() }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn interface() -> Interface {
        Interface {
            name: "eth0".into(),
            index: 2,
            address: Ipv4Addr::new(192, 168, 1, 20),
            prefix: 24,
            preferred: true,
        }
    }

    fn sharing(origin: Option<&str>, port: u16) -> Sharing {
        Sharing::new("0123456789abcdef".repeat(2), origin, port, interface())
    }

    #[test]
    fn only_private_peers_on_the_published_interface_are_local() {
        let lan = interface();
        for (peer, expected) in [
            ("192.168.1.10", true),
            ("192.168.2.10", false),
            ("192.168.1.255", false),
            ("192.168.1.0", false),
            ("203.0.113.9", false),
        ] {
            let visitor = peer.parse().unwrap();
            assert_eq!(lan.on_lan(lan.address, visitor), expected);
            assert!(!lan.on_lan(Ipv4Addr::new(10, 0, 0, 1), visitor));
        }
    }

    #[test]
    fn understands_its_own_words() {
        let asked = Reader::packet(&query(7)).unwrap();
        assert!(is_query(&asked) && !asked.answer && asked.id == 7);
        let own = interface().address;
        for (origin, port) in [(Some("https://home.example.org:8443"), 8443), (None, 80)] {
            let sent = answer(7, &sharing(origin, port), true);
            let packet = Reader::packet(&sent).unwrap();
            assert!(is_query(&packet) && packet.answer && packet.id == 7);
            let server = found(&packet, own).unwrap();
            assert_eq!((&server["origin"], &server["port"]), (&json!(origin), &json!(port)));
            assert!(found(&packet, Ipv4Addr::new(192, 168, 1, 21)).is_none());
            for length in 0..sent.len() {
                assert!(Reader::packet(&sent[..length]).is_none());
            }
        }
        let wrong = sharing(Some("https://home.example.org"), 8443);
        assert!(found(&Reader::packet(&answer(7, &wrong, true)).unwrap(), own).is_none());
        assert!(!is_query(&Reader::packet(&answer(7, &wrong, false)).unwrap()));
    }

    #[test]
    fn a_name_that_points_at_itself_ends() {
        let mut data = header(1, 0, [1, 0, 0, 0]);
        data.extend([0xC0, 12, 0, 12, 0, 1]);
        assert!(Reader::packet(&data).is_none());
    }

    #[test]
    fn prefers_the_way_to_the_router() {
        let mut second = interface();
        (second.name, second.address) = ("eth1".into(), Ipv4Addr::new(10, 0, 0, 5));
        let both = [interface(), second];
        let head = "Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT\n";
        let first = "eth0 00000000 0101A8C0 0003 0 0 100 00000000 0 0 0\n";
        let other = |metric| format!("eth1 00000000 0100000A 0003 0 0 {metric} 00000000 0 0 0\n");
        assert_eq!(
            preferred(&format!("{head}{first}{}", other(200)), &both).as_deref(),
            Some("eth0")
        );
        assert_eq!(
            preferred(&format!("{head}{first}{}", other(50)), &both).as_deref(),
            Some("eth1")
        );
        assert_eq!(preferred(&format!("{head}{first}{}", other(100)), &both), None);
        assert_eq!(preferred(head, &both), None);
        assert_eq!(preferred(head, &both[..1]).as_deref(), Some("eth0"));
        assert!(!both[0].holds(Ipv4Addr::new(192, 168, 1, 255)) && !both[0].holds(both[1].address));
    }
}
