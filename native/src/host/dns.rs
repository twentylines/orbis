use super::listeners::sockets;
use crate::{command, docker::Docker, files, http::refuse, json::Json};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    net::IpAddr,
    os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt, PermissionsExt, symlink},
    path::{Path, PathBuf},
    time::Duration,
};

const STUB: &str = "/run/systemd/resolve/stub-resolv.conf";
const DIRECT: &str = "/run/systemd/resolve/resolv.conf";
const LINK: &str = "/etc/resolv.conf";
const DROP: &str = "/etc/systemd/resolved.conf.d/90-orbis-dns.conf";
const CONTENT: &[u8] = b"# Managed by Orbis\n[Resolve]\nDNSStubListener=no\n";

#[derive(Serialize, Deserialize)]
struct Copy {
    path: PathBuf,
    inode: u64,
    original: String,
    extra: String,
}

fn server(line: &str) -> Option<IpAddr> {
    let mut parts = line.split_whitespace();
    if parts.next()? != "nameserver" {
        return None;
    }
    parts.next()?.parse().ok()
}

fn stub(line: &str) -> bool {
    server(line).is_some_and(|ip| matches!(ip.to_string().as_str(), "127.0.0.53" | "127.0.0.54"))
}

impl Copy {
    fn open(&self) -> io::Result<Option<File>> {
        let file = match OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.path)
        {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            result => result?,
        };
        let meta = file.metadata()?;
        Ok((meta.is_file() && meta.ino() == self.inode && meta.nlink() == 1).then_some(file))
    }

    // The file is bind-mounted into a live container. Keep a usable nameserver on disk before changing any old line.
    fn change(&self, undo: bool) -> io::Result<()> {
        let Some(file) = self.open()? else {
            return Ok(());
        };
        let len = file.metadata()?.len() as usize;
        let start = self.original.len();
        if len < start || len > start + self.extra.len() {
            return Err(refuse("A container changed its DNS settings."));
        }
        let mut bytes = vec![0; len];
        file.read_exact_at(&mut bytes, 0)?;
        let mut offsets = Vec::new();
        let mut pos = 0;
        for line in self.original.split_inclusive('\n') {
            if stub(line) {
                offsets.push(pos);
                if undo && bytes[pos] == b'#' {
                    bytes[pos] = self.original.as_bytes()[pos];
                }
            }
            pos += line.len();
        }
        if bytes[..start] != *self.original.as_bytes() || !self.extra.as_bytes().starts_with(&bytes[start..]) {
            return Err(refuse("A container changed its DNS settings."));
        }
        if !undo {
            file.write_all_at(self.extra.as_bytes(), start as u64)?;
            file.sync_all()?;
        }
        for offset in offsets {
            file.write_all_at(
                if undo {
                    &self.original.as_bytes()[offset..offset + 1]
                } else {
                    b"#"
                },
                offset as u64,
            )?;
        }
        file.sync_all()?;
        if undo {
            file.set_len(start as u64)?;
            file.sync_all()?;
        }
        Ok(())
    }
}

fn copies(docker: &Docker, extra: &str) -> io::Result<Vec<Copy>> {
    let mut found = Vec::new();
    for container in docker.list()? {
        let info = docker.inspect(&container.id)?;
        let path = PathBuf::from(info["ResolvConfPath"].text());
        if path.as_os_str().is_empty() {
            continue;
        }
        if !path.is_absolute() || !path.ends_with(Path::new(&container.id).join("resolv.conf")) {
            return Err(refuse("Docker could not verify a container's DNS settings."));
        }
        if !path.try_exists()? {
            continue;
        }
        let original = String::from_utf8(files::read_trusted(&path, 65536)?).map_err(io::Error::other)?;
        if !original.lines().any(stub) {
            continue;
        }
        let expected = format!("sha256:{}", crate::package::hex(Sha256::digest(original.as_bytes())));
        if !files::read_trusted(&path.with_extension("conf.hash"), 128).is_ok_and(|hash| hash == expected.as_bytes())
            || info["HostConfig"]["Dns"].each().next().is_some()
        {
            return Err(refuse(
                "A container has custom DNS settings that use the server's DNS service.",
            ));
        }
        found.push(Copy {
            inode: fs::symlink_metadata(&path)?.ino(),
            path,
            original,
            extra: extra.into(),
        });
    }
    Ok(found)
}

