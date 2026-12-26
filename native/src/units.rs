//! What systemd runs for Orbis.

use std::net::{IpAddr, SocketAddr};

pub const RESCUE: &str = "orbis-rescue.service";
/// Started at boot, and the last one with Docker too. Sentinel goes first so there is always a way in.
pub const ENABLED: [&str; 6] = [
    "orbis-guard.socket",
    "orbis-sentinel.socket",
    "orbis-sentinel.service",
    "orbis-host.socket",
    "orbis-host.service",
    RESCUE,
];

pub const USERS: &str = "u orbis-sentinel - \"Orbis Sentinel\" - -\n";
/// Docker starts Orbis at boot before systemd would create these.
pub const DIRECTORIES: &str = "d /run/orbis 0700 root root -\nd /run/orbis-guard 0750 root orbis-sentinel -\n";

const GUARD_SOCKET: &str = "\
[Unit]
Description=Orbis power and recovery

[Socket]
ListenStream=/run/orbis-guard/guard.sock
SocketUser=root
SocketGroup=orbis-sentinel
SocketMode=0660
DirectoryMode=0750

[Install]
WantedBy=sockets.target
";

const GUARD: &str = "\
[Unit]
Description=Orbis power and recovery
Requires=orbis-guard.socket
After=orbis-guard.socket
StartLimitIntervalSec=0

[Service]
ExecStart={program} guard
UMask=0077
OOMScoreAdjust=-900
MemoryMax=128M
KillMode=process
NoNewPrivileges=yes
ProtectClock=yes
ProtectHostname=yes
ProtectKernelModules=yes
ProtectKernelTunables=yes
PrivateTmp=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_FOWNER CAP_KILL CAP_SYS_ADMIN CAP_SYS_BOOT CAP_SYS_PTRACE
";

const SENTINEL_SOCKET: &str = "\
[Unit]
Description=Orbis Sentinel

[Socket]
ListenStream=/run/orbis/sentinel.sock
SocketMode=0600
DirectoryMode=0700

[Install]
WantedBy=sockets.target
";

const HOST_SOCKET: &str = "\
[Unit]
Description=Orbis Host

[Socket]
ListenStream=/run/orbis/host.sock
SocketMode=0600
DirectoryMode=0700

[Install]
WantedBy=sockets.target
";

/// Installs system updates and reads hardware, so it runs as root. Only the dashboard's private directory leads to it.
const HOST: &str = "\
[Unit]
Description=Orbis Host
Requires=orbis-host.socket
After=orbis-host.socket orbis-app-data.service
StartLimitIntervalSec=0

[Service]
Type=notify
ExecStart={program} host
UMask=0077
Restart=always
RestartSec=1
TimeoutStopSec=10
MemoryMax=256M

[Install]
WantedBy=multi-user.target
";

const CONFINED: &str = "\
User=orbis-sentinel
Group=orbis-sentinel
UMask=0077
Restart=always
RestartSec=1
TimeoutStopSec=5
OOMScoreAdjust=-900
MemoryMax=64M
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectClock=yes
ProtectControlGroups=yes
ProtectHostname=yes
ProtectKernelModules=yes
ProtectKernelTunables=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
";

const SENTINEL: &str = "\
[Unit]
Description=Orbis Sentinel
Requires=orbis-sentinel.socket
Wants=orbis-guard.socket
After=orbis-sentinel.socket orbis-guard.socket
StartLimitIntervalSec=0

[Service]
Type=notify
ExecStart={program} sentinel
Environment=ORBIS_HTTP_ADDRESS={address}
{confined}
[Install]
WantedBy=multi-user.target
";

const DOOR_SOCKET: &str = "\
[Unit]
Description=Orbis Sentinel at the usual address

[Socket]
{listen}FreeBind=yes
";

const DOOR: &str = "\
[Unit]
Description=Orbis Sentinel at the usual address
Requires=orbis-door.socket
After=orbis-door.socket
StartLimitIntervalSec=0

[Service]
Type=notify
ExecStart={program} door
Environment=ORBIS_HTTPS_PORT={https}
LoadCredential=certificates:/run/orbis-guard/certificates.json
{confined}";

const RESCUE_UNIT: &str = "\
[Unit]
Description=Orbis recovery after the server or Docker started
Wants=docker.service
After=docker.service local-fs.target

[Service]
Type=oneshot
ExecStart={rescue} rescue
TimeoutStartSec=3600

[Install]
WantedBy=multi-user.target docker.service
";

