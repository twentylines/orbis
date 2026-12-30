use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::Value;

const MAX_HEAD: u64 = 16 * 1024;

pub fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

/// Says why something is not done.
pub fn refuse(message: impl Into<String>) -> io::Error {
    io::Error::other(message.into())
}

/// Lets one absolute deadline bound a whole exchange, however slowly the peer sends.
pub trait Deadline: Read + Write {
    fn limit(&self, remaining: Duration) -> io::Result<()>;
}

impl Deadline for UnixStream {
    fn limit(&self, remaining: Duration) -> io::Result<()> {
        self.set_read_timeout(Some(remaining))?;
        self.set_write_timeout(Some(remaining))
    }
}

impl Deadline for std::net::TcpStream {
    fn limit(&self, remaining: Duration) -> io::Result<()> {
        self.set_read_timeout(Some(remaining))?;
        self.set_write_timeout(Some(remaining))
    }
}

fn arm(stream: &impl Deadline, deadline: Instant) -> io::Result<()> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(io::ErrorKind::TimedOut.into());
    }
    stream.limit(remaining)
}

/// Reads until one absolute moment, however slowly the peer sends.
struct Timed<'a, S> {
    stream: &'a mut S,
    deadline: Instant,
}

impl<S: Deadline> Read for Timed<'_, S> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        arm(self.stream, self.deadline)?;
        self.stream.read(buffer)
    }
}

type Headers = Vec<(String, String)>;

/// The first line of a message and its headers.
fn read_head(source: &mut impl BufRead, most: u64) -> io::Result<(String, Headers)> {
    let mut source = source.take(most);
    let mut next = || {
        let mut line = String::new();
        source.read_line(&mut line)?;
        match line.strip_suffix("\r\n") {
            Some(line) => Ok(line.to_owned()),
            None if line.ends_with('\n') => Err(invalid("Malformed header")),
            None if source.limit() == 0 => Err(invalid("The headers are too large")),
            None => Err(io::ErrorKind::UnexpectedEof.into()),
        }
    };
    let first = next()?;
    let mut headers = Headers::new();
    loop {
        let line = next()?;
        if line.is_empty() {
            return Ok((first, headers));
        }
        let (name, value) = line.split_once(':').ok_or_else(|| invalid("Malformed header"))?;
        let token = |byte: u8| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte);
        if name.is_empty() || !name.bytes().all(token) || value.bytes().any(|byte| byte < 32 && byte != 9) {
            return Err(invalid("Malformed header"));
        }
        headers.push((name.to_ascii_lowercase(), value.trim().to_owned()));
    }
}

fn header<'a>(headers: &'a Headers, name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

pub struct Request {
    pub method: String,
    pub path: String,
    pub query: String,
    pub body: Vec<u8>,
    headers: Headers,
}

impl Request {
    pub fn read(stream: &mut impl Deadline, max_body: usize, deadline: Instant) -> io::Result<Self> {
        Self::read_with_limit(stream, |_| max_body, deadline)
    }

    pub fn read_with_limit(
        stream: &mut impl Deadline,
        limit: impl FnOnce(&str) -> usize,
        deadline: Instant,
    ) -> io::Result<Self> {
        let mut source = BufReader::new(Timed { stream, deadline });
        let (first, headers) = read_head(&mut source, MAX_HEAD)?;
        let first: Vec<&str> = first.split(' ').collect();
        let [method, target, "HTTP/1.1" | "HTTP/1.0"] = first[..] else {
            return Err(invalid("Malformed request"));
        };
        if !target.starts_with('/') {
            return Err(invalid("Malformed request"));
        }
        for name in ["content-length", "host", "transfer-encoding"] {
            if headers.iter().filter(|(key, _)| key == name).count() > 1 {
                return Err(invalid("Ambiguous request"));
            }
        }
        if header(&headers, "transfer-encoding").is_some() {
            return Err(invalid("Chunked requests are not supported"));
        }
        let length = match header(&headers, "content-length") {
            Some(value) if value.bytes().all(|byte| byte.is_ascii_digit()) => {
                value.parse::<usize>().map_err(|_| invalid("Malformed length"))?
            }
            Some(_) => return Err(invalid("Malformed length")),
            None => 0,
        };
        if length > limit(target) {
            return Err(invalid("The request is too large"));
        }
        let mut body = vec![0; length];
        source.read_exact(&mut body)?;
        if !source.buffer().is_empty() {
            return Err(invalid("The request length does not match"));
        }
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        Ok(Self {
            method: method.to_owned(),
            path: path.to_owned(),
            query: query.to_owned(),
            body,
            headers,
        })
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }

