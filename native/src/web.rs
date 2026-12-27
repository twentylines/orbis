//! Downloads over HTTPS. A dropped connection continues where it stopped.

use std::io::{self, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};

use crate::http::{self, invalid, refuse};

const SILENCE: Duration = Duration::from_secs(30);
const TRIES: u32 = 8;
const BUNDLES: [&str; 3] = [
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
    "/etc/ssl/ca-bundle.pem",
];

trait Stream: Read + Write + Send {}
impl<T: Read + Write + Send> Stream for T {}

struct Address<'a> {
    secure: bool,
    host: &'a str,
    port: u16,
    path: &'a str,
}

fn address(url: &str) -> io::Result<Address<'_>> {
    let wrong = || invalid(format!("{url} is not a usable address"));
    let (secure, rest) = match (url.strip_prefix("https://"), url.strip_prefix("http://")) {
        (Some(rest), _) => (true, rest),
        (_, Some(rest)) => (false, rest),
        _ => return Err(wrong()),
    };
    if !url.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(wrong());
    }
    let (place, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let (host, port) = match place.rsplit_once(':') {
        Some((host, port)) => (host, port.parse().map_err(|_| wrong())?),
        None => (place, if secure { 443 } else { 80 }),
    };
    if host.is_empty() || host.contains('@') {
        return Err(wrong());
    }
    let path = if path.is_empty() { "/" } else { path };
    Ok(Address {
        secure,
        host,
        port,
        path,
    })
}

fn status(code: u16) -> io::Error {
    let kind = if matches!(code, 404 | 410) {
        io::ErrorKind::NotFound
    } else {
        io::ErrorKind::Other
    };
    io::Error::new(kind, format!("The download server answered {code}."))
}

type Answer = http::Answer<BufReader<Box<dyn Stream>>>;

pub struct Web {
    tls: Arc<ClientConfig>,
}

impl Default for Web {
    fn default() -> Self {
        // The server's own list is newer, and the built-in one is always there.
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        if let Some(items) = BUNDLES.iter().find_map(|path| CertificateDer::pem_file_iter(path).ok()) {
            roots.add_parsable_certificates(items.flatten());
        }
        Self::with_roots(roots)
    }
}

impl Web {
    fn with_roots(roots: RootCertStore) -> Self {
        let config = ClientConfig::builder_with_provider(crate::tls::provider())
            .with_safe_default_protocol_versions()
            .expect("the built-in protocols are valid")
            .with_root_certificates(roots)
            .with_no_client_auth();
        Self { tls: Arc::new(config) }
    }

    fn session(&self, host: &str) -> io::Result<ClientConnection> {
        let name = ServerName::try_from(host.to_owned()).map_err(|_| invalid("Unusable name"))?;
        ClientConnection::new(Arc::clone(&self.tls), name).map_err(io::Error::other)
    }

    pub fn verify_at(&self, host: &str, target: SocketAddr) -> io::Result<()> {
        let limit = Duration::from_millis(500);
        let mut stream = TcpStream::connect_timeout(&target, limit)?;
        stream.set_read_timeout(Some(limit))?;
        stream.set_write_timeout(Some(limit))?;
        let mut session = self.session(host)?;
        session.complete_io(&mut stream)?;
        Ok(())
    }

    fn connect(&self, address: &Address) -> io::Result<Box<dyn Stream>> {
        let mut last = refuse(format!("{} has no address.", address.host));
        let found = (address.host, address.port).to_socket_addrs().map_err(|_| {
            refuse(format!(
                "{} could not be found. Check the internet connection.",
                address.host
            ))
        })?;
        for one in found {
            match TcpStream::connect_timeout(&one, Duration::from_secs(8)) {
                Ok(stream) => {
                    stream.set_read_timeout(Some(SILENCE))?;
                    stream.set_write_timeout(Some(SILENCE))?;
                    if !address.secure {
                        return Ok(Box::new(stream));
                    }
                    let session = self.session(address.host)?;
                    return Ok(Box::new(StreamOwned::new(session, stream)));
                }
                Err(error) => {
                    last = io::Error::new(error.kind(), format!("{} did not answer: {error}", address.host));
                }
            }
        }
        Err(last)
    }

