use crate::{command, docker::Docker, files, json::Json};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs, io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    path::Path,
    time::Duration,
};

#[derive(Serialize, Default, Debug)]
struct Listener {
    port: u16,
    protocol: &'static str,
    address: String,
    program: String,
    #[serde(skip)]
    inode: String,
    #[serde(skip)]
    container: String,
    pub stub: bool,
}

fn address(hex: &str) -> Option<IpAddr> {
    let word = |chunk: &[u8]| {
        Some(
            u32::from_str_radix(std::str::from_utf8(chunk).ok()?, 16)
                .ok()?
                .to_ne_bytes(),
        )
    };
    match hex.len() {
        8 => Some(Ipv4Addr::from(word(hex.as_bytes())?).into()),
        32 => {
            let mut bytes = [0; 16];
            for (from, to) in hex
                .as_bytes()
                .as_chunks::<8>()
                .0
                .iter()
                .zip(bytes.as_chunks_mut::<4>().0)
            {
                to.copy_from_slice(&word(from)?);
            }
            Some(Ipv6Addr::from(bytes).to_canonical())
        }
        _ => None,
    }
}

fn row(line: &str, protocol: &'static str) -> Option<Listener> {
    let mut fields = line.split_whitespace();
    let (ip, port) = fields.nth(1)?.split_once(':')?;
    let state = fields.nth(1)?;
    if state != if protocol == "tcp" { "0A" } else { "07" } {
        return None;
    }
    Some(Listener {
        address: address(ip)?.to_string(),
        port: u16::from_str_radix(port, 16).ok()?,
        protocol,
        inode: format!("socket:[{}]", fields.nth(5)?),
        ..Listener::default()
    })
}

fn identify(listener: &mut Listener, process: &Path) {
    let exe = fs::read_link(process.join("exe")).unwrap_or_default();
    let name = exe.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let group = fs::read_to_string(process.join("cgroup")).unwrap_or_default();
    listener.stub = listener.port == 53
        && matches!(listener.address.as_str(), "127.0.0.53" | "127.0.0.54")
        && name == "systemd-resolved"
        && group.lines().any(|line| line.ends_with("/systemd-resolved.service"));
    listener.program = name.to_string();
    listener.container = group
        .split(|c: char| !c.is_ascii_hexdigit())
        .find(|s| s.len() == 64)
        .unwrap_or("")
        .into();
}

fn sockets() -> io::Result<Vec<Listener>> {
    let mut sockets = Vec::new();
    for protocol in ["tcp", "udp"] {
        for suffix in ["", "6"] {
            let table = match fs::read_to_string(format!("/proc/net/{protocol}{suffix}")) {
                Err(e) if suffix == "6" && e.kind() == io::ErrorKind::NotFound => continue,
                result => result?,
            };
            sockets.extend(table.lines().filter_map(|s| row(s, protocol)));
        }
    }
    let mut pending: HashMap<_, _> = sockets.iter_mut().map(|s| (s.inode.clone(), s)).collect();
    for process in fs::read_dir("/proc")?.flatten() {
        if pending.is_empty() {
            break;
        }
        if process.file_name().to_string_lossy().parse::<u32>().is_err() {
            continue;
        }
        for fd in files::items(process.path().join("fd")) {
            if let Ok(link) = fs::read_link(fd.path())
                && let Some(socket) = pending.remove(link.to_string_lossy().as_ref())
            {
                identify(socket, &process.path());
            }
        }
    }
    Ok(sockets)
}

/// The ports that containers open on the network of the server itself, for other devices too.
pub(super) fn of_containers() -> io::Result<Vec<(String, u16)>> {
    let open = |socket: &Listener| {
        socket.protocol == "tcp"
            && !socket.container.is_empty()
            && socket
                .address
                .parse::<IpAddr>()
                .is_ok_and(|address| address.is_unspecified())
    };
    let found = sockets()?.into_iter().filter(open);
    Ok(found.map(|socket| (socket.container, socket.port)).collect())
}

