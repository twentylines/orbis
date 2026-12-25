//! Carries one request from Tailscale to an app, and the answer back.
//!
//! Every app has a port of its own on the same name, and browsers share cookies between ports. So the cookies that only a
//! server can read carry the port in their name out there, and each app gets back only its own.

pub mod windows;

use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::os::fd::AsRawFd;
use std::sync::Arc;
use std::time::{Duration, Instant};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, ClientConnection, DigitallySignedStruct, SignatureScheme, StreamOwned};

use crate::http::{Response, invalid};

const MOST: usize = 256 << 10;
const PIECE: usize = 64 << 10;
const PATIENCE: Duration = Duration::from_secs(30);
const CONNECT: Duration = Duration::from_secs(5);
/// Between a cookie's name and the port of its app.
const MARK: u8 = b'~';
/// What signs people in to Orbis itself. No app may see or set these.
const OWN_COOKIES: [&[u8]; 2] = [b"runtipi-sid", b"runtipi-forward-auth"];

const OFFLINE: &str = "This app does not answer. It may still be starting. Reload the page in a moment.";
const LOCKED: &str = "This app needs a sign-in, and Orbis is not running to check it. Start Orbis and reload the page.";

/// Where a request goes.
pub struct Way {
    pub dashboard: Option<String>,
    /// The app's port on the server's Tailscale name.
    pub port: u16,
    /// Where the app may answer, best first.
    pub addresses: Vec<SocketAddr>,
    pub secure: bool,
    /// Who decides whether this visitor may come in, and the word that opens it.
    pub sign_in: Option<(Vec<SocketAddr>, String)>,
}

/// The first line of a message and its headers, byte by byte as they came.
struct Head {
    first: Vec<u8>,
    lines: Vec<Vec<u8>>,
}

fn name(line: &[u8]) -> &[u8] {
    line.split(|byte| *byte == b':').next().unwrap_or_default()
}

fn value(line: &[u8]) -> &[u8] {
    line.get(name(line).len() + 1..).unwrap_or_default().trim_ascii()
}

fn is(line: &[u8], wanted: &str) -> bool {
    name(line).eq_ignore_ascii_case(wanted.as_bytes())
}

fn starts(text: &[u8], with: &str) -> bool {
    text.get(..with.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(with.as_bytes()))
}

/// Where the head ends, if all of it is there.
fn end_of_head(data: &[u8]) -> Option<usize> {
    let mut start = 0;
    while let Some(length) = data[start..].iter().position(|byte| *byte == b'\n') {
        let line = &data[start..start + length];
        start += length + 1;
        if line.is_empty() || line == b"\r" {
            return Some(start);
        }
    }
    None
}

impl Head {
    fn parse(data: &[u8]) -> io::Result<Self> {
        let mut lines: Vec<Vec<u8>> = Vec::new();
        for line in data.split(|byte| *byte == b'\n') {
            let line = line.strip_suffix(b"\r").unwrap_or(line);
            if line.contains(&b'\r') || line.contains(&0) {
                return Err(invalid("Malformed header"));
            }
            match lines.last_mut() {
                // An old way to break a long line.
                Some(last) if line.starts_with(b" ") || line.starts_with(b"\t") => {
                    last.push(b' ');
                    last.extend(line.trim_ascii());
                }
                _ if line.is_empty() => {}
                _ => lines.push(line.to_vec()),
            }
        }
        if lines.is_empty() || lines[1..].iter().any(|line| !line.contains(&b':')) {
            return Err(invalid("Malformed header"));
        }
        let first = lines.remove(0);
        Ok(Self { first, lines })
    }

    fn find(&self, wanted: &str) -> Option<&[u8]> {
        self.lines.iter().find(|line| is(line, wanted)).map(|line| value(line))
    }

    fn drop(&mut self, unwanted: &[&str]) {
        self.lines
            .retain(|line| !unwanted.iter().any(|unwanted| is(line, unwanted)));
    }

    fn add(&mut self, name: &str, value: &[u8]) {
        self.lines.push([name.as_bytes(), b": ", value].concat());
    }

    fn bytes(&self) -> Vec<u8> {
        let mut all = self.first.clone();
        for line in &self.lines {
            all.extend(b"\r\n");
            all.extend(line);
        }
        all.extend(b"\r\n\r\n");
        all
    }

    fn upgrades(&self) -> bool {
        let wanted = |line: &Vec<u8>| {
            is(line, "connection")
                && value(line)
                    .split(|byte| *byte == b',')
                    .any(|word| word.trim_ascii().eq_ignore_ascii_case(b"upgrade"))
        };
        self.find("upgrade").is_some() && self.lines.iter().any(wanted)
    }
}

/// The name an app gave a cookie, and the port it belongs to.
fn owner(name: &[u8]) -> (&[u8], Option<u16>) {
    let port = |end: &[u8]| std::str::from_utf8(end).ok()?.parse().ok();
    match name.iter().rposition(|byte| *byte == MARK) {
        Some(at) => match port(&name[at + 1..]) {
            Some(port) => (&name[..at], Some(port)),
            None => (name, None),
        },
        None => (name, None),
    }
}

fn is_own_cookie(name: &[u8]) -> bool {
    OWN_COOKIES.contains(&name) || starts(name, "orbis-window-")
}

/// What a visitor sent of cookies.
#[derive(Default)]
struct Cookies {
    /// Set by this app where only it can read them, under the names it knows.
    own: Vec<(Vec<u8>, Vec<u8>)>,
    /// Those that pages can read. Browsers do not say whose they are.
    shared: Vec<(Vec<u8>, Vec<u8>)>,
}

