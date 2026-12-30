//! What a new installation looks like. Also used to replace a service that has gone missing.

use std::fs::{self, DirBuilder};
use std::io;
use std::net::IpAddr;
use std::os::unix::fs::DirBuilderExt;
use std::path::Path;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::auth::random;
use crate::containers::Definition;
use crate::docker::Docker;
use crate::files;
use crate::install::{self, FORWARD_AUTH, LISTEN};
use crate::json::Json;
use crate::package::hex;
use crate::power::{DATABASE, PROXY};
use crate::units::Ports;

pub const EARLY_CHECK: &str = "pg_isready -h 127.0.0.1 -U tipi -d tipi";
pub const DATABASE_CHECK: &str = r#"[ -z "$PGDATA" ] || grep -q '^ready' "$PGDATA/postmaster.pid" || exit 1; exec pg_isready -h 127.0.0.1 -U tipi -d tipi"#;
pub const NETWORK: &str = "runtipi_tipi_main_network";
pub const PRIVATE_NETWORK: &str = "runtipi_tipi_core_network";
const FOLDERS: [&str; 9] = [
    "media",
    "state",
    "repos",
    "apps",
    "logs",
    "traefik",
    "user-config",
    "backups",
    ".secrets",
];

pub struct Wanted {
    pub address: String,
    /// Absent for the usual one, or the next free one if something else has that.
    pub http: Option<u16>,
    pub https: Option<u16>,
}

/// Outside the installation, so erasing Orbis cannot erase the record of it.
fn reset_directory(state: &Path, root: &Path) -> std::path::PathBuf {
    let name = hex(Sha256::digest(root.as_os_str().as_encoded_bytes()));
    state.join("reset-authority").join(name).join("data")
}

pub fn create_root(root: &Path, runtipi: &str, address: &str, ports: &Ports) -> io::Result<()> {
    let folder = |path: &Path| {
        // Apps run as other users and mount the media folder itself.
        let mode = if path == root.join("media") { 0o755 } else { 0o700 };
        DirBuilder::new().recursive(true).mode(mode).create(path)
    };
    folder(root)?;
    // Where SELinux is on, containers may only use folders with this label. Everything created inside inherits it.
    if Path::new("/sys/fs/selinux/enforce").exists() {
        let _ = crate::systemd::run(
            "chcon",
            &["-t", "container_file_t", &root.to_string_lossy()],
            std::time::Duration::from_secs(10),
        );
    }
    for name in FOLDERS.iter().chain(&[
        "app-data",
        "cache",
        "data",
        "data/postgres",
        "traefik/dynamic",
        "traefik/shared",
    ]) {
        folder(&root.join(name))?;
    }
    let values = [
        ("ROOT_FOLDER_HOST", root.display().to_string()),
        ("INTERNAL_IP", address.to_owned()),
        ("TIPI_VERSION", runtipi.to_owned()),
        ("JWT_SECRET", hex(random::<64>()?)),
        ("POSTGRES_PASSWORD", hex(random::<32>()?)),
        ("NGINX_PORT", ports.http.to_string()),
        ("NGINX_PORT_SSL", ports.https.to_string()),
        (LISTEN, "0.0.0.0".to_owned()),
        ("RUNTIPI_FORWARD_AUTH_URL", FORWARD_AUTH.to_owned()),
        ("TZ", time_zone().unwrap_or_else(|| "UTC".to_owned())),
        ("LOCAL_DOMAIN", "orbis.lan".to_owned()),
        ("DOMAIN", "orbis.invalid".to_owned()),
    ];
    let text: String = values.iter().map(|(key, value)| format!("{key}='{value}'\n")).collect();
    files::replace(&root.join(".env"), text.as_bytes(), 0o600)?;
    files::replace(&root.join("VERSION"), format!("{runtipi}\n").as_bytes(), 0o600)
}

pub(crate) fn time_zone() -> Option<String> {
    fs::canonicalize("/etc/localtime")
        .ok()
        .and_then(|path| path.to_str()?.split_once("zoneinfo/").map(|(_, zone)| zone.to_owned()))
}

