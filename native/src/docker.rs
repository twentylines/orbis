use std::collections::BTreeMap;
use std::fs::File;
use std::io;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::files;
use crate::http::{self, invalid, refuse};
use crate::json::Json;
use crate::package::hex;

const LIST_LIMIT: usize = 16 * 1024 * 1024;
/// Half seconds that a port of Orbis may still be in use.
const PORT_WAIT: usize = if cfg!(test) { 2 } else { 20 };

pub struct Docker {
    socket: PathBuf,
    /// Nothing waits for an answer after this.
    until: Option<Instant>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Container {
    pub id: String,
    #[serde(default)]
    pub names: Vec<String>,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub labels: Option<BTreeMap<String, String>>,
}

impl Container {
    pub fn is(&self, name: &str) -> bool {
        self.names.iter().any(|value| value.trim_start_matches('/') == name)
    }

    pub fn label(&self, name: &str) -> Option<&str> {
        self.labels.as_ref()?.get(name).map(String::as_str)
    }

    pub fn stopped(&self) -> bool {
        matches!(
            self.state.as_str(),
            "exited" | "created" | "dead" | "configured" | "initialized"
        )
    }
}

/// Docker asks systemd for a place for every container, and systemd hangs up while the system updates it.
fn lost_systemd(message: &str) -> bool {
    message.contains("unable to start unit") || crate::systemd::hung_up(message)
}

/// The port that kept a container from starting, in the words of every Docker since version 20.
fn taken_port(message: &str) -> Option<u16> {
    if !["address already in use", "port is already allocated"]
        .iter()
        .any(|end| message.contains(end))
    {
        return None;
    }
    let start = [
        "failed to bind host port for ",
        "failed to bind host port ",
        "listen udp4 ",
        "listen udp6 ",
        "listen udp ",
        "Bind for ",
        "listen tcp4 ",
        "listen tcp6 ",
        "listen tcp ",
    ];
    let (_, rest) = start.iter().find_map(|start| message.split_once(start))?;
    let address = rest.split([' ', '/']).next()?;
    // It can be followed by where it leads to: 0.0.0.0:443:172.18.0.3:443
    let address = match address.strip_prefix('[') {
        Some(rest) => rest.split_once("]:")?.1,
        None => address.split_once(':')?.1,
    };
    address.split(':').next()?.parse().ok()
}

/// Docker was told to use an address that no network of this server has.
fn lost_address(message: &str) -> bool {
    message.contains("cannot assign requested address")
}

/// Something that Docker does not have is not a failure.
pub fn found<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

impl Docker {
    pub fn at(socket: impl Into<PathBuf>) -> Self {
        Self {
            socket: socket.into(),
            until: None,
        }
    }

    /// For whoever would rather know nothing than wait longer than this in all for a Docker that hangs.
    pub fn within(&self, patience: Duration) -> Self {
        Self {
            socket: self.socket.clone(),
            until: Some(Instant::now() + patience),
        }
    }

    pub fn socket(&self) -> &Path {
        &self.socket
    }

    pub fn context(name: &str) -> Self {
        let socket = context_socket(name, Path::new("/root/.docker"));
        Self::at(socket.unwrap_or_else(|| PathBuf::from("/var/run/docker.sock")))
    }

    fn get(&self, target: &str, seconds: u64) -> io::Result<Value> {
        self.send("GET", target, None, Duration::from_secs(seconds))?.json()
    }

    fn act(&self, method: &str, target: &str, seconds: u64) -> io::Result<()> {
        self.send(method, target, None, Duration::from_secs(seconds)).map(drop)
    }

    fn send(&self, method: &str, target: &str, body: Option<&Value>, timeout: Duration) -> io::Result<http::Reply> {
        if method != "GET" {
            files::point()?;
        }
        let left = self.until.map(|until| until.saturating_duration_since(Instant::now()));
        let timeout = left.map_or(timeout, |left| timeout.min(left));
        let reply = http::call(&self.socket, method, target, &[], body, LIST_LIMIT, timeout).map_err(|error| {
            // A missing socket must never look like a missing container.
            let kind = match error.kind() {
                io::ErrorKind::NotFound => io::ErrorKind::NotConnected,
                kind => kind,
            };
            io::Error::new(kind, format!("Docker does not answer: {error}"))
        })?;
        if (200..400).contains(&reply.status) {
            return Ok(reply);
        }
        let message = reply
            .json()
            .ok()
            .and_then(|body| body["message"].as_str().map(str::to_owned));
        Err(if reply.status == 404 {
            io::Error::new(io::ErrorKind::NotFound, message.unwrap_or_default())
        } else {
            refuse(message.unwrap_or_else(|| format!("Docker answered {}", reply.status)))
        })
    }

