//! Installing over whatever is there, and going back if it does not work.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;

use crate::change::{self, Change, Record, State, Turn, Undo, now, remove};
use crate::containers::{self, Definition, renew};
use crate::docker::{Container, Docker, found};
use crate::entrance::{ROUTES, is_host, routes_file};
use crate::files::{self, real};
use crate::fresh::{self, Wanted};
use crate::hold;
use crate::http::{invalid, refuse};
use crate::json::Json;
use crate::launch::at_work;
use crate::network::{answers_securely, holder};
use crate::package::{self, Package, require_space, require_spaces};
use crate::place::{Place, find_root, link};
use crate::power::{CORE, DATABASE, OWN_UNITS, Orbis, PROXY, QUEUE};
use crate::systemd::Units;
use crate::units::{self, Ports};

/// The part of the manifest that only this version of the installer reads.
#[derive(Clone, Debug, Deserialize)]
pub struct Product {
    pub commit: String,
    pub runtipi: String,
    pub images: BTreeMap<String, Image>,
}

impl Product {
    pub fn of(package: &Package) -> io::Result<Self> {
        serde_json::from_value(package.manifest.product.clone())
            .map_err(|_| invalid("The package is damaged: it does not describe this version."))
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct Image {
    pub reference: String,
    /// Processor name to a file in the package. Without one, the image is downloaded.
    #[serde(default)]
    pub archives: BTreeMap<String, String>,
    /// How much there is to download for each processor, so progress can be shown from the start.
    #[serde(default)]
    pub sizes: BTreeMap<String, u64>,
}

/// Gets one image from the package itself or from its registry, unless it is already here.
pub fn fetch(
    docker: &Docker,
    package: &Package,
    image: &Image,
    mut progress: impl FnMut(u64, u64),
) -> io::Result<Value> {
    // A name without a digest can stand for something older.
    let exact = image.reference.contains('@');
    let archive = image.archives.get(std::env::consts::ARCH);
    if let Some(found) = found(docker.image(&image.reference))?.filter(|_| exact || archive.is_none()) {
        return Ok(found);
    }
    if let Some(archive) = archive {
        docker.load(&package.directory.join(archive))?;
        return docker.image(&image.reference);
    }
    let mut pauses = [4, 8, 16, 32].into_iter();
    while let Err(error) = docker.pull(&image.reference, &mut progress) {
        let Some(pause) = pauses.next() else {
            return Err(refuse(format!("{} could not be downloaded: {error}", image.reference)));
        };
        std::thread::sleep(Duration::from_secs(pause));
    }
    docker.image(&image.reference)
}

pub struct Installer<'a> {
    pub place: &'a Place,
    pub docker: &'a Docker,
    pub units: &'a dyn Units,
    pub package: &'a Package,
    pub patience: Duration,
}

struct Part {
    name: &'static str,
    /// What runs now, unless it is missing.
    old: Option<Value>,
    /// Absent if what runs now is already right.
    new: Option<Definition>,
}

struct Plan {
    root: PathBuf,
    fresh: bool,
    parts: Vec<Part>,
    queue: Option<Value>,
    ports: Ports,
    product: Product,
    /// The usual address answered before the change, so it must answer afterwards.
    answered: bool,
    secure: Option<String>,
    adopted_config: Option<PathBuf>,
    reload_proxy: bool,
    /// The same for Sentinel.
    reachable: bool,
    /// Data that nothing here may remove, wherever it really is.
    data: Vec<PathBuf>,
    /// Apps that Beta 1 stopped are known here too now, or there were none.
    adopted: std::cell::Cell<bool>,
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].text()
}

pub fn running(container: &Value) -> bool {
    container["State"]["Running"] == true || container["State"]["Restarting"] == true
}

/// Whether a container with one of our names is really the part of Orbis that has this name.
fn ours(container: &Value, name: &str, root: &Path) -> bool {
    let labels = &container["Config"]["Labels"];
    let mounts = container["Mounts"].each();
    let mut sources = mounts.filter_map(|mount| mount["Source"].as_str());
    labels["com.docker.compose.service"] == name
        && (labels["com.docker.compose.project"] == "runtipi"
            || sources.any(|source| Path::new(source).starts_with(root)))
}

/// The container of Orbis that has this name now. Somebody else's is never touched, so it stands in the way.
pub fn own(docker: &Docker, name: &str, root: &Path) -> io::Result<Option<Value>> {
    let there = found(docker.inspect(name))?;
    match there {
        Some(there) if !ours(&there, name, root) => Err(refuse(format!(
            "Another container on this server is already called {name}. Rename or remove it, then try again."
        ))),
        there => Ok(there),
    }
}

fn service_security(old: &Value, selinux: bool) -> Option<Value> {
    let mut options: Vec<_> = old["HostConfig"]["SecurityOpt"].texts().collect();
    if !selinux
        || options
            .iter()
            .any(|&option| matches!(option, "label=disable" | "label:disable"))
    {
        return None;
    }
    options.push("label=disable");
    Some(serde_json::json!(options))
}

/// Whether something else is mounted here or below, so that it is not only a directory.
fn is_disk(path: &Path) -> bool {
    files::mounts().is_ok_and(|mounts| mounts.iter().any(|mount| mount.starts_with(path)))
}

fn overlap(one: &Path, other: &Path) -> bool {
    let (one, other) = (real(one), real(other));
    one.starts_with(&other) || other.starts_with(&one)
}

pub fn size(path: &Path) -> u64 {
    size_except(path, None)
}

pub fn size_except(path: &Path, exclude: Option<(u64, u64)>) -> u64 {
    let Ok(info) = fs::symlink_metadata(path) else {
        return 0;
    };
    if !info.is_dir() {
        return info.len();
    }
    if exclude == Some((info.dev(), info.ino())) {
        return 0;
    }
    files::items(path).map(|item| size_except(&item.path(), exclude)).sum()
}

/// What is copied before an update, so it can be put back. The database first, because its copy stays beside it.
const SAVED: [&str; 3] = ["data/postgres", "state", "traefik"];

pub fn saved(root: &Path) -> u64 {
    SAVED.iter().map(|part| size(&real(&root.join(part)))).sum()
}

/// Changes one value in a settings file and leaves the rest as it is.
pub fn set(path: &Path, key: &str, value: &str) -> io::Result<()> {
    set_all(path, &[(key, value.to_owned())])
}

pub fn set_all(path: &Path, values: &[(&str, String)]) -> io::Result<()> {
    let old = fs::read_to_string(path)?;
    let mut lines: Vec<String> = old.lines().map(str::to_owned).collect();
    for (key, value) in values {
        let line = format!("{key}='{value}'");
        match lines
            .iter_mut()
            .find(|one| one.split('=').next().map(str::trim) == Some(key))
        {
            Some(one) => *one = line,
            None => lines.push(line),
        }
    }
    let mode = fs::metadata(path)?.mode() & 0o777;
    files::replace(path, format!("{}\n", lines.join("\n")).as_bytes(), mode)
}

/// What has to answer at the usual address.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Page {
    Dashboard,
    Sentinel,
    /// The part of Sentinel that can do something, asked through the page.
    Guard,
}

/// Beta 1 kept the page of Sentinel in a container of its own.
fn is_old_sentinel(container: &Container) -> bool {
    container.is("orbis-sentinel-console") && container.label("io.orbis.sentinel.console").is_some()
}

pub fn answers(ports: &Ports, page: Page) -> bool {
    let ask = || said(connect(ports.address())?, "localhost", page);
    ask().unwrap_or(false)
}

pub fn connect(address: SocketAddr) -> io::Result<TcpStream> {
    let limit = Duration::from_secs(5);
    let stream = TcpStream::connect_timeout(&address, limit)?;
    stream.set_read_timeout(Some(limit))?;
    stream.set_write_timeout(Some(limit))?;
    Ok(stream)
}