#[derive(Serialize, Deserialize)]
struct Change {
    apps: BTreeSet<String>,
    ready: bool,
    original: Option<PathBuf>,
    link_inode: u64,
    drop_inode: u64,
    copies: Vec<Copy>,
}

fn run(program: &str, args: &[&str]) -> io::Result<()> {
    command::output(program, args, 65536, Duration::from_secs(8))?.good(program)?;
    Ok(())
}

fn restart() -> io::Result<()> {
    run("systemctl", &["restart", "systemd-resolved.service"])
}

fn relabel(file: &str) -> io::Result<()> {
    if Path::new("/sys/fs/selinux/enforce").exists() {
        run("restorecon", &[file])?;
    }
    Ok(())
}

fn same(path: &Path, inode: u64) -> bool {
    inode != 0 && fs::symlink_metadata(path).is_ok_and(|meta| meta.ino() == inode)
}

fn replace_link(target: &Path, expected: &Path, inode: u64) -> io::Result<()> {
    let name = Path::new(LINK);
    let temp = name.with_file_name(format!(".orbis-resolver-{}", files::clock().as_nanos()));
    symlink(target, &temp)?;
    if !same(name, inode) || fs::read_link(name)? != expected {
        fs::remove_file(temp)?;
        return Err(refuse("The server's DNS settings changed."));
    }
    fs::rename(temp, name)?;
    files::certain(name)?;
    relabel(LINK)
}

fn restore(path: &Path, change: &mut Change) -> io::Result<()> {
    change.ready = false;
    files::save(path, change)?;
    let drop = Path::new(DROP);
    if same(drop, change.drop_inode) {
        if files::read_trusted(drop, 4096)? != CONTENT {
            return Err(refuse("The Orbis DNS file has been edited."));
        }
        fs::remove_file(drop)?;
        files::certain(drop)?;
    }
    restart()?;
    if !sockets(true)?.iter().any(|s| s.stub) {
        return Err(refuse("The server's DNS service could not listen again."));
    }
    if let Some(original) = &change.original
        && same(Path::new(LINK), change.link_inode)
    {
        replace_link(original, Path::new(DIRECT), change.link_inode)?;
    }
    for copy in &change.copies {
        if let Err(error) = copy.change(true) {
            eprintln!("Restoring Docker DNS: {error}");
        }
    }
    fs::remove_file(path)?;
    files::certain(path)
}

fn apply(path: &Path, change: &mut Change) -> io::Result<()> {
    let drop = Path::new(DROP);
    let dir = drop.parent().unwrap();
    if !dir.try_exists()? {
        fs::create_dir(dir)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o755))?;
        files::certain(dir)?;
        relabel(dir.to_str().unwrap())?;
    }
    let temp = dir.join(format!(".orbis-{}", files::clock().as_nanos()));
    let mut file = File::create_new(&temp)?;
    file.set_permissions(fs::Permissions::from_mode(0o644))?;
    file.write_all(CONTENT)?;
    file.sync_all()?;
    change.drop_inode = file.metadata()?.ino();
    let link = Path::new(LINK);
    let next = link.with_file_name(format!(".orbis-direct-{}", files::clock().as_nanos()));
    let inode = fs::symlink_metadata(link)?.ino();
    if change.original.is_some() {
        symlink(DIRECT, &next)?;
        change.link_inode = fs::symlink_metadata(&next)?.ino();
    }
    if serde_json::to_vec(change)?.len() > (15 << 20) {
        return Err(refuse("There are too many DNS settings to back up."));
    }
    files::save(path, change)?;
    if let Some(original) = &change.original {
        if !same(link, inode) || fs::read_link(link)? != *original {
            return Err(refuse("The server's DNS settings changed."));
        }
        fs::rename(next, link)?;
        files::certain(link)?;
        relabel(LINK)?;
    }
    for copy in &change.copies {
        copy.change(false)?;
    }
    fs::hard_link(&temp, drop)?;
    fs::remove_file(temp)?;
    files::certain(drop)?;
    relabel(DROP)?;
    restart()?;
    run("getent", &["-s", "dns", "ahostsv4", "example.com"])?;
    if !sockets(true)?.is_empty() {
        return Err(refuse("Port 53 is still in use."));
    }
    change.ready = true;
    files::save(path, change)
}