    pub fn json(&self) -> io::Result<Value> {
        serde_json::from_slice(&self.body).map_err(|_| invalid("Send valid JSON"))
    }
}

/// Where a tunnel should lead. Nothing of what goes through it may come before the answer.
pub fn tunnel(stream: &mut impl Deadline, deadline: Instant) -> io::Result<String> {
    let mut source = BufReader::new(Timed { stream, deadline });
    let (first, _) = read_head(&mut source, MAX_HEAD)?;
    match first.split(' ').collect::<Vec<_>>()[..] {
        ["CONNECT", target, "HTTP/1.1" | "HTTP/1.0"] if source.buffer().is_empty() => Ok(target.to_owned()),
        _ => Err(invalid("Malformed request")),
    }
}

pub struct Response {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn new(status: u16, kind: &str, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            headers: vec![("Content-Type", kind.to_owned())],
            body: body.into(),
        }
    }

    pub fn json(status: u16, value: &Value) -> Self {
        Self::new(status, "application/json", value.to_string())
    }

    pub fn empty(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Vec::new(),
        }
    }

    pub fn with(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.headers.push((name, value.into()));
        self
    }

    pub fn write(&self, stream: &mut impl Deadline, head_only: bool, deadline: Instant) -> io::Result<()> {
        let reason = match self.status {
            200 => "OK",
            202 => "Accepted",
            204 => "No Content",
            302 => "Found",
            400 => "Bad Request",
            401 => "Unauthorized",
            403 => "Forbidden",
            404 => "Not Found",
            405 => "Method Not Allowed",
            409 => "Conflict",
            422 => "Unprocessable Content",
            423 => "Locked",
            429 => "Too Many Requests",
            _ => "Service Unavailable",
        };
        let mut head = format!("HTTP/1.1 {} {reason}\r\n", self.status);
        for (name, value) in &self.headers {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        if self.status != 204 {
            head.push_str(&format!("Content-Length: {}\r\n", self.body.len()));
        }
        head.push_str("Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n");
        arm(stream, deadline)?;
        stream.write_all(head.as_bytes())?;
        if !head_only {
            for part in self.body.chunks(64 * 1024) {
                arm(stream, deadline)?;
                stream.write_all(part)?;
            }
        }
        stream.flush()
    }
}

pub struct Reply {
    pub status: u16,
    headers: Headers,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }

    pub fn json(&self) -> io::Result<Value> {
        serde_json::from_slice(&self.body).map_err(|_| invalid("The service sent an invalid response"))
    }
}

/// What was asked for, without the marks around its chunks. An answer that ends too early is an error.
pub struct Body<R> {
    source: R,
    /// How much is left of all of it, or of this chunk. Without a length it goes on until the other side hangs up.
    left: Option<u64>,
    chunked: bool,
    started: bool,
}

impl<R: BufRead> Body<R> {
    fn next_chunk(&mut self) -> io::Result<()> {
        if self.started {
            self.source.read_exact(&mut [0; 2])?;
        }
        self.started = true;
        let mut line = String::new();
        (&mut self.source).take(1024).read_line(&mut line)?;
        if line.is_empty() {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let size = line.split([';', '\r']).next().unwrap_or_default().trim();
        let size = u64::from_str_radix(size, 16).ok().filter(|_| line.ends_with('\n'));
        let size = size.ok_or_else(|| invalid("Malformed chunk"))?;
        self.chunked = size > 0;
        self.left = Some(size);
        Ok(())
    }
}

impl<R: BufRead> Read for Body<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.chunked && self.left == Some(0) {
            self.next_chunk()?;
        }
        let most = self
            .left
            .map_or(buffer.len(), |left| (buffer.len() as u64).min(left) as usize);
        if most == 0 {
            return Ok(0);
        }
        let count = self.source.read(&mut buffer[..most])?;
        if let Some(left) = &mut self.left {
            if count == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            *left -= count as u64;
        }
        Ok(count)
    }
}

