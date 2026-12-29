//! An HTTPS address for every app that needs nothing but the server's own Tailscale name.
//!
//! Tailscale opens one port per app on that name, with the certificate it already has, and passes on what arrives there.
//! The listener here knows the app by a secret in the path and reaches it inside the server. The app keeps its ports,
//! networks and settings, and its other addresses work as before.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::docker::Docker;
use crate::files::{self, locked};
use crate::http::refuse;
use crate::json::Json;
use crate::passage::{self, Way};
use crate::power::CORE;

/// Nothing else uses these by default, and the system never hands them out by itself.
const PORTS: std::ops::RangeInclusive<u16> = 21_000..=21_999;
const SECRET: &str = "orbis-";
const HERE: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const CORE_PORT: u16 = 3000;
/// How long an address of a container counts. It changes when the app starts again.
const FRESH: Duration = Duration::from_secs(5);
/// What the names of containers begin with that nobody installed through Orbis. No app can have such a name.
const FOUND: char = '@';
const MOST: usize = 512;
const MOST_APPS: usize = 500;

/// Where an app listens.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
struct Place {
    container: Option<String>,
    /// Inside the container.
    port: Option<u16>,
    /// On the server itself.
    published: Option<u16>,
    /// The app speaks HTTPS itself.
    secure: bool,
    sign_in: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Door {
    port: u16,
    secret: String,
    /// Gone while the app is stopped or removed. It gets the same port when it comes back.
    #[serde(default)]
    place: Option<Place>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct Register {
    #[serde(default)]
    listen: u16,
    /// Proves to the dashboard that a question comes from here.
    #[serde(default)]
    key: String,
    #[serde(default)]
    doors: BTreeMap<String, Door>,
}

/// The open port of a container that somebody runs without Orbis.
struct Open {
    /// Changes when the container is made again.
    container: String,
    place: Place,
    port: u16,
    /// Until it is asked again whether it is a web page.
    pause: Duration,
}

type Pages = HashMap<(String, u16), (Option<bool>, Instant)>;
type Seen = HashMap<String, (Option<Vec<IpAddr>>, Instant)>;

pub struct Doors {
    file: PathBuf,
    docker: Docker,
    register: Mutex<Register>,
    dashboard: Mutex<Option<String>>,
    seen: Mutex<Seen>,
    /// What answered like a web page, and whether over HTTPS.
    pages: Mutex<Pages>,
    open: AtomicUsize,
    tls: Arc<rustls::ClientConfig>,
}

fn is_ours(site: &Value) -> bool {
    let handlers = site["Handlers"].as_object().filter(|handlers| handlers.len() == 1);
    let target = handlers
        .and_then(|handlers| handlers.get("/"))
        .and_then(|handler| handler["Proxy"].as_str());
    let path = target
        .and_then(|target| target.strip_prefix("http://127.0.0.1:"))
        .and_then(|rest| rest.split_once('/'));
    path.is_some_and(|(_, path)| path.strip_prefix(SECRET).is_some_and(|secret| secret.len() == 32))
}

fn port_of(address: &str) -> Option<u16> {
    address
        .rsplit_once(':')?
        .1
        .parse()
        .ok()
        .filter(|port| PORTS.contains(port))
}

/// The ports of the range that Tailscale uses for somebody else.
fn foreign(serve: &Value) -> BTreeSet<u16> {
    let sites = serve["Web"].as_object();
    let ours: BTreeSet<u16> = sites
        .into_iter()
        .flatten()
        .filter(|(_, site)| is_ours(site))
        .filter_map(|(address, _)| port_of(address))
        .collect();
    let open = serve["Foreground"]
        .as_object()
        .into_iter()
        .flat_map(|open| open.values());
    let elsewhere = open.filter_map(|config| config["TCP"].as_object()).flatten();
    let used = serve["TCP"].as_object().into_iter().flatten();
    let used = used
        .filter_map(|(port, _)| port.parse().ok())
        .filter(|port| !ours.contains(port));
    used.chain(elsewhere.filter_map(|(port, _)| port.parse().ok()))
        .collect()
}

fn is_container_name(name: &str) -> bool {
    name.starts_with(|first: char| first.is_ascii_alphanumeric())
        && name.len() <= 255
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
}

/// What Tailscale has to serve for these doors. Everything that is not ours stays as it is.
fn with_doors(serve: &Value, name: &str, register: &Register) -> Value {
    let mut serve = if serve.is_object() { serve.clone() } else { json!({}) };
    let ours: Vec<String> = serve["Web"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(address, site)| is_ours(site) && port_of(address).is_some())
        .map(|(address, _)| address.clone())
        .collect();
    let foreign = foreign(&serve);
    for address in ours {
        let port = port_of(&address).unwrap_or_default().to_string();
        for (kind, key) in [("Web", &address), ("TCP", &port)] {
            if let Some(all) = serve.get_mut(kind).and_then(Value::as_object_mut) {
                all.remove(key);
            }
        }
    }
    for door in register.doors.values().filter(|door| door.place.is_some()) {
        if foreign.contains(&door.port) {
            continue;
        }
        let target = format!("http://127.0.0.1:{}/{}", register.listen, door.secret);
        serve["TCP"][door.port.to_string()] = json!({ "HTTPS": true });
        serve["Web"][format!("{name}:{}", door.port)] = json!({ "Handlers": { "/": { "Proxy": target } } });
    }
    for kind in ["TCP", "Web"] {
        if serve[kind].as_object().is_some_and(serde_json::Map::is_empty) {
            serve[kind].take();
        }
    }
    if let Some(all) = serve.as_object_mut() {
        all.retain(|_, value| !value.is_null());
    }
    serve
}

/// Whether anything on this server listens on this port already.
fn is_used(port: u16) -> bool {
    TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).is_err()
}

fn secret() -> io::Result<String> {
    Ok(format!("{SECRET}{}", crate::package::hex(crate::auth::random::<16>()?)))
}

impl Register {
    /// Takes over which apps or containers there are. Each keeps its port for good, so an address never leads to another
    /// app.
    fn update(
        &mut self,
        containers: bool,
        apps: BTreeMap<String, Place>,
        foreign: &BTreeSet<u16>,
        used: impl Fn(u16) -> bool,
    ) -> io::Result<()> {
        for (id, door) in &mut self.doors {
            if id.starts_with(FOUND) == containers && !apps.contains_key(id) {
                door.place = None;
            }
        }
        for (id, place) in apps {
            let known = self.doors.get(&id).filter(|door| !foreign.contains(&door.port));
            let (port, secret) = match known {
                Some(door) => (door.port, door.secret.clone()),
                None => (self.free(foreign, &used)?, secret()?),
            };
            let place = Some(place);
            self.doors.insert(id, Door { port, secret, place });
        }
        Ok(())
    }