fn owner(container: &Value) -> Value {
    let labels = &container["Labels"];
    json!({"app":labels["runtipi.appurn"],"project":labels["com.docker.compose.project"],
        "folder":labels["com.docker.compose.project.working_dir"],"managed":labels["runtipi.managed"]=="true",
        "program":container["Names"][0].text().trim_start_matches('/')})
}

fn addresses(links: &Value) -> Vec<IpAddr> {
    let mut found = Vec::new();
    for link in links.each() {
        let name = link["ifname"].text();
        if !matches!(link["operstate"].text(), "UP" | "UNKNOWN")
            || ["lo", "docker", "veth", "virbr", "br-", "podman", "cni", "vnet", "lxc"]
                .iter()
                .any(|prefix| name.starts_with(prefix))
        {
            continue;
        }
        for entry in link["addr_info"].each() {
            if entry["scope"] != "global"
                || ["tentative", "deprecated", "dadfailed", "temporary"]
                    .iter()
                    .any(|k| entry[*k] == true)
            {
                continue;
            }
            if let Ok(ip) = entry["local"].text().parse::<IpAddr>()
                && !ip.is_loopback()
                && !ip.is_unspecified()
                && !ip.is_multicast()
                && !(ip.is_ipv6() && entry["dynamic"] == true)
            {
                found.push(ip);
            }
        }
    }
    found.sort_unstable();
    found.dedup();
    found
}

pub(super) fn read(docker: &Docker) -> io::Result<Value> {
    let sockets = sockets()?;
    let links = command::output(
        "ip",
        &["-j", "address", "show", "up"],
        512 << 10,
        Duration::from_millis(500),
    )
    .and_then(|output| output.good("ip"))
    .ok()
    .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    let containers = docker.within(Duration::from_millis(250)).running()?;
    let mut result = Vec::new();
    for container in containers.each() {
        for port in container["Ports"].each().filter(|p| p["PublicPort"].is_u64()) {
            result.push(json!({"address":port["IP"],"port":port["PublicPort"],"protocol":port["Type"],"owner":owner(container)}));
        }
    }
    for socket in sockets {
        if matches!(socket.program.as_str(), "docker-proxy" | "dockerd")
            && result.iter().any(|item| {
                item["port"] == socket.port && item["address"] == socket.address && item["protocol"] == socket.protocol
            })
        {
            continue;
        }
        let mut value = json!(socket);
        if !socket.container.is_empty()
            && let Some(container) = containers.each().find(|c| c["Id"] == socket.container)
        {
            value["owner"] = owner(container);
        }
        result.push(value);
    }
    Ok(json!({"listeners":result, "addresses":links.as_ref().map(addresses)}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lan_and_tailnet_only() {
        let links:Vec<_> = [("lo","127.0.0.1"),("ens3","10.0.0.5"),("br-123","172.17.0.1"),("virbr0","192.168.122.1"),("tailscale0","100.64.1.2"),("eth1","fd00::2")].iter()
            .map(|(name,ip)| json!({"ifname":name,"operstate":"UNKNOWN","addr_info":[{"scope":"global","local":ip},{"scope":"global","local":"2001:db8::1","temporary":true}]})).collect();
        assert_eq!(
            json!(addresses(&json!(links))),
            json!(["10.0.0.5", "100.64.1.2", "fd00::2"])
        );
    }
    #[test]
    fn addresses_and_states() {
        let line = " 2: 3500007F:0035 00000000:0000 07 tx tr retr uid timeout 42";
        let dns = row(line, "udp").unwrap();
        assert_eq!(
            (dns.address.as_str(), dns.port, dns.inode.as_str()),
            ("127.0.0.53", 53, "socket:[42]")
        );
        assert!(row(line, "tcp").is_none());
        assert_eq!(address("00000000000000000000000001000000").unwrap().to_string(), "::1");
        assert_eq!(
            address("0000000000000000FFFF00000100007F").unwrap().to_string(),
            "127.0.0.1"
        );
    }
}
