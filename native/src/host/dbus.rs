//! Just enough D-Bus to talk to system services.

use std::io::{self, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

const LARGEST: usize = 32 << 20;

fn malformed() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "The system bus sent an invalid message")
}

#[derive(Default)]
pub struct Body {
    bytes: Vec<u8>,
    signature: String,
}

impl Body {
    fn align(&mut self, to: usize) {
        self.bytes.resize(self.bytes.len().next_multiple_of(to), 0);
    }

    fn number(&mut self, value: u32) {
        self.align(4);
        self.bytes.extend(value.to_le_bytes());
    }

    fn string(&mut self, text: &str) {
        self.number(text.len() as u32);
        self.bytes.extend(text.as_bytes());
        self.bytes.push(0);
    }

    pub fn text(mut self, text: &str) -> Self {
        self.signature.push('s');
        self.string(text);
        self
    }

    pub fn flag(mut self, flag: bool) -> Self {
        self.signature.push('b');
        self.number(u32::from(flag));
        self
    }

    pub fn long(mut self, value: u64) -> Self {
        self.signature.push('t');
        self.align(8);
        self.bytes.extend(value.to_le_bytes());
        self
    }

    pub fn list<T: AsRef<str>>(mut self, all: &[T]) -> Self {
        self.signature.push_str("as");
        self.number(0);
        let start = self.bytes.len();
        for one in all {
            self.string(one.as_ref());
        }
        let length = (self.bytes.len() - start) as u32;
        self.bytes[start - 4..start].copy_from_slice(&length.to_le_bytes());
        self
    }
}

/// Reads values in order. The caller knows what a method or signal contains.
pub struct Values<'a> {
    bytes: &'a [u8],
    at: usize,
    big: bool,
}

impl<'a> Values<'a> {
    fn take(&mut self, align: usize, count: usize) -> io::Result<&'a [u8]> {
        let start = self.at.next_multiple_of(align);
        let end = start.checked_add(count).ok_or_else(malformed)?;
        let part = self.bytes.get(start..end).ok_or_else(malformed)?;
        self.at = end;
        Ok(part)
    }

    pub fn number(&mut self) -> io::Result<u32> {
        let bytes = self.take(4, 4)?.try_into().map_err(|_| malformed())?;
        Ok(if self.big {
            u32::from_be_bytes(bytes)
        } else {
            u32::from_le_bytes(bytes)
        })
    }

    pub fn text(&mut self) -> io::Result<String> {
        let length = self.number()? as usize;
        let text = self.take(1, length)?;
        self.take(1, 1)?;
        String::from_utf8(text.to_vec()).map_err(|_| malformed())
    }

    pub fn list(&mut self) -> io::Result<Vec<String>> {
        let length = self.number()? as usize;
        let end = self.at + length;
        let mut all = Vec::new();
        while self.at < end {
            all.push(self.text()?);
        }
        Ok(all)
    }

    fn short(&mut self) -> io::Result<&'a str> {
        let length = usize::from(self.take(1, 1)?[0]);
        let text = self.take(1, length)?;
        self.take(1, 1)?;
        std::str::from_utf8(text).map_err(|_| malformed())
    }
}

#[derive(Default)]
pub struct Message {
    kind: u8,
    reply: u32,
    pub path: String,
    pub member: String,
    error: String,
    body: Vec<u8>,
    big: bool,
}

impl Message {
    pub fn values(&self) -> Values<'_> {
        Values {
            bytes: &self.body,
            at: 0,
            big: self.big,
        }
    }
}

pub struct Bus {
    stream: UnixStream,
    serial: u32,
    pending: Vec<u8>,
    signals: Vec<Message>,
}

impl Bus {
    pub fn system() -> io::Result<Self> {
        Self::open(Path::new("/run/dbus/system_bus_socket"))
    }

