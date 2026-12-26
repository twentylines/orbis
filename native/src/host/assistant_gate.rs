//! The only ways out for a locked-in AI program: the Orbis tools, and the servers of the company behind it.
//!
//! The program has a network of its own that leads nowhere. It hands its one listener to the Host, which answers here.

use std::collections::HashMap;
use std::io::{self, Write};
use std::net::{IpAddr, Shutdown, TcpListener, TcpStream, ToSocketAddrs};
use std::os::fd::AsRawFd;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::packages::refuse;
use crate::files;
use crate::http::{Deadline, Request, Response, tunnel};

pub const INSIDE: &str = "127.0.0.1:4070";
const TOOLS: &str = "/api/mcp";
const AT_ONCE: usize = 24;
const QUESTION: usize = 4 << 20;
/// No answer takes longer.
const IDLE: Duration = Duration::from_secs(600);

pub struct Ways {
    pub names: &'static [&'static str],
    pub orbis: String,
    /// Stays out here. The program can use the tools, but it never holds the key to them.
    pub key: String,
    pub reach: fn(&str) -> io::Result<TcpStream>,
}

/// Everything that is connected through a gate, so that it can be cut from outside.
#[derive(Default)]
struct Lines {
    closed: bool,
    next: usize,
    open: HashMap<usize, (TcpStream, bool)>,
    used_tools: bool,
}

struct Line<'a>(&'a Mutex<Lines>, usize);

impl<'a> Line<'a> {
    fn hold(lines: &'a Mutex<Lines>, stream: &TcpStream, tool: bool) -> io::Result<Self> {
        let mut all = files::locked(lines);
        if all.closed || all.open.len() >= AT_ONCE * 2 {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        let number = all.next;
        all.next += 1;
        all.open.insert(number, (stream.try_clone()?, tool));
        Ok(Self(lines, number))
    }
}

impl Drop for Line<'_> {
    fn drop(&mut self) {
        files::locked(self.0).open.remove(&self.1);
    }
}

struct Access {
    ways: Ways,
    lines: Mutex<Lines>,
}

pub struct Gate(TcpListener, Arc<Mutex<Option<Arc<Access>>>>);

impl Gate {
    pub fn open(listener: TcpListener, ways: Ways) -> io::Result<Self> {
        let outside = listener.try_clone()?;
        outside.set_nonblocking(true)?;
        let gate = Self(
            listener,
            Arc::new(Mutex::new(Some(Arc::new(Access {
                ways,
                lines: Mutex::default(),
            })))),
        );
        let active = gate.1.clone();
        std::thread::spawn(move || {
            let mut poll = libc::pollfd {
                fd: outside.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            loop {
                if unsafe { libc::poll(&mut poll, 1, -1) } < 0 {
                    if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    return;
                }
                let current = files::locked(&active);
                let stream = match outside.accept() {
                    Ok((stream, _)) => stream,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
                    Err(_) => return,
                };
                let Some(access) = current.clone() else { continue };
                drop(current);
                std::thread::spawn(move || {
                    let _line = Line::hold(&access.lines, &stream, false)?;
                    access.ways.pass(stream, &access.lines)
                });
            }
        });
        Ok(gate)
    }

    pub fn resume(&self, ways: Ways) -> io::Result<()> {
        let mut current = files::locked(&self.1);
        if current.is_some() {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        for _ in 0..AT_ONCE {
            match self.0.accept() {
                Ok(_) => continue,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    *current = Some(Arc::new(Access {
                        ways,
                        lines: Mutex::default(),
                    }));
                    return Ok(());
                }
                Err(error) => return Err(error),
            }
        }
        Err(io::ErrorKind::WouldBlock.into())
    }

    pub fn pause(&self) -> bool {
        let Some(access) = files::locked(&self.1).take() else {
            return false;
        };
        let mut lines = files::locked(&access.lines);
        lines.closed = true;
        for (stream, _) in lines.open.values() {
            let _ = stream.shutdown(Shutdown::Both);
        }
        !lines.used_tools && !lines.open.values().any(|(_, tool)| *tool)
    }
}

impl Drop for Gate {
    fn drop(&mut self) {
        self.pause();
        unsafe { libc::shutdown(self.0.as_raw_fd(), libc::SHUT_RDWR) };
    }
}

impl Ways {
    fn pass(&self, mut stream: TcpStream, lines: &Mutex<Lines>) -> io::Result<()> {
        let deadline = Instant::now() + Duration::from_secs(30);
        stream.limit(Duration::from_secs(30))?;
        let mut start = [0; 1];
        stream.peek(&mut start)?;
        let answer = if start == *b"C" {
            self.lead(&mut stream, lines, deadline)
        } else {
            self.ask(&mut stream, lines, deadline)
        };
        answer.or_else(|error| {
            let status = if error.kind() == io::ErrorKind::PermissionDenied {
                403
            } else {
                503
            };
            Response::empty(status).write(&mut stream, false, deadline)
        })
    }