impl Cookies {
    fn read(head: &Head, port: u16) -> Self {
        let mut cookies = Self::default();
        for line in head.lines.iter().filter(|line| is(line, "cookie")) {
            for pair in value(line).split(|byte| *byte == b';').map(<[u8]>::trim_ascii) {
                let at = pair.iter().position(|byte| *byte == b'=').unwrap_or(pair.len());
                let (name, value) = (pair[..at].trim_ascii(), pair.get(at + 1..).unwrap_or_default());
                match owner(name) {
                    (name, Some(of)) if of == port => cookies.own.push((name.to_vec(), value.to_vec())),
                    (_, Some(_)) => {}
                    (name, None) if name.is_empty() || is_own_cookie(name) => {}
                    (name, None) => cookies.shared.push((name.to_vec(), value.to_vec())),
                }
            }
        }
        let own = &cookies.own;
        cookies
            .shared
            .retain(|(name, _)| !own.iter().any(|(own, _)| own == name));
        cookies
    }

    fn line(&self, private: bool) -> Option<Vec<u8>> {
        let all = self.own.iter().chain(&self.shared);
        let pairs: Vec<Vec<u8>> = all
            .filter(|(name, _)| is_own_cookie(name) == private)
            .map(|(name, value)| [name, &b"="[..], value].concat())
            .collect();
        (!pairs.is_empty()).then(|| pairs.join(&b"; "[..]))
    }

    fn has(&self, name: &[u8]) -> bool {
        self.own.iter().any(|(own, _)| own == name)
    }
}

/// A cookie as the browser keeps it. Nothing if the app has no right to set it.
fn sent_cookie(text: &[u8], cookies: &Cookies, port: u16, from_orbis: bool) -> Option<Vec<u8>> {
    let mut parts = text.split(|byte| *byte == b';').map(<[u8]>::trim_ascii);
    let pair = parts.next()?;
    let at = pair.iter().position(|byte| *byte == b'=')?;
    let name = pair[..at].trim_ascii();
    if name.is_empty() || starts(name, "orbis-window-") || is_own_cookie(name) != from_orbis || owner(name).1.is_some()
    {
        return None;
    }
    // On this name a wider one would reach other servers of the tailnet.
    let parts: Vec<&[u8]> = parts.filter(|part| !starts(part, "domain")).collect();
    let hidden = parts.iter().any(|part| part.eq_ignore_ascii_case(b"httponly"));
    let mut all = name.to_vec();
    // An app that removes a cookie does not always repeat how it was set.
    if hidden || cookies.has(name) {
        all.push(MARK);
        all.extend(port.to_string().bytes());
    }
    all.extend(&pair[at..]);
    for part in parts {
        all.extend(b"; ");
        all.extend(part);
    }
    Some(all)
}

/// What is known of a request once it is on its way.
struct Asked {
    cookies: Cookies,
    host: Vec<u8>,
    port: u16,
    upgrade: bool,
    frame: Option<String>,
    local: Option<windows::Local>,
}

/// The request as the app gets it, without the secret in front of its path.
fn ask(head: &mut Head, path: &[u8], way: &Way) -> io::Result<Asked> {
    let port = way.port;
    let words: Vec<&[u8]> = head.first.split(|byte| *byte == b' ').collect();
    let [method, _, b"HTTP/1.1" | b"HTTP/1.0"] = words[..] else {
        return Err(invalid("Malformed request"));
    };
    head.first = [method, b" ", path, b" HTTP/1.1"].concat();
    let host = head.find("host").ok_or_else(|| invalid("Malformed request"))?.to_vec();
    let asked = Asked {
        local: None,
        cookies: Cookies::read(head, port),
        port,
        upgrade: head.upgrades(),
        frame: way
            .dashboard
            .as_deref()
            .filter(|name| {
                name.ends_with(".ts.net")
                    && name
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b".-".contains(&byte))
                    && host.eq_ignore_ascii_case(format!("{name}:{port}").as_bytes())
                    && head.find("sec-fetch-dest") == Some(b"iframe")
            })
            .map(|name| format!("https://{name}")),
        host,
    };
    head.lines
        .retain(|line| !starts(name(line), "tailscale-") && !starts(name(line), "x-orbis-"));
    head.drop(&[
        "cookie",
        "connection",
        "keep-alive",
        "proxy-connection",
        "te",
        "forwarded",
        "x-forwarded-host",
        "x-forwarded-proto",
        "x-forwarded-port",
        "x-forwarded-prefix",
        "x-forwarded-server",
        "x-real-ip",
    ]);
    if !asked.upgrade {
        head.drop(&["upgrade"]);
    }
    if let Some(visitor) = head.find("x-forwarded-for").map(<[u8]>::to_vec) {
        head.add("X-Real-Ip", &visitor);
    }
    head.add("X-Forwarded-Host", &asked.host);
    head.add("X-Forwarded-Proto", b"https");
    head.add("X-Forwarded-Port", port.to_string().as_bytes());
    if let Some(cookies) = asked.cookies.line(false) {
        head.add("Cookie", &cookies);
    }
    head.add("Connection", if asked.upgrade { b"Upgrade" } else { b"close" });
    Ok(asked)
}