    fn free(&mut self, foreign: &BTreeSet<u16>, used: impl Fn(u16) -> bool) -> io::Result<u16> {
        let taken: BTreeSet<u16> = self.doors.values().map(|door| door.port).collect();
        let free = |taken: &BTreeSet<u16>| {
            PORTS
                .into_iter()
                .find(|port| !taken.contains(port) && !foreign.contains(port) && !used(*port))
        };
        if let Some(port) = free(&taken) {
            return Ok(port);
        }
        // So many apps came and went that the ones that are gone have to give up theirs.
        self.doors.retain(|_, door| door.place.is_some());
        let taken = self.doors.values().map(|door| door.port).collect();
        free(&taken).ok_or_else(|| refuse("Every port for private app addresses is in use."))
    }
}

/// The apps somebody asks addresses for. What cannot be right is left out.
fn wanted(apps: &Value) -> BTreeMap<String, Place> {
    let read = |app: &Value| {
        let id = app["id"].as_str()?;
        if id.is_empty() || id.len() > 256 || id.starts_with(FOUND) {
            return None;
        }
        let mut place: Place = serde_json::from_value(app.clone()).ok()?;
        place.container = place.container.filter(|name| is_container_name(name));
        let reachable = (place.container.is_some() && place.port.is_some()) || place.published.is_some();
        reachable.then(|| (id.to_owned(), place))
    };
    apps.each().take(MOST_APPS).filter_map(read).collect()
}

/// Whether a web page answers on this port, and whether only over HTTPS.
fn page(port: u16) -> Option<bool> {
    let limit = Duration::from_millis(1500);
    let mut stream = TcpStream::connect_timeout(&(HERE, port).into(), limit).ok()?;
    stream.set_read_timeout(Some(limit)).ok()?;
    stream.set_write_timeout(Some(limit)).ok()?;
    stream
        .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nAccept: text/html\r\nConnection: close\r\n\r\n")
        .ok()?;
    let mut start = Vec::new();
    // It may answer before it hangs up, or never do that.
    let _ = stream.take(2048).read_to_end(&mut start);
    let text = String::from_utf8_lossy(&start);
    match start.first()? {
        // A warning in the language of TLS.
        0x15 => Some(true),
        _ if text.starts_with("HTTP/1.1 400") && text.to_ascii_lowercase().contains("https") => Some(true),
        _ => text.starts_with("HTTP/1.").then_some(false),
    }
}

/// How long a port that is no web page is left alone. Many need a while after they started.
fn pause(status: &str) -> Duration {
    let young = status.contains("second") || status.contains("a minute");
    Duration::from_secs(match status.contains("minutes") {
        _ if young => 0,
        true => 300,
        false => 6 * 3600,
    })
}

/// What other devices can open of the containers that nobody installed through Orbis. `listeners` knows the ports of those
/// that use the network of the server.
fn opened(containers: &Value, listeners: impl FnOnce() -> Vec<(String, u16)>) -> BTreeMap<String, Open> {
    let ours = |name: &str| {
        ["orbis", "runtipi"]
            .iter()
            .any(|own| name == *own || name.starts_with(&format!("{own}-")))
    };
    let independent = |container: &&Value| {
        let labels = &container["Labels"];
        let name = container["Names"][0].text().trim_start_matches('/');
        is_container_name(name)
            && !ours(name)
            && !ours(labels["com.docker.compose.project"].text())
            && labels["runtipi.managed"] != "true"
            && ["runtipi.appurn", "io.orbis.role"]
                .iter()
                .all(|label| labels[label].is_null())
    };
    let mut found = BTreeMap::new();
    let mut add = |container: &Value, inside: Option<u16>, port: u16| {
        let name = container["Names"][0].text().trim_start_matches('/').to_owned();
        let open = Open {
            container: container["Id"].text().to_owned(),
            port,
            pause: pause(container["Status"].text()),
            place: Place {
                container: Some(name.clone()),
                port: inside,
                published: Some(port),
                ..Place::default()
            },
        };
        found.insert(format!("{FOUND}{name}:{}", inside.unwrap_or(port)), open);
    };
    let mut hosted = Vec::new();
    for container in containers.each().filter(independent) {
        if container["HostConfig"]["NetworkMode"] == "host" {
            hosted.push(container);
        }
        for open in container["Ports"].each().filter(|port| port["Type"] == "tcp") {
            let own = open["IP"]
                .text()
                .parse::<IpAddr>()
                .is_ok_and(|address| address.is_loopback());
            let port = |key: &str| open[key].as_u64().and_then(|port| u16::try_from(port).ok());
            if let (false, Some(inside), Some(port)) = (own, port("PrivatePort"), port("PublicPort")) {
                add(container, Some(inside), port);
            }
        }
    }
    if !hosted.is_empty() {
        for (id, port) in listeners() {
            if let Some(container) = hosted.iter().find(|container| container["Id"] == id.as_str()) {
                add(container, None, port);
            }
        }
    }
    found
}

impl Doors {
    /// Leaves out what is no web page, and finds out how to speak to the rest.
    fn pages(&self, open: BTreeMap<String, Open>) -> BTreeMap<String, Place> {
        let key = |open: &Open| (open.container.clone(), open.port);
        let due: Vec<_> = {
            let mut pages = locked(&self.pages);
            let there: BTreeSet<_> = open.values().map(key).collect();
            pages.retain(|key, _| there.contains(key));
            let ready = |open: &&Open| match pages.get(&key(open)) {
                Some((Some(_), _)) => open.pause.is_zero(),
                Some((None, at)) => at.elapsed() >= open.pause,
                None => true,
            };
            open.values().filter(ready).map(key).collect()
        };
        for some in due.chunks(16) {
            std::thread::scope(|scope| {
                for key in some {
                    scope.spawn(|| {
                        let found = page(key.1);
                        let mut pages = locked(&self.pages);
                        let known = pages.get(key).and_then(|(known, _)| *known);
                        pages.insert(key.clone(), (found.or(known), Instant::now()));
                    });
                }
            });
        }
        let pages = locked(&self.pages);
        let secured = |(id, open): (String, Open)| {
            let secure = pages.get(&key(&open))?.0?;
            Some((id, Place { secure, ..open.place }))
        };
        open.into_iter().filter_map(secured).take(MOST_APPS).collect()
    }