fn environment(root: &Path) -> Vec<String> {
    let path = root.join(".env");
    let text = fs::read_to_string(&path).unwrap_or_default();
    let keys = text
        .lines()
        .filter(|line| !line.trim_start().starts_with('#'))
        .filter_map(|line| line.split_once('=').map(|(key, _)| key.trim().to_owned()));
    keys.filter_map(|key| files::setting(&path, &key).map(|value| format!("{key}={value}")))
        .collect()
}

fn labels(service: &str, root: &Path) -> Value {
    json!({
        "com.docker.compose.project": "runtipi",
        "com.docker.compose.service": service,
        "com.docker.compose.project.working_dir": root,
        "com.docker.compose.project.config_files": root.join("docker-compose.yml"),
        "com.docker.compose.container-number": "1",
        "com.docker.compose.oneoff": "False",
    })
}

pub fn published(address: IpAddr, port: u16) -> Value {
    let address = if address.is_unspecified() {
        String::new()
    } else {
        address.to_string()
    };
    json!([{ "HostIp": address, "HostPort": port.to_string() }])
}

/// The standard definition of one service, for the installation at `root`.
pub fn definition(service: &str, image: &str, root: &Path, state: &Path, socket: &Path) -> Definition {
    let bind = |source: &str, target: &str| format!("{}:{target}", root.join(source).display());
    let mut labels = labels(service, root);
    let check = |test: Value, start: u64| {
        let second = 1_000_000_000u64;
        json!({ "Test": test, "Interval": 3 * second, "Timeout": 3 * second, "Retries": 60, "StartPeriod": start * second })
    };
    let host = |network: &str, binds: Vec<String>, ports: Value| {
        json!({
            "NetworkMode": network,
            "RestartPolicy": { "Name": "unless-stopped" },
            "Binds": binds,
            "PortBindings": ports,
            // SELinux would keep Orbis from Docker and from its own data.
            "SecurityOpt": ["label=disable"],
        })
    };
    let endpoint = json!({ "Aliases": [service] });
    let socket_bind = format!("{}:/var/run/docker.sock:ro", socket.display());
    let mut networks = Vec::new();
    let mut body = match service {
        DATABASE => json!({
            "Env": [
                "POSTGRES_USER=tipi".to_owned(),
                "POSTGRES_DB=tipi".to_owned(),
                format!("POSTGRES_PASSWORD={}", files::setting(&root.join(".env"), "POSTGRES_PASSWORD").unwrap_or_default()),
            ],
            "Healthcheck": check(json!(["CMD-SHELL", DATABASE_CHECK]), 0),
            "StopTimeout": 60,
            "HostConfig": host(PRIVATE_NETWORK, vec![bind("data/postgres", "/var/lib/postgresql/data")], json!({})),
        }),
        PROXY => {
            let ports = install::ports(root, None);
            let address = ports.listens_on();
            json!({
                "ExposedPorts": { "80/tcp": {}, "443/tcp": {} },
                "HostConfig": host(
                    NETWORK,
                    vec![bind("traefik", "/etc/traefik:ro"), bind("traefik/shared", "/shared"), socket_bind],
                    json!({ "80/tcp": published(address, ports.http), "443/tcp": published(address, ports.https) }),
                ),
            })
        }
        _ => {
            networks.push((PRIVATE_NETWORK.to_owned(), endpoint.clone()));
            let mut binds: Vec<String> = FOLDERS
                .iter()
                .map(|name| bind(name, &format!("/data/{name}")))
                .collect();
            binds.extend([
                format!("{}:/data/orbis-reset", reset_directory(state, root).display()),
                format!("{}:/app-data", crate::place::app_data(root).display()),
                bind("cache", "/cache"),
                bind(".env", "/data/.env"),
                bind("docker-compose.yml", "/data/docker-compose.yml:ro"),
                socket_bind,
            ]);
            for (source, target) in [
                ("/proc/meminfo", "/host/proc/meminfo"),
                ("/proc/stat", "/host/proc/stat"),
                ("/proc/uptime", "/host/proc/uptime"),
                ("/proc/cpuinfo", "/host/proc/cpuinfo"),
                ("/etc/localtime", "/etc/localtime"),
                ("/sys/fs/cgroup", "/host/sys/fs/cgroup"),
            ] {
                if Path::new(source).exists() {
                    binds.push(format!("{source}:{target}:ro"));
                }
            }
            let mut environment = environment(root);
            environment.push("NODE_ENV=production".to_owned());
            for (key, value) in [
                ("runtipi.managed", "true"),
                ("traefik.enable", "true"),
                ("traefik.docker.network", NETWORK),
                ("traefik.http.services.dashboard.loadbalancer.server.port", "3000"),
                ("traefik.http.routers.dashboard.rule", "PathPrefix(`/`)"),
                ("traefik.http.routers.dashboard.entrypoints", "web"),
                ("traefik.http.routers.dashboard.service", "dashboard"),
                ("traefik.http.routers.dashboard-secure.rule", "PathPrefix(`/`)"),
                ("traefik.http.routers.dashboard-secure.entrypoints", "websecure"),
                ("traefik.http.routers.dashboard-secure.service", "dashboard"),
                ("traefik.http.routers.dashboard-secure.tls", "true"),
                ("traefik.http.middlewares.runtipi.forwardauth.address", FORWARD_AUTH),
                (
                    "traefik.http.middlewares.runtipi.forwardauth.authRequestHeaders",
                    "Cookie",
                ),
                (
                    "traefik.http.middlewares.runtipi.forwardauth.maxResponseBodySize",
                    "8192",
                ),
            ] {
                labels[key] = json!(value);
            }
            json!({
                "Env": environment,
                "Healthcheck": check(json!(["CMD", "curl", "-fsS", "http://127.0.0.1:3000/api/health"]), 15),
                "HostConfig": host(NETWORK, binds, json!({})),
            })
        }
    };
    let main = body["HostConfig"]["NetworkMode"].text().to_owned();
    body["NetworkingConfig"] = json!({ "EndpointsConfig": { main: endpoint } });
    body["Image"] = json!(image);
    body["Labels"] = labels;
    Definition { body, networks }
}