/// Whether this page is really what answers under that name.
pub fn said(mut stream: impl Read + Write, host: &str, page: Page) -> io::Result<bool> {
    let path = match page {
        Page::Dashboard => "/api/health",
        Page::Sentinel => "/recovery/",
        Page::Guard => "/recovery/api/status",
    };
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"
    )?;
    stream.flush()?;
    let mut head = Vec::new();
    stream.take(4096).read_to_end(&mut head)?;
    let head = String::from_utf8_lossy(&head).to_ascii_lowercase();
    Ok(head.get(9..12) == Some("200") && head.contains("x-orbis-console") == (page == Page::Sentinel))
}

/// Docker may restart even now, and then the proxy needs its new socket.
pub fn dashboard_answers(docker: &Docker, ports: &Ports) -> bool {
    let (limit, pause) = if cfg!(test) { (20, 5) } else { (60_000, 250) };
    files::wait_for(Duration::from_millis(limit), pause, || {
        answers(ports, Page::Dashboard) || {
            let _ = docker.reconnect(PROXY, 30);
            false
        }
    })
}

/// Sentinel takes its own address a moment after the proxy starts.
pub fn sentinel_answers(docker: &Docker, units: &dyn Units, ports: &Ports, patience: Duration) -> io::Result<()> {
    let ready = || answers(ports, Page::Sentinel) && answers(ports, Page::Guard);
    if files::wait_for(patience.min(Duration::from_secs(10)), 250, ready) {
        return Ok(());
    }
    let parts = ["orbis-guard.socket", "orbis-sentinel.service"].map(str::to_owned);
    let restarted = units.manage("restart", &parts);
    if files::wait_for(patience.min(Duration::from_secs(20)), 250, ready) {
        return Ok(());
    }
    // A proxy that missed the new route reads it when it starts.
    let _ = docker.restart(PROXY, 5);
    if files::wait_for(patience.min(Duration::from_secs(20)), 250, ready) {
        return Ok(());
    }
    let mut problem = if answers(ports, Page::Sentinel) {
        "Sentinel shows its page but cannot reach the service that restarts Orbis.".to_owned()
    } else {
        "Sentinel does not answer at the usual address.".to_owned()
    };
    if let Err(error) = restarted {
        problem.push_str(&format!(" {error}"));
    }
    problem.push_str(" Look for the reason with: orbis logs sentinel");
    Err(refuse(problem))
}

/// A port that somebody chose is never changed.
fn free_port(
    chosen: Option<u16>,
    usual: u16,
    others: u16,
    taken: impl Fn(u16) -> Option<String>,
) -> (u16, Option<String>) {
    if let Some(chosen) = chosen {
        return (chosen, None);
    }
    let Some(by) = taken(usual) else { return (usual, None) };
    let free = (others..others + 20).find(|port| taken(*port).is_none());
    free.map_or((usual, None), |free| {
        (
            free,
            Some(format!("Port {usual} is used by {by}, so Orbis uses port {free}.")),
        )
    })
}

/// Where the proxy listens, taken from the proxy itself so a private address stays private.
pub fn ports(root: &Path, proxy: Option<&Value>) -> Ports {
    let setting = |key: &str, usual: u16| {
        files::setting(&root.join(".env"), key)
            .and_then(|value| value.parse().ok())
            .unwrap_or(usual)
    };
    let address = files::setting(&root.join(".env"), LISTEN).and_then(|value| value.parse().ok());
    let known = Ports::on(
        setting("NGINX_PORT", 80),
        setting("NGINX_PORT_SSL", 443),
        address.unwrap_or(IpAddr::from([0, 0, 0, 0])),
    );
    let mut result = Ports {
        listen: Vec::new(),
        ..known
    };
    for (inside, port) in [("80/tcp", &mut result.http), ("443/tcp", &mut result.https)] {
        let bindings = proxy.and_then(|proxy| proxy["HostConfig"]["PortBindings"][inside].as_array());
        for binding in bindings.into_iter().flatten() {
            let Some(number) = binding["HostPort"].as_str().and_then(|text| text.parse().ok()) else {
                continue;
            };
            *port = number;
            let one = match text(binding, "HostIp") {
                "" | "0.0.0.0" | "::" => number.to_string(),
                address if address.contains(':') => format!("[{address}]:{number}"),
                address => format!("{address}:{number}"),
            };
            if !result.listen.contains(&one) {
                result.listen.push(one);
            }
        }
    }
    if result.listen.is_empty() {
        result.listen = known.listen;
    }
    result
}

/// Which address the proxy listens on. Its presence says that the network settings in this file are the real ones.
pub const LISTEN: &str = "ORBIS_LISTEN_IP";
/// The dashboard answers the proxy itself and passes the question on if another service decides.
pub const FORWARD_AUTH: &str = "http://runtipi:3000/api/auth/traefik";
const FORWARD_AUTH_LABEL: &str = "traefik.http.middlewares.runtipi.forwardauth.address";

/// What the network settings of an earlier version really did. It took over some of them at every start and ignored the
/// others, so values that never had an effect do not get one now.
fn network_settings(root: &Path, ports: &Ports, core: Option<&Value>) -> Vec<(&'static str, String)> {
    let saved: Value = files::load(&root.join("state/settings.json"), 4 << 20).unwrap_or_default();
    let mut values = vec![
        ("NGINX_PORT", ports.http.to_string()),
        ("NGINX_PORT_SSL", ports.https.to_string()),
        (LISTEN, ports.listens_on().to_string()),
    ];
    let usable = |value: &&str| !value.is_empty() && !value.contains(['\'', '\n', '\r']);
    for (theirs, ours) in [
        ("domain", "DOMAIN"),
        ("localDomain", "LOCAL_DOMAIN"),
        ("listenIp", "INTERNAL_IP"),
        ("trustedProxyIps", "RUNTIPI_TRUSTED_PROXY_IPS"),
    ] {
        if let Some(value) = saved[theirs].as_str().filter(usable) {
            values.push((ours, value.to_owned()));
        }
    }
    let address = core.and_then(|core| core["Config"]["Labels"][FORWARD_AUTH_LABEL].as_str());
    let address = address
        .filter(usable)
        .filter(|address| !address.contains("runtipi:3000"));
    values.push(("RUNTIPI_FORWARD_AUTH_URL", address.unwrap_or(FORWARD_AUTH).to_owned()));
    values
}

/// Labels of a dashboard that Runtipi made keep the names and the sign-in service it had then. Only a name that its owner
/// replaced goes. Those in the settings have routes of their own.
fn name_dashboard(labels: &mut Value, root: &Path) {
    let Some(labels) = labels.as_object_mut() else { return };
    let settings = root.join(".env");
    let former = files::setting(&settings, crate::network::FORMER).unwrap_or_default();
    for (key, value) in labels.iter_mut() {
        if key == FORWARD_AUTH_LABEL {
            *value = FORWARD_AUTH.into();
        }
        let Some(router) = key
            .strip_prefix("traefik.http.routers.dashboard-")
            .and_then(|rest| rest.strip_suffix(".rule"))
        else {
            continue;
        };
        let setting = if router.starts_with("local") {
            "LOCAL_DOMAIN"
        } else {
            "DOMAIN"
        };
        let Some(name) = files::setting(&settings, setting).filter(|name| is_host(name)) else {
            continue;
        };
        for old in former.split(',').filter(|old| !old.is_empty()) {
            *value = value.text().replace(&format!("`{old}`"), &format!("`{name}`")).into();
        }
    }
}