    pub fn open(path: &Path) -> io::Result<Self> {
        let mut stream = UnixStream::connect(path)?;
        stream.set_read_timeout(Some(Duration::from_secs(10)))?;
        stream.set_write_timeout(Some(Duration::from_secs(10)))?;
        let user = crate::package::hex(unsafe { libc::geteuid() }.to_string());
        stream.write_all(format!("\0AUTH EXTERNAL {user}\r\n").as_bytes())?;
        let mut answer = Vec::new();
        let mut byte = [0];
        while !answer.ends_with(b"\r\n") && answer.len() < 512 {
            stream.read_exact(&mut byte)?;
            answer.push(byte[0]);
        }
        if !answer.starts_with(b"OK ") {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        stream.write_all(b"BEGIN\r\n")?;
        let mut bus = Self {
            stream,
            serial: 0,
            pending: Vec::new(),
            signals: Vec::new(),
        };
        bus.ask("Hello", Body::default())?;
        Ok(bus)
    }

    /// For the bus itself.
    fn ask(&mut self, member: &str, body: Body) -> io::Result<()> {
        let own = "org.freedesktop.DBus";
        let limit = Duration::from_secs(10);
        self.call(own, "/org/freedesktop/DBus", own, member, body, limit)
            .map(drop)
    }

    fn send(&mut self, to: &str, path: &str, interface: &str, member: &str, body: &Body) -> io::Result<u32> {
        self.serial += 1;
        let mut head = Body::default();
        head.bytes.extend([b'l', 1, 0, 1]);
        head.number(body.bytes.len() as u32);
        head.number(self.serial);
        head.number(0);
        let start = head.bytes.len();
        for (code, kind, text) in [(1, 'o', path), (2, 's', interface), (3, 's', member), (6, 's', to)] {
            head.align(8);
            head.bytes.extend([code, 1, kind as u8, 0]);
            head.string(text);
        }
        if !body.signature.is_empty() {
            head.align(8);
            head.bytes.extend([8, 1, b'g', 0, body.signature.len() as u8]);
            head.bytes.extend(body.signature.as_bytes());
            head.bytes.push(0);
        }
        let length = (head.bytes.len() - start) as u32;
        head.bytes[start - 4..start].copy_from_slice(&length.to_le_bytes());
        head.align(8);
        head.bytes.extend(&body.bytes);
        self.stream.write_all(&head.bytes)?;
        Ok(self.serial)
    }

    fn parse(&self) -> io::Result<Option<(Message, usize)>> {
        let bytes = &self.pending;
        if bytes.len() < 16 {
            return Ok(None);
        }
        let mut values = Values {
            bytes,
            at: 4,
            big: bytes[0] == b'B',
        };
        let body = values.number()? as usize;
        values.number()?;
        let fields = values.number()? as usize;
        let start = (16 + fields).next_multiple_of(8);
        if start + body > LARGEST {
            return Err(malformed());
        }
        if bytes.len() < start + body {
            return Ok(None);
        }
        let mut message = Message {
            kind: bytes[1],
            big: values.big,
            body: bytes[start..start + body].to_vec(),
            ..Message::default()
        };
        while values.at < 16 + fields {
            let code = values.take(8, 1)?[0];
            match (code, values.short()?) {
                (5, "u") => message.reply = values.number()?,
                (9, "u") => drop(values.number()?),
                (_, "g") => drop(values.short()?),
                (code, "s" | "o") => {
                    let text = values.text()?;
                    match code {
                        1 => message.path = text,
                        3 => message.member = text,
                        4 => message.error = text,
                        _ => {}
                    }
                }
                _ => return Err(malformed()),
            }
        }
        Ok(Some((message, start + body)))
    }

    fn receive(&mut self, deadline: Instant) -> io::Result<Message> {
        loop {
            if let Some((message, used)) = self.parse()? {
                self.pending.drain(..used);
                return Ok(message);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(io::ErrorKind::TimedOut.into());
            }
            self.stream.set_read_timeout(Some(left))?;
            let mut chunk = [0; 16 << 10];
            match self.stream.read(&mut chunk) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(count) => self.pending.extend_from_slice(&chunk[..count]),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Err(io::ErrorKind::TimedOut.into()),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => return Err(error),
            }
        }
    }

    pub fn call(
        &mut self,
        to: &str,
        path: &str,
        interface: &str,
        member: &str,
        body: Body,
        limit: Duration,
    ) -> io::Result<Message> {
        let serial = self.send(to, path, interface, member, &body)?;
        let deadline = Instant::now() + limit;
        loop {
            let message = self.receive(deadline)?;
            match message.kind {
                2 if message.reply == serial => return Ok(message),
                3 if message.reply == serial => {
                    let text = message.values().text().unwrap_or_default();
                    return Err(io::Error::other(format!("{}: {text}", message.error)));
                }
                4 => self.signals.push(message),
                _ => {}
            }
        }
    }

    pub fn listen(&mut self, path: &str) -> io::Result<()> {
        self.ask(
            "AddMatch",
            Body::default().text(&format!("type='signal',path='{path}'")),
        )
    }

    pub fn signal(&mut self, deadline: Instant) -> io::Result<Message> {
        if !self.signals.is_empty() {
            return Ok(self.signals.remove(0));
        }
        loop {
            let message = self.receive(deadline)?;
            if message.kind == 4 {
                return Ok(message);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_survive_a_round_trip() {
        let body = Body::default()
            .text("é")
            .flag(true)
            .long(1 << 40)
            .list(&["a", "", "ccc"])
            .text("end");
        assert_eq!(body.signature, "sbtass");
        let mut values = Values {
            bytes: &body.bytes,
            at: 0,
            big: false,
        };
        assert_eq!((values.text().unwrap().as_str(), values.number().unwrap()), ("é", 1));
        values.take(8, 8).unwrap();
        assert_eq!(values.list().unwrap(), ["a", "", "ccc"]);
        assert_eq!(values.text().unwrap(), "end");
        assert!(values.text().is_err());
    }
}