/// Only on a server with its app data on another disk. `Before` makes Docker wait for it, but not depend on it.
pub const DISK: &str = "orbis-app-data.service";
pub const DISK_UNIT: &str = "\
[Unit]
Description=Orbis app data on another disk
After=local-fs.target {mounts}
Before=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh {script} start
ExecStop=/bin/sh {script} stop
TimeoutStartSec=120
TimeoutStopSec=30

[Install]
WantedBy=docker.service
";

pub struct Ports {
    pub http: u16,
    pub https: u16,
    /// The addresses the proxy uses, such as `80` or `127.0.0.1:80`.
    pub listen: Vec<String>,
}

impl Ports {
    /// Where the proxy can be asked from this server.
    pub fn address(&self) -> SocketAddr {
        let address = self.listen.first().and_then(|one| one.parse().ok());
        address.unwrap_or(SocketAddr::from(([127, 0, 0, 1], self.http)))
    }

    /// The same for HTTPS.
    pub fn secure_address(&self) -> SocketAddr {
        SocketAddr::new(self.address().ip(), self.https)
    }

    /// The address the proxy listens on, or `0.0.0.0` for all of them. Of several, one that other devices reach.
    pub fn listens_on(&self) -> IpAddr {
        let addresses = self
            .listen
            .iter()
            .map(|one| one.parse().map(|one: SocketAddr| one.ip()));
        let addresses: Vec<IpAddr> = addresses.collect::<Result<_, _>>().unwrap_or_default();
        let others = addresses.iter().find(|address| !address.is_loopback());
        *others.or(addresses.first()).unwrap_or(&IpAddr::from([0, 0, 0, 0]))
    }

    /// The same ports on one address, or on all of them.
    pub fn on(http: u16, https: u16, address: IpAddr) -> Self {
        let one = |port: u16| match address {
            address if address.is_unspecified() => port.to_string(),
            address => SocketAddr::new(address, port).to_string(),
        };
        Self {
            http,
            https,
            listen: vec![one(http), one(https)],
        }
    }
}

pub fn files(program: &str, rescue: &str, ports: &Ports) -> Vec<(&'static str, String)> {
    let listen: String = ports.listen.iter().map(|one| format!("ListenStream={one}\n")).collect();
    let fill = |text: &str| {
        text.replace("{program}", program)
            .replace("{rescue}", rescue)
            .replace("{confined}", CONFINED)
            .replace("{address}", &ports.address().to_string())
            .replace("{https}", &ports.https.to_string())
            .replace("{listen}", &listen)
    };
    vec![
        ("orbis-guard.socket", fill(GUARD_SOCKET)),
        ("orbis-guard.service", fill(GUARD)),
        ("orbis-sentinel.socket", fill(SENTINEL_SOCKET)),
        ("orbis-sentinel.service", fill(SENTINEL)),
        ("orbis-host.socket", fill(HOST_SOCKET)),
        ("orbis-host.service", fill(HOST)),
        ("orbis-door.socket", fill(DOOR_SOCKET)),
        ("orbis-door.service", fill(DOOR)),
        (RESCUE, fill(RESCUE_UNIT)),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_checks_the_app_disk_after_the_boot_mount() {
        let names = |key: &str| {
            HOST.lines()
                .filter_map(|line| line.strip_prefix(key))
                .any(|list| list.split_whitespace().any(|name| name == DISK))
        };
        assert!(names("After="));
        assert!(!names("Requires=") && !names("Wants="));
    }

    #[test]
    fn systemd_accepts_every_unit() {
        let directory = crate::fake::Folder::new("units");
        let ports = Ports {
            http: 80,
            https: 443,
            listen: vec!["80".into(), "127.0.0.1:443".into()],
        };
        let files = files("/usr/bin/true", "/usr/bin/true", &ports);
        let mut paths = Vec::new();
        for (name, text) in &files {
            assert!(!text.contains('{'), "{text}");
            std::fs::write(directory.join(name), text).unwrap();
            paths.push(directory.join(name));
        }
        let (units, path) = (crate::fake::FakeUnits::default(), directory.join(DISK));
        crate::disk::enable(&units, &directory, &path, std::path::Path::new("/mnt/my disk")).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(
            text.contains("After=local-fs.target mnt-my\\x20disk.mount mnt.mount\n"),
            "{text}"
        );
        paths.push(path);
        let output = std::process::Command::new("systemd-analyze")
            .args(["verify", "--man=no", "--recursive-errors=no"])
            .args(&paths)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&output.stderr);
        let ours: Vec<_> = text.lines().filter(|line| line.contains("orbis-units")).collect();
        assert!(ours.is_empty(), "{ours:#?}");
    }
}