fn allow_frame(head: &mut Head, parent: &str) {
    head.drop(&["x-frame-options"]);
    let rule = format!("frame-ancestors {parent}");
    let mut replaced = false;
    for line in head.lines.iter_mut().filter(|line| is(line, "content-security-policy")) {
        let start = name(line).len() + 1;
        let mut out = line[..start].to_vec();
        for part in line[start..].split_inclusive(|byte| b";,".contains(byte)) {
            let text = part.trim_ascii_start();
            let name = text
                .split(|byte| byte.is_ascii_whitespace() || b";,".contains(byte))
                .next();
            if name.is_some_and(|name| name.eq_ignore_ascii_case(b"frame-ancestors")) {
                out.extend(&part[..part.len() - text.len()]);
                out.extend(rule.as_bytes());
                if let Some(&separator @ (b';' | b',')) = part.last() {
                    out.push(separator);
                }
                replaced = true;
            } else {
                out.extend(part);
            }
        }
        *line = out;
    }
    if !replaced {
        head.add("Content-Security-Policy", rule.as_bytes());
    }
    head.add("Vary", b"Sec-Fetch-Dest");
}

/// The answer as the browser gets it.
fn answer(head: &mut Head, asked: &Asked, from_orbis: bool) {
    let upgraded = head.first.get(9..12) == Some(b"101");
    // Strict security would hold for every port of the name, also for those that only speak HTTP.
    if asked.local.is_none() {
        head.drop(&["strict-transport-security", "alt-svc", "keep-alive"]);
    } else {
        head.lines.retain(|line| name(line) == name(line).trim_ascii());
        head.drop(&["clear-site-data", "alt-svc", "keep-alive"]);
    }
    if !upgraded {
        head.drop(&["connection"]);
        head.add("Connection", b"close");
    }
    if !from_orbis && let Some(parent) = &asked.frame {
        allow_frame(head, parent);
    }
    let plain = [b"http://", &asked.host[..]].concat();
    head.lines = std::mem::take(&mut head.lines)
        .into_iter()
        .filter_map(|line| {
            if is(&line, "set-cookie") {
                let cookie = sent_cookie(value(&line), &asked.cookies, asked.port, from_orbis)?;
                return Some([b"Set-Cookie: ", &cookie[..]].concat());
            }
            if let Some(local) = &asked.local {
                return Some(local.redirect(line));
            }
            // Some apps do not notice that they are behind HTTPS.
            if is(&line, "location")
                && let Some(rest) = value(&line).strip_prefix(&plain[..])
                && matches!(rest.first(), None | Some(b'/' | b'?' | b'#'))
            {
                return Some([b"Location: https://", &asked.host[..], rest].concat());
            }
            Some(line)
        })
        .collect();
}

/// Apps bring certificates they made themselves. They are reached inside this server, where nobody is in between.
#[derive(Debug)]
struct Anyone(Arc<rustls::crypto::CryptoProvider>);

impl ServerCertVerifier for Anyone {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

pub fn trusting() -> Arc<ClientConfig> {
    let provider = crate::tls::provider();
    let config = ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .expect("the built-in protocols are valid")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Anyone(provider)))
        .with_no_client_auth();
    Arc::new(config)
}

enum App {
    Plain(TcpStream),
    Secure(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl App {
    fn connect(way: &Way, tls: &Arc<ClientConfig>) -> io::Result<Self> {
        let stream = connect(&way.addresses)?;
        if !way.secure {
            return Ok(Self::Plain(stream));
        }
        let name = ServerName::from(stream.peer_addr()?.ip());
        let session = ClientConnection::new(Arc::clone(tls), name).map_err(io::Error::other)?;
        let mut secure = StreamOwned::new(session, stream);
        while secure.conn.is_handshaking() {
            if secure.conn.complete_io(&mut secure.sock).is_err() {
                // Some only claim that they speak HTTPS.
                return connect(&way.addresses).map(Self::Plain);
            }
        }
        Ok(Self::Secure(Box::new(secure)))
    }

    fn socket(&self) -> &TcpStream {
        match self {
            Self::Plain(stream) => stream,
            Self::Secure(secure) => &secure.sock,
        }
    }

    fn unsent(&self) -> bool {
        matches!(self, Self::Secure(secure) if secure.conn.wants_write())
    }

    fn send_rest(&mut self) -> io::Result<usize> {
        match self {
            Self::Secure(secure) if secure.conn.wants_write() => secure.conn.write_tls(&mut secure.sock),
            _ => Ok(0),
        }
    }
}

impl Read for App {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(stream) => stream.read(buffer),
            Self::Secure(secure) => match secure.read(buffer) {
                // Many leave without saying so.
                Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => Ok(0),
                other => other,
            },
        }
    }
}