    fn lead(&self, stream: &mut TcpStream, lines: &Mutex<Lines>, deadline: Instant) -> io::Result<()> {
        let target = tunnel(stream, deadline)?;
        let name = target.strip_suffix(":443").unwrap_or_default();
        if !self.names.contains(&name) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let company = (self.reach)(name)?;
        let _line = Line::hold(lines, &company, false)?;
        stream.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")?;
        relay(stream, &company)
    }

    /// One request with one answer, and only to the tools. Whatever else Orbis offers does not exist here.
    fn ask(&self, stream: &mut TcpStream, lines: &Mutex<Lines>, deadline: Instant) -> io::Result<()> {
        const KEPT: [&str; 5] = [
            "accept",
            "content-type",
            "mcp-protocol-version",
            "mcp-session-id",
            "user-agent",
        ];
        let request = Request::read(stream, QUESTION, deadline)?;
        if self.key.is_empty() || request.path != TOOLS || !request.query.is_empty() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let setup = (request.method == "GET" && request.body.is_empty())
            || (request.body.len() <= 4096
                && request.json().is_ok_and(|value| {
                    matches!(
                        value["method"].as_str(),
                        Some("initialize" | "notifications/initialized" | "server/discover" | "tools/list" | "ping")
                    )
                }));
        if !setup {
            files::locked(lines).used_tools = true;
        }
        let mut head = format!(
            "{} /api/assistant/tools HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n",
            request.method,
            self.orbis,
            self.key,
            request.body.len()
        );
        for name in KEPT {
            if let Some(value) = request.header(name) {
                head.push_str(&format!("{name}: {value}\r\n"));
            }
        }
        head.push_str("\r\n");
        let address = self.orbis.to_socket_addrs()?.next().ok_or(io::ErrorKind::NotFound)?;
        let mut orbis = TcpStream::connect_timeout(&address, Duration::from_secs(5))?;
        let _line = Line::hold(lines, &orbis, true)?;
        orbis.write_all(&[head.as_bytes(), &request.body].concat())?;
        orbis.set_read_timeout(Some(Duration::from_secs(1000)))?;
        // From here on an error is only the end of the answer.
        let _ = io::copy(&mut orbis, stream);
        Ok(())
    }
}

fn relay(inside: &TcpStream, outside: &TcpStream) -> io::Result<()> {
    for stream in [inside, outside] {
        stream.set_read_timeout(Some(IDLE))?;
        stream.set_write_timeout(Some(IDLE))?;
    }
    std::thread::scope(|scope| {
        scope.spawn(|| carry(outside, inside));
        carry(inside, outside);
    });
    Ok(())
}

fn carry(mut from: &TcpStream, mut to: &TcpStream) {
    if io::copy(&mut from, &mut to).is_ok() {
        let _ = to.shutdown(Shutdown::Write);
    } else {
        let _ = from.shutdown(Shutdown::Both);
        let _ = to.shutdown(Shutdown::Both);
    }
}

/// Reaches a company on the internet. A name that leads back into this network is not that company.
pub fn company(name: &str) -> io::Result<TcpStream> {
    let mut problem = refuse(format!("{name} could not be found."));
    for address in (name, 443).to_socket_addrs()?.filter(|one| public(one.ip())) {
        match TcpStream::connect_timeout(&address, Duration::from_secs(10)) {
            Ok(stream) => return Ok(stream),
            Err(error) => problem = error,
        }
    }
    Err(problem)
}

fn public(address: IpAddr) -> bool {
    match address.to_canonical() {
        IpAddr::V4(address) => {
            let [first, second, ..] = address.octets();
            !(address.is_private()
                || address.is_loopback()
                || address.is_link_local()
                || address.is_multicast()
                || address.is_broadcast()
                || first == 0
                || (first == 100 && (64..128).contains(&second)))
        }
        IpAddr::V6(address) => match address.segments() {
            [0x64, 0xff9b, 0, 0, 0, 0, high, low] => {
                let ([a, b], [c, d]) = (high.to_be_bytes(), low.to_be_bytes());
                public(IpAddr::from([a, b, c, d]))
            }
            [first, ..] => first & 0xe000 == 0x2000,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn listener() -> (TcpListener, String) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        (listener, address)
    }

    /// Answers one connection and tells what came in.
    fn answers(words: &'static [u8]) -> (String, std::thread::JoinHandle<String>) {
        let (listener, address) = listener();
        let heard = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut heard = [0; 2048];
            let count = stream.read(&mut heard).unwrap();
            stream.write_all(words).unwrap();
            String::from_utf8_lossy(&heard[..count]).into_owned()
        });
        (address, heard)
    }

    fn ways(orbis: String) -> Ways {
        Ways {
            names: &["api.example"],
            orbis,
            key: "a-key".to_owned(),
            reach: |name| {
                assert_eq!(name, "api.example");
                let (address, _) = answers(b"from the company");
                TcpStream::connect(address)
            },
        }
    }

    fn say(address: &str, words: &str) -> TcpStream {
        let mut stream = TcpStream::connect(address).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        stream.write_all(words.as_bytes()).unwrap();
        stream
    }

