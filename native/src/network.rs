//! Changing where Orbis listens and which names it has.
//!
//! The proxy is made again with the new ports and address, and it has to lead to the dashboard and to Sentinel before the
//! old one goes. Otherwise the old proxy and the old settings come back. Nothing else is restarted, and Tailscale follows.

use std::io;
use std::net::{IpAddr, SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, ClientConnection, DigitallySignedStruct, SignatureScheme, StreamOwned};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::change::{self, Change, Record, State, Undo};
use crate::containers::{Definition, renew};
use crate::docker::{Docker, found};
use crate::entrance::{is_host, is_placeholder, read_by_proxy, routes_file, write_routes};
use crate::files;
use crate::fresh::published;
use crate::guard::identifier;
use crate::host::tailscale;
use crate::http::refuse;
use crate::install::{self, FORWARD_AUTH, LISTEN, Page, answers, connect, own, ports, running, said, set_all};
use crate::json::Json;
use crate::launch;
use crate::place::Place;
use crate::power::{DOOR, PROXY};
use crate::systemd::Units;
use crate::tailnet::{self, Names};
use crate::units::{self, Ports};

const SENTINEL: &str = "orbis-sentinel.service";
/// Names of the dashboard that its owner replaced. Whatever else leads to it was never given up.
pub const FORMER: &str = "ORBIS_FORMER_NAMES";
/// Where devices of the tailnet open Orbis afterwards.
const TAILNET: &str = "tailnet";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub port: u16,
    pub ssl_port: u16,
    pub listen_ip: IpAddr,
    pub internal_ip: String,
    pub domain: String,
    pub local_domain: String,
    pub forward_auth_url: String,
    pub trusted_proxy_ips: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    /// What whoever asks for this has seen.
    pub before: Settings,
    /// Only what they want to be different.
    pub changes: Map<String, Value>,
    /// The proxy's own settings file, which only the dashboard can write.
    #[serde(default)]
    pub proxy_file: Option<String>,
}

impl Order {
    /// Everything else stays as it is. Nobody decides about settings that somebody else has just changed.
    fn wanted(&self, now: &Settings) -> io::Result<Settings> {
        if self.before != *now {
            return Err(refuse(
                "Somebody else changed the network settings in the meantime. Look at them again and repeat your change.",
            ));
        }
        let mut all = json!(now);
        for (key, value) in &self.changes {
            let setting = all
                .get_mut(key)
                .ok_or_else(|| refuse(format!("There is no setting {key}.")))?;
            setting.clone_from(value);
        }
        serde_json::from_value(all).map_err(|error| refuse(format!("These network settings are not usable: {error}")))
    }
}

pub fn is_network(change: &Change) -> bool {
    change.extra.get("kind") == Some(&json!("network"))
}

impl Settings {
    pub fn now(root: &Path, proxy: Option<&Value>) -> Self {
        let setting = |key: &str| files::setting(&root.join(".env"), key).filter(|value| !value.is_empty());
        let ports = ports(root, proxy);
        Self {
            port: ports.http,
            ssl_port: ports.https,
            listen_ip: ports.listens_on(),
            internal_ip: setting("INTERNAL_IP").unwrap_or_default(),
            domain: setting("DOMAIN").unwrap_or_default(),
            local_domain: setting("LOCAL_DOMAIN").unwrap_or_default(),
            forward_auth_url: setting("RUNTIPI_FORWARD_AUTH_URL").unwrap_or_else(|| FORWARD_AUTH.to_owned()),
            trusted_proxy_ips: setting("RUNTIPI_TRUSTED_PROXY_IPS").unwrap_or_default(),
        }
    }