pub fn prepare_core(root: &Path, state: &Path) -> io::Result<()> {
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(reset_directory(state, root))?;
    let compose = root.join("docker-compose.yml");
    if !compose.exists() {
        files::replace(&compose, b"services: {}\n", 0o600)?;
    }
    Ok(())
}

pub fn networks(docker: &Docker) -> io::Result<()> {
    for (name, internal) in [(NETWORK, false), (PRIVATE_NETWORK, true)] {
        if docker
            .network(name)
            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        {
            docker.create_network(&json!({
                "Name": name,
                "Driver": "bridge",
                "Internal": internal,
                "Labels": {
                    "orbis.managed": "true",
                    "com.docker.compose.project": "runtipi",
                    "com.docker.compose.network": name.trim_start_matches("runtipi_"),
                },
            }))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn waits_for_postgres_before_connecting() {
        let root = crate::fake::Folder::new("database");
        let check = DATABASE_CHECK.replace(EARLY_CHECK, "true");
        for (status, ready) in [("starting", false), ("ready   ", true), ("stopping", false)] {
            fs::write(root.join("postmaster.pid"), format!("1\n/data\n{status}\n")).unwrap();
            let result = std::process::Command::new("sh")
                .env("PGDATA", root.as_os_str())
                .args(["-c", &check])
                .status()
                .unwrap();
            assert_eq!(result.success(), ready);
        }
    }

    #[test]
    fn only_the_media_folder_is_open_to_other_users() {
        let base = std::env::temp_dir().join(format!("orbis-fresh-{}", std::process::id()));
        let place = base.join("media");
        let ports = Ports::on(80, 443, std::net::Ipv4Addr::UNSPECIFIED.into());
        create_root(&place, "v1", "192.0.2.1", &ports).unwrap();
        let mode = |name: &str| fs::metadata(place.join(name)).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode("media"), mode("data"), mode("")), (0o755, 0o700, 0o700));
        fs::remove_dir_all(&base).unwrap();
    }
}