    fn all(mut stream: TcpStream) -> String {
        let mut text = String::new();
        stream.read_to_string(&mut text).unwrap();
        text
    }

    #[test]
    fn leads_to_the_company_and_the_tools_and_nowhere_else() {
        let (orbis, heard) = answers(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nthe tools");
        let (listener, address) = listener();
        let gate = Gate::open(listener, ways(orbis)).unwrap();

        let mut company = say(&address, "CONNECT api.example:443 HTTP/1.1\r\nHost: x\r\n\r\n");
        let mut start = [0; 39];
        company.read_exact(&mut start).unwrap();
        assert_eq!(&start, b"HTTP/1.1 200 Connection established\r\n\r\n");
        company.write_all(b"hello").unwrap();
        assert_eq!(all(company), "from the company");

        for other in [
            "CONNECT api.example:22",
            "CONNECT 127.0.0.1:443",
            "CONNECT 192.168.0.1:443",
            "CONNECT evil.example:443",
            "CONNECT api.example.evil.example:443",
            "POST /api/auth/login",
            "GET /api/mcp/../user-settings",
            "GET /api/mcp?x=1",
        ] {
            let answer = all(say(&address, &format!("{other} HTTP/1.1\r\nHost: x\r\n\r\n")));
            assert!(answer.starts_with("HTTP/1.1 403 "), "{other}: {answer}");
        }

        let request = "POST /api/mcp HTTP/1.1\r\nHost: evil\r\nAuthorization: Bearer own\r\nCookie: session=1\r\n\
                       X-Forwarded-For: 1.1.1.1\r\nContent-Length: 2\r\n\r\n{}";
        assert!(all(say(&address, request)).ends_with("the tools"));
        let heard = heard.join().unwrap();
        assert!(
            heard.starts_with("POST /api/assistant/tools HTTP/1.1\r\n") && heard.ends_with("\r\n\r\n{}"),
            "{heard}"
        );
        assert!(heard.contains("Authorization: Bearer a-key\r\n"), "{heard}");
        for secret in ["own", "session", "1.1.1.1", "evil"] {
            assert!(!heard.contains(secret), "{heard}");
        }

        drop(gate);
        assert!(TcpStream::connect(&address).is_err());
    }

    #[test]
    fn refuses_idle_requests_and_only_the_next_key_can_be_sent() {
        let (listener, address) = listener();
        let gate = Gate::open(listener, ways("unused".into())).unwrap();
        let mut old = say(&address, "POST /api/mcp HTTP/1.1\r\n");
        assert!(gate.pause());
        let request = "POST /api/mcp HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}";
        let mut idle = say(&address, request);
        let (orbis, heard) = answers(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nnew answer");
        let mut next = ways(orbis);
        next.key = "different".into();
        gate.resume(next).unwrap();
        for early in [&mut old, &mut idle] {
            let _ = early.write_all(b"Host: x\r\nContent-Length: 2\r\n\r\n{}");
            assert!(!matches!(early.read(&mut [0; 1]), Ok(1)));
        }
        assert!(all(say(&address, request)).ends_with("new answer"));
        let sent = heard.join().unwrap();
        assert!(sent.contains("Authorization: Bearer different\r\n"));
        assert!(!sent.contains("a-key"));
        assert!(!gate.pause());
    }

    #[test]
    fn cuts_every_open_line_when_it_closes() {
        let (outside, there) = listener();
        static THERE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        THERE.set(there).unwrap();
        let (listener, address) = listener();
        let reach = |_: &str| TcpStream::connect(THERE.get().unwrap());
        let gate = Gate::open(
            listener,
            Ways {
                reach,
                ..ways(String::new())
            },
        )
        .unwrap();
        let mut program = say(&address, "CONNECT api.example:443 HTTP/1.1\r\nHost: x\r\n\r\n");
        let (mut company, _) = outside.accept().unwrap();
        program.read_exact(&mut [0; 39]).unwrap();
        // The program hangs up, but the company never does.
        drop(program);
        assert_eq!(company.read(&mut [0; 8]).unwrap(), 0);
        let lines = files::locked(&gate.1).as_ref().unwrap().clone();
        assert_eq!(files::locked(&lines.lines).open.len(), 2);
        drop(gate);
        assert!(files::wait_for(Duration::from_secs(5), 20, || {
            files::locked(&lines.lines).open.is_empty() && Arc::strong_count(&lines) == 1
        }));
    }

    #[test]
    fn a_name_that_leads_into_this_network_is_not_a_company() {
        for own in [
            "127.0.0.1",
            "0.0.0.0",
            "10.1.2.3",
            "192.168.1.30",
            "100.100.1.1",
            "169.254.169.254",
            "::1",
            "fe80::1",
            "fd00::1",
            "::ffff:192.168.0.1",
            "64:ff9b::c0a8:1",
        ] {
            assert!(!public(own.parse().unwrap()), "{own}");
        }
        for company in ["160.79.104.10", "2607:6bc0::10", "64:ff9b::a04f:680a"] {
            assert!(public(company.parse().unwrap()), "{company}");
        }
    }
}