impl Write for App {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        match self {
            Self::Plain(stream) => stream.write(buffer),
            Self::Secure(secure) => secure.write(buffer),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn connect(addresses: &[SocketAddr]) -> io::Result<TcpStream> {
    let mut last = io::ErrorKind::NotFound.into();
    for address in addresses {
        match TcpStream::connect_timeout(address, CONNECT) {
            Ok(stream) => {
                stream.set_nodelay(true)?;
                stream.set_read_timeout(Some(PATIENCE))?;
                stream.set_write_timeout(Some(PATIENCE))?;
                return Ok(stream);
            }
            Err(error) => last = error,
        }
    }
    Err(last)
}

/// Lets the system notice a peer that vanished, however long a connection may rest.
fn watch(stream: &TcpStream) {
    for (level, option, value) in [
        (libc::SOL_SOCKET, libc::SO_KEEPALIVE, 1),
        (libc::IPPROTO_TCP, libc::TCP_KEEPIDLE, 60),
        (libc::IPPROTO_TCP, libc::TCP_KEEPINTVL, 20),
        (libc::IPPROTO_TCP, libc::TCP_KEEPCNT, 3),
    ] {
        let value: libc::c_int = value;
        unsafe {
            libc::setsockopt(
                stream.as_raw_fd(),
                level,
                option,
                (&raw const value).cast(),
                size_of::<libc::c_int>() as libc::socklen_t,
            )
        };
    }
}

/// Reads a head and whatever came with it.
fn read_head(stream: &mut impl Read) -> io::Result<(Head, Vec<u8>)> {
    let (mut data, mut piece) = (Vec::new(), [0; 8 << 10]);
    let deadline = Instant::now() + PATIENCE;
    loop {
        let count = stream.read(&mut piece)?;
        if count == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        data.extend(&piece[..count]);
        if let Some(end) = end_of_head(&data) {
            let rest = data.split_off(end);
            return Ok((Head::parse(&data)?, rest));
        }
        if data.len() > MOST || Instant::now() > deadline {
            return Err(invalid("The headers are too large"));
        }
    }
}

/// Asks Orbis whether this visitor may come in. If not, this is what they get to see instead.
fn refused(way: &Way, head: &Head, asked: &Asked, path: &[u8]) -> io::Result<Option<Vec<u8>>> {
    let Some((orbis, key)) = &way.sign_in else {
        return Ok(None);
    };
    let method = head.first.split(|byte| *byte == b' ').next().unwrap_or_default();
    let mut question = Head {
        first: b"GET /api/auth/traefik HTTP/1.1".to_vec(),
        lines: Vec::new(),
    };
    question.add("Host", b"runtipi:3000");
    question.add("X-Orbis-Door", key.as_bytes());
    question.add("X-Forwarded-Method", method);
    question.add("X-Forwarded-Proto", b"https");
    question.add("X-Forwarded-Host", &asked.host);
    question.add("X-Forwarded-Uri", path);
    if let Some(visitor) = head.find("x-forwarded-for") {
        question.add("X-Forwarded-For", visitor);
    }
    if let Some(cookies) = asked.cookies.line(true) {
        question.add("Cookie", &cookies);
    }
    question.add("Connection", b"close");
    let mut stream = connect(orbis)?;
    stream.write_all(&question.bytes())?;
    let (mut head, mut rest) = read_head(&mut stream)?;
    if head.first.get(9..10) == Some(b"2") {
        return Ok(None);
    }
    stream.take(MOST as u64).read_to_end(&mut rest)?;
    answer(&mut head, asked, true);
    let mut all = head.bytes();
    all.extend(rest);
    Ok(Some(all))
}

fn blocked(error: &io::Error) -> bool {
    matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted)
}

/// Bytes on their way in one direction.
#[derive(Default)]
struct Flow {
    data: Vec<u8>,
    at: usize,
    /// Nothing more will come, or nobody wants it any more.
    over: bool,
}

impl Flow {
    fn waiting(&self) -> bool {
        self.at < self.data.len()
    }

    /// Whether anything moved.
    fn fill(&mut self, from: &mut impl Read, piece: &mut [u8]) -> bool {
        if self.over || self.waiting() {
            return false;
        }
        match from.read(piece) {
            Ok(0) => self.over = true,
            Ok(count) => {
                self.data.clear();
                self.at = 0;
                self.data.extend_from_slice(&piece[..count]);
            }
            Err(error) if blocked(&error) => return false,
            Err(_) => self.over = true,
        }
        true
    }

    fn drain(&mut self, to: &mut impl Write) -> io::Result<bool> {
        if !self.waiting() {
            return Ok(false);
        }
        match to.write(&self.data[self.at..]) {
            Ok(0) => Err(io::ErrorKind::WriteZero.into()),
            Ok(count) => {
                self.at += count;
                Ok(true)
            }
            Err(error) if blocked(&error) => Ok(false),
            Err(error) => Err(error),
        }
    }
}

struct Browser<'a> {
    socket: &'a mut TcpStream,
    tls: Option<rustls::ServerConnection>,
}

impl Read for Browser<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match &mut self.tls {
            None => self.socket.read(buf),
            Some(tls) => rustls::Stream::new(tls, self.socket).read(buf),
        }
    }
}
impl Write for Browser<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match &mut self.tls {
            None => self.socket.write(buf),
            Some(tls) => rustls::Stream::new(tls, self.socket).write(buf),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        match &mut self.tls {
            None => self.socket.flush(),
            Some(tls) => rustls::Stream::new(tls, self.socket).flush(),
        }
    }
}

