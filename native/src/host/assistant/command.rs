use super::*;

fn arguments(config: &Config, body: &Value, unit: &str) -> io::Result<Vec<String>> {
    let command = body["command"].text();
    let seconds = body["timeout"].as_u64().unwrap_or(30);
    let protected = [
        "orbis",
        "runtipi",
        "sentinel",
        "docker.sock",
        "userdel",
        "deluser",
        "{{secret:",
    ];
    if command.trim().is_empty()
        || command.len() > 32768
        || !(1..=120).contains(&seconds)
        || protected.iter().any(|name| command.to_lowercase().contains(name))
    {
        return Err(refuse("This command is not available to the assistant."));
    }
    let mut args = [
        "--quiet",
        "--pipe",
        "--wait",
        "--collect",
        "-p",
        "KillMode=control-group",
        "-p",
        "TimeoutStopSec=2",
        "-p",
        "BindsTo=orbis-host.service",
        "-p",
        "NoNewPrivileges=yes",
        "-p",
        "PrivateTmp=yes",
        "-p",
        "ProtectKernelTunables=yes",
        "-p",
        "ProtectControlGroups=yes",
        "-p",
        "ProtectKernelModules=yes",
        "-p",
        "ProtectProc=invisible",
        "-p",
        "PrivateMounts=yes",
        "-p",
        "RestrictNamespaces=mnt",
        "-p",
        "CapabilityBoundingSet=~CAP_SYS_PTRACE CAP_SYS_MODULE CAP_SYS_RAWIO CAP_SYS_BOOT CAP_SYS_TIME",
    ]
    .map(str::to_owned)
    .to_vec();
    config.installed()?;
    args.extend([
        format!("--unit={unit}"),
        "-p".into(),
        format!("RuntimeMaxSec={seconds}"),
        "--".into(),
        std::env::current_exe()?
            .to_str()
            .ok_or(io::ErrorKind::InvalidInput)?
            .to_owned(),
        "command-work".into(),
    ]);
    Ok(args)
}