    fn ask(&self, url: &str, from: u64) -> io::Result<Answer> {
        let address = address(url)?;
        let mut stream = self.connect(&address)?;
        let range = if from > 0 {
            format!("Range: bytes={from}-\r\n")
        } else {
            String::new()
        };
        write!(
            stream,
            "GET {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: orbis\r\nAccept: */*\r\nAccept-Encoding: identity\r\n{range}Connection: close\r\n\r\n",
            address.path, address.host
        )?;
        stream.flush()?;
        let answer = Answer::read(BufReader::with_capacity(64 << 10, stream), 64 << 10);
        answer.map_err(|error| match error.kind() {
            io::ErrorKind::InvalidData => invalid("The download server sent an unusable answer."),
            _ => error,
        })
    }

    /// Where an address leads, without going there.
    pub fn redirect(&self, url: &str) -> io::Result<Option<String>> {
        let answer = self.ask(url, 0)?;
        match answer.status {
            300..=399 => Ok(answer.header("location").map(str::to_owned)),
            200..=299 => Ok(None),
            code => Err(status(code)),
        }
    }

    fn open(&self, url: &str, from: u64) -> io::Result<Answer> {
        let secure = url.starts_with("https://");
        let mut url = url.to_owned();
        for _ in 0..6 {
            let answer = self.ask(&url, from)?;
            if !(300..400).contains(&answer.status) {
                return Ok(answer);
            }
            let next = answer.header("location").ok_or_else(|| status(answer.status))?;
            url = if next.starts_with('/') {
                let start = url.find("://").map_or(0, |at| at + 3);
                let end = url[start..].find('/').map_or(url.len(), |at| start + at);
                format!("{}{next}", &url[..end])
            } else {
                next.to_owned()
            };
            if secure && !url.starts_with("https://") {
                return Err(invalid("The download server sent an unsafe address."));
            }
        }
        Err(invalid("The download server never sent the file."))
    }

    /// A small text, such as a list of releases.
    pub fn text(&self, url: &str, limit: usize) -> io::Result<String> {
        let answer = self.open(url, 0)?;
        if answer.status != 200 {
            return Err(status(answer.status));
        }
        let mut data = Vec::new();
        answer.body.take(limit as u64 + 1).read_to_end(&mut data)?;
        if data.len() > limit {
            return Err(invalid("The download server sent too much."));
        }
        String::from_utf8(data).map_err(|_| invalid("The download server sent an unusable answer."))
    }

    pub fn download<F: FnMut(u64, u64)>(self, url: &str, progress: F) -> io::Result<Download<F>> {
        let mut download = Download {
            web: self,
            url: url.to_owned(),
            at: 0,
            size: 0,
            body: None,
            failed: 0,
            pause: Duration::from_secs(1),
            progress,
        };
        download.reopen()?;
        Ok(download)
    }
}

pub struct Download<F> {
    web: Web,
    url: String,
    at: u64,
    size: u64,
    body: Option<http::Body<BufReader<Box<dyn Stream>>>>,
    failed: u32,
    pause: Duration,
    progress: F,
}

impl<F: FnMut(u64, u64)> Download<F> {
    fn reopen(&mut self) -> io::Result<()> {
        let mut answer = self.web.open(&self.url, self.at)?;
        let (skip, size) = match (answer.status, answer.length) {
            (200, Some(length)) => (self.at, length),
            (206, Some(length)) if self.at > 0 => (0, self.at + length),
            (200 | 206, _) => return Err(invalid("The download server did not say how large the file is.")),
            (code, _) => return Err(status(code)),
        };
        if self.size != 0 && size != self.size {
            return Err(invalid("The file changed while it was being downloaded."));
        }
        self.size = size;
        if io::copy(&mut (&mut answer.body).take(skip), &mut io::sink())? != skip {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        self.body = Some(answer.body);
        Ok(())
    }
}

impl<F: FnMut(u64, u64)> Read for Download<F> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let left = usize::try_from(self.size - self.at).unwrap_or(usize::MAX);
        let most = buffer.len().min(left);
        if most == 0 {
            return Ok(0);
        }
        loop {
            let result = match &mut self.body {
                Some(body) => body.read(&mut buffer[..most]),
                None => self.reopen().and_then(|()| match &mut self.body {
                    Some(body) => body.read(&mut buffer[..most]),
                    None => Ok(0),
                }),
            };
            let error = match result {
                Ok(0) => io::Error::from(io::ErrorKind::UnexpectedEof),
                Ok(count) => {
                    self.at += count as u64;
                    self.failed = 0;
                    (self.progress)(self.at, self.size);
                    return Ok(count);
                }
                Err(error) => error,
            };
            let hopeless = matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::InvalidData);
            if hopeless || self.failed == TRIES {
                return Err(error);
            }
            self.body = None;
            std::thread::sleep(self.pause * (1 << self.failed.min(5)) / 2);
            self.failed += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufRead;
    use std::net::TcpListener;