/// Moves everything between both sides until one of them is done. Returns whether the browser got anything.
fn exchange(
    client: &mut Browser<'_>,
    app: &mut App,
    first: Vec<u8>,
    asked: &Asked,
    renew: &dyn Fn() -> bool,
) -> io::Result<bool> {
    client.socket.set_nonblocking(true)?;
    let mut left = asked.local.as_ref().map(|local| local.remaining);
    let mut renewed = Instant::now();
    app.socket().set_nonblocking(true)?;
    let mut piece = vec![0; PIECE];
    let mut there = Flow {
        data: first,
        ..Flow::default()
    };
    let mut back = Flow::default();
    // What came of the answer before its headers were complete.
    let mut start = Some(Vec::new());
    let mut answered = false;
    loop {
        if asked.local.is_some() && renewed.elapsed() >= Duration::from_secs(5) {
            if !renew() {
                return Err(invalid("Access expired"));
            }
            renewed = Instant::now();
        }
        let limit = left.unwrap_or(u64::MAX).min(PIECE as u64) as usize;
        let mut moved = limit > 0 && there.fill(client, &mut piece[..limit]);
        if moved
            && !there.over
            && let Some(left) = &mut left
        {
            *left -= there.data.len() as u64;
        }
        match there.drain(app) {
            Ok(more) => moved |= more,
            // It may have answered before it read everything.
            Err(_) => there.at = there.data.len(),
        }
        if app.unsent() {
            match app.send_rest() {
                Ok(count) => moved |= count > 0,
                Err(error) if blocked(&error) => {}
                Err(_) => back.over = true,
            }
        }
        let came = back.fill(app, &mut piece);
        moved |= came;
        if came
            && !back.over
            && let Some(mut all) = start.take()
        {
            all.append(&mut back.data);
            while let Some(end) = end_of_head(&all) {
                let rest = all.split_off(end);
                let mut head = Head::parse(&all)?;
                let kind = head.first.get(9..12).unwrap_or_default();
                let interim = kind.starts_with(b"1") && kind != b"101";
                if !interim {
                    if asked.local.is_some() && kind == b"101" {
                        if !asked.upgrade {
                            return Err(invalid("Unrequested protocol switch"));
                        }
                        left = None;
                    }
                    answer(&mut head, asked, false);
                }
                back.data.extend(head.bytes());
                all = rest;
                if !interim {
                    back.data.append(&mut all);
                    answered = true;
                    break;
                }
            }
            if !answered {
                if all.len() > MOST {
                    return Err(invalid("The headers are too large"));
                }
                start = Some(all);
            }
        }
        moved |= back.drain(client)?;
        if let Some(tls) = &mut client.tls
            && tls.wants_write()
        {
            match tls.write_tls(client.socket) {
                Ok(count) => moved |= count > 0,
                Err(error) if blocked(&error) => {}
                Err(error) => return Err(error),
            }
        }
        let pending = client.tls.as_ref().is_some_and(|tls| tls.wants_write());
        if !back.waiting() && !pending && back.over {
            return Ok(answered);
        }
        if there.over && !there.waiting() && !app.unsent() {
            // The browser left. An open line can still carry a last word.
            let _ = app.socket().shutdown(Shutdown::Write);
            return Ok(true);
        }
        if !moved {
            rest(
                client.socket,
                app,
                &there,
                &back,
                left != Some(0),
                pending,
                asked.local.is_some(),
            )?;
        }
    }
}

/// Waits until either side can go on.
fn rest(
    client: &TcpStream,
    app: &App,
    there: &Flow,
    back: &Flow,
    reading: bool,
    pending: bool,
    timed: bool,
) -> io::Result<()> {
    let wanted =
        |read: bool, write: bool| (if read { libc::POLLIN } else { 0 }) | (if write { libc::POLLOUT } else { 0 });
    let side = |stream: &TcpStream, events| libc::pollfd {
        fd: stream.as_raw_fd(),
        events,
        revents: 0,
    };
    let mut both = [
        side(
            client,
            wanted(reading && !there.over && !there.waiting(), back.waiting() || pending)
                | if timed { libc::POLLRDHUP } else { 0 },
        ),
        side(
            app.socket(),
            wanted(!back.over && !back.waiting(), there.waiting() || app.unsent()),
        ),
    ];
    match unsafe { libc::poll(both.as_mut_ptr(), 2, if timed { 1000 } else { -1 }) } {
        -1 => Err(io::Error::last_os_error()).or_else(|error| if blocked(&error) { Ok(()) } else { Err(error) }),
        _ if both[0].revents & (libc::POLLHUP | libc::POLLERR | libc::POLLRDHUP) != 0 => {
            Err(io::ErrorKind::BrokenPipe.into())
        }
        _ => Ok(()),
    }
}

/// A connection that is closed with something unread takes the answer with it.
fn part(client: &mut TcpStream) {
    let _ = client.set_nonblocking(false);
    let _ = client.shutdown(Shutdown::Write);
    let _ = client.set_read_timeout(Some(Duration::from_secs(1)));
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut piece = [0; 8 << 10];
    while Instant::now() < deadline && client.read(&mut piece).is_ok_and(|count| count > 0) {}
}

fn say(client: &mut TcpStream, status: u16, text: &str) {
    let page = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>Orbis</title>\
         <body style=\"background:#000;color:#fff;font:17px/1.5 system-ui;display:grid;place-items:center;min-height:90vh;margin:0 24px\"><p>{text}"
    );
    let _ = client.set_nonblocking(false);
    let response = Response::new(status, "text/html; charset=utf-8", page);
    let _ = response.write(client, false, Instant::now() + PATIENCE);
}