pub struct Answer<R> {
    pub status: u16,
    headers: Headers,
    /// Of everything, if the other side said it.
    pub length: Option<u64>,
    pub body: Body<R>,
}

impl<R: BufRead> Answer<R> {
    pub fn read(mut source: R, most: u64) -> io::Result<Self> {
        let (first, headers) = read_head(&mut source, most)?;
        let status = first
            .strip_prefix("HTTP/1.")
            .and_then(|line| line.get(2..5)?.parse().ok());
        let status = status.ok_or_else(|| invalid("Malformed response"))?;
        let chunked = header(&headers, "transfer-encoding").is_some_and(|kind| kind.eq_ignore_ascii_case("chunked"));
        let length = header(&headers, "content-length").and_then(|value| value.parse().ok());
        let empty = matches!(status, 204 | 304);
        let body = Body {
            source,
            left: if chunked || empty { Some(0) } else { length },
            chunked: chunked && !empty,
            started: false,
        };
        Ok(Self {
            status,
            headers,
            length,
            body,
        })
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }
}

pub fn connect(socket: &Path, deadline: Instant) -> io::Result<UnixStream> {
    let mut address: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    address.sun_family = libc::AF_UNIX as _;
    let name = socket.as_os_str().as_bytes();
    if name.is_empty() || name.contains(&0) || name.len() >= address.sun_path.len() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    for (to, byte) in address.sun_path.iter_mut().zip(name) {
        *to = *byte as _;
    }
    let fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let stream = unsafe { UnixStream::from_raw_fd(fd) };
    arm(&stream, deadline)?;
    let size = std::mem::size_of_val(&address) as libc::socklen_t;
    if unsafe { libc::connect(stream.as_raw_fd(), (&raw const address).cast(), size) } < 0 {
        let error = io::Error::last_os_error();
        return Err(if error.kind() == io::ErrorKind::WouldBlock {
            io::ErrorKind::TimedOut.into()
        } else {
            error
        });
    }
    Ok(stream)
}

/// One bounded HTTP request over a local Unix socket.
pub fn call(
    socket: &Path,
    method: &str,
    target: &str,
    headers: &[(&str, &str)],
    body: Option<&Value>,
    limit: usize,
    timeout: Duration,
) -> io::Result<Reply> {
    let deadline = Instant::now() + timeout;
    let mut stream = connect(socket, deadline)?;
    let body = body.map(Value::to_string).unwrap_or_default();
    let mut request = format!("{method} {target} HTTP/1.1\r\nConnection: close\r\n");
    if !headers.iter().any(|(name, _)| *name == "Host") {
        request.push_str("Host: localhost\r\n");
    }
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    if !body.is_empty() || method == "POST" {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        ));
    }
    request.push_str("\r\n");
    request.push_str(&body);
    arm(&stream, deadline)?;
    stream.write_all(request.as_bytes())?;

    let source = Timed {
        stream: &mut stream,
        deadline,
    };
    let answer = Answer::read(BufReader::new(source), MAX_HEAD)?;
    let mut body = Vec::new();
    let headers = answer.headers;
    answer.body.take(limit as u64 + 1).read_to_end(&mut body)?;
    if body.len() > limit {
        return Err(invalid("The response is too large"));
    }
    Ok(Reply {
        status: answer.status,
        headers,
        body,
    })
}