fn is_database(image: &Value, version: &str, alpine: bool) -> bool {
    let setting = |key: &str| {
        let all = image["Config"]["Env"].each();
        all.filter_map(Value::as_str)
            .find_map(|one| one.strip_prefix(key)?.strip_prefix('='))
    };
    setting("PG_MAJOR") == Some(version)
        && setting("PGDATA") == Some("/var/lib/postgresql/data")
        && setting("PG_VERSION").is_some_and(|full| full.contains("pgdg") != alpine)
}

impl Installer<'_> {
    fn orbis(&self, root: Option<PathBuf>) -> Orbis<'_> {
        Orbis::new(self.docker, self.units, root, &self.place.state, 30)
    }

    /// Runs the whole change. Either the new version works afterwards, or the old one does.
    pub fn install(&self, record: &mut Record, root: Option<PathBuf>, wanted: &Wanted) -> io::Result<()> {
        let prepare = |record: &mut Record| self.prepare(record, root, wanted);
        let (plan, _held) = record.carry_out(self.docker, self.units, prepare, |record, plan| {
            crate::backup::give_way(&plan.root, self.docker, self.units);
            self.change(record, plan, wanted)?;
            // From here on nothing is taken back, so it has to survive a power cut.
            let mut changed = vec![&plan.root, &self.place.program, &self.place.units, &self.place.command];
            changed.extend(&plan.adopted_config);
            record.complete(&changed.into_iter().map(PathBuf::as_path).collect::<Vec<_>>())
        })?;
        self.clean_up(record, &plan);
        crate::power::start_waiting_apps(self.docker, self.units, &self.place.state);
        record.settle()
    }

    /// Everything that can be done, or refused, while the old version keeps working.
    fn prepare(&self, record: &mut Record, root: Option<PathBuf>, wanted: &Wanted) -> io::Result<Plan> {
        record.step("prepare", Duration::from_secs(300))?;
        let product = Product::of(self.package)?;
        if self.docker.list().is_err() {
            let _ = self.units.start(&["docker.service".to_owned()]);
            files::retry(Duration::from_secs(60), 1000, || self.docker.list())
                .map_err(|error| refuse(format!("Docker does not answer: {error}")))?;
        }
        let existing = root
            .clone()
            .filter(|root| root.join(".env").is_file())
            .or_else(|| find_root(self.place, self.docker));
        let fresh = existing.is_none();
        let root = existing.or(root).unwrap_or_else(|| self.place.program.join("server"));
        if fresh && files::items(&root).next().is_some() {
            return Err(refuse(format!(
                "{} is not empty and holds no Orbis data.",
                root.display()
            )));
        }
        if let Some(own) = self.own_places().iter().find(|own| fresh && overlap(&root, own)) {
            return Err(refuse(format!(
                "Orbis keeps itself in {}, so its data cannot be in {}. Choose another directory with --data.",
                own.display(),
                root.display()
            )));
        }

        record.step("download", Duration::from_secs(1800))?;
        let mut images = BTreeMap::new();
        for name in ["core", "database", "proxy"] {
            let image = product
                .images
                .get(name)
                .ok_or_else(|| invalid("The package is damaged: it does not list every image."))?;
            images.insert(name, (image.reference.clone(), self.image(record, image)?));
        }

        let find = |name: &str| own(self.docker, name, &root);
        // Nothing of ours is called that any more, so somebody else may be.
        let queue = found(self.docker.inspect(QUEUE))?.filter(|queue| ours(queue, QUEUE, &root));
        let proxy = find(PROXY)?;
        let ports = if fresh {
            self.free_ports(
                record,
                proxy.as_ref().map(|proxy| ports(&root, Some(proxy))).as_ref(),
                wanted,
            )
        } else {
            ports(&root, proxy.as_ref())
        };
        let selinux = !fresh && self.docker.uses_selinux();
        let core = find(CORE)?;
        let config = core.as_ref().and_then(|old| {
            old["Mounts"]
                .each()
                .find(|mount| mount["Type"] == "bind" && mount["Destination"] == "/data/traefik")
        });
        let reload_proxy = config.is_some_and(|mount| mount["RW"] == false);
        let adopted_config = config
            .and_then(|mount| mount["Source"].as_str())
            .map(|path| real(Path::new(path)))
            .filter(|path| {
                path.starts_with(self.place.state.join("state/installations"))
                    && path.ends_with("proxy-config/execution")
            });
        let mut parts = vec![
            self.part(DATABASE, find(DATABASE)?, &images["database"], &root, &product, selinux)?,
            self.part(CORE, core, &images["core"], &root, &product, selinux)?,
            self.part(PROXY, proxy, &images["proxy"], &root, &product, selinux)?,
        ];
        let installed = fs::read_to_string(root.join("data/postgres/PG_VERSION")).ok();
        let offered = images["database"].1["Config"]["Env"]
            .each()
            .find_map(|one| one.as_str()?.strip_prefix("PG_MAJOR=").map(str::to_owned));
        if let (Some(installed), Some(offered)) = (installed, offered)
            && installed.trim() != offered
        {
            if parts[0].old.is_none() {
                let image = self.database_for(record, installed.trim(), &root)?;
                parts[0] = self.part(DATABASE, None, &image, &root, &product, selinux)?;
            } else {
                // It stays on its own version, but not on settings that fill the disk.
                parts[0].new = None;
                let id = parts[0]
                    .old
                    .as_ref()
                    .map(|old| text(old, "Image").to_owned())
                    .unwrap_or_default();
                if let Some(image) = found(self.docker.image(&id))? {
                    parts[0] = self.part(DATABASE, find(DATABASE)?, &(id, image), &root, &product, selinux)?;
                }
            }
        }

        let disk = if fresh { &self.place.program } else { &root };
        require_space(disk, 0)?;
        // Each copy is counted on the disk it is made on.
        let [database, rest @ ..] = SAVED.map(|part| real(&root.join(part)));
        let rest = rest.iter().chain(&adopted_config).map(|path| size(path)).sum();
        let beside = database.parent().unwrap_or(&root);
        require_spaces(&[(beside, size(&database)), (&self.place.state, rest)])?;
        let secure = (!fresh)
            .then(|| {
                files::setting(&root.join(".env"), "LOCAL_DOMAIN")
                    .filter(|name| is_host(name))
                    .unwrap_or_else(|| "localhost".into())
            })
            .filter(|name| answers_securely(&ports, name));
        Ok(Plan {
            secure,
            reload_proxy,
            answered: !fresh && answers(&ports, Page::Dashboard),
            reachable: !fresh && answers(&ports, Page::Sentinel),
            data: [root.clone(), crate::backup::app_data(self.docker, &root)?]
                .into_iter()
                .chain(["backups"].into_iter().chain(SAVED).map(|part| root.join(part)))
                .map(|path| real(&path))
                .chain(adopted_config.iter().cloned())
                .collect(),
            adopted_config,
            adopted: false.into(),
            queue,
            root,
            fresh,
            parts,
            ports,
            product,
        })
    }

    /// A new Orbis moves aside for whatever has its usual ports, and says so.
    fn free_ports(&self, record: &mut Record, own: Option<&Ports>, wanted: &Wanted) -> Ports {
        let taken = |port: u16| {
            let is_own = own.is_some_and(|own| [own.http, own.https].contains(&port));
            (!is_own).then(|| holder(self.docker, None, port)).flatten()
        };
        let mut port = |chosen, usual, others| {
            let (port, note) = free_port(chosen, usual, others, taken);
            record.change.notes.extend(note);
            port
        };
        Ports::on(
            port(wanted.http, 80, 8080),
            port(wanted.https, 443, 8443),
            IpAddr::from([0, 0, 0, 0]),
        )
    }

    /// Existing data only opens in the PostgreSQL that wrote it, of the same kind, because their text sorting differs.
    fn database_for(&self, record: &mut Record, version: &str, root: &Path) -> io::Result<(String, Value)> {
        let owner = fs::metadata(root.join("data/postgres/PG_VERSION"))?.uid();
        let alpine = owner == 70;
        let images = self.docker.images()?;
        for image in images.each() {
            let Ok(details) = self.docker.image(text(image, "Id")) else {
                continue;
            };
            if is_database(&details, version, alpine) {
                return Ok((text(image, "Id").to_owned(), details));
            }
        }
        let image = Image {
            reference: format!("postgres:{version}{}", if alpine { "-alpine" } else { "" }),
            archives: BTreeMap::new(),
            sizes: BTreeMap::new(),
        };
        Ok((image.reference.clone(), self.image(record, &image)?))
    }

    fn image(&self, record: &mut Record, image: &Image) -> io::Result<Value> {
        let mut shown = None;
        fetch(self.docker, self.package, image, |done, all| {
            let percent = (done * 100 / all) as u8;
            if shown != Some(percent) {
                shown = Some(percent);
                let _ = record.write(|change| {
                    change.percent = shown;
                    change.until = now() + 1800;
                });
            }
        })
    }

    fn part(
        &self,
        name: &'static str,
        old: Option<Value>,
        (reference, image): &(String, Value),
        root: &Path,
        product: &Product,
        selinux: bool,
    ) -> io::Result<Part> {
        let security = old.as_ref().and_then(|old| service_security(old, selinux));
        let (pile, usual) = containers::PROXY_PILE;
        let piles_up = |old: &Value| name == PROXY && !containers::has_setting(old, pile);
        let early = |body: &Value| {
            name == DATABASE && body["Healthcheck"]["Test"] == serde_json::json!(["CMD-SHELL", fresh::EARLY_CHECK])
        };
        let as_wanted = |old: &Value| {
            old["Image"] == image["Id"]
                && !early(&old["Config"])
                && !containers::logs_forever(old)
                && !(containers::is_restless(old) && self.docker.checks_slow_down())
        };
        if name != CORE && security.is_none() && old.as_ref().is_some_and(as_wanted) {
            return Ok(Part { name, old, new: None });
        }
        let settings: Vec<(&str, Option<String>)> = if name == CORE {
            let digest = reference.split_once('@').map(|(_, digest)| digest.to_owned());
            vec![
                ("ORBIS_VERSION", Some(format!("v{}", self.package.manifest.version))),
                ("ORBIS_COMMIT", Some(product.commit.clone())),
                ("ORBIS_IMAGE_DIGEST", digest),
                ("TIPI_VERSION", Some(product.runtipi.clone())),
                ("ORBIS_HOST_SOCKET", Some("/run/orbis/host.sock".to_owned())),
                ("ORBIS_SENTINEL_SOCKET", Some("/run/orbis/sentinel.sock".to_owned())),
                ("ORBIS_INSTALLER_TRANSACTION", None),
                ("ORBIS_INSTALLER_PHASE", None),
            ]
        } else if old.as_ref().is_none_or(piles_up) && name == PROXY {
            vec![(pile, Some(usual.to_owned()))]
        } else {
            Vec::new()
        };
        let mut new = match &old {
            Some(old) => {
                let old_image = found(self.docker.image(text(old, "Image")))?.unwrap_or_default();
                renew(old, &old_image, reference, &settings)
            }
            None => {
                let mut new = fresh::definition(name, reference, root, &self.place.state, self.docker.socket());
                new.set(&settings);
                new
            }
        };
        if early(&new.body) {
            new.body["Healthcheck"]["Test"][1] = fresh::DATABASE_CHECK.into();
        }
        if let Some(options) = security {
            new.body["HostConfig"]["SecurityOpt"] = options;
        }
        if name == CORE {
            name_dashboard(&mut new.body["Labels"], root);
            crate::entrance::without_hopeless_certificates(&mut new.body["Labels"]);
            new.writable_bind("/data/traefik");
            new.mount("/run/orbis", "/run/orbis", true);
        }
        Ok(Part {
            name,
            old,
            new: Some(new),
        })
    }

    fn change(&self, record: &mut Record, plan: &Plan, wanted: &Wanted) -> io::Result<()> {
        record.step("stop", Duration::from_secs(300))?;
        let orbis = self.orbis(Some(plan.root.clone()));
        let changing = |name: &str| plan.parts.iter().any(|part| part.name == name && part.new.is_some());
        let (mut live, mut writers, mut proxy) = (Vec::new(), Vec::new(), None);
        // Its answers would pass for those of the new Sentinel.
        let old_page = self.docker.list()?.into_iter().find(is_old_sentinel);
        if let Some(page) = old_page.as_ref().filter(|page| !page.stopped()) {
            live.push(page.id.clone());
        }
        for name in [DATABASE, QUEUE, CORE, PROXY] {
            let part = plan.parts.iter().find(|part| part.name == name);
            let Some(known) = part.map_or(plan.queue.as_ref(), |part| part.old.as_ref()) else {
                continue;
            };
            // Somebody may have started or replaced it since. Nobody can from here on.
            let id = text(known, "Id").to_owned();
            let there = own(self.docker, name, &plan.root)?.filter(|there| text(there, "Id") == id);
            let there = there.ok_or_else(|| refuse(format!("{name} was replaced during the update. Try again.")))?;
            if running(&there) {
                live.push(name.to_owned());
            }
            if name != PROXY {
                writers.push((name, id));
            } else if changing(PROXY) && running(&there) {
                proxy = Some((name, id));
            }
        }
        record.write(|change| {
            change.writers = writers.iter().map(|(_, id)| id.clone()).collect();
            change.written = SAVED.iter().map(|part| real(&plan.root.join(part))).collect();
            change.written.extend(plan.adopted_config.iter().cloned());
            change.written.push(plan.root.clone());
            if !live.is_empty() {
                change.undo.push(Undo::StartContainers { names: live });
            }
        })?;
        orbis.stop_other_updates(&record.change.id);
        self.program(record, plan)?;

        orbis.announce("update");
        // The dashboard goes first, and what looks stopped is stopped as well. The proxy stays up while it can, so
        // Sentinel has the usual address during the change.
        let halt = |name: &str, id: &str| {
            let grace = match name {
                DATABASE => 60,
                CORE | QUEUE | PROXY => 15,
                _ => 2,
            };
            let halted = self.docker.halt(id, grace);
            halted.map_err(|error| refuse(format!("{name} could not be stopped: {error}")))
        };
        for (name, id) in writers.iter().rev().chain(&proxy) {
            halt(name, id)?;
        }
        if let Some(page) = &old_page {
            halt("The earlier Sentinel page", &page.id)?;
        }

        record.step("save", Duration::from_secs(1800))?;
        if plan.fresh {
            record.keep(&plan.root)?;
            fresh::create_root(&plan.root, &plan.product.runtipi, &wanted.address, &plan.ports)?;
        } else {
            let data = real(&plan.root.join("data/postgres"));
            let saved = data.with_file_name(format!(".postgres-before-{}", record.change.id));
            record.keep_at(&data, &saved)?;
            let small = [".env", "VERSION", "orbis-compose.yml", "docker-compose.yml"];
            for name in small {
                record.keep(&plan.root.join(name))?;
            }
            for name in &SAVED[1..] {
                record.keep(&real(&plan.root.join(name)))?;
            }
            if let Some(path) = &plan.adopted_config {
                record.keep(path)?;
            }
        }

        record.step("replace", Duration::from_secs(600))?;
        self.describe(plan)?;
        fresh::prepare_core(&plan.root, &self.place.state)?;
        fresh::networks(self.docker)?;
        let mut created = Vec::new();
        for part in &plan.parts {
            let Some(new) = &part.new else {
                continue;
            };
            match &part.old {
                Some(old) => {
                    let id = text(old, "Id");
                    record.write(|change| {
                        change.undo.push(Undo::Container {
                            name: part.name.to_owned(),
                            id: id.to_owned(),
                        });
                        change.retired.push(id.to_owned());
                    })?;
                    self.docker
                        .rename(id, &format!("{}-before-{}", part.name, record.change.id))?;
                }
                None => record.can_undo(Undo::RemoveContainer {
                    name: part.name.to_owned(),
                })?,
            }
            let fallback;
            let new = if plan.fresh {
                // The settings it needs exist only now.
                let image = text(&new.body, "Image").to_owned();
                let mut again =
                    fresh::definition(part.name, &image, &plan.root, &self.place.state, self.docker.socket());
                if part.name == CORE {
                    again.adopt(new);
                    again.mount("/run/orbis", "/run/orbis", true);
                }
                fallback = again;
                &fallback
            } else {
                new
            };
            created.push(new.create(self.docker, part.name)?);
        }

        record.write(|change| change.writers.extend(created))?;
        record.step("start", self.patience * 3)?;
        for part in &plan.parts {
            if part.name == PROXY && part.new.is_none() && plan.reload_proxy {
                record.can_undo(Undo::StopContainers {
                    names: vec![PROXY.to_owned()],
                })?;
                halt(PROXY, PROXY)?;
            }
            self.docker.revive(part.name)?;
            self.docker.wait_healthy(part.name, self.patience)?;
        }
        record.step("check", Duration::from_secs(120))?;
        let expected = plan.answered || plan.fresh;
        if expected && !dashboard_answers(self.docker, &plan.ports) {
            return Err(refuse("The new version runs but does not answer at the usual address."));
        }
        if let Some(name) = &plan.secure
            && !files::wait_for(self.patience.min(Duration::from_secs(30)), 500, || {
                answers_securely(&plan.ports, name)
            })
        {
            return Err(refuse(format!("Orbis did not answer at https://{name}.")));
        }
        // Every way to help Sentinel takes time of its own.
        record.step("check", Duration::from_secs(300))?;
        if let Err(problem) = sentinel_answers(self.docker, self.units, &plan.ports, self.patience) {
            let dashboard = || answers(&plan.ports, Page::Dashboard);
            let alone = !files::wait_for(self.patience.min(Duration::from_secs(20)), 250, dashboard);
            if plan.reachable || plan.fresh || alone {
                return Err(problem);
            }
            // It was away before as well, and going back would not bring it back.
            record.write(|change| change.notes.push(problem.to_string()))?;
        }
        self.keep_waiting_apps(record, plan)
    }

    /// Beta 1 stopped apps together with Orbis and wrote down which. Its own directory is removed after this change, but
    /// not before they are certainly known here. A list that cannot be read is tried again by the next installation.
    fn keep_waiting_apps(&self, record: &mut Record, plan: &Plan) -> io::Result<()> {
        let old = self.place.state.with_file_name("orbis-cli").join("resume.json");
        record.keep(&self.place.state.join(crate::power::WAITING_APPS))?;
        let adopted = files::known::<Value>(&old, 1 << 20).and_then(|saved| {
            let saved = saved.unwrap_or_default();
            let ids = ["apps", "docker"].iter().flat_map(|key| saved[key].each());
            let ids: Vec<String> = ids.filter_map(Value::as_str).map(str::to_owned).collect();
            crate::power::add_waiting_apps(&self.place.state, &ids)
        });
        plan.adopted.set(adopted.is_ok());
        adopted.or_else(|error| {
            let note = format!("Apps that were stopped with an earlier Orbis may have to be started by hand. {error}");
            record.write(|change| change.notes.push(note))
        })
    }

    /// Puts the new program in place and hands recovery over to it, before Orbis itself is touched.
    fn program(&self, record: &mut Record, plan: &Plan) -> io::Result<()> {
        let active: Vec<String> = self
            .units
            .active("orbis-*")
            .unwrap_or_default()
            .into_iter()
            .filter(|unit| OWN_UNITS.contains(&unit.as_str()) || unit.starts_with("orbis-guard."))
            .collect();
        if !active.is_empty() {
            record.can_undo(Undo::StartUnits { units: active.clone() })?;
        }
        let entry = self.package.manifest.program()?;
        let program = self.place.current().join(entry);
        let written = units::files(
            &program.to_string_lossy(),
            &self.place.rescue().to_string_lossy(),
            &plan.ports,
        );
        let names: Vec<String> = written.iter().map(|(name, _)| (*name).to_owned()).collect();
        let added: Vec<String> = units::ENABLED
            .iter()
            .filter(|name| **name != units::RESCUE && !self.place.units.join(name).exists())
            .map(|name| (*name).to_owned())
            .collect();
        for name in &names {
            record.keep(&self.place.units.join(name))?;
            let extra = self.place.units.join(format!("{name}.d"));
            if extra.exists() {
                record.keep(&extra)?;
            }
        }
        let users = self.place.configuration.join("sysusers.d/orbis.conf");
        let directories = self.place.configuration.join("tmpfiles.d/orbis.conf");
        for path in [
            &self.place.current(),
            &self.place.command,
            &self.place.settings,
            &users,
            &directories,
        ] {
            record.keep(path)?;
        }
        if !added.is_empty() {
            record.can_undo(Undo::DisableUnits { units: added })?;
        }
        // Taken back only once the program that keeps writing it has stopped.
        record.keep(&plan.root.join(ROUTES))?;
        let proxy = plan.parts.iter().find(|part| part.name == PROXY);
        if let Some(old) = proxy.and_then(|part| part.old.as_ref()) {
            let file = routes_file(old, &plan.root);
            if file != plan.root.join(ROUTES) {
                record.keep(&file)?;
            }
        }
        let stoppable: Vec<String> = names.iter().filter(|name| *name != units::RESCUE).cloned().collect();
        record.can_undo(Undo::StopUnits {
            units: stoppable.clone(),
        })?;

        let _ = self.units.stop(&active);
        if let Some(old) = proxy.and_then(|part| part.old.as_ref())
            && let Some(names) = crate::tailnet::Names::read(&plan.root)
        {
            record.keep(&plan.root.join(crate::tailnet::FILE))?;
            if let Some(file) = crate::tailnet::adopted_file(old, &self.place.state, &plan.root) {
                record.keep(&file)?;
            }
            names.publish(old, &self.place.state, &plan.root)?;
        }
        for (path, text) in [(&users, units::USERS), (&directories, units::DIRECTORIES)] {
            fs::create_dir_all(path.parent().unwrap_or(path))?;
            files::replace(path, text.as_bytes(), 0o644)?;
        }
        for (name, text) in &written {
            let extra = self.place.units.join(format!("{name}.d"));
            let _ = fs::remove_dir_all(extra);
            files::replace(&self.place.units.join(name), text.as_bytes(), 0o644)?;
        }
        let settings = format!(
            "ORBIS_ROOT=\"{}\"\nORBIS_DOCKER_CONTEXT=\"default\"\n",
            plan.root.display()
        );
        if files::setting(&self.place.settings, "ORBIS_ROOT").as_deref() != plan.root.to_str() {
            fs::create_dir_all(self.place.settings.parent().unwrap_or(Path::new("/")))?;
            files::replace(&self.place.settings, settings.as_bytes(), 0o600)?;
        }
        link(&self.place.current(), &self.package.directory)?;
        fs::create_dir_all(self.place.command.parent().unwrap_or(Path::new("/")))?;
        link(&self.place.command, &program)?;

        self.units.manage("sysusers", &[])?;
        self.units.manage("tmpfiles", &[])?;
        let enabled = units::ENABLED.map(str::to_owned);
        self.units.enable(&enabled)?;
        self.units.start(&enabled[..5])
    }

    /// Keeps the settings files that Docker Compose and older tools read in step with what runs.
    fn describe(&self, plan: &Plan) -> io::Result<()> {
        let image = plan
            .parts
            .iter()
            .find(|part| part.name == CORE)
            .and_then(|part| part.new.as_ref());
        let image = image.map(|new| text(&new.body, "Image")).unwrap_or_default();
        let digest = image
            .split_once('@')
            .map(|(_, digest)| format!("      ORBIS_IMAGE_DIGEST: {digest}\n"));
        let lines = format!(
            "# Generated by Orbis release staging. Keep custom settings in user-config/tipi-compose.yml.\n\
             services:\n  runtipi:\n    image: {image}\n    environment:\n      ORBIS_VERSION: v{}\n      \
             ORBIS_COMMIT: {}\n{}      TIPI_VERSION: {}\n",
            self.package.manifest.version,
            plan.product.commit,
            digest.unwrap_or_default(),
            plan.product.runtipi
        );
        files::replace(&plan.root.join("orbis-compose.yml"), lines.as_bytes(), 0o644)?;
        files::replace(
            &plan.root.join("VERSION"),
            format!("{}\n", plan.product.runtipi).as_bytes(),
            0o600,
        )?;
        let settings = plan.root.join(".env");
        let mut values = vec![("TIPI_VERSION", plan.product.runtipi.clone())];
        if files::setting(&settings, LISTEN).is_none() {
            let core = plan.parts.iter().find(|part| part.name == CORE);
            values.extend(network_settings(
                &plan.root,
                &plan.ports,
                core.and_then(|part| part.old.as_ref()),
            ));
        }
        set_all(&settings, &values)
    }

    /// The new version already works, so nothing here can fail the change. What stays is removed next time.
    fn clean_up(&self, record: &Record, plan: &Plan) {
        for id in &record.change.retired {
            let _ = self.docker.force_remove(id);
        }
        for container in self.docker.list().unwrap_or_default() {
            // A version that was replaced earlier and could not be removed then.
            let replaced = container.stopped()
                && container.label("com.docker.compose.project") == Some("runtipi")
                && container.label("com.docker.compose.service").is_some_and(|service| {
                    let start = format!("/{service}-before-");
                    [CORE, DATABASE, PROXY].contains(&service)
                        && container.names.iter().any(|name| name.starts_with(&start))
                });
            // Host carries its own traffic now.
            let tailnet = container.label("com.twentylines.orbis.tailnet.root").is_some();
            if replaced || is_old_sentinel(&container) || tailnet || is_leftover(&container) {
                let _ = self.docker.force_remove(&container.id);
            }
        }
        if let Some(queue) = &plan.queue {
            let _ = self.docker.force_remove(text(queue, "Id"));
        }
        self.remove_old_images(plan);
        let _ = fs::remove_file(plan.root.join("state/power.json"));
        let _ = package::clear(&self.place.releases(), Some(&real(&self.place.current())));
        self.remove_old_installers(plan);
    }

    /// Removes what an earlier version left under exactly this name. Of a link only the link goes, and a directory only if
    /// it certainly is one of its own: made by the system, not another disk, and without anybody's data in it.
    fn discard(&self, plan: &Plan, path: &Path) {
        let Ok(info) = fs::symlink_metadata(path) else {
            return;
        };
        let system = info.uid() < 1000 || info.uid() == unsafe { libc::geteuid() };
        let holds_data = || plan.data.iter().any(|data| data.starts_with(real(path)));
        if !info.is_dir() || system && !is_disk(&real(path)) && !holds_data() {
            let _ = remove(path);
        }
    }

    /// Every version brings its own image, and they would fill the disk.
    fn remove_old_images(&self, plan: &Plan) {
        let wanted = plan
            .product
            .images
            .values()
            .filter_map(|image| self.docker.image(&image.reference).ok());
        let wanted: Vec<String> = wanted.map(|image| text(&image, "Id").to_owned()).collect();
        let replaced = plan
            .parts
            .iter()
            .filter_map(|part| part.old.as_ref())
            .chain(&plan.queue);
        let mut old: Vec<String> = replaced.map(|one| text(one, "Image").to_owned()).collect();
        let core = plan.product.images.get("core").map(|image| image.reference.as_str());
        let repository = core.and_then(|name| name.split_once('@')).map(|(name, _)| name);
        for image in self.docker.images().unwrap_or_default().each() {
            let digests = image["RepoDigests"].each();
            let mut names = digests.filter_map(|name| name.as_str()?.split_once('@'));
            if names.any(|(name, _)| Some(name) == repository) {
                old.push(text(image, "Id").to_owned());
            }
        }
        for id in old.iter().filter(|id| !id.is_empty() && !wanted.contains(id)) {
            let _ = self.docker.remove_image(id);
        }
    }

    /// Earlier versions kept parts of themselves in several places. Copies of data are not touched.
    fn remove_old_installers(&self, plan: &Plan) {
        let mut old: Vec<String> = self.units.active("orbis-*").unwrap_or_default();
        for item in files::items(&self.place.units) {
            let name = item.file_name().to_string_lossy().into_owned();
            old.push(name.strip_suffix(".d").unwrap_or(&name).to_owned());
        }
        old.retain(|name| is_old_unit(name));
        old.sort();
        old.dedup();
        for name in &old {
            let _ = self.units.manage("disable", std::slice::from_ref(name));
            let _ = self.units.stop(std::slice::from_ref(name));
            let _ = fs::remove_file(self.place.units.join(name));
            let _ = fs::remove_dir_all(self.place.units.join(format!("{name}.d")));
        }
        if !old.is_empty() {
            let _ = self.units.manage("daemon-reload", &[]);
            let _ = self.units.manage("reset-failed", &old);
        }

        let mut places = self.old_places();
        places.retain(|path| plan.adopted.get() || !path.ends_with("orbis-cli"));
        for path in places.iter().chain(&[
            plan.root.join(".orbis-host-state.json"),
            plan.root.join("orbis-host-compose.yml"),
            plan.root.join("traefik/dynamic/orbis-tailnet-dashboard.yml"),
        ]) {
            self.discard(plan, path);
        }
    }

    /// Everything Orbis replaces or removes by itself.
    fn own_places(&self) -> Vec<PathBuf> {
        let mut own = self.old_places();
        own.extend([
            self.place.releases(),
            self.place.program.join("rescue"),
            self.place.current(),
            self.place.state.clone(),
            self.place.units.clone(),
        ]);
        own
    }

    /// Where earlier versions kept parts of themselves.
    fn old_places(&self) -> Vec<PathBuf> {
        let Place {
            program,
            state,
            command,
            configuration,
            ..
        } = self.place;
        let mut old = Vec::new();
        for name in ["orbis-sentinel", "orbis-paired-ota"] {
            old.push(program.with_file_name(name));
        }
        for name in ["host-service", ".server.orbis-host.lock"] {
            old.push(program.join(name));
        }
        for name in ["sentinel", "cli", "ota", "local", "pairing", "tailnet-udp"] {
            old.push(state.with_file_name(format!("orbis-{name}")));
        }
        for name in [
            "installer",
            "installer-state",
            "verified-source",
            "verified-migrations",
            "tailnet-ingress",
            "../../cache/orbis-installer",
        ] {
            old.push(state.join(name));
        }
        for name in ["orbis-sentinel", "orbis-tailnet", "orbis/recovery-https"] {
            old.push(configuration.join(name));
        }
        old.push(command.with_file_name("orbis-wake"));
        for item in files::items(configuration.join("orbis")) {
            let name = item.file_name().to_string_lossy().into_owned();
            if name.starts_with("enable-") && name.ends_with(".json") {
                old.push(item.path());
            }
        }
        old
    }
}