    /// Looks for the web pages of everything else that runs in Docker, so each has an address without anybody asking.
    pub fn look(&self, serve: &Value) -> io::Result<()> {
        let containers = self.docker.within(Duration::from_secs(5)).running()?;
        let found = self.pages(opened(&containers, || {
            super::listeners::of_containers().unwrap_or_default()
        }));
        self.take(true, found, None, &foreign(serve))
    }

    pub fn new(state: &std::path::Path, docker: Docker) -> Arc<Self> {
        let file = state.join("state/private-apps.json");
        Arc::new(Self {
            register: Mutex::new(files::load(&file, 4 << 20).unwrap_or_default()),
            file,
            docker,
            dashboard: Mutex::default(),
            seen: Mutex::default(),
            pages: Mutex::default(),
            open: AtomicUsize::new(0),
            tls: passage::trusting(),
        })
    }

    /// Opens the listener. It keeps its port, because Tailscale remembers it.
    pub fn listen(self: &Arc<Self>) -> io::Result<()> {
        let listener = {
            let mut register = locked(&self.register);
            let listener = match register.listen {
                0 => Err(io::ErrorKind::NotFound.into()),
                port => files::retry(Duration::from_secs(5), 200, || TcpListener::bind((HERE, port))),
            };
            let listener = listener.or_else(|_| TcpListener::bind((HERE, 0)))?;
            let port = listener.local_addr()?.port();
            if register.listen != port {
                register.listen = port;
                files::save(&self.file, &*register)?;
            }
            listener
        };
        let own = Arc::clone(self);
        std::thread::Builder::new().stack_size(128 << 10).spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                };
                if own.open.fetch_add(1, Ordering::Relaxed) >= MOST {
                    own.open.fetch_sub(1, Ordering::Relaxed);
                    continue;
                }
                let doors = Arc::clone(&own);
                let started = std::thread::Builder::new().stack_size(256 << 10).spawn(move || {
                    passage::serve(stream, &|secret| doors.find(secret), &doors.tls);
                    doors.open.fetch_sub(1, Ordering::Relaxed);
                });
                if started.is_err() {
                    own.open.fetch_sub(1, Ordering::Relaxed);
                }
            }
        })?;
        Ok(())
    }

    /// Its addresses, or nothing if this container is gone.
    fn container(&self, name: &str) -> Option<Vec<IpAddr>> {
        if let Some((found, at)) = locked(&self.seen).get(name)
            && at.elapsed() < FRESH
        {
            return found.clone();
        }
        let there = crate::docker::found(self.docker.inspect(name));
        let details = there.unwrap_or(Some(Value::Null));
        let found = details.map(|details| addresses(&details));
        let mut seen = locked(&self.seen);
        seen.retain(|_, (_, at)| at.elapsed() < FRESH);
        seen.insert(name.to_owned(), (found.clone(), Instant::now()));
        found
    }

    fn find(&self, secret: &str) -> Option<Way> {
        let (port, place, key) = {
            let register = locked(&self.register);
            let mut doors = register.doors.values();
            let door = doors.find(|door| {
                door.place.is_some()
                    && bool::from(subtle::ConstantTimeEq::ct_eq(door.secret.as_bytes(), secret.as_bytes()))
            })?;
            (door.port, door.place.clone()?, register.key.clone())
        };
        let at =
            |found: Vec<IpAddr>, port: u16| found.into_iter().map(move |address| SocketAddr::from((address, port)));
        let container = place.container.as_deref().map(|name| self.container(name));
        // Something else may have its published port by now.
        let gone = container.as_ref().is_some_and(Option::is_none);
        let mut addresses: Vec<SocketAddr> = match (container.flatten(), place.port) {
            (Some(found), Some(port)) => at(found, port).collect(),
            _ => Vec::new(),
        };
        // Some networks cannot be reached from the server itself.
        addresses.extend(
            place
                .published
                .filter(|_| !gone)
                .map(|port| SocketAddr::from((HERE, port))),
        );
        Some(Way {
            dashboard: locked(&self.dashboard).clone(),
            port,
            addresses,
            secure: place.secure,
            sign_in: place.sign_in.then(|| {
                let core = self.container(CORE).unwrap_or_default();
                (at(core, CORE_PORT).collect(), key)
            }),
        })
    }

    /// Remembers which apps get an address. `serve` is what Tailscale serves now, if it can be asked.
    pub fn choose(&self, body: &Value, serve: Option<&Value>) -> io::Result<()> {
        let foreign = serve.map(foreign).unwrap_or_default();
        self.take(false, wanted(&body["apps"]), Some(body["key"].text()), &foreign)
    }

    fn take(
        &self,
        containers: bool,
        apps: BTreeMap<String, Place>,
        key: Option<&str>,
        foreign: &BTreeSet<u16>,
    ) -> io::Result<()> {
        let mut register = locked(&self.register);
        let mut new = register.clone();
        if let Some(key) = key {
            key.clone_into(&mut new.key);
        }
        new.update(containers, apps, foreign, is_used)?;
        if serde_json::to_value(&*register)? != serde_json::to_value(&new)? {
            files::save(&self.file, &new)?;
            *register = new;
        }
        Ok(())
    }

    pub fn is_used(&self) -> bool {
        let register = locked(&self.register);
        register.doors.values().any(|door| door.place.is_some())
    }

    pub fn serve(&self, serve: &Value, name: &str) -> Value {
        *locked(&self.dashboard) = Some(name.to_owned());
        with_doors(serve, name, &locked(&self.register))
    }

    /// The address of each app, if Tailscale serves it.
    pub fn addresses(&self, serve: &Value, name: &str) -> Value {
        let register = locked(&self.register);
        let doors = register.doors.iter().filter(|(id, door)| {
            !id.starts_with(FOUND)
                && door.place.is_some()
                && serve["Web"][format!("{name}:{}", door.port)]["Handlers"].is_object()
        });
        doors
            .map(|(id, door)| (id.clone(), Value::from(format!("https://{name}:{}", door.port))))
            .collect::<serde_json::Map<_, _>>()
            .into()
    }

    /// The same for each container that runs without Orbis, with the port it has on the server.
    pub fn containers(&self, serve: &Value, name: &str) -> Value {
        let register = locked(&self.register);
        let doors = register.doors.iter().filter_map(|(id, door)| {
            let place = door.place.as_ref().filter(|_| id.starts_with(FOUND))?;
            let served = serve["Web"][format!("{name}:{}", door.port)]["Handlers"].is_object();
            let url = format!("https://{name}:{}", door.port);
            served.then(|| json!({ "name": place.container, "port": place.published, "url": url }))
        });
        doors.collect()
    }
}