    #[test]
    fn checks_the_name_and_trust_of_the_local_proxy() {
        let root = crate::fake::Folder::new("proxy-tls");
        let (cert, key) = crate::tls::tests::certificate(&root, "home.example.ts.net");
        let config = crate::tls::server(&serde_json::json!([{ "cert": cert, "key": key }])).unwrap();
        let mut roots = RootCertStore::empty();
        roots
            .add(CertificateDer::from_pem_slice(cert.as_bytes()).unwrap())
            .unwrap();
        let trusted = Web::with_roots(roots);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let target = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut session = rustls::ServerConnection::new(config.clone()).unwrap();
                let _ = session.complete_io(&mut stream);
            }
        });
        trusted.verify_at("home.example.ts.net", target).unwrap();
        assert!(trusted.verify_at("other.example.ts.net", target).is_err());
        assert!(Web::default().verify_at("home.example.ts.net", target).is_err());
        server.join().unwrap();
    }

    /// Answers one request after the other with the given texts, then hangs up.
    fn serve(answers: Vec<Vec<u8>>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let served = std::thread::spawn(move || {
            let mut asked = Vec::new();
            for answer in answers {
                let (mut stream, _) = listener.accept().unwrap();
                let mut head = String::new();
                let mut lines = BufReader::new(stream.try_clone().unwrap());
                while !head.ends_with("\r\n\r\n") && lines.read_line(&mut head).unwrap() > 0 {}
                asked.push(head);
                stream.write_all(&answer).unwrap();
            }
            asked
        });
        (url, served)
    }

    fn quick(url: &str) -> io::Result<Vec<u8>> {
        let mut data = Vec::new();
        let mut download = Web::default().download(url, |_, _| {})?;
        download.pause = Duration::ZERO;
        download.read_to_end(&mut data)?;
        Ok(data)
    }

    #[test]
    fn continues_after_a_dropped_connection() {
        let (url, served) = serve(vec![
            b"HTTP/1.1 302 Found\r\nLocation: /real\r\n\r\n".to_vec(),
            b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n0123".to_vec(),
            b"HTTP/1.1 503 No\r\nContent-Length: 0\r\n\r\n".to_vec(),
            b"HTTP/1.1 206 Partial\r\nContent-Length: 6\r\n\r\n45".to_vec(),
            b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n0123456789".to_vec(),
        ]);
        assert_eq!(quick(&format!("{url}/file")).unwrap(), b"0123456789");
        let asked = served.join().unwrap();
        assert!(asked[1].starts_with("GET /real "));
        assert!(asked[3].contains("Range: bytes=4-\r\n") && asked[4].contains("Range: bytes=6-\r\n"));
    }

    #[test]
    fn never_joins_two_different_files() {
        let (url, _) = serve(vec![
            b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n0123".to_vec(),
            b"HTTP/1.1 206 Partial\r\nContent-Length: 9\r\n\r\n456789xyz".to_vec(),
        ]);
        assert_eq!(quick(&url).unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn says_when_there_is_nothing() {
        let (url, _) = serve(vec![b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".to_vec()]);
        assert_eq!(quick(&url).unwrap_err().kind(), io::ErrorKind::NotFound);
        assert!(address("ftp://x/").is_err() && address("https://a@b/").is_err());
    }

    #[test]
    fn reads_texts() {
        let (url, _) = serve(vec![
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2;x\r\nde\r\n0\r\n\r\n".to_vec(),
            b"HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n".to_vec(),
        ]);
        let web = Web::default();
        assert_eq!(web.text(&url, 50).unwrap(), "abcde");
        assert!(web.text(&url, 50).is_err());
    }
}