/// Copies that earlier versions made while they changed something, and forgot.
fn is_leftover(container: &Container) -> bool {
    let named = |start: &str| container.names.iter().any(|name| name.starts_with(start));
    container.stopped()
        && (named("/orbis-retained-") && container.label("io.orbis.restore.role").is_some()
            || named("/orbis-controller-probe-") && container.label("io.orbis.controller-probe").is_some()
            || named("/orbis-proxy-original-") && container.label("com.docker.compose.service") == Some(PROXY))
}

fn is_old_unit(name: &str) -> bool {
    const FAMILIES: [&str; 6] = [
        "orbis-lan@",
        "orbis-sentinel-",
        "orbis-host-",
        "orbis-local-ota",
        "orbis-tailnet-",
        "orbis-upgrade-",
    ];
    FAMILIES.iter().any(|family| name.starts_with(family))
}

pub fn describe_change(place: &Place, package: &Package, id: &str) -> Change {
    let from = Package::open(&place.current()).ok();
    let from = from.map(|package| package.manifest.version);
    Change::new(id, from, &package.manifest.version, serde_json::json!({}))
}

/// The right to go on with an abandoned change, or why there is nothing to do.
enum Abandoned {
    Over,
    /// Its worker goes on with it.
    Works(String),
    /// Somebody else takes it back.
    Taken,
    Mine(Box<Record>),
}