fn carry(client: &mut TcpStream, find: &dyn Fn(&str) -> Option<Way>, tls: &Arc<ClientConfig>) -> io::Result<()> {
    let (mut head, rest) = read_head(client)?;
    let target = head
        .first
        .split(|byte| *byte == b' ')
        .nth(1)
        .unwrap_or_default()
        .to_vec();
    let inside = target.strip_prefix(b"/").unwrap_or_default();
    let at = inside
        .iter()
        .position(|byte| matches!(byte, b'/' | b'?'))
        .unwrap_or(inside.len());
    let way = std::str::from_utf8(&inside[..at]).ok().and_then(find);
    let Some(way) = way else {
        say(client, 404, "This address is not in use.");
        return Ok(());
    };
    let mut path = inside[at..].to_vec();
    if !path.starts_with(b"/") {
        path.insert(0, b'/');
    }
    let asked = ask(&mut head, &path, &way)?;
    match refused(&way, &head, &asked, &path) {
        Ok(None) => {}
        Ok(Some(instead)) => return client.write_all(&instead),
        Err(_) => {
            say(client, 503, LOCKED);
            return Ok(());
        }
    }
    let Ok(mut app) = App::connect(&way, tls) else {
        say(client, 503, OFFLINE);
        return Ok(());
    };
    watch(app.socket());
    let first = [head.bytes(), rest].concat();
    if !exchange(
        &mut Browser {
            socket: client,
            tls: None,
        },
        &mut app,
        first,
        &asked,
        &|| true,
    )? {
        say(client, 503, OFFLINE);
    }
    Ok(())
}