    /// Whether health checks can be frequent at the start only. Docker 25 and newer can.
    pub fn checks_slow_down(&self) -> bool {
        self.get("/version", 10)
            .is_ok_and(|version| at_least(version["ApiVersion"].text(), (1, 44)))
    }

    pub fn uses_selinux(&self) -> bool {
        self.get("/info", 20).is_ok_and(|info| {
            info["SecurityOptions"]
                .texts()
                .any(|option| option.split(',').any(|part| part == "name=selinux"))
        })
    }

    /// Where Docker writes the output of a container that does not say so itself.
    pub fn log_driver(&self) -> Option<String> {
        let info = self.get("/info", 20).ok()?;
        info["LoggingDriver"].as_str().map(str::to_owned)
    }

    pub(crate) fn running(&self) -> io::Result<Value> {
        self.get("/containers/json", 1)
    }

    pub fn list(&self) -> io::Result<Vec<Container>> {
        let list = self.get("/containers/json?all=1", 20)?;
        serde_json::from_value(list).map_err(|_| invalid("Docker sent an invalid container list"))
    }

    pub fn inspect(&self, id: &str) -> io::Result<Value> {
        self.get(&format!("/containers/{id}/json"), 10)
    }

    pub fn start(&self, id: &str) -> io::Result<()> {
        self.insist(id, lost_systemd)
    }