/// Nobody else can start or take over a change while this decides, so whoever is ended here belongs to this one.
fn take_over(place: &Place, units: &dyn Units, id: &mut Option<String>, reason: &str) -> io::Result<Abandoned> {
    let state = &place.state;
    let _admission = hold::admit(state, hold::LONGEST)?;
    let mut change = match change::read(state)? {
        Some(change) if *id.get_or_insert_with(|| change.id.clone()) == change.id => change,
        _ => return Ok(Abandoned::Over),
    };
    if at_work(units, &change)? {
        return Ok(Abandoned::Works(change.id));
    }
    let late = |change: &Change| now() > change.until;
    if late(&change) {
        let _ = units.kill(&Vec::from_iter(change.worker.clone()));
    }
    let mut turn = Turn::take(state, Duration::from_millis(200))?;
    if turn.is_none() && late(&change) {
        turn = Turn::take(state, Duration::from_secs(2))?;
        match change::read(state)? {
            Some(again) => change = again,
            None => return Ok(Abandoned::Over),
        }
        if turn.is_none() && late(&change) {
            turn = Some(Turn::insist(state)?);
        }
    }
    let Some(turn) = turn else { return Ok(Abandoned::Taken) };
    match turn.record()? {
        Some(mut record) if Some(&record.change.id) == id.as_ref() => {
            // A full disk is no reason not to take it back.
            let _ = record.stop(reason);
            Ok(Abandoned::Mine(record.into()))
        }
        _ => Ok(Abandoned::Over),
    }
}