fn prepare(docker: &Docker, app: &str) -> io::Result<Change> {
    let held = sockets(true)?;
    if held.is_empty() || held.iter().any(|s| !s.stub) || fs::symlink_metadata(DROP).is_ok() {
        return Err(refuse("Port 53 cannot be freed automatically."));
    }
    let original = if fs::canonicalize(LINK)? == Path::new(STUB) {
        Some(fs::read_link(LINK)?)
    } else {
        if fs::read_to_string(LINK)?.lines().any(stub) {
            return Err(refuse("The server has custom DNS settings."));
        }
        None
    };
    let mut upstream = String::from("\n");
    for ip in fs::read_to_string(DIRECT)?
        .lines()
        .filter_map(server)
        .filter(|ip| !ip.is_loopback() && !ip.is_unspecified())
        .take(3)
    {
        upstream.push_str(&format!("nameserver {ip}\n"));
    }
    if upstream.len() == 1 {
        return Err(refuse("The server has no other DNS server."));
    }
    Ok(Change {
        apps: BTreeSet::from([app.into()]),
        ready: false,
        original,
        link_inode: 0,
        drop_inode: 0,
        copies: copies(docker, &upstream)?,
    })
}

pub(crate) fn handle(state: &Path, docker: &Docker, action: &str, app: &str) -> io::Result<Value> {
    let path = state.join("state/dns-port.json");
    let done = json!({"ok":true});
    if action != "free" && !path.try_exists()? {
        return Ok(done);
    }
    let lock = File::open(path.parent().unwrap())?;
    lock.lock()?;
    if let Some(mut change) = files::known::<Change>(&path, 16 << 20)? {
        if action == "restore" && !change.apps.is_empty() {
            change.apps.clear();
            files::save(&path, &change)?;
        }
        if change.ready && change.apps.is_empty() && sockets(true)?.iter().any(|socket| !socket.stub) {
            return Ok(json!({"ok":true,"pending":true}));
        }
        if !change.ready || change.apps.is_empty() {
            restore(&path, &mut change)?;
        } else {
            match action {
                "free" | "keep" if !app.is_empty() => {
                    if change.apps.insert(app.into()) {
                        files::save(&path, &change)?;
                    }
                }
                "release" if change.apps.remove(app) => {
                    files::save(&path, &change)?;
                    if change.apps.is_empty() && sockets(true)?.iter().all(|socket| socket.stub) {
                        restore(&path, &mut change)?;
                    }
                }
                _ => {}
            }
            return Ok(json!({"ok":true,"apps":change.apps}));
        }
    }
    if action == "free" && !app.is_empty() {
        let mut change = prepare(&docker.within(Duration::from_secs(6)), app)?;
        if let Err(error) = apply(&path, &mut change) {
            if path.try_exists()? {
                restore(&path, &mut change)?;
            }
            return Err(error);
        }
    }
    Ok(done)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn interrupted_copy_and_personal_edits() {
        let path = std::env::temp_dir().join(format!("dns-{}", files::clock().as_nanos()));
        let original = "nameserver 127.0.0.53\nsearch test\n".to_owned();
        fs::write(&path, &original).unwrap();
        let copy = Copy {
            inode: fs::metadata(&path).unwrap().ino(),
            path: path.clone(),
            original: original.clone(),
            extra: "\nnameserver 10.0.0.1\n".into(),
        };
        copy.change(false).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap().lines().filter_map(server).count(), 1);
        copy.change(true).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        fs::write(&path, format!("{original}\nnameserv")).unwrap();
        copy.change(true).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        fs::write(&path, format!("{original}#mine")).unwrap();
        assert!(copy.change(true).is_err());
        assert!(fs::read_to_string(&path).unwrap().ends_with("#mine"));
        fs::remove_file(path).unwrap();
    }
}
