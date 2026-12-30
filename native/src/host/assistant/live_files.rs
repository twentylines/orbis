use super::*;
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;

fn denied() -> io::Error {
    refuse("This server file is protected or unavailable.")
}

fn allowed(path: &Path, protected: &[PathBuf]) -> bool {
    let Some(text) = path.to_str() else { return false };
    if !path.is_absolute()
        || text.len() > 4096
        || text.contains('\\')
        || text.chars().any(char::is_control)
        || text
            .split('/')
            .skip(1)
            .any(|part| matches!(part, "." | "..") || (!part.is_empty() && protected_name(part)))
    {
        return false;
    }
    if protected.iter().any(|dir| path.starts_with(dir)) {
        return false;
    }
    ![
        "/root",
        "/home",
        "/run",
        "/boot",
        "/efi",
        "/proc",
        "/sys",
        "/dev",
        "/tmp",
        "/var/tmp",
        "/var/lib",
        "/var/backups",
        "/var/spool",
        "/var/run",
        "/etc/orbis",
        "/etc/ssh",
        "/etc/sudoers",
        "/etc/sudoers.d",
        "/etc/ssl/private",
        "/etc/pki/tls/private",
        "/etc/credstore",
        "/etc/credstore.encrypted",
        "/etc/NetworkManager/system-connections",
        "/etc/wireguard",
        "/opt/orbis",
    ]
    .iter()
    .any(|dir| path.starts_with(dir))
}

fn protected_name(part: &str) -> bool {
    let name = part.to_ascii_lowercase();
    name.starts_with('.')
        || name.starts_with("app.env")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || name.starts_with("shadow")
        || name.starts_with("gshadow")
        || name.contains("credential")
        || name.contains("backup-key")
        || matches!(
            name.as_str(),
            "secrets" | "secret" | "agent-keys.json" | "assistant.json" | "orbis.db"
        )
        || [".key", ".pem", ".p12", ".pfx", ".sock", ".jks", ".kdbx"]
            .iter()
            .any(|ext| name.ends_with(ext))
}

fn open(path: &Path, protected: &[PathBuf], mounts: &str) -> io::Result<File> {
    if !allowed(path, protected) {
        return Err(denied());
    }
    let name = CString::new(path.as_os_str().as_bytes())?;
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = (libc::O_CLOEXEC | libc::O_PATH) as u64;
    how.resolve = libc::RESOLVE_NO_SYMLINKS;
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            libc::AT_FDCWD,
            name.as_ptr(),
            &how,
            size_of_val(&how),
        )
    };
    if fd < 0 {
        return Err(denied());
    }
    let file = unsafe { File::from_raw_fd(fd as RawFd) };
    let meta = file.metadata()?;
    if !(meta.is_dir() && meta.mode() & 5 == 5 || meta.is_file() && meta.nlink() == 1 && meta.mode() & 4 == 4) {
        return Err(denied());
    }
    let link = format!("/proc/self/fd/{fd}");
    if fs::read_link(&link)? != path {
        return Err(denied());
    }
    let info = fs::read_to_string(format!("/proc/self/fdinfo/{fd}"))?;
    let id = info
        .lines()
        .find_map(|line| line.strip_prefix("mnt_id:"))
        .ok_or_else(denied)?
        .trim();
    let mut mount = mounts
        .lines()
        .map(str::split_whitespace)
        .find(|row| row.clone().next() == Some(id))
        .ok_or_else(denied)?;
    let device = mount.nth(2);
    let root = mount.next();
    let point = mount.next();
    if point != Some("/")
        && (root != Some("/")
            || mounts
                .lines()
                .filter(|line| line.split_whitespace().nth(2) == device)
                .count()
                > 1
            || !point.is_some_and(|dir| {
                ["/mnt", "/media", "/srv", "/var", "/usr"]
                    .iter()
                    .any(|prefix| Path::new(dir).starts_with(prefix))
            }))
    {
        return Err(denied());
    }
    File::open(link)
}

pub(crate) fn serve(config: &Config, body: &Value, stream: &mut UnixStream) -> io::Result<()> {
    let path = Path::new(body["path"].text());
    let mut protected = vec![config.installed()?.canonicalize()?, config.state.canonicalize()?];
    protected.extend(accounts(Path::new(ACCOUNTS)).into_iter().map(|account| account.home));
    let data = crate::place::app_data(config.installed()?);
    protected.push(data.canonicalize().unwrap_or(data));
    let mounts = fs::read_to_string("/proc/self/mountinfo")?;
    for parent in path.ancestors().skip(1) {
        if !open(parent, &protected, &mounts)?.metadata()?.is_dir() {
            return Err(denied());
        }
    }
    let file = open(path, &protected, &mounts)?;
    let info = file.metadata()?;
    stream.set_write_timeout(Some(Duration::from_secs(20)))?;
    let mut send = |data: Vec<u8>| -> io::Result<()> {
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
            data.len()
        )?;
        stream.write_all(&data)
    };
    let row = |name: &str, info: &std::fs::Metadata| json!({"name":name,"size":info.len(),"changed":info.mtime()*1000,"folder":info.is_dir()});
    match body["op"].text() {
        "stat" => send(serde_json::to_vec(&row("", &info))?),
        "list" if info.is_dir() => {
            let mut files = Vec::new();
            for child in fs::read_dir(format!("/proc/self/fd/{}", file.as_raw_fd()))?.take(10001) {
                let child = child?;
                if let Some(name) = child.file_name().to_str()
                    && let Ok(entry) = open(&path.join(name), &protected, &mounts)
                {
                    files.push(row(name, &entry.metadata()?));
                }
                if files.len() > 10000 {
                    return Err(refuse("Choose a smaller folder."));
                }
            }
            send(serde_json::to_vec(&files)?)
        }
        "read" if info.is_file() => {
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                info.len()
            )?;
            let _ = io::copy(&mut file.take(info.len()), stream);
            Ok(())
        }
        _ => Err(denied()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn protects_installation_accounts_and_keys() {
        let private = vec![PathBuf::from("/srv/installation")];
        for path in [
            "/etc/shadow",
            "/proc/self/environ",
            "/home/user/message",
            "/srv/installation/state",
            "/srv/../root",
            "/srv/photos/app.env",
            "/srv/photos/id_rsa",
            "/etc/ssh/config",
        ] {
            assert!(!allowed(Path::new(path), &private));
        }
        assert!(allowed(Path::new("/srv/photos/image.jpg"), &private));
    }
}