/// Takes back a change whose worker is gone, or finishes one that already works. Needs nothing from the version that
/// started it. If its worker still has time, nothing happens and the identifier of the change is returned.
pub fn rescue(place: &Place, docker: &Docker, units: &dyn Units, reason: &str) -> io::Result<Option<String>> {
    let mut id = None;
    let mut record = loop {
        match take_over(place, units, &mut id, reason)? {
            Abandoned::Over => return Ok(None),
            Abandoned::Works(id) => return Ok(Some(id)),
            Abandoned::Taken => std::thread::sleep(Duration::from_secs(1)),
            Abandoned::Mine(record) => break record,
        }
    };
    let _held = hold::wait(&place.state, || {}).ok();
    match record.change.state {
        State::Changing | State::Undoing => {
            record.undo(docker, units, reason)?;
            crate::network::taken_back(docker, &place.state, &record.change);
            // It may have started in between, with the settings that are gone again.
            if crate::network::is_network(&record.change)
                && docker.inspect(CORE).is_ok_and(|core| core["State"]["Running"] == true)
            {
                docker.restart(CORE, 30)?;
            }
            Ok(())
        }
        // What it brought back has the names of what it wanted to replace.
        State::Undone => record.settle(),
        State::Complete => {
            record.certain()?;
            if crate::restore::is_restore(&record.change) {
                crate::restore::finish(docker, &mut record)
            } else if crate::relocate::is_move(&record.change) {
                crate::relocate::finish(&place.state, &mut record)
            } else {
                for id in &record.change.retired {
                    let _ = docker.force_remove(id);
                }
                record.settle()
            }
        }
    }
    .map(|()| None)
}