/// Serves one connection. `find` knows the way behind each secret.
pub fn serve(mut client: TcpStream, find: &dyn Fn(&str) -> Option<Way>, tls: &Arc<ClientConfig>) {
    let ready = client
        .set_read_timeout(Some(PATIENCE))
        .and_then(|()| client.set_write_timeout(Some(PATIENCE)))
        .and_then(|()| client.set_nodelay(true));
    if ready.is_ok() {
        watch(&client);
        let _ = carry(&mut client, find, tls);
        part(&mut client);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;

    const HOST: &str = "home.tail1234.ts.net:21001";

    /// An app that notes what it was asked and answers with this.
    fn app(answer: &'static [u8]) -> (SocketAddr, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (send, asked) = mpsc::channel();
        thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let Ok((head, rest)) = read_head(&mut stream) else {
                    continue;
                };
                let mut text = String::from_utf8(head.bytes()).unwrap();
                text.push_str(&String::from_utf8(rest).unwrap());
                let _ = send.send(text);
                let _ = stream.write_all(answer);
            }
        });
        (address, asked)
    }

    fn way(address: SocketAddr) -> Way {
        Way {
            port: 21001,
            dashboard: Some("home.tail1234.ts.net".into()),
            addresses: vec![address],
            secure: false,
            sign_in: None,
        }
    }

    fn visit(way: Way, request: &str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let way = std::sync::Mutex::new(Some(way));
        let server = thread::spawn(move || {
            let (client, _) = listener.accept().unwrap();
            serve(
                client,
                &|secret| (secret == "orbis-1").then(|| way.lock().unwrap().take()).flatten(),
                &trusting(),
            );
        });
        let mut stream = TcpStream::connect(address).unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut text = Vec::new();
        stream.read_to_end(&mut text).unwrap();
        server.join().unwrap();
        String::from_utf8(text).unwrap()
    }

    #[test]
    fn an_app_sees_its_own_address_and_nothing_of_orbis() {
        let (address, asked) = app(
            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nStrict-Transport-Security: max-age=9\r\n\
            Set-Cookie: sid=new; Path=/; HttpOnly; Domain=home.tail1234.ts.net\r\nSet-Cookie: theme=dark\r\n\
            Set-Cookie: runtipi-sid=stolen; HttpOnly\r\nSet-Cookie: a~21002=x\r\n\r\nhi",
        );
        let answer = visit(
            way(address),
            &format!(
                "POST /orbis-1/a%2Fb?x=1 HTTP/1.1\r\nHost: {HOST}\r\nX-Forwarded-For: 100.64.0.9\r\nX-Forwarded-Prefix: /orbis-1\r\n\
                 Tailscale-User-Login: me\r\nCookie: sid~21001=mine; sid=page; sid~21002=other; lang=en; runtipi-sid=secret\r\n\
                 Content-Length: 4\r\nConnection: keep-alive\r\n\r\nbody"
            ),
        );
        let asked = asked.recv().unwrap();
        assert!(
            asked.starts_with("POST /a%2Fb?x=1 HTTP/1.1\r\n") && asked.ends_with("\r\n\r\nbody"),
            "{asked}"
        );
        assert!(asked.contains("Cookie: sid=mine; lang=en\r\n"), "{asked}");
        assert!(asked.contains(&format!(
            "X-Forwarded-Host: {HOST}\r\nX-Forwarded-Proto: https\r\nX-Forwarded-Port: 21001\r\n"
        )));
        assert!(asked.contains("X-Real-Ip: 100.64.0.9\r\n") && asked.contains("Connection: close\r\n"));
        for hidden in ["secret", "orbis-1", "Tailscale", "other", "page", "keep-alive"] {
            assert!(!asked.contains(hidden), "{hidden} in {asked}");
        }
        assert!(
            answer.contains("Set-Cookie: sid~21001=new; Path=/; HttpOnly\r\n"),
            "{answer}"
        );
        assert!(answer.contains("Set-Cookie: theme=dark\r\n") && answer.ends_with("\r\n\r\nhi"));
        for hidden in ["Strict", "stolen", "Domain", "21002"] {
            assert!(!answer.contains(hidden), "{hidden} in {answer}");
        }
    }

    #[test]
    fn only_the_dashboard_can_frame_an_app_and_tabs_keep_the_original_policy() {
        let (address, _) = app(
            b"HTTP/1.1 200 OK\r\nX-Frame-Options: DENY\r\nX-Frame-Options: SAMEORIGIN\r\n\
            Content-Security-Policy: default-src 'none'; FRAME-ANCESTORS 'none',frame-ancestors *; img-src https:\r\n\
            Content-Security-Policy: frame-ancestors; script-src 'self'\r\n\
            Content-Security-Policy-Report-Only: frame-ancestors 'none'\r\n\r\n<script>top.location='/'</script>",
        );
        let load = |host: &str, dest: &str| {
            visit(
                way(address),
                &format!("GET /orbis-1/ HTTP/1.1\r\nHost: {host}\r\nSec-Fetch-Dest: {dest}\r\n\r\n"),
            )
        };
        let answer = load(HOST, "iframe");
        let rule = "frame-ancestors https://home.tail1234.ts.net";
        assert_eq!(answer.matches(rule).count(), 3);
        assert!(answer.contains(&format!("default-src 'none'; {rule},{rule}; img-src https:")));
        assert!(answer.contains(&format!("{rule}; script-src 'self'")));
        assert!(answer.contains("Content-Security-Policy-Report-Only: frame-ancestors 'none'"));
        assert!(!answer.contains("X-Frame-Options"));
        assert!(answer.ends_with("<script>top.location='/'</script>"));
        for other in [load(HOST, "document"), load("other.ts.net:21001", "iframe")] {
            assert!(other.contains("X-Frame-Options: DENY") && !other.contains(rule));
        }
        for option in ["DENY", "SAMEORIGIN"] {
            let mut head =
                Head::parse(format!("HTTP/1.1 200 OK\r\nX-Frame-Options: {option}\r\n\r\n").as_bytes()).unwrap();
            allow_frame(&mut head, "https://home.tail1234.ts.net");
            assert_eq!(head.find("content-security-policy"), Some(rule.as_bytes()));
        }
    }

    #[test]
    fn a_cookie_is_removed_under_the_name_it_has() {
        let (address, _asked) = app(
            b"HTTP/1.1 302 Found\r\nLocation: http://home.tail1234.ts.net:21001/in\r\n\
            Set-Cookie: sid=; Max-Age=0\r\n\r\n",
        );
        let answer = visit(
            way(address),
            &format!("GET /orbis-1 HTTP/1.1\r\nHost: {HOST}\r\nCookie: sid~21001=mine\r\n\r\n"),
        );
        assert!(answer.contains("Set-Cookie: sid~21001=; Max-Age=0\r\n"), "{answer}");
        assert!(answer.contains(&format!("Location: https://{HOST}/in\r\n")), "{answer}");
    }

    #[test]
    fn orbis_decides_who_comes_in() {
        let (inside, reached) = app(b"HTTP/1.1 200 OK\r\n\r\nwelcome");
        let ask = |answer: &'static [u8]| {
            let (orbis, asked) = app(answer);
            let mut way = way(inside);
            way.sign_in = Some((vec![orbis], "key".into()));
            let request = format!(
                "GET /orbis-1/x HTTP/1.1\r\nHost: {HOST}\r\nX-Orbis-Door: forged\r\n\
                 Cookie: runtipi-forward-auth~21001=pass; runtipi-forward-auth~21002=no; own=1\r\n\r\n"
            );
            (visit(way, &request), asked.recv().unwrap())
        };
        let (answer, asked) = ask(
            b"HTTP/1.1 302 Found\r\nLocation: https://home.tail1234.ts.net/login\r\n\
            Set-Cookie: runtipi-forward-auth=new; HttpOnly\r\n\r\n",
        );
        assert!(asked.contains("X-Orbis-Door: key\r\n") && !asked.contains("forged"));
        assert!(asked.contains("Cookie: runtipi-forward-auth=pass\r\n") && asked.contains("X-Forwarded-Uri: /x\r\n"));
        assert!(
            answer.contains("/login") && answer.contains("runtipi-forward-auth~21001=new"),
            "{answer}"
        );
        assert!(reached.try_recv().is_err());

        let (answer, _) = ask(b"HTTP/1.1 200 OK\r\n\r\n");
        assert!(answer.ends_with("welcome"), "{answer}");
        let reached = reached.recv().unwrap();
        assert!(reached.contains("Cookie: own=1\r\n") && !reached.contains("runtipi") && !reached.contains("forged"));

        let mut way = way(inside);
        way.sign_in = Some((vec!["127.0.0.1:1".parse().unwrap()], "key".into()));
        assert!(visit(way, &format!("GET /orbis-1/ HTTP/1.1\r\nHost: {HOST}\r\n\r\n")).contains(LOCKED));
    }

    #[test]
    fn an_app_that_does_not_speak_https_after_all_is_reached() {
        let (address, asked) = app(b"HTTP/1.1 200 OK\r\n\r\nplain");
        let mut way = way(address);
        way.secure = true;
        let answer = visit(way, &format!("GET /orbis-1/ HTTP/1.1\r\nHost: {HOST}\r\n\r\n"));
        assert!(
            answer.ends_with("plain") && asked.recv().unwrap().starts_with("GET / "),
            "{answer}"
        );
    }

    #[test]
    fn unknown_ways_and_silent_apps_are_explained() {
        let gone = || way("127.0.0.1:1".parse().unwrap());
        let ask = |path: &str| visit(gone(), &format!("GET {path} HTTP/1.1\r\nHost: {HOST}\r\n\r\n"));
        assert!(ask("/orbis-2/").starts_with("HTTP/1.1 404"));
        assert!(ask("/orbis-1/").contains(OFFLINE));
        assert!(ask("/").starts_with("HTTP/1.1 404"));
        let (silent, _asked) = app(b"");
        let answer = visit(way(silent), &format!("GET /orbis-1/ HTTP/1.1\r\nHost: {HOST}\r\n\r\n"));
        assert!(answer.contains(OFFLINE), "{answer}");
    }

    #[test]
    fn an_open_line_stays_open_in_both_directions() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let (head, _) = read_head(&mut stream).unwrap();
            assert!(head.upgrades());
            stream
                .write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
                .unwrap();
            let mut word = [0; 4];
            for _ in 0..3 {
                stream.read_exact(&mut word).unwrap();
                word.make_ascii_uppercase();
                stream.write_all(&word).unwrap();
            }
        });
        let door = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut stream = TcpStream::connect(door.local_addr().unwrap()).unwrap();
        let (client, _) = door.accept().unwrap();
        thread::spawn(move || serve(client, &|_| Some(way(address)), &trusting()));
        write!(
            stream,
            "GET /orbis-1/ws HTTP/1.1\r\nHost: {HOST}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
        )
        .unwrap();
        let (head, rest) = read_head(&mut stream).unwrap();
        assert!(head.first.starts_with(b"HTTP/1.1 101") && head.upgrades() && rest.is_empty());
        let mut word = [0; 4];
        for _ in 0..3 {
            stream.write_all(b"ping").unwrap();
            stream.read_exact(&mut word).unwrap();
            assert_eq!(&word, b"PING");
        }
        assert_eq!(stream.read(&mut word).unwrap(), 0);
    }

    #[test]
    fn the_first_event_arrives_before_a_two_gibibyte_stream_finishes() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (sent, received) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            read_head(&mut stream).unwrap();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: ready\n\n")
                .unwrap();
            received.recv_timeout(Duration::from_secs(5)).unwrap();
            let block = vec![b'x'; 1 << 20];
            for _ in 0..2048 {
                stream.write_all(&block).unwrap();
            }
        });
        let door = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut stream = TcpStream::connect(door.local_addr().unwrap()).unwrap();
        let (client, _) = door.accept().unwrap();
        let proxy = thread::spawn(move || serve(client, &|_| Some(way(address)), &trusting()));
        write!(stream, "GET /orbis-1/events HTTP/1.1\r\nHost: {HOST}\r\n\r\n").unwrap();
        let (head, mut event) = read_head(&mut stream).unwrap();
        assert_eq!(head.find("content-type"), Some(&b"text/event-stream"[..]));
        let initial = b"data: ready\n\n";
        let count = event.len();
        event.resize(initial.len(), 0);
        stream.read_exact(&mut event[count..]).unwrap();
        assert_eq!(event, initial);
        sent.send(()).unwrap();
        assert_eq!(io::copy(&mut stream, &mut io::sink()).unwrap(), 2_u64 << 30);
        server.join().unwrap();
        proxy.join().unwrap();
    }

    #[test]
    fn large_bodies_pass_whole_in_both_directions() {
        const SIZE: usize = 20 << 20;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let (_, mut body) = read_head(&mut stream).unwrap();
            stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").unwrap();
            let mut piece = vec![0; 1 << 16];
            while body.len() < SIZE {
                let count = stream.read(&mut piece).unwrap();
                body.extend(&piece[..count]);
            }
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {SIZE}\r\n\r\n").unwrap();
            stream.write_all(&body).unwrap();
        });
        let door = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut stream = TcpStream::connect(door.local_addr().unwrap()).unwrap();
        let (client, _) = door.accept().unwrap();
        thread::spawn(move || serve(client, &|_| Some(way(address)), &trusting()));
        let body: Vec<u8> = (0..SIZE).map(|at| (at / 7 % 251) as u8).collect();
        write!(
            stream,
            "PUT /orbis-1/f HTTP/1.1\r\nHost: {HOST}\r\nContent-Length: {SIZE}\r\n\r\n"
        )
        .unwrap();
        stream.write_all(&body).unwrap();
        let mut answer = Vec::new();
        stream.read_to_end(&mut answer).unwrap();
        assert!(answer.starts_with(b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\n"));
        assert!(answer.ends_with(&body), "{} bytes", answer.len());
    }

    #[test]
    fn apps_that_speak_https_themselves_are_reached_too() {
        let root = crate::fake::Folder::new("passage");
        let (cert, key) = (root.join("cert"), root.join("key"));
        let made = std::process::Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
            ])
            .args(["-nodes", "-days", "2", "-subj", "/CN=app", "-keyout"])
            .arg(&key)
            .arg("-out")
            .arg(&cert)
            .output()
            .unwrap();
        assert!(made.status.success());
        let read = |path| std::fs::read_to_string(path).unwrap();
        let pairs = serde_json::json!([{ "names": ["app"], "cert": read(cert), "key": read(key) }]);
        let config = crate::tls::server(&pairs).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut way = way(listener.local_addr().unwrap());
        way.secure = true;
        thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut stream = StreamOwned::new(rustls::ServerConnection::new(config).unwrap(), stream);
            let (head, _) = read_head(&mut stream).unwrap();
            assert!(head.first.starts_with(b"GET /safe "));
            stream.write_all(b"HTTP/1.1 200 OK\r\n\r\nsafe").unwrap();
            stream.write_all(&vec![b'x'; 1 << 20]).unwrap();
            stream.flush().unwrap();
        });
        let answer = visit(way, &format!("GET /orbis-1/safe HTTP/1.1\r\nHost: {HOST}\r\n\r\n"));
        assert!(
            answer.contains("\r\n\r\nsafe") && answer.len() > 1 << 20,
            "{}",
            answer.len()
        );
    }
}