/// Sends an optional file and hands over the answer line by line. Only silence is limited, not the total time.
pub fn follow(
    socket: &Path,
    method: &str,
    target: &str,
    file: Option<&std::fs::File>,
    silence: Duration,
    mut each: impl FnMut(&[u8]) -> io::Result<()>,
) -> io::Result<u16> {
    let mut stream = connect(socket, Instant::now() + silence)?;
    stream.set_read_timeout(Some(silence))?;
    stream.set_write_timeout(Some(silence))?;
    let length = file.map_or(Ok(0), |file| file.metadata().map(|info| info.len()))?;
    write!(
        stream,
        "{method} {target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\
         Content-Type: application/x-tar\r\nContent-Length: {length}\r\n\r\n"
    )?;
    if let Some(file) = file {
        // The service may answer with an error before it has read everything.
        let _ = io::copy(&mut &*file, &mut stream);
    }
    let answer = Answer::read(BufReader::new(stream), MAX_HEAD)?;
    let mut body = BufReader::new(answer.body);
    let mut line = Vec::new();
    while (&mut body).take(1 << 20).read_until(b'\n', &mut line)? > 0 {
        each(&line)?;
        line.clear();
    }
    Ok(answer.status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_deadline_includes_waiting_for_room_on_a_unix_socket() {
        let folder = crate::fake::Folder::new("backlog");
        let socket = folder.join("full.sock");
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        assert_eq!(unsafe { libc::listen(listener.as_raw_fd(), 0) }, 0);
        let _first = UnixStream::connect(&socket).unwrap();
        std::thread::scope(|scope| {
            let (send, receive) = std::sync::mpsc::channel();
            let waiting = scope.spawn(move || {
                let error = call(&socket, "GET", "/", &[], None, 0, Duration::from_millis(100))
                    .err()
                    .unwrap();
                let _ = send.send(error.kind());
            });
            let result = receive.recv_timeout(Duration::from_secs(2));
            drop(listener);
            waiting.join().unwrap();
            assert_eq!(result.unwrap(), io::ErrorKind::TimedOut);
        });
    }

    fn parse(raw: &str) -> io::Result<Request> {
        let (mut client, mut server) = UnixStream::pair()?;
        client.write_all(raw.as_bytes())?;
        client.shutdown(std::net::Shutdown::Write)?;
        Request::read(&mut server, 64, Instant::now() + Duration::from_secs(1))
    }

    #[test]
    fn reads_a_request() {
        let request = parse("POST /a/b?c=1 HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}").unwrap();
        assert_eq!(
            (request.method.as_str(), request.path.as_str(), request.query.as_str()),
            ("POST", "/a/b", "c=1")
        );
        assert_eq!(request.header("host"), Some("x"));
        assert!(request.json().unwrap().is_object());
    }

    #[test]
    fn refuses_ambiguous_or_oversized_requests() {
        for raw in [
            "GET / HTTP/2\r\n\r\n",
            "GET http://x/ HTTP/1.1\r\n\r\n",
            "GET / HTTP/1.1\r\nBad Header: x\r\n\r\n",
            "POST / HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nab",
            "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
            "POST / HTTP/1.1\r\nContent-Length: +2\r\n\r\nab",
            "POST / HTTP/1.1\r\nContent-Length: 65\r\n\r\n",
            "POST / HTTP/1.1\r\nContent-Length: 1\r\n\r\nab",
            "POST / HTTP/1.1\r\nContent-Length: 5\r\n\r\nab",
        ] {
            assert!(parse(raw).is_err(), "{raw:?}");
        }
    }

    #[test]
    fn a_slow_peer_cannot_outlast_the_deadline() {
        let (mut client, mut server) = UnixStream::pair().unwrap();
        client.write_all(b"GET / HT").unwrap();
        let started = Instant::now();
        assert!(Request::read(&mut server, 64, started + Duration::from_millis(80)).is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn decodes_chunks() {
        let read = |chunks: &str| {
            let raw = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{chunks}");
            let mut body = Vec::new();
            let answer = Answer::read(raw.as_bytes(), MAX_HEAD)?;
            answer.body.take(64).read_to_end(&mut body).map(|_| body)
        };
        assert_eq!(read("3\r\nabc\r\n2;x=y\r\nde\r\n0\r\n\r\n").unwrap(), b"abcde");
        for wrong in ["3\r\nab", "3\r\nabc\r\n", "zz\r\n", "2", "ffffffffffffffff\r\nab", ""] {
            assert!(read(wrong).is_err(), "{wrong:?}");
        }
    }
}