pub(crate) fn run(config: &Config, body: &Value, stream: &UnixStream) -> io::Result<Value> {
    let unit = format!(
        "orbis-command-{:x}.service",
        u128::from_ne_bytes(crate::auth::random()?)
    );
    let args = arguments(config, body, &unit)?;
    let mut command = Command::new("systemd-run");
    command.args(args);
    // A command may open /dev/stdout by its name, which works with a pipe only.
    let mut child = if crate::systemd::enforced() {
        crate::command::by_systemd(&mut command, true)?
    } else {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?
    };
    let script = body["command"].text().as_bytes();
    let mut input = (script.len() as u32).to_be_bytes().to_vec();
    input.extend_from_slice(script);
    input.extend_from_slice(body["stdin"].text().as_bytes());
    let mut pipe = child.stdin.take().unwrap();
    std::thread::spawn(move || {
        let _ = pipe.write_all(&input);
    });
    let (mut out, mut err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let mut descriptors = [out.as_raw_fd(), err.as_raw_fd(), stream.as_raw_fd()];
    let mut output = Vec::new();
    let mut cut = false;
    let started = Instant::now();
    let result = (|| loop {
        let events = ready(descriptors, Duration::from_millis(200));
        if events[2] || started.elapsed() > Duration::from_secs(125) {
            return Err(refuse("The command was stopped."));
        }
        for (index, file) in [&mut out as &mut dyn Read, &mut err].into_iter().enumerate() {
            if !events[index] {
                continue;
            }
            let mut chunk = [0; 8192];
            let n = file.read(&mut chunk)?;
            if n == 0 {
                descriptors[index] = -1;
            }
            let take = n.min(60000 - output.len());
            cut |= take < n;
            output.extend_from_slice(&chunk[..take]);
        }
        if descriptors[..2] == [-1, -1]
            && let Some(status) = child.try_wait()?
        {
            return Ok(json!({"exit":status.code().unwrap_or(-1),"output":String::from_utf8_lossy(&output),"cut":cut}));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
        let _ = crate::systemd::run(
            "systemctl",
            &["kill", "--signal=SIGKILL", &unit],
            Duration::from_secs(5),
        );
    }
    result
}

#[test]
fn protected_commands_and_private_input() {
    let config = Config::from(Path::new("/nonexistent"));
    let config = Config {
        root: Some("/example".into()),
        ..config
    };
    let args = arguments(
        &config,
        &json!({"command":"echo private-command","stdin":"private-marker"}),
        "unit",
    )
    .unwrap();
    assert!(!args.join(" ").contains("private-"));
    assert!(args.iter().any(|a| a == "RestrictNamespaces=mnt"));
    assert_eq!(args.last().unwrap(), "command-work");
    let paths = hidden(&config).unwrap();
    for path in [
        "/etc/shadow",
        "/etc/gshadow",
        "/etc/shadow-",
        "/etc/gshadow-",
        "/etc/ssh",
        "/run/docker.sock",
        "/run/containerd",
        "/run/orbis",
        "/run/orbis-guard",
        "/etc/orbis",
        "/run/systemd/private",
        "/run/dbus/system_bus_socket",
        "/example",
        "/var/lib/orbis",
    ] {
        assert!(paths.contains(&Path::new(path)), "{path}");
    }
    for command in [
        "rm -rf /etc/orbis",
        "userdel me",
        "cat /run/docker.sock",
        "echo {{secret:password}}",
    ] {
        assert!(arguments(&config, &json!({"command":command}), "unit").is_err());
    }
}

fn hidden(config: &Config) -> io::Result<Vec<&Path>> {
    let mut paths = [
        "/run/docker.sock",
        "/run/containerd",
        "/run/orbis",
        "/run/orbis-guard",
        "/etc/orbis",
        "/run/systemd/private",
        "/run/dbus/system_bus_socket",
        "/etc/shadow",
        "/etc/gshadow",
        "/etc/shadow-",
        "/etc/gshadow-",
        "/etc/ssh",
    ]
    .map(Path::new)
    .to_vec();
    paths.extend([config.installed()?, &config.state]);
    Ok(paths)
}

fn system(result: libc::c_long) -> io::Result<()> {
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn mount(source: &Path, target: &Path, flags: libc::c_ulong) -> io::Result<()> {
    use std::ffi::CString;
    let from = CString::new(source.as_os_str().as_encoded_bytes())?;
    let to = CString::new(target.as_os_str().as_encoded_bytes())?;
    system(unsafe { libc::mount(from.as_ptr(), to.as_ptr(), std::ptr::null(), flags, std::ptr::null()) }.into())
        .map_err(|e| refuse(format!("Cannot protect {}: {e}", target.display())))
}

fn read_only(source: &Path, target: &Path) -> io::Result<()> {
    mount(source, target, libc::MS_BIND)?;
    mount(
        target,
        target,
        libc::MS_BIND | libc::MS_REMOUNT | libc::MS_RDONLY | libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOEXEC,
    )
}

fn protect(config: &Config) -> io::Result<()> {
    system(unsafe { libc::unshare(libc::CLONE_NEWNS) }.into())?;
    mount(Path::new("none"), Path::new("/"), libc::MS_PRIVATE | libc::MS_REC)?;
    let mut covered = Vec::new();
    for path in hidden(config)? {
        let info = match fs::symlink_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            other => other?,
        };
        if !path.is_absolute() || info.is_symlink() {
            return Err(refuse(format!("Cannot protect {}.", path.display())));
        }
        // Even root cannot read a socket as a file. A mode-000 regular file would still open.
        let cover = if info.is_dir() {
            "/run/systemd/inaccessible/dir"
        } else {
            "/run/systemd/inaccessible/sock"
        };
        read_only(Path::new(cover), path)?;
        covered.push((path, fs::metadata(cover)?));
    }
    for file in ["/etc/passwd", "/etc/group"] {
        let path = Path::new(file);
        read_only(path, path)?;
        if fs::OpenOptions::new()
            .write(true)
            .open(path)
            .err()
            .and_then(|e| e.raw_os_error())
            != Some(libc::EROFS)
        {
            return Err(refuse(format!("Cannot make {file} read-only.")));
        }
    }
    for (path, cover) in covered {
        let visible = fs::metadata(path)?;
        let empty = if visible.is_dir() {
            fs::read_dir(path)?.next().is_none()
        } else {
            File::open(path).is_err()
        };
        if !empty || (visible.dev(), visible.ino()) != (cover.dev(), cover.ino()) {
            return Err(refuse(format!("Cannot hide {}.", path.display())));
        }
    }
    Ok(())
}

fn drop_privileges() -> io::Result<()> {
    const SYS_MODULE: u32 = 16;
    const SYS_RAWIO: u32 = 17;
    const SYS_PTRACE: u32 = 19;
    const SYS_ADMIN: u32 = 21;
    const SYS_BOOT: u32 = 22;
    const SYS_TIME: u32 = 25;
    // Linux capability ABI v3 has two words each for effective, permitted and inheritable capabilities.
    let mut header = [0x20080522_u32, 0];
    let mut sets = [[0u32; 3]; 2];
    system(unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) }.into())?;
    system(unsafe { libc::prctl(libc::PR_CAP_AMBIENT, libc::PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) }.into())?;
    system(unsafe { libc::syscall(libc::SYS_capget, header.as_mut_ptr(), sets.as_mut_ptr()) })?;
    for cap in [SYS_MODULE, SYS_RAWIO, SYS_PTRACE, SYS_ADMIN, SYS_BOOT, SYS_TIME] {
        system(unsafe { libc::prctl(libc::PR_CAPBSET_DROP, cap, 0, 0, 0) }.into())?;
        for set in &mut sets[0] {
            *set &= !(1 << cap);
        }
    }
    system(unsafe { libc::syscall(libc::SYS_capset, header.as_ptr(), sets.as_ptr()) })
}

pub fn work() -> io::Result<()> {
    let mut input = ManuallyDrop::new(unsafe { File::from_raw_fd(0) });
    let mut size = [0; 4];
    input.read_exact(&mut size)?;
    let size = u32::from_be_bytes(size) as usize;
    if !(1..=32768).contains(&size) {
        return Err(refuse("Invalid command length."));
    }
    let mut script = vec![0; size];
    input.read_exact(&mut script)?;
    protect(&Config::load())?;
    drop_privileges()?;
    Err(Command::new("/bin/sh")
        .arg("-c")
        .arg(std::str::from_utf8(&script).map_err(|_| io::ErrorKind::InvalidData)?)
        .exec())
}