fn addresses(details: &Value) -> Vec<IpAddr> {
    let networks = details["NetworkSettings"]["Networks"].as_object();
    networks
        .into_iter()
        .flat_map(|networks| networks.values())
        .flat_map(|network| [&network["IPAddress"], &network["GlobalIPv6Address"]])
        .filter_map(|address| address.text().parse().ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const NAME: &str = "home.tail1234.ts.net";

    fn apps(list: &Value) -> BTreeMap<String, Place> {
        wanted(list)
    }

    fn register(list: &Value) -> Register {
        let mut register = Register {
            listen: 40_000,
            ..Register::default()
        };
        register.update(false, apps(list), &BTreeSet::new(), |_| false).unwrap();
        register
    }

    #[test]
    fn an_address_belongs_to_one_app_for_good() {
        let one = json!({ "id": "one:store", "container": "one", "port": 80 });
        let two = json!({ "id": "two:store", "published": 8096 });
        let three = json!({ "id": "three:store", "published": 9000 });
        let mut register = register(&json!([one, two]));
        let port = |register: &Register, id: &str| register.doors[id].port;
        assert_eq!(
            (port(&register, "one:store"), port(&register, "two:store")),
            (21_000, 21_001)
        );

        let secret = register.doors["one:store"].secret.clone();
        register
            .update(false, apps(&json!([two, three])), &BTreeSet::new(), |_| false)
            .unwrap();
        assert_eq!(port(&register, "three:store"), 21_002);
        assert!(register.doors["one:store"].place.is_none());
        register
            .update(false, apps(&json!([one])), &BTreeSet::new(), |_| false)
            .unwrap();
        assert_eq!(port(&register, "one:store"), 21_000);
        assert_eq!(register.doors["one:store"].secret, secret);

        // Somebody took the port on Tailscale, and others listen on the next ones.
        let foreign = BTreeSet::from([21_000]);
        register
            .update(false, apps(&json!([one])), &foreign, |port| port < 21_010)
            .unwrap();
        assert_eq!(port(&register, "one:store"), 21_010);
    }

    #[test]
    fn apps_that_are_gone_give_up_their_ports_only_when_none_is_left() {
        let mut register = register(&json!([{ "id": "old", "published": 80 }]));
        register
            .update(false, BTreeMap::new(), &BTreeSet::new(), |_| false)
            .unwrap();
        let new = apps(&json!([{ "id": "new", "published": 80 }]));
        register
            .update(false, new.clone(), &BTreeSet::new(), |port| port > 21_000)
            .unwrap();
        assert_eq!(register.doors["new"].port, 21_000);
        assert!(!register.doors.contains_key("old"));
        let another = apps(&json!([{ "id": "new", "published": 80 }, { "id": "x", "published": 81 }]));
        assert!(
            register
                .update(false, another, &BTreeSet::new(), |port| port > 21_000)
                .is_err()
        );
    }

    #[test]
    fn nonsense_gets_no_address() {
        let list = json!([
            { "id": "", "published": 80 }, { "id": "a" }, { "id": "b", "container": "x" }, { "id": "c", "published": 70000 },
            { "id": "d", "container": "../x", "port": 80 }, { "published": 80 }, { "id": "e", "container": "x_1.y", "port": 80 },
        ]);
        assert_eq!(apps(&list).into_keys().collect::<Vec<_>>(), ["e"]);
    }

    #[test]
    fn tailscale_keeps_what_belongs_to_others() {
        let others = json!({
            "TCP": { "443": { "TCPForward": "127.0.0.1:443" }, "21001": { "HTTPS": true } },
            "Web": { "home.tail1234.ts.net:21001": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:3000" } } } },
            "AllowFunnel": { "home.tail1234.ts.net:443": true },
        });
        assert_eq!(foreign(&others), BTreeSet::from([443, 21_001]));
        let list = json!([{ "id": "one", "published": 80 }, { "id": "two", "published": 81 }]);
        let mut register = register(&list);
        register
            .update(false, apps(&list), &foreign(&others), |_| false)
            .unwrap();
        let serve = with_doors(&others, NAME, &register);
        assert_eq!(serve["TCP"].as_object().unwrap().len(), 4);
        assert_eq!(serve["TCP"]["21000"], json!({ "HTTPS": true }));
        let target = format!("http://127.0.0.1:40000/{}", register.doors["one"].secret);
        assert_eq!(
            serve["Web"]["home.tail1234.ts.net:21000"]["Handlers"]["/"]["Proxy"],
            target
        );
        assert_eq!(with_doors(&serve, NAME, &register), serve, "nothing to do twice");
        assert_eq!(foreign(&serve), foreign(&others));

        let renamed = with_doors(&serve, "new.tail1234.ts.net", &register);
        assert!(renamed["Web"]["new.tail1234.ts.net:21000"].is_object());
        assert!(renamed["Web"]["home.tail1234.ts.net:21000"].is_null());
        register
            .update(false, BTreeMap::new(), &BTreeSet::new(), |_| false)
            .unwrap();
        assert_eq!(with_doors(&renamed, NAME, &register), others);
        assert_eq!(with_doors(&Value::Null, NAME, &register), json!({}));
    }

    #[test]
    fn a_visitor_reaches_the_app_wherever_it_runs_now() {
        let root = crate::fake::Folder::new("doors");
        std::fs::create_dir_all(root.join("state")).unwrap();
        let fake = crate::fake::Fake::new(&root, &["one"]);
        let app = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = app.local_addr().unwrap().port();
        let details = json!({ "NetworkSettings": { "Networks": { "x": { "IPAddress": "127.0.0.1", "GlobalIPv6Address": "" } } } });
        locked(&fake.details).insert("one".into(), details);
        std::thread::spawn(move || {
            let (mut stream, _) = app.accept().unwrap();
            let _ = stream.read(&mut [0; 4096]);
            stream.write_all(b"HTTP/1.1 200 OK\r\n\r\nhello").unwrap();
        });
        let doors = Doors::new(&root, Docker::at(root.join("docker.sock")));
        doors.listen().unwrap();
        let body = json!({ "key": "k", "apps": [{ "id": "one:store", "container": "one", "port": port }] });
        doors.choose(&body, None).unwrap();
        assert!(doors.is_used());
        let serve = doors.serve(&Value::Null, NAME);
        let (door, site) = serve["Web"].as_object().unwrap().iter().next().unwrap();
        assert_eq!(
            doors.addresses(&serve, NAME),
            json!({ "one:store": format!("https://{door}") })
        );
        assert_eq!(doors.addresses(&Value::Null, NAME), json!({}));
        let target = site["Handlers"]["/"]["Proxy"].as_str().unwrap();
        let (address, path) = target.strip_prefix("http://").unwrap().split_once('/').unwrap();
        let mut stream = std::net::TcpStream::connect(address).unwrap();
        write!(stream, "GET /{path}/ HTTP/1.1\r\nHost: {door}\r\n\r\n").unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        assert!(answer.ends_with("hello"), "{answer}");

        // Something else on this server that nobody described.
        let speaking = |answer: &'static [u8]| {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            std::thread::spawn(move || {
                for mut stream in listener.incoming().flatten() {
                    let _ = stream.read(&mut [0; 4096]);
                    let _ = stream.write_all(answer);
                }
            });
            port
        };
        let plain = speaking(b"HTTP/1.1 401 Unauthorized\r\n\r\n");
        let secure = speaking(b"HTTP/1.1 400 Bad Request\r\n\r\nThis is an HTTPS server");
        let database = speaking(b"J\0\0\0mysql");
        let run = |name: &str, status: &str, port: u16, more: Value| {
            let ports = json!([
                { "IP": "0.0.0.0", "PrivatePort": 80, "PublicPort": port, "Type": "tcp" },
                { "IP": "::", "PrivatePort": 80, "PublicPort": port, "Type": "tcp" },
                { "PrivatePort": 81, "Type": "tcp" },
            ]);
            let mut container = json!({ "Id": format!("id-{name}"), "Names": [format!("/{name}")], "Status": status,
                "Labels": {}, "HostConfig": { "NetworkMode": "bridge" }, "Ports": ports });
            container
                .as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            container
        };
        let closed = json!([{ "IP": "127.0.0.1", "PrivatePort": 80, "PublicPort": plain, "Type": "tcp" }]);
        let containers = json!([
            run("wiki", "Up 3 days", plain, json!({})),
            run("cloud", "Up 3 days", secure, json!({})),
            run("db", "Up 3 days", database, json!({})),
            run("local", "Up 3 days", plain, json!({ "Ports": closed })),
            run(
                "app",
                "Up 3 days",
                plain,
                json!({ "Labels": { "runtipi.managed": "true" } })
            ),
            run("runtipi-db", "Up 3 days", plain, json!({})),
            run(
                "home",
                "Up 3 days",
                plain,
                json!({ "Ports": [], "HostConfig": { "NetworkMode": "host" } })
            ),
        ]);
        let listening = || vec![("id-home".to_owned(), plain), ("id-app".to_owned(), plain)];
        let found = doors.pages(opened(&containers, listening));
        let names: Vec<_> = found.keys().cloned().collect();
        assert_eq!(
            names,
            ["@cloud:80".to_owned(), format!("@home:{plain}"), "@wiki:80".to_owned()]
        );
        assert!(found["@cloud:80"].secure && !found["@wiki:80"].secure);
        doors.take(true, found, None, &BTreeSet::new()).unwrap();
        let more = doors.serve(&serve, NAME);
        assert_eq!(more["Web"].as_object().unwrap().len(), 4);
        assert_eq!(doors.addresses(&more, NAME), doors.addresses(&serve, NAME));
        let wiki = doors.containers(&more, NAME);
        let wiki = wiki.each().find(|one| one["name"] == "wiki").unwrap();
        assert_eq!(wiki["port"], plain);
        // Neither the apps nor the containers take away what belongs to the other.
        doors.choose(&json!({ "key": "k", "apps": [] }), None).unwrap();
        assert_eq!(doors.containers(&more, NAME).as_array().unwrap().len(), 3);
        doors.choose(&body, None).unwrap();
        doors.take(true, BTreeMap::new(), None, &BTreeSet::new()).unwrap();
        assert_eq!(doors.containers(&more, NAME), json!([]));
        assert_eq!(doors.serve(&more, NAME), serve);
        // What just started may still become a web page. What runs for long and is none is left alone.
        assert!(pause("Up 4 seconds").is_zero() && pause("Up About a minute").is_zero());
        assert!(pause("Up 9 minutes") < pause("Up 2 hours"));

        // Whatever took the port of an app that is gone is not that app.
        let body = json!({ "key": "k", "apps": [
            { "id": "here", "container": "one", "port": 1, "published": plain },
            { "id": "gone", "container": "nobody", "port": 1, "published": plain },
        ] });
        std::fs::create_dir_all(root.join("others/state")).unwrap();
        let another = crate::fake::Fake::whole(&root.join("others"));
        let networks = json!({ "Networks": { "x": { "IPAddress": "127.0.0.1" } } });
        another.add("one", &json!({ "NetworkSettings": networks }));
        let others = Doors::new(&root.join("others"), another.docker());
        others.choose(&body, None).unwrap();
        let ways = |id: &str| {
            let secret = locked(&others.register).doors[id].secret.clone();
            others.find(&secret).unwrap().addresses.len()
        };
        assert!(ways("here") > 0 && ways("gone") == 0);

        // After a restart everything is as before.
        let again = Doors::new(&root, Docker::at(root.join("docker.sock")));
        assert_eq!(again.serve(&Value::Null, NAME), serve);
    }
}