    fn values(&self) -> [(&'static str, String); 8] {
        [
            ("NGINX_PORT", self.port.to_string()),
            ("NGINX_PORT_SSL", self.ssl_port.to_string()),
            (LISTEN, self.listen_ip.to_string()),
            ("INTERNAL_IP", self.internal_ip.clone()),
            ("DOMAIN", self.domain.clone()),
            ("LOCAL_DOMAIN", self.local_domain.clone()),
            ("RUNTIPI_FORWARD_AUTH_URL", self.forward_auth_url.clone()),
            ("RUNTIPI_TRUSTED_PROXY_IPS", self.trusted_proxy_ips.clone()),
        ]
    }

    /// What is there already may be wrong. That is no reason to refuse something else.
    fn check(&self, before: &Self) -> io::Result<()> {
        let no = |text: String| Err(refuse(text));
        if self == before {
            return no("Nothing would change.".to_owned());
        }
        if self.port == 0 || self.ssl_port == 0 {
            return no("Choose a port between 1 and 65535.".to_owned());
        }
        if self.port == self.ssl_port {
            return no("HTTP and HTTPS need different ports.".to_owned());
        }
        for (name, old) in [
            (&self.domain, &before.domain),
            (&self.local_domain, &before.local_domain),
        ] {
            if name != old && !is_host(name) {
                return no(format!("{name:?} is not a usable name."));
            }
        }
        if self.internal_ip != before.internal_ip && self.internal_ip.parse::<IpAddr>().is_err() {
            return no(format!("{:?} is not an IP address.", self.internal_ip));
        }
        let url = &self.forward_auth_url;
        let secure = ["http://", "https://"].iter().any(|start| url.starts_with(start));
        if *url != before.forward_auth_url && !(secure && url.bytes().all(|byte| byte.is_ascii_graphic())) {
            return no(format!("{url:?} is not a usable address."));
        }
        if self.trusted_proxy_ips != before.trusted_proxy_ips {
            let mut all = self.trusted_proxy_ips.split(',').map(str::trim);
            if let Some(wrong) = all.find(|one| !one.is_empty() && !is_range(one)) {
                return no(format!(
                    "{wrong:?} is not an IP address or a range such as 192.168.0.0/24."
                ));
            }
        }
        // They would end the value in the settings file.
        match self
            .values()
            .iter()
            .find(|(_, value)| value.contains(['\'', '\n', '\r']))
        {
            Some((_, value)) if !before.values().iter().any(|(_, old)| old == value) => {
                no(format!("{value:?} contains a character that cannot be used here."))
            }
            _ => Ok(()),
        }
    }
}

fn is_range(text: &str) -> bool {
    let (address, size) = text.split_once('/').map_or((text, None), |(one, two)| (one, Some(two)));
    let Ok(address) = address.parse::<IpAddr>() else {
        return false;
    };
    let most = if address.is_ipv4() { 32 } else { 128 };
    size.is_none_or(|size| size.parse::<u8>().is_ok_and(|size| size <= most))
}

/// What already listens on a port, at one address or at any.
pub fn holder(docker: &Docker, place: Option<IpAddr>, port: u16) -> Option<String> {
    let address = place.unwrap_or(IpAddr::from([0, 0, 0, 0]));
    let taken = |address: IpAddr| {
        TcpListener::bind((address, port)).is_err_and(|error| error.kind() == io::ErrorKind::AddrInUse)
    };
    let everywhere = || place.is_none() && taken(IpAddr::from([0; 16]));
    docker.publisher(port, Some(address)).or_else(|| {
        (taken(address) || everywhere())
            .then(|| crate::ports::holder(port).unwrap_or_else(|| "another program".to_owned()))
    })
}

/// Whoever has something that Orbis would need. Another entrance of Orbis itself is no obstacle.
fn check_free(docker: &Docker, old: &Ports, new: &Ports) -> io::Result<()> {
    for one in new.listen.iter().filter(|one| !old.listen.contains(one)) {
        let place = one.parse::<SocketAddr>().ok();
        let port = place.map_or_else(|| one.parse().unwrap_or(0), |place| place.port());
        if let Some(place) = place
            && TcpListener::bind((place.ip(), 0)).is_err_and(|error| error.kind() == io::ErrorKind::AddrNotAvailable)
        {
            return Err(refuse(format!(
                "This server has no address {}. Use one of its own, or 0.0.0.0 for all of them.",
                place.ip()
            )));
        }
        if [old.http, old.https].contains(&port) {
            continue;
        }
        if let Some(holder) = holder(docker, place.map(|place| place.ip()), port) {
            return Err(refuse(format!(
                "Port {port} is already used by {holder}. Choose another port, or stop that first."
            )));
        }
    }
    Ok(())
}

/// The same proxy with other ports and addresses. Whatever else its owner gave it stays.
fn proxy(docker: &Docker, old: &Value, before: &Settings, wanted: &Settings) -> io::Result<Definition> {
    let image = old["Image"].text();
    let details = found(docker.image(image))?.unwrap_or_default();
    // The name may stand for something newer by now.
    let name = old["Config"]["Image"].text();
    let same = found(docker.image(name))?.is_some_and(|now| now["Id"] == old["Image"]);
    let mut new = renew(old, &details, if same { name } else { image }, &[]);
    for (inside, old, port) in [
        ("80", before.port, wanted.port),
        ("443", before.ssl_port, wanted.ssl_port),
    ] {
        for protocol in ["tcp", "udp"] {
            let inside = format!("{inside}/{protocol}");
            let bindings = &mut new.body["HostConfig"]["PortBindings"];
            if bindings[&inside].is_null() && (protocol == "udp" || port == old) {
                continue;
            }
            if wanted.listen_ip != before.listen_ip || bindings[&inside].is_null() {
                bindings[&inside] = published(wanted.listen_ip, port);
            }
            for binding in bindings[&inside].as_array_mut().into_iter().flatten() {
                if binding["HostPort"].text() == old.to_string() {
                    binding["HostPort"] = json!(port.to_string());
                }
            }
            new.body["ExposedPorts"][&inside] = json!({});
        }
    }
    Ok(new)
}

/// Whether the dashboard answers over HTTPS under this name. Whose certificate it is does not matter here.
pub(crate) fn answers_securely(ports: &Ports, host: &str) -> bool {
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
    let ask = || -> io::Result<bool> {
        let provider = crate::tls::provider();
        let config = ClientConfig::builder_with_provider(Arc::clone(&provider))
            .with_safe_default_protocol_versions()
            .map_err(io::Error::other)?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Anyone(provider)))
            .with_no_client_auth();
        let name = ServerName::try_from(host.to_owned()).map_err(io::Error::other)?;
        let session = ClientConnection::new(Arc::new(config), name).map_err(io::Error::other)?;
        said(
            StreamOwned::new(session, connect(ports.secure_address())?),
            host,
            Page::Dashboard,
        )
    };
    ask().unwrap_or(false)
}