    /// Starts it, and tries again while what stands in the way is about to pass.
    fn insist(&self, id: &str, passes: impl Fn(&str) -> bool) -> io::Result<()> {
        let start = || self.act("POST", &format!("/containers/{id}/start"), 60);
        let mut result = start();
        for _ in 0..PORT_WAIT {
            if !matches!(&result, Err(error) if passes(&error.to_string())) {
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
            result = start();
        }
        result
    }

    /// Afterwards it runs and reaches Docker, even if it ran before.
    pub fn revive(&self, id: &str) -> io::Result<()> {
        // Whatever used the port may just be ending, like the program or container that had it before, and the network of
        // this server may just be starting.
        let result = self.insist(id, |text| {
            lost_systemd(text) || taken_port(text).is_some() || lost_address(text)
        });
        result.map_err(|error| self.explained(error))?;
        self.reconnect(id, 30)
    }

    /// Docker only says that a port is in use, not by whom.
    fn explained(&self, error: io::Error) -> io::Error {
        let text = error.to_string();
        if lost_address(&text) && text.contains(crate::power::PROXY) {
            return refuse(
                "Orbis is set to listen on an address that this server does not have any more. Let it listen on every \
                 address with: sudo orbis network listen=0.0.0.0",
            );
        }
        let Some(port) = taken_port(&text) else { return error };
        let holder = self.publisher(port, None).or_else(|| crate::ports::holder(port));
        refuse(format!(
            "Port {port} is used by {}. Stop that and try again.",
            holder.as_deref().unwrap_or("another program")
        ))
    }

    /// The running container that has a port of this server, on this address or on any.
    pub fn publisher(&self, port: u16, address: Option<IpAddr>) -> Option<String> {
        let containers = self.get("/containers/json", 20).unwrap_or_default();
        let meets = |open: &Value| {
            let theirs = open["IP"].text().parse::<IpAddr>().ok();
            open["PublicPort"].as_u64() == Some(port.into())
                && open["Type"] == "tcp"
                && address
                    .zip(theirs)
                    .is_none_or(|(one, other)| one == other || one.is_unspecified() || other.is_unspecified())
        };
        let container = containers.each().find(|one| one["Ports"].each().any(meets))?;
        Some(format!(
            "the container {}",
            container["Names"][0].text().trim_start_matches('/')
        ))
    }

    /// Docker can restart without its containers. They then keep a socket that leads nowhere.
    pub fn reconnect(&self, id: &str, grace: u64) -> io::Result<()> {
        let process = &self.inspect(id)?["State"]["Pid"];
        let mounts = std::fs::read_to_string(format!("/proc/{process}/mountinfo")).unwrap_or_default();
        if lost_socket(&mounts) {
            self.restart(id, grace)?;
        }
        Ok(())
    }

    /// Docker kills the container itself once the grace period ends.
    pub fn stop(&self, id: &str, grace: u64) -> io::Result<()> {
        self.act("POST", &format!("/containers/{id}/stop?t={grace}"), grace + 15)
    }

    pub fn restart(&self, id: &str, grace: u64) -> io::Result<()> {
        self.act("POST", &format!("/containers/{id}/restart?t={grace}"), grace + 45)
    }

    pub fn kill(&self, id: &str) -> io::Result<()> {
        self.act("POST", &format!("/containers/{id}/kill"), 15)
    }

    /// Asks a container to stop, ends it if it does not, and only succeeds once it certainly does not run.
    pub fn halt(&self, id: &str, grace: u64) -> io::Result<()> {
        let mut failure = self.stop(id, grace).err();
        for force in [false, true] {
            if force {
                failure = self.kill(id).err().or(failure);
            }
            match self.halted(id) {
                Ok(true) => return Ok(()),
                Ok(false) => {}
                Err(error) => failure = Some(error),
            }
        }
        Err(failure.unwrap_or_else(|| refuse(format!("{} does not stop.", crate::power::called(id)))))
    }

    fn halted(&self, id: &str) -> io::Result<bool> {
        for _ in 0..20 {
            match self.inspect(id) {
                Ok(value) if value["State"]["Running"] == false => return Ok(true),
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(true),
                Err(error) => return Err(error),
                Ok(_) => std::thread::sleep(Duration::from_millis(100)),
            }
        }
        Ok(false)
    }

    pub fn remove(&self, id: &str) -> io::Result<()> {
        self.act("DELETE", &format!("/containers/{id}"), 20)
    }

    pub fn force_remove(&self, id: &str) -> io::Result<()> {
        self.act("DELETE", &format!("/containers/{id}?force=1"), 60)
    }

    pub fn images(&self) -> io::Result<Value> {
        self.get("/images/json", 30)
    }

    /// Docker refuses this while anything still uses the image.
    pub fn remove_image(&self, id: &str) -> io::Result<()> {
        self.act("DELETE", &format!("/images/{id}"), 120)
    }

    pub fn rename(&self, id: &str, name: &str) -> io::Result<()> {
        let target = format!("/containers/{id}/rename?name={name}");
        self.act("POST", &target, 20)
    }

    pub fn create(&self, name: &str, body: &Value) -> io::Result<String> {
        let target = format!("/containers/create?name={name}");
        let reply = self
            .send("POST", &target, Some(body), Duration::from_secs(120))?
            .json()?;
        let id = reply["Id"].as_str().map(str::to_owned);
        id.ok_or_else(|| invalid("Docker did not name the new container"))
    }

    pub fn connect(&self, network: &str, id: &str, endpoint: &Value) -> io::Result<()> {
        let body = json!({ "Container": id, "EndpointConfig": endpoint });
        let target = format!("/networks/{network}/connect");
        self.send("POST", &target, Some(&body), Duration::from_secs(30))
            .map(drop)
    }

    /// Runs a program inside a container. If it fails, its own words are the error.
    pub fn execute(&self, id: &str, command: &[&str], environment: &[String], limit: Duration) -> io::Result<()> {
        self.output(id, command, environment, limit).map(drop)
    }

    /// The same for what the program says.
    pub fn output(&self, id: &str, command: &[&str], environment: &[String], limit: Duration) -> io::Result<String> {
        let quick = Duration::from_secs(30);
        let body =
            json!({ "Cmd": command, "Env": environment, "AttachStdout": true, "AttachStderr": true, "Tty": true });
        let job = self
            .send("POST", &format!("/containers/{id}/exec"), Some(&body), quick)?
            .json()?;
        let job = job["Id"]
            .as_str()
            .ok_or_else(|| invalid("Docker did not start the program"))?;
        let body = json!({ "Detach": false, "Tty": true });
        let said = self.send("POST", &format!("/exec/{job}/start"), Some(&body), limit)?;
        let result = self.get(&format!("/exec/{job}/json"), 30)?;
        if result["ExitCode"] == 0 {
            return Ok(String::from_utf8_lossy(&said.body).into_owned());
        }
        let last = crate::command::last_words(&said.body);
        Err(refuse(if last.is_empty() {
            format!("{} failed in {id}", command[0])
        } else {
            last
        }))
    }

    pub fn volumes(&self) -> io::Result<Value> {
        self.get("/volumes", 60)
    }

    pub fn volume(&self, name: &str) -> io::Result<Value> {
        self.get(&format!("/volumes/{name}"), 20)
    }

    pub fn create_volume(&self, name: &str, labels: &Value) -> io::Result<Value> {
        let body = json!({ "Name": name, "Labels": labels });
        self.send("POST", "/volumes/create", Some(&body), Duration::from_secs(30))?
            .json()
    }

    pub fn image(&self, reference: &str) -> io::Result<Value> {
        self.get(&format!("/images/{reference}/json"), 20)
    }

    /// Follows a transfer and reports how many bytes are done, and of how many.
    fn transfer(
        &self,
        target: &str,
        file: Option<&File>,
        silence: Duration,
        mut progress: impl FnMut(u64, u64),
    ) -> io::Result<()> {
        let mut layers = BTreeMap::<String, (u64, u64)>::new();
        let mut failure = None;
        let status = http::follow(&self.socket, "POST", target, file, silence, |line| {
            let Ok(news) = serde_json::from_slice::<Value>(line) else {
                return Ok(());
            };
            if let Some(text) = news["error"].as_str().or(news["message"].as_str()) {
                failure = Some(text.to_owned());
            }
            let layer = news["id"].text().to_owned();
            let detail = &news["progressDetail"];
            match (
                news["status"].as_str(),
                detail["current"].as_u64(),
                detail["total"].as_u64(),
            ) {
                (Some("Downloading"), Some(current), Some(total)) if total > 0 => {
                    layers.insert(layer, (current.min(total), total));
                }
                (Some("Download complete" | "Pull complete"), ..) => {
                    if let Some((current, total)) = layers.get_mut(&layer) {
                        *current = *total;
                    }
                }
                _ => return Ok(()),
            }
            let (done, all) = layers.values().fold((0, 0), |sum, one| (sum.0 + one.0, sum.1 + one.1));
            if all > 0 {
                progress(done, all);
            }
            Ok(())
        })?;
        match failure {
            Some(text) => Err(refuse(text)),
            None if (200..300).contains(&status) => Ok(()),
            None => Err(refuse(format!("Docker answered {status}"))),
        }
    }

    pub fn pull(&self, reference: &str, progress: impl FnMut(u64, u64)) -> io::Result<()> {
        let target = format!("/images/create?fromImage={}", encode(reference));
        self.transfer(&target, None, Duration::from_secs(120), progress)
    }

    pub fn load(&self, archive: &Path) -> io::Result<()> {
        let file = File::open(archive)?;
        self.transfer(
            "/images/load?quiet=1",
            Some(&file),
            Duration::from_secs(1800),
            |_, _| {},
        )
    }

    pub fn network(&self, name: &str) -> io::Result<Value> {
        self.get(&format!("/networks/{name}"), 10)
    }

    pub fn create_network(&self, body: &Value) -> io::Result<()> {
        self.send("POST", "/networks/create", Some(body), Duration::from_secs(30))
            .map(drop)
    }

    /// The newest lines a container wrote, to say why it does not work.
    pub fn last_words(&self, id: &str) -> String {
        let target = format!("/containers/{id}/logs?stdout=1&stderr=1&tail=60");
        let body = self
            .send("GET", &target, None, Duration::from_secs(5))
            .map(|reply| reply.body);
        let body = body.unwrap_or_default();
        let mut text = String::new();
        let mut rest = &body[..];
        while rest.len() > 8 && rest[0] <= 2 {
            let size = u32::from_be_bytes([rest[4], rest[5], rest[6], rest[7]]) as usize;
            let end = (8 + size).min(rest.len());
            text.push_str(&String::from_utf8_lossy(&rest[8..end]));
            rest = &rest[end..];
        }
        reason(&text)
    }

    pub fn wait_healthy(&self, id: &str, limit: Duration) -> io::Result<()> {
        let deadline = std::time::Instant::now() + limit;
        let mut since: Option<(std::time::Instant, String)> = None;
        let mut restarts = None;
        loop {
            let mut container = self.inspect(id)?;
            let state = container["State"].take();
            let count = container["RestartCount"].as_u64().unwrap_or(0);
            if count >= *restarts.get_or_insert(count) + 3 {
                return Err(refuse(format!(
                    "{} keeps stopping with code {}. {}",
                    crate::power::called(id),
                    state["ExitCode"],
                    self.last_words(id)
                )));
            }
            let started = state["StartedAt"].text();
            // Without a health check, staying up for a moment is the only sign there is.
            if matches!(state["Health"]["Status"].as_str(), None | Some("")) && state["Running"] == true {
                match &since {
                    Some((at, seen)) if seen == started => {
                        if at.elapsed() >= Duration::from_millis(600) {
                            return Ok(());
                        }
                    }
                    _ => since = Some((std::time::Instant::now(), started.to_owned())),
                }
            }
            if state["Running"] == true && state["Health"]["Status"] == "healthy" {
                return Ok(());
            }
            if std::time::Instant::now() >= deadline {
                return Err(refuse(format!(
                    "{} started but did not become healthy in time. {}",
                    crate::power::called(id),
                    self.last_words(id)
                )));
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
}

fn lost_socket(mounts: &str) -> bool {
    let mut sources = mounts.lines().filter_map(|line| line.split(' ').nth(3));
    sources.any(|source| source.ends_with(".sock//deleted"))
}

fn at_least(version: &str, wanted: (u32, u32)) -> bool {
    let parsed = version
        .split_once('.')
        .and_then(|(major, minor)| Some((major.parse().ok()?, minor.parse().ok()?)));
    parsed.is_some_and(|version: (u32, u32)| version >= wanted)
}

fn encode(text: &str) -> String {
    let plain = |byte: &u8| byte.is_ascii_alphanumeric() || b"-._~/".contains(byte);
    text.as_bytes()
        .iter()
        .map(|byte| {
            if plain(byte) {
                (*byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

fn context_socket(name: &str, config: &Path) -> Option<PathBuf> {
    if name.is_empty() || name == "default" {
        return None;
    }
    let digest = hex(Sha256::digest(name));
    let text = std::fs::read(config.join("contexts/meta").join(digest).join("meta.json")).ok()?;
    let value: Value = serde_json::from_slice(&text).ok()?;
    value["Endpoints"]["docker"]["Host"]
        .as_str()?
        .strip_prefix("unix://")
        .map(PathBuf::from)
}

/// The line of a program's last output that says what went wrong.
fn reason(log: &str) -> String {
    let mut plain = String::with_capacity(log.len());
    let mut letters = log.chars();
    while let Some(letter) = letters.next() {
        if letter == '\u{1b}' {
            letters.by_ref().find(|c| c.is_ascii_alphabetic());
        } else {
            plain.push(letter);
        }
    }
    let lines = || {
        plain
            .lines()
            .map(str::trim)
            .filter(|line| line.chars().any(char::is_alphanumeric))
    };
    let telling = |line: &&str| {
        let line = line.to_ascii_lowercase();
        !line.starts_with("at ")
            && !line.ends_with(',')
            && ["error", "fatal", "panic", "cannot", "failed"]
                .iter()
                .any(|word| line.contains(word))
    };
    let found = lines()
        .rfind(telling)
        .or_else(|| lines().next_back())
        .unwrap_or_default();
    found
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(300)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_start_waits_for_systemd_but_not_for_other_problems() {
        let root = crate::fake::Folder::new("unit");
        let fake = crate::fake::Fake::whole(&root);
        let id = fake.add("one", &json!({ "Image": "one:1" }));
        fake.refuse(&id, "the disk is full");
        fake.docker().start(&id).unwrap_err();
        assert_eq!(fake.took().iter().filter(|call| call.starts_with("start")).count(), 1);
        fake.refuse(
            &id,
            "unable to set unit properties: Message recipient disconnected from message bus",
        );
        let later = fake.clone();
        let back = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            later.refused.lock().unwrap().clear();
        });
        fake.docker().start(&id).unwrap();
        back.join().unwrap();
        assert!(fake.runs("one"));
    }

    #[test]
    fn a_socket_docker_replaced_is_recognised() {
        let line = |source: &str| {
            format!("36 35 0:26 / / rw - overlay o rw\n98 36 0:27 {source} /run/docker.sock ro - tmpfs t rw\n")
        };
        assert!(lost_socket(&line("/docker.sock//deleted")));
        assert!(!lost_socket(&line("/docker.sock")));
        assert!(!lost_socket(&line("/notes//deleted")));
    }

    #[test]
    fn a_port_in_use_is_waited_for_and_then_explained() {
        let start =
            "failed to set up container networking: driver failed programming external connectivity on endpoint ";
        for (said, port) in [
            (
                "proxy (d1e): failed to bind host port for 0.0.0.0:443:172.18.0.3:443/tcp: address already in use",
                443,
            ),
            (
                "proxy (d1e): failed to bind host port for [::]:443:[fd00::3]:443/tcp: address already in use",
                443,
            ),
            (
                "proxy (d1e): Bind for 0.0.0.0:8080 failed: port is already allocated",
                8080,
            ),
            (
                "proxy (d1e): Error starting userland proxy: listen tcp4 0.0.0.0:80: bind: address already in use",
                80,
            ),
        ] {
            assert_eq!(taken_port(&format!("{start}{said}")), Some(port), "{said}");
        }
        assert_eq!(taken_port("no such image"), None);
        assert_eq!(taken_port("something: address already in use"), None);

        let root = crate::fake::Folder::new("ports");
        let fake = crate::fake::Fake::whole(&root);
        let docker = fake.docker();
        fake.add("proxy", &json!({}));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let taken = format!("Bind for 0.0.0.0:{port} failed: port is already allocated");
        fake.refuse("proxy", &taken);
        let said = docker.revive("proxy").unwrap_err().to_string();
        assert!(
            said.starts_with(&format!("Port {port} is used by ")) && !said.contains("another program"),
            "{said}"
        );
        fake.refuse(
            "proxy",
            "on endpoint runtipi-reverse-proxy (d1e): failed to bind host port for 10.9.9.9:80:172.18.0.3:80/tcp: \
             cannot assign requested address",
        );
        let said = docker.revive("proxy").unwrap_err().to_string();
        assert!(said.ends_with("sudo orbis network listen=0.0.0.0"), "{said}");
        fake.refuse("proxy", "no space left on device");
        assert_eq!(
            docker.revive("proxy").unwrap_err().to_string(),
            "no space left on device"
        );
    }

    #[test]
    fn compares_api_versions_as_numbers() {
        assert!(at_least("1.44", (1, 44)) && at_least("1.100", (1, 44)) && at_least("2.0", (1, 44)));
        assert!(!at_least("1.43", (1, 44)) && !at_least("1.9", (1, 44)) && !at_least("", (1, 44)));
    }

    #[test]
    fn resolves_local_contexts_only() {
        let root = crate::fake::Folder::new("context");
        let digest = hex(Sha256::digest("lab"));
        let meta = root.join("contexts/meta").join(digest);
        std::fs::create_dir_all(&meta).unwrap();
        let write = |host: &str| {
            std::fs::write(
                meta.join("meta.json"),
                json!({"Endpoints": {"docker": {"Host": host}}}).to_string(),
            )
            .unwrap()
        };
        write("unix:///run/lab.sock");
        assert_eq!(context_socket("lab", &root), Some("/run/lab.sock".into()));
        write("tcp://10.0.0.1:2375");
        assert_eq!(context_socket("lab", &root), None);
        assert_eq!(context_socket("default", &root), None);
        assert_eq!(context_socket("other", &root), None);
    }

    #[test]
    fn the_reason_is_the_error_and_not_the_stack() {
        let log = "starting\n\u{1b}[31m[Nest] 1 ERROR\u{1b}[39m Error: no database\n    at run (main.mjs:1:2)\n  moduleRef: {\n    id: 'x'\n  }\n}\n";
        assert_eq!(reason(log), "[Nest] 1 ERROR Error: no database");
        let dump =
            "error: relation \"app\" already exists\n    at run (x.js:1)\n  severity: 'ERROR',\n  code: '42P07',\n}";
        assert_eq!(reason(dump), "error: relation \"app\" already exists");
        assert_eq!(reason("one\ntwo\n"), "two");
        assert_eq!(reason(""), "");
    }
}