/// Stands beside a change until it is settled.
pub fn watch(place: &Place, docker: &Docker, units: &dyn Units, id: &str) -> io::Result<()> {
    let (mut missing, mut failures, mut ready) = (0, 0, false);
    loop {
        let change = match change::read(&place.state) {
            Ok(Some(change)) if change.id == id => change,
            Ok(_) => return Ok(()),
            Err(_) => {
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }
        };
        if !ready {
            // Its worker is only started after this.
            crate::systemd::notify("READY=1");
            ready = true;
        }
        let worker = change.worker.clone().unwrap_or_default();
        missing = match units.active(&worker) {
            Ok(active) if !active.contains(&worker) => missing + 1,
            _ => 0,
        };
        let late = now() > change.until;
        if missing >= 3 || late {
            let how = if late { "took too long" } else { "stopped unexpectedly" };
            let reason = format!("The {} {how}.", change.kind());
            if let Err(error) = rescue(place, docker, units, &reason) {
                eprintln!("{error}");
                failures += 1;
                // Sentinel only opens its own way in once no updater is left. Later attempts come from there, from
                // the terminal and at the next start of the server.
                if failures == 4 {
                    return Err(error);
                }
                std::thread::sleep(Duration::from_secs(10));
            }
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn knows_which_database_the_data_belongs_to() {
        let image = |full: &str| {
            let settings = [
                "PG_MAJOR=14",
                "PGDATA=/var/lib/postgresql/data",
                &format!("PG_VERSION={full}"),
            ]
            .map(str::to_owned);
            serde_json::json!({ "Config": { "Env": settings } })
        };
        assert!(is_database(&image("14.25-1.pgdg13+1"), "14", false));
        assert!(is_database(&image("14.25"), "14", true));
        assert!(!is_database(&image("14.25"), "14", false));
        assert!(!is_database(&image("14.25"), "17", true));
        assert!(!is_database(&Value::Null, "14", false));
    }

    #[test]
    fn a_watcher_says_when_it_stands_by() {
        const SOCKET: &str = "NOTIFY_SOCKET";
        const ROOT: &str = "ORBIS_TEST_ROOT";
        let units = crate::fake::FakeUnits::default();
        if let Some(root) = std::env::var_os(ROOT) {
            let place = Place::under(Path::new(&root));
            let _ = watch(&place, &Docker::at("/nonexistent"), &units, "a");
            return;
        }
        let root = crate::fake::Folder::new("watcher");
        let socket = std::os::unix::net::UnixDatagram::bind(root.join("notify")).unwrap();
        socket.set_read_timeout(Some(Duration::from_millis(500))).unwrap();
        let place = Place::under(&root);
        place.create().unwrap();
        let name = "install::tests::a_watcher_says_when_it_stands_by";
        let run = || {
            std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", name])
                .env(SOCKET, root.join("notify"))
                .env(ROOT, &*root)
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap()
        };
        let mut text = [0; 32];
        run().wait().unwrap();
        assert!(
            socket.recv(&mut text).is_err(),
            "it found nothing to watch, so no worker may start"
        );
        let turn = Turn::take(&place.state, Duration::from_secs(5)).unwrap().unwrap();
        let record = turn.begin(Change::new("a", None, "2.0.0", json!({}))).unwrap();
        let mut child = run();
        socket.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let count = socket.recv(&mut text).unwrap();
        assert_eq!(&text[..count], b"READY=1");
        drop(record);
        fs::remove_file(place.state.join(change::FILE)).unwrap();
        child.wait().unwrap();
    }

    #[test]
    fn a_server_from_runtipi_keeps_what_really_worked() {
        let root = crate::fake::Folder::new("taken-over");
        fs::create_dir(root.join("state")).unwrap();
        fs::write(root.join(".env"), "DOMAIN=old.example.dev\nLOCAL_DOMAIN=home.lan\n").unwrap();
        let saved =
            r#"{"port":8090,"sslPort":1,"listenIp":"192.168.0.9","domain":"new.example.dev","localDomain":"a'b"}"#;
        fs::write(root.join("state/settings.json"), saved).unwrap();
        let core = |address: &str| serde_json::json!({ "Config": { "Labels": { FORWARD_AUTH_LABEL: address } } });
        let ports = Ports::on(80, 443, IpAddr::from([0, 0, 0, 0]));
        let known = |core| BTreeMap::from_iter(network_settings(&root, &ports, Some(&core)));
        let usual = known(core("http://runtipi:3000/auth/traefik"));
        let expected = [
            ("DOMAIN", "new.example.dev"),
            ("INTERNAL_IP", "192.168.0.9"),
            ("NGINX_PORT", "80"),
            ("NGINX_PORT_SSL", "443"),
            (LISTEN, "0.0.0.0"),
            ("RUNTIPI_FORWARD_AUTH_URL", FORWARD_AUTH),
        ];
        assert_eq!(usual, expected.map(|(key, value)| (key, value.to_owned())).into());
        let own = known(core("https://auth.example.dev/verify"));
        assert_eq!(own["RUNTIPI_FORWARD_AUTH_URL"], "https://auth.example.dev/verify");

        let rule = |name: &str| format!("traefik.http.routers.{name}.rule");
        let mut labels = serde_json::json!({
            FORWARD_AUTH_LABEL: "https://auth.example.dev/verify",
            rule("dashboard"): "PathPrefix(`/`)",
            rule("dashboard-secure"): "Host(`example.com`) && PathPrefix(`/`)",
            rule("dashboard-local-insecure"): "Host(`tipi.lan`) && PathPrefix(`/`)",
        });
        let before = labels.clone();
        name_dashboard(&mut labels, &root);
        assert_eq!(labels[FORWARD_AUTH_LABEL], FORWARD_AUTH);
        for name in ["dashboard", "dashboard-secure", "dashboard-local-insecure"] {
            assert_eq!(labels[rule(name)], before[rule(name)], "it may work only there");
        }
        set(&root.join(".env"), crate::network::FORMER, "example.com,other.lan").unwrap();
        name_dashboard(&mut labels, &root);
        assert_eq!(labels[rule("dashboard")], before[rule("dashboard")]);
        assert_eq!(
            labels[rule("dashboard-secure")],
            "Host(`old.example.dev`) && PathPrefix(`/`)"
        );
        assert_eq!(
            labels[rule("dashboard-local-insecure")],
            "Host(`tipi.lan`) && PathPrefix(`/`)"
        );
    }

    #[test]
    fn adopted_services_need_new_security_options_only_under_selinux() {
        let old = json!({"HostConfig": {"SecurityOpt": ["no-new-privileges", "seccomp=custom"]}});
        assert_eq!(service_security(&old, false), None);
        let changed = service_security(&old, true).unwrap();
        assert_eq!(changed, json!(["no-new-privileges", "seccomp=custom", "label=disable"]));
        assert_eq!(old["HostConfig"]["SecurityOpt"].as_array().unwrap().len(), 2);
        assert_eq!(
            service_security(&json!({"HostConfig": {"SecurityOpt": changed}}), true),
            None
        );
        assert_eq!(service_security(&json!({}), true), Some(json!(["label=disable"])));
    }

    #[test]
    fn a_new_orbis_moves_aside_unless_the_port_was_chosen() {
        let taken = |port: u16| [443, 8443].contains(&port).then(|| "nginx".to_owned());
        assert_eq!(free_port(None, 80, 8080, taken), (80, None));
        assert_eq!(free_port(Some(443), 443, 8443, taken), (443, None));
        let note = "Port 443 is used by nginx, so Orbis uses port 8444.".to_owned();
        assert_eq!(free_port(None, 443, 8443, taken), (8444, Some(note)));
        assert_eq!(free_port(None, 443, 8443, |_| Some("nginx".into())), (443, None));
    }

    #[test]
    fn changes_one_setting_only() {
        let root = crate::fake::Folder::new("set");
        let path = root.join("env");
        fs::write(&path, "# mine\nA=1\nTIPI_VERSION=v1\nTIPI_VERSION_OLD=x\n").unwrap();
        set(&path, "TIPI_VERSION", "v2").unwrap();
        set(&path, "NEW", "y").unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert_eq!(text, "# mine\nA=1\nTIPI_VERSION='v2'\nTIPI_VERSION_OLD=x\nNEW='y'\n");
    }

    #[test]
    fn only_units_of_older_versions_are_old() {
        for name in [
            "orbis-sentinel-recovery-https.socket",
            "orbis-sentinel-recovery-tailscale@one.service",
            "orbis-host-observer.socket",
        ] {
            assert!(is_old_unit(name), "{name}");
        }
        for name in units::ENABLED
            .into_iter()
            .chain(["orbis-door.service", "orbis-notes.service"])
        {
            assert!(!is_old_unit(name), "{name}");
        }
    }

    #[test]
    fn a_private_address_stays_private() {
        let proxy = json!({"HostConfig": {"PortBindings": {
            "80/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8080"}, {"HostIp": "::1", "HostPort": "8080"}],
            "443/tcp": [{"HostIp": "", "HostPort": "8443"}, {"HostIp": "::", "HostPort": "8443"}],
        }}});
        let ports = ports(Path::new("/nonexistent"), Some(&proxy));
        assert_eq!(ports.listen, ["127.0.0.1:8080", "[::1]:8080", "8443"]);
        assert_eq!((ports.http, ports.https), (8080, 8443));
    }

    #[test]
    fn only_touches_what_belongs_to_orbis() {
        let root = crate::fake::Folder::new("own");
        let container =
            |labels: Value, source: &str| json!({ "Config": { "Labels": labels }, "Mounts": [{ "Source": source }] });
        let service = "com.docker.compose.service";
        let project = "com.docker.compose.project";
        let inside = root.join("data/postgres").display().to_string();
        for (labels, source, expected) in [
            (json!({ service: DATABASE, project: "runtipi" }), "/x", true),
            (json!({ service: DATABASE, project: "mine" }), &inside, true),
            (json!({ service: DATABASE, project: "mine" }), "/x", false),
            (Value::Null, &inside, false),
            (json!({ service: QUEUE, project: "runtipi" }), &inside, false),
        ] {
            assert_eq!(ours(&container(labels, source), DATABASE, &root), expected);
        }

        fs::create_dir_all(root.join("releases/data")).unwrap();
        std::os::unix::fs::symlink(root.join("releases"), root.join("link")).unwrap();
        assert!(overlap(&root.join("link/data"), &root.join("releases")));
        assert!(overlap(&root.join("releases"), &root.join("link/not/yet")));
        assert!(!overlap(&root.join("releases-of-mine"), &root.join("releases")));
    }
}