pub struct Network<'a> {
    pub place: &'a Place,
    pub docker: &'a Docker,
    pub units: &'a dyn Units,
    pub root: PathBuf,
    pub patience: Duration,
}

struct Plan {
    before: Settings,
    wanted: Settings,
    old: Value,
    /// Absent if the proxy can stay.
    new: Option<Definition>,
    from: Ports,
    to: Ports,
    /// What answered before the change has to answer afterwards.
    dashboard: bool,
    sentinel: bool,
    tailnet: bool,
    names: Vec<String>,
}

impl Network<'_> {
    fn old(&self) -> io::Result<Value> {
        own(self.docker, PROXY, &self.root)?
            .ok_or_else(|| refuse("The proxy of Orbis is missing. Repair it with: sudo orbis install"))
    }

    pub fn now(&self) -> io::Result<Settings> {
        Ok(Settings::now(&self.root, Some(&self.old()?)))
    }

    /// Refuses what cannot work while nothing has changed yet, and hands the rest to a unit of its own.
    pub fn start(&self, order: &Order, program: &Path) -> io::Result<(String, Option<String>)> {
        let old = self.old()?;
        // Before the proxy moves, it is certain what of Tailscale leads to it.
        let _ = tailscale::recognise(self.docker, &self.place.state, &self.root);
        let before = Settings::now(&self.root, Some(&old));
        let wanted = order.wanted(&before)?;
        wanted.check(&before)?;
        let new = proxy(self.docker, &old, &before, &wanted)?;
        check_free(
            self.docker,
            &ports(&self.root, Some(&old)),
            &ports(&self.root, Some(&new.body)),
        )?;
        if self.units.busy(crate::backup::UNITS) {
            return Err(refuse("Wait for the current backup to finish."));
        }
        let version = crate::cli::installed(Path::new("/"));
        let to = ports(&self.root, Some(&new.body));
        // Whoever came through Tailscale could not ask for it any more once it is different.
        let tailnet = tailscale::opens_at(&self.place.state, &self.root, &to);
        let extra = json!({ "kind": "network", "order": order, "root": self.root, TAILNET: tailnet });
        let change = Change::new(&identifier(), Some(version.clone()), &version, extra);
        let id = change.id.clone();
        launch::start(self.place, self.docker, self.units, change, |unit| {
            let words = [&*program.to_string_lossy(), "network-work", &id].map(str::to_owned);
            self.units.detach(unit, &words)
        })
        .map(|id| (id, tailnet))
    }

    pub fn run(&self, id: &str) -> io::Result<()> {
        let mut record = Record::claim(&self.place.state, id)?;
        let order = record.change.extra.get("order").cloned().unwrap_or_default();
        let prepare = |record: &mut Record| self.prepare(record, serde_json::from_value(order)?);
        let done = record.carry_out(self.docker, self.units, prepare, |record, (plan, file)| {
            self.change(record, plan, file.as_deref())?;
            let changed = [
                self.root.clone(),
                self.place.units.clone(),
                routes_file(&plan.old, &self.root),
                read_by_proxy(&plan.old, &self.root, "traefik.yml"),
            ];
            record.complete(&changed.each_ref().map(PathBuf::as_path))
        });
        let (_, _held) = done.inspect_err(|_| taken_back(self.docker, &self.place.state, &record.change))?;
        for id in &record.change.retired {
            let _ = files::retry(Duration::from_secs(5), 500, || self.docker.force_remove(id));
        }
        record.settle()
    }

    fn prepare(&self, record: &mut Record, order: Order) -> io::Result<(Plan, Option<String>)> {
        record.step("prepare", Duration::from_secs(300))?;
        let old = self.old()?;
        let before = Settings::now(&self.root, Some(&old));
        let wanted = order.wanted(&before)?;
        let new = proxy(self.docker, &old, &before, &wanted)?;
        let (from, to) = (ports(&self.root, Some(&old)), ports(&self.root, Some(&new.body)));
        let renewed = from.listen != to.listen || wanted.trusted_proxy_ips != before.trusted_proxy_ips;
        let names = [
            (&before.domain, &wanted.domain),
            (&before.local_domain, &wanted.local_domain),
        ];
        let usable = |name: &str| is_host(name) && !is_placeholder(name);
        let names = names
            .into_iter()
            .filter(|(old, new)| usable(old) && usable(new) && answers_securely(&from, old));
        let plan = Plan {
            names: names.map(|(_, new)| new.clone()).collect(),
            dashboard: answers(&from, Page::Dashboard),
            sentinel: answers(&from, Page::Sentinel),
            tailnet: tailscale::open_at(self.docker, &self.root).is_some(),
            before,
            wanted,
            old,
            new: renewed.then_some(new),
            from,
            to,
        };
        Ok((plan, order.proxy_file))
    }

    fn change(&self, record: &mut Record, plan: &Plan, proxy_file: Option<&str>) -> io::Result<()> {
        record.step("replace", Duration::from_secs(300))?;
        if plan.new.is_some() && running(&plan.old) {
            record.can_undo(Undo::StartContainers {
                names: vec![PROXY.to_owned()],
            })?;
        }
        let sentinel = [SENTINEL.to_owned()];
        let moved = plan.from.listen != plan.to.listen;
        let watching = moved && self.units.busy(SENTINEL);
        if moved {
            if watching {
                record.can_undo(Undo::StartUnits {
                    units: sentinel.to_vec(),
                })?;
            }
            self.write_units(record, &plan.to)?;
        }
        if let Some(text) = proxy_file.filter(|_| plan.wanted.trusted_proxy_ips != plan.before.trusted_proxy_ips) {
            let file = read_by_proxy(&plan.old, &self.root, "traefik.yml");
            record.keep(&file)?;
            files::replace(&file, text.as_bytes(), 0o644)?;
        }
        // The guard writes the routes from the settings whenever Sentinel asks, so on the way back the settings go first.
        record.keep(&routes_file(&plan.old, &self.root))?;
        let settings = self.root.join(".env");
        record.keep(&settings)?;
        let mut values = plan.wanted.values().to_vec();
        values.extend(former(&settings, &plan.before, &plan.wanted).map(|names| (FORMER, names)));
        values.retain(|(key, value)| files::setting(&settings, key).as_ref() != Some(value));
        set_all(&settings, &values)?;
        write_routes(&plan.old, &self.root)?;
        if let Some(new) = &plan.new {
            self.exchange(record, &plan.old, new)?;
        }
        if moved {
            self.units.manage("daemon-reload", &[])?;
            if watching {
                self.units.manage("restart", &sentinel)?;
            }
        }
        self.look(record, plan)?;
        self.follow(record, plan)
    }

    /// Tailscale may pass connections on to the port that is gone now.
    fn follow(&self, record: &mut Record, plan: &Plan) -> io::Result<()> {
        if Names::read(&self.root).is_none() {
            return Ok(());
        }
        record.keep(&self.root.join(tailnet::FILE))?;
        let result = tailscale::follow_proxy(self.docker, &self.place.state, &self.root);
        let tailnet = tailscale::open_at(self.docker, &self.root);
        if plan.tailnet && tailnet.is_none() {
            let why = result.err().map(|error| format!(" {error}")).unwrap_or_default();
            return Err(refuse(format!(
                "Orbis could no longer be opened through Tailscale with these settings.{why}"
            )));
        }
        record.write(|change| {
            change.extra.insert(TAILNET.to_owned(), tailnet.into());
        })
    }

    fn write_units(&self, record: &mut Record, ports: &Ports) -> io::Result<()> {
        let program = self.place.current();
        let program = crate::package::Package::open(&program)
            .and_then(|package| Ok(program.join(package.manifest.program()?)))
            .map_err(|error| refuse(format!("Repair Orbis first with: sudo orbis install. {error}")))?;
        let rescue = self.place.rescue();
        for (name, text) in units::files(&program.to_string_lossy(), &rescue.to_string_lossy(), ports) {
            if name == SENTINEL || DOOR.contains(&name) {
                let file = self.place.units.join(name);
                record.keep(&file)?;
                files::replace(&file, text.as_bytes(), 0o644)?;
            }
        }
        Ok(())
    }

    fn exchange(&self, record: &mut Record, old: &Value, new: &Definition) -> io::Result<()> {
        let id = old["Id"].text();
        record.write(|change| {
            change.undo.push(Undo::Container {
                name: PROXY.to_owned(),
                id: id.to_owned(),
            });
            change.retired.push(id.to_owned());
        })?;
        self.docker
            .rename(id, &format!("{PROXY}-before-{}", record.change.id))?;
        new.create(self.docker, PROXY)?;
        // From here until the new one runs nobody can open Orbis or an app by its name.
        self.docker.halt(id, 5)?;
        let _ = self.units.stop(&DOOR.map(str::to_owned));
        self.docker.revive(PROXY)?;
        self.docker.wait_healthy(PROXY, self.patience)
    }

    fn look(&self, record: &mut Record, plan: &Plan) -> io::Result<()> {
        record.step("check", Duration::from_secs(300))?;
        if plan.dashboard && !install::dashboard_answers(self.docker, &plan.to) {
            return Err(refuse(format!("Orbis did not answer at {}.", plan.to.address())));
        }
        for name in &plan.names {
            let limit = self.patience.min(Duration::from_secs(30));
            if !files::wait_for(limit, 500, || answers_securely(&plan.to, name)) {
                return Err(refuse(format!("Orbis did not answer at https://{name}.")));
            }
        }
        if plan.sentinel {
            install::sentinel_answers(self.docker, self.units, &plan.to, self.patience)?;
        }
        Ok(())
    }
}

/// The names that no longer lead to the dashboard, with those that are replaced now.
fn former(settings: &Path, before: &Settings, wanted: &Settings) -> Option<String> {
    let known = files::setting(settings, FORMER).unwrap_or_default();
    let mut names: Vec<&str> = known.split(',').filter(|name| !name.is_empty()).collect();
    for (old, new) in [
        (&before.domain, &wanted.domain),
        (&before.local_domain, &wanted.local_domain),
    ] {
        if old != new && is_host(old) && !names.contains(&old.as_str()) {
            names.push(old);
        }
    }
    names.retain(|name| *name != wanted.domain && *name != wanted.local_domain);
    let names = names.join(",");
    (names != known).then_some(names)
}

/// Once the old proxy is back, Tailscale leads to it again. If it does not answer now, Host does this later.
pub fn taken_back(docker: &Docker, state: &Path, change: &Change) {
    let root = change.extra.get("root").and_then(Value::as_str);
    let Some(root) = root.filter(|_| change.state == State::Undone) else {
        return;
    };
    if let Err(error) = tailscale::follow_proxy(docker, state, Path::new(root)) {
        eprintln!("Tailscale does not lead to Orbis yet: {error}");
    }
}

/// How a change goes or went, for whoever asked for it.
pub fn status(state: &Path, id: &str) -> io::Result<Value> {
    let change = match change::read(state)?.filter(|change| change.id == id) {
        Some(change) => Some(change),
        None => change::result(state, id),
    };
    let change = change
        .filter(is_network)
        .ok_or_else(|| refuse("This change is no longer known."))?;
    let reason = if change.problems.is_empty() {
        change.reason
    } else {
        Some(format!("Not everything is back yet. {}", change.problems.join(". ")))
    };
    let shown = match change.state {
        State::Complete => "complete",
        State::Undone => "undone",
        State::Changing | State::Undoing if change.problems.is_empty() => "running",
        State::Changing | State::Undoing => "undone",
    };
    Ok(json!({ "id": change.id, "state": shown, "reason": reason, "tailnet": change.extra.get(TAILNET) }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::{Fake, Folder};
    use crate::power::CORE;

    fn settings() -> Settings {
        Settings {
            port: 80,
            ssl_port: 443,
            listen_ip: IpAddr::from([0, 0, 0, 0]),
            internal_ip: "192.168.0.9".into(),
            domain: "192.168.0.9:80".into(),
            local_domain: "orbis.lan".into(),
            forward_auth_url: FORWARD_AUTH.into(),
            trusted_proxy_ips: String::new(),
        }
    }

    #[test]
    fn only_what_changes_has_to_be_right() {
        let before = settings();
        let refused = |edit: fn(&mut Settings)| {
            let mut wanted = settings();
            edit(&mut wanted);
            wanted.check(&before).err().map(|error| error.to_string())
        };
        assert_eq!(
            refused(|one| one.port = 8080),
            None,
            "an old name that is no name stays"
        );
        assert_eq!(
            refused(|one| one.trusted_proxy_ips = "10.0.0.0/8, fd00::1,".into()),
            None
        );
        assert_eq!(refused(|one| one.domain = "orbis.family.net".into()), None);
        for (edit, reason) in [
            ((|_| ()) as fn(&mut Settings), "Nothing would change"),
            (|one| one.port = 0, "between 1 and 65535"),
            (|one| one.port = 443, "different ports"),
            (|one| one.local_domain = "a b".into(), "not a usable name"),
            (|one| one.internal_ip = "nas".into(), "not an IP address"),
            (|one| one.trusted_proxy_ips = "10.0.0.0/33".into(), "\"10.0.0.0/33\""),
            (|one| one.forward_auth_url = "auth.lan".into(), "not a usable address"),
            (|one| one.forward_auth_url = "http://a/'x".into(), "cannot be used here"),
        ] {
            let said = refused(edit).unwrap_or_default();
            assert!(said.contains(reason), "{said}");
        }
    }

    #[test]
    fn only_what_was_changed_changes_and_a_replaced_name_is_remembered() {
        let before = settings();
        let order = Order {
            before: before.clone(),
            changes: Map::from_iter([("domain".to_owned(), json!("orbis.family.net"))]),
            proxy_file: None,
        };
        let wanted = order.wanted(&before).unwrap();
        assert_eq!((wanted.domain.as_str(), wanted.port), ("orbis.family.net", 80));

        let root = Folder::new("former");
        let file = root.join(".env");
        std::fs::write(&file, "").unwrap();
        let mut now = settings();
        now.domain = "a.example.net".into();
        let mut go = |domain: &str, local: &str| {
            let mut next = now.clone();
            (next.domain, next.local_domain) = (domain.into(), local.into());
            if let Some(names) = former(&file, &now, &next) {
                set_all(&file, &[(FORMER, names)]).unwrap();
            }
            now = next;
            files::setting(&file, FORMER).unwrap_or_default()
        };
        assert_eq!(go("a.example.net", "orbis.lan"), "");
        assert_eq!(go("b.example.net", "orbis.lan"), "a.example.net");
        assert_eq!(go("b.example.net", "home.lan"), "a.example.net,orbis.lan");
        assert_eq!(go("a.example.net", "home.lan"), "orbis.lan,b.example.net");
    }

    #[test]
    fn a_taken_port_or_a_foreign_address_is_named_before_anything_changes() {
        let root = Folder::new("free");
        let fake = Fake::whole(&root);
        let docker = fake.docker();
        let old = Ports::on(80, 443, IpAddr::from([0, 0, 0, 0]));
        let said = |new: &Ports| check_free(&docker, &old, new).err().map(|error| error.to_string());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let refused = said(&Ports::on(port, 443, IpAddr::from([0, 0, 0, 0]))).unwrap();
        assert!(
            refused.starts_with(&format!("Port {port} is already used by ")) && !refused.contains("another program"),
            "{refused}"
        );
        drop(listener);
        // A program that another test starts at this moment holds the port until it runs.
        assert!(files::wait_for(Duration::from_secs(5), 10, || said(&Ports::on(
            port,
            443,
            IpAddr::from([127, 0, 0, 1])
        ))
        .is_none()));
        assert_eq!(said(&Ports::on(443, 80, IpAddr::from([127, 0, 0, 1]))), None);
        let refused = said(&Ports::on(80, 443, IpAddr::from([203, 0, 113, 7]))).unwrap();
        assert!(refused.contains("no address 203.0.113.7"), "{refused}");

        let publishes = json!({ "HostConfig": { "PortBindings": { "9000/tcp": [{ "HostIp": "127.0.0.2", "HostPort": port.to_string() }] } } });
        let id = fake.add("photos", &publishes);
        fake.running.lock().unwrap().push(id);
        let refused = said(&Ports::on(port, 443, IpAddr::from([0, 0, 0, 0]))).unwrap();
        assert!(refused.contains("the container photos"), "{refused}");
        assert_eq!(said(&Ports::on(port, 443, IpAddr::from([127, 0, 0, 1]))), None);
    }

    #[test]
    fn a_proxy_keeps_what_its_owner_gave_it() {
        let root = Folder::new("proxy");
        let fake = Fake::whole(&root);
        fake.images
            .lock()
            .unwrap()
            .insert("traefik:3".into(), "sha256:t".into());
        let bound = |list: &[(&str, &str)]| {
            let all = list.iter().map(|(ip, port)| json!({ "HostIp": ip, "HostPort": port }));
            json!(all.collect::<Vec<_>>())
        };
        let id = fake.add(
            PROXY,
            &json!({ "Image": "traefik:3", "Labels": { "mine": "yes" }, "HostConfig": {
                "Binds": ["/srv/orbis/traefik:/etc/traefik:ro"],
                "PortBindings": {
                    "80/tcp": bound(&[("127.0.0.1", "80"), ("192.168.0.9", "80")]),
                    "443/tcp": bound(&[("", "443")]),
                    "443/udp": bound(&[("", "443")]),
                    "8080/tcp": bound(&[("", "8090")]),
                },
            }}),
        );
        let old = fake.docker().inspect(&id).unwrap();
        let before = settings();
        let make = |edit: fn(&mut Settings)| {
            let mut wanted = settings();
            edit(&mut wanted);
            let body = proxy(&fake.docker(), &old, &before, &wanted).unwrap().body;
            assert_eq!(body["Labels"]["mine"], "yes");
            assert_eq!(body["Image"], "traefik:3");
            assert_eq!(body["HostConfig"]["PortBindings"]["8080/tcp"], bound(&[("", "8090")]));
            body["HostConfig"]["PortBindings"].clone()
        };
        let ports = make(|one| (one.port, one.ssl_port) = (81, 8443));
        assert_eq!(ports["80/tcp"], bound(&[("127.0.0.1", "81"), ("192.168.0.9", "81")]));
        assert_eq!(ports["443/tcp"], bound(&[("", "8443")]));
        assert_eq!(ports["443/udp"], ports["443/tcp"]);
        let ports = make(|one| one.listen_ip = "fd00::9".parse().unwrap());
        assert_eq!(ports["80/tcp"], bound(&[("fd00::9", "80")]));
        assert_eq!(ports["443/tcp"], bound(&[("fd00::9", "443")]));
    }

    #[test]
    fn a_change_that_cannot_work_never_begins() {
        let server = crate::whole::Server::new("network-start");
        let network = Network {
            place: &server.place,
            docker: &server.docker,
            units: &server.units,
            root: server.root.clone(),
            patience: Duration::ZERO,
        };
        let order = Order {
            before: network.now().unwrap(),
            changes: Map::from_iter([("domain".to_owned(), json!("orbis.family.net"))]),
            proxy_file: None,
        };
        let program = Path::new("/bin/true");
        let backup = "orbis-backup-1.service".to_owned();
        server.units.active.lock().unwrap().insert(backup.clone());
        let said = network.start(&order, program).unwrap_err().to_string();
        assert!(said.contains("current backup"), "{said}");
        server.units.active.lock().unwrap().remove(&backup);
        let mut stale = order.clone();
        stale.before.trusted_proxy_ips = "10.0.0.1".into();
        let said = network.start(&stale, program).unwrap_err().to_string();
        assert!(said.contains("Somebody else changed"), "{said}");
        stale = order.clone();
        stale.changes = Map::from_iter([("gateway".to_owned(), json!(1))]);
        assert!(network.start(&stale, program).is_err());
        let (id, _) = network.start(&order, program).unwrap();
        assert_eq!(status(&server.place.state, &id).unwrap()["state"], "running");
        assert!(launch::job(&server.place.state, &server.units, u64::MAX).is_none());
        let said = network.start(&order, program).unwrap_err().to_string();
        assert_eq!(said, launch::BUSY);
        assert!(server.fake.runs(CORE) && server.fake.runs(PROXY));
        let mut update = change::read(&server.place.state).unwrap().unwrap();
        update.extra.insert("kind".to_owned(), "update".into());
        files::save(&server.place.state.join(change::FILE), &update).unwrap();
        assert!(
            status(&server.place.state, &id).is_err(),
            "it only tells about the network"
        );
    }
}
