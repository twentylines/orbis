use super::*;

mod repair;
pub(crate) use repair::cleanup;

const HALF: usize = 20_000;

#[derive(Clone, Copy, PartialEq)]
enum Access {
    Read,
    Repair,
    Root,
}

fn access(body: &Value) -> io::Result<Access> {
    let command = body["command"].text();
    if command.trim().is_empty()
        || command.len() > 32768
        || command.contains(['\0', '\r'])
        || command.contains("{{secret:")
    {
        return Err(refuse("Give the exact command. Use standard input for private values."));
    }
    if !body["timeout"].is_null() && !(1..=120).contains(&body["timeout"].as_u64().unwrap_or_default()) {
        return Err(refuse("Choose a time limit between 1 and 120 seconds."));
    }
    match body["access"].text() {
        "read" => Ok(Access::Read),
        "repair" => Ok(Access::Repair),
        "root" => Ok(Access::Root),
        _ => Err(refuse("Choose read, repair or root access.")),
    }
}

fn reserve(config: &Config) -> io::Result<()> {
    for path in [Path::new("/"), &config.state, config.installed()?] {
        if crate::package::free_space(path)? < 1 << 30 {
            return Err(refuse(
                "Root commands need at least 1 GiB free on the system and Orbis disks. Free some space first.",
            ));
        }
    }
    Ok(())
}

fn arguments(
    config: &Config,
    body: &Value,
    unit: &str,
    edit: Option<&repair::Edit>,
) -> io::Result<(Vec<String>, bool)> {
    let mode = access(body)?;
    let command = body["command"].text();
    let seconds = body["timeout"].as_u64().unwrap_or(30);
    let service = repair::service(command, mode)?;
    let ports = command
        .strip_prefix("ss ")
        .is_some_and(|flags| flags.starts_with('-') && flags.bytes().all(|c| b"-ltnuap46sH ".contains(&c)));
    let mut args = ["--quiet", "--pipe", "--wait", "--collect"].map(str::to_owned).to_vec();
    args.push(format!("--unit={unit}"));
    let mut property = |setting: &str| args.extend(["-p".into(), setting.to_owned()]);
    for setting in [
        "KillMode=control-group",
        "TimeoutStopSec=1",
        "BindsTo=orbis-host.service",
        "After=orbis-host.service",
        "StartLimitBurst=1",
        "StartLimitIntervalSec=180",
        "NoNewPrivileges=yes",
        "PrivateDevices=yes",
        "PrivateIPC=yes",
        "ProtectClock=yes",
        "ProtectKernelTunables=yes",
        "ProtectControlGroups=yes",
        "ProtectKernelModules=yes",
        "ProtectKernelLogs=yes",
        "ProtectHostname=yes",
        "ProtectHome=yes",
        "PrivateMounts=yes",
        "RestrictNamespaces=mnt pid",
        "RestrictRealtime=yes",
        "RestrictSUIDSGID=yes",
        "LockPersonality=yes",
        "SystemCallArchitectures=native",
        "MemoryMax=256M",
        "MemorySwapMax=0",
        "TasksMax=64",
        "CPUQuota=100%",
        "LimitCORE=0",
        "LimitNOFILE=512",
        "OOMPolicy=kill",
        "UMask=0077",
        "SystemCallFilter=~@debug @raw-io @reboot @swap @module @clock @keyring io_uring_setup open_by_handle_at pidfd_getfd",
        "SystemCallErrorNumber=EPERM",
        "InaccessiblePaths=-/etc/ssh -/etc/sudoers -/etc/sudoers.d -/etc/orbis -/etc/ssl/private -/etc/pki/tls/private -/etc/credstore -/etc/credstore.encrypted -/etc/NetworkManager/system-connections -/etc/wireguard -/var/lib -/var/backups -/var/spool -/boot -/efi",
        "TemporaryFileSystem=/run:ro /tmp:ro /var/tmp:ro /dev/shm:ro",
        "BindReadOnlyPaths=-/run/log/journal /run/systemd/inaccessible",
    ] {
        property(setting);
    }
    property(&format!("RuntimeMaxSec={}", seconds + 2));
    if !ports {
        property("PrivateNetwork=yes");
    }
    if service {
        property("BindReadOnlyPaths=/run/systemd/private /run/systemd/system");
        property("RestrictAddressFamilies=AF_UNIX");
    } else if ports {
        property("RestrictAddressFamilies=AF_NETLINK");
    } else {
        property("SystemCallFilter=~socket socketpair connect");
    }
    for path in [config.installed()?.canonicalize()?, config.state.canonicalize()?]
        .into_iter()
        .chain(accounts(Path::new(ACCOUNTS)).into_iter().map(|account| account.home))
    {
        if !super::super::ai_programs::plain_path(&path) || path == Path::new("/") {
            return Err(refuse("Cannot isolate the Orbis or account folder on this server."));
        }
        property(&format!("InaccessiblePaths={}", path.display()));
    }
    let direct = service || ports;
    if mode == Access::Root && !direct {
        property("LimitFSIZE=256M");
        property(
            "ReadOnlyPaths=/opt/orbis /etc/systemd /usr/lib/systemd /usr/bin/systemctl /usr/bin/systemd-run /usr/local/bin -/usr/local/lib/systemd -/etc/tmpfiles.d -/etc/sysusers.d -/etc/cron.d -/etc/crontab -/etc/ld.so.preload /etc/passwd /etc/group",
        );
        property("CapabilityBoundingSet=CAP_SYS_ADMIN CAP_SETPCAP CAP_CHOWN CAP_FOWNER");
    } else {
        property("ProtectSystem=strict");
        property(&format!("LimitFSIZE={}", repair::LIMIT + 1));
        property("CapabilityBoundingSet=CAP_SYS_ADMIN CAP_SETPCAP");
    }
    if let Some(edit) = edit {
        property(&format!("BindPaths={}:{}", edit.copy.display(), edit.target.display()));
        property(&format!("ReadWritePaths={}", edit.target.display()));
    }
    args.push("--".into());
    args.push(
        std::env::current_exe()?
            .to_str()
            .ok_or(io::ErrorKind::InvalidInput)?
            .to_owned(),
    );
    args.push("command-work".into());
    if edit.is_some() && !direct {
        args.push("edit".into());
    }
    if direct {
        let mut words = command.split_ascii_whitespace();
        args.push(words.next().unwrap().to_owned());
        args.extend(words.map(str::to_owned));
    }
    Ok((args, !direct))
}

#[derive(Default)]
struct Output {
    bytes: Vec<u8>,
    cut: bool,
}

impl Output {
    fn push(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        if self.bytes.len() > HALF * 2 {
            self.bytes.drain(HALF..self.bytes.len() - HALF);
            self.cut = true;
        }
    }

    fn finish(self, exit: i32) -> Value {
        let output = if self.cut {
            let start = String::from_utf8_lossy(&self.bytes[..HALF]);
            let end = String::from_utf8_lossy(&self.bytes[HALF..]);
            format!("{start}\n[Middle of output omitted]\n{end}")
        } else {
            String::from_utf8_lossy(&self.bytes).into_owned()
        };
        json!({"exit":exit,"output":output,"cut":self.cut})
    }
}

static RUNNING: Mutex<()> = Mutex::new(());

pub(crate) fn run(config: &Config, body: &Value, stream: &UnixStream) -> io::Result<Value> {
    let _guard = RUNNING
        .try_lock()
        .map_err(|_| refuse("Another server command is running. Wait for it to finish."))?;
    let mode = access(body)?;
    if mode == Access::Root {
        reserve(config)?;
    }
    let id = format!("{:032x}", u128::from_ne_bytes(crate::auth::random()?));
    let unit = format!("orbis-command-{id}.service");
    let edit = repair::prepare(body, mode, &config.state, &id)?;
    let (args, shell) = arguments(config, body, &unit, edit.as_ref())?;
    let mut input = Vec::new();
    if shell {
        let script = body["command"].text().as_bytes();
        input.extend_from_slice(&(script.len() as u32).to_be_bytes());
        input.extend_from_slice(script);
    }
    input.extend_from_slice(body["stdin"].text().as_bytes());
    let deadline = Instant::now() + Duration::from_secs(body["timeout"].as_u64().unwrap_or(30));
    let mut command = Command::new("systemd-run");
    command.args(args);
    let mut child = if crate::systemd::enforced() {
        crate::command::by_systemd(&mut command, true)?
    } else {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?
    };
    let mut pipe = child.stdin.take().unwrap();
    let sent = std::thread::spawn(move || pipe.write_all(&input));
    let (mut out, mut err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let mut descriptors = [out.as_raw_fd(), err.as_raw_fd(), stream.as_raw_fd()];
    let mut output = Output::default();
    let change = repair::change(body["command"].text());
    let check = || {
        if Instant::now() >= deadline {
            return Err(refuse("The command reached its time limit."));
        }
        if ready([-1, -1, stream.as_raw_fd()], Duration::ZERO)[2] {
            return Err(refuse("The command was stopped."));
        }
        Ok(())
    };
    let result = (|| loop {
        let events = ready(descriptors, Duration::from_millis(50));
        if events[2] || Instant::now() >= deadline {
            check()?;
        }
        if mode == Access::Root {
            reserve(config)?;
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
            output.push(&chunk[..n]);
        }
        if descriptors[..2] == [-1, -1]
            && let Some(status) = child.try_wait()?
        {
            if let Some(edit) = edit {
                if edit.copy.metadata()?.len() > repair::LIMIT {
                    return Err(refuse("The file would exceed 64 KiB. The original is unchanged."));
                }
                if status.success() {
                    if !matches!(sent.join(), Ok(Ok(()))) {
                        return Err(refuse(
                            "The repair did not receive all its input. The original is unchanged.",
                        ));
                    }
                    break Ok((0, Some(edit.save(&config.state, check)?)));
                }
            }
            break Ok((status.code().unwrap_or(-1), None));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
        let _ = crate::systemd::run(
            "systemctl",
            &["kill", "--signal=SIGKILL", &unit],
            Duration::from_secs(2),
        );
        let _ = crate::systemd::run("systemctl", &["stop", &unit], Duration::from_secs(2));
    }
    let mut hints = Vec::new();
    let mut answer = match result {
        Ok((exit, backup)) => {
            let mut answer = output.finish(exit);
            if let Some(path) = backup {
                answer["backup"] = path.into();
            }
            answer
        }
        Err(error) => {
            hints.push(super::super::reason(&error));
            let mut answer = output.finish(-1);
            if error.kind() != io::ErrorKind::InvalidInput || change.is_some() || mode == Access::Root {
                answer["uncertain"] = true.into();
            }
            answer
        }
    };
    if let Some((verb, name)) = change {
        let interrupted = (answer["uncertain"] == true).then(|| answer["output"].text());
        hints.push(repair::report(verb, &name, interrupted));
    }
    if !hints.is_empty() {
        answer["hint"] = hints.join(" ").into();
    }
    Ok(answer)
}

fn system(result: libc::c_long) -> io::Result<()> {
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

// SELinux needs sockets across the bus, but /dev/stdout can only reopen a pipe inside the service.
fn fork_shell() -> io::Result<()> {
    let (mut reader, writer) = io::pipe()?;
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(io::Error::last_os_error());
    }
    if pid == 0 {
        if unsafe { libc::dup2(writer.as_raw_fd(), libc::STDOUT_FILENO) } < 0 {
            return Err(io::Error::last_os_error());
        }
        return Ok(());
    }
    drop(writer);
    let mut output = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    io::copy(&mut reader, &mut output)?;
    let mut status = 0;
    if unsafe { libc::waitpid(pid, &mut status, 0) } != pid {
        return Err(io::Error::last_os_error());
    }
    std::process::exit(if libc::WIFEXITED(status) {
        libc::WEXITSTATUS(status)
    } else {
        128 + libc::WTERMSIG(status)
    });
}

fn isolate(shell: bool) -> io::Result<()> {
    if shell {
        system(unsafe { libc::unshare(libc::CLONE_NEWPID | libc::CLONE_NEWNS) }.into())?;
        fork_shell()?;
    } else {
        system(unsafe { libc::unshare(libc::CLONE_NEWNS) }.into())?;
    }
    system(
        unsafe {
            libc::mount(
                std::ptr::null(),
                c"/".as_ptr(),
                std::ptr::null(),
                libc::MS_PRIVATE | libc::MS_REC,
                std::ptr::null(),
            )
        }
        .into(),
    )?;
    if shell {
        system(
            unsafe {
                libc::mount(
                    c"proc".as_ptr(),
                    c"/proc".as_ptr(),
                    c"proc".as_ptr(),
                    libc::MS_RDONLY | libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOEXEC,
                    std::ptr::null(),
                )
            }
            .into(),
        )?;
    }
    // SELinux denies init_t mounton shadow_t. Cover these from the private service namespace before giving up CAP_SYS_ADMIN.
    for path in ["/etc/shadow", "/etc/shadow-", "/etc/gshadow", "/etc/gshadow-"] {
        let file = Path::new(path);
        match file.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Ok(info) if info.is_file() => (),
            _ => return Err(refuse(format!("Cannot protect {path}."))),
        }
        let to = std::ffi::CString::new(path)?;
        system(
            unsafe {
                libc::mount(
                    c"/run/systemd/inaccessible/sock".as_ptr(),
                    to.as_ptr(),
                    std::ptr::null(),
                    libc::MS_BIND,
                    std::ptr::null(),
                )
            }
            .into(),
        )?;
    }
    let mut header = [0x20080522_u32, 0];
    let mut sets = [[0u32; 3]; 2];
    for cap in 0..64 {
        if unsafe { libc::prctl(libc::PR_CAPBSET_READ, cap, 0, 0, 0) } == 1 {
            if matches!(cap, 0 | 3) {
                sets[0][0] |= 1 << cap;
                sets[0][1] |= 1 << cap;
                continue;
            }
            system(unsafe { libc::prctl(libc::PR_CAPBSET_DROP, cap, 0, 0, 0) }.into())?;
        }
    }
    system(unsafe { libc::syscall(libc::SYS_capset, header.as_mut_ptr(), sets.as_ptr()) })
}

pub fn work() -> io::Result<()> {
    let mut args = std::env::args().skip(2);
    let program = args.next();
    let editing = program.as_deref() == Some("edit");
    if let Some(program) = program.filter(|_| !editing) {
        let path = match program.as_str() {
            "systemctl" => "/usr/bin/systemctl",
            "ss" if Path::new("/usr/bin/ss").exists() => "/usr/bin/ss",
            "ss" => "/usr/sbin/ss",
            _ => return Err(refuse("Unknown server command.")),
        };
        isolate(false)?;
        return Err(Command::new(path)
            .env_clear()
            .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
            .env("LC_ALL", "C.UTF-8")
            .args(args)
            .exec());
    }
    let mut input = ManuallyDrop::new(unsafe { File::from_raw_fd(0) });
    let mut size = [0; 4];
    input.read_exact(&mut size)?;
    let size = u32::from_be_bytes(size) as usize;
    if !(1..=32768).contains(&size) {
        return Err(refuse("Invalid command length."));
    }
    let mut script = vec![0; size];
    input.read_exact(&mut script)?;
    isolate(true)?;
    Err(Command::new("/bin/sh")
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env("LC_ALL", "C.UTF-8")
        .arg(if editing { "-ec" } else { "-c" })
        .arg(std::str::from_utf8(&script).map_err(|_| io::ErrorKind::InvalidData)?)
        .exec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_can_reopen_socket_backed_stdout() {
        if std::env::var_os("ORBIS_TEST_COMMAND_STDOUT").is_some() {
            fork_shell().unwrap();
            let error = Command::new("/bin/sh")
                .args(["-c", "printf marker >/dev/stdout"])
                .exec();
            panic!("{error}");
        }
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["shell_can_reopen_socket_backed_stdout", "--nocapture"])
            .env("ORBIS_TEST_COMMAND_STDOUT", "1");
        let result = crate::command::by_systemd(&mut command, false)
            .unwrap()
            .wait_with_output()
            .unwrap();
        assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        assert!(result.stdout.ends_with(b"marker"));
    }

    #[test]
    fn direct_service_access_cannot_be_combined_with_shell_or_power() {
        for command in [
            "systemctl restart orbis-host",
            "systemctl mask orbis-sentinel.service",
            "systemctl stop orbis-guard.socket",
            "systemctl restart systemd-poweroff",
            "systemctl reboot",
            "systemctl start poweroff.target",
            "systemctl status a; echo b",
            "systemctl status a\nreboot",
            "systemctl restart -i",
            "systemctl stop --all",
            "systemctl start other orbis-host",
        ] {
            assert!(repair::service(command, Access::Root).is_err(), "{command}");
        }
        assert!(repair::service("systemctl restart foreign", Access::Read).is_err());
        assert!(repair::service("systemctl status systemd-resolved", Access::Read).unwrap());
        assert!(!repair::service("sh -c 'systemctl restart orbis'", Access::Root).unwrap());
    }

    #[test]
    fn permissions_fail_closed_and_do_not_depend_on_script_text() {
        for body in [
            json!({"command":"id"}),
            json!({"access":"unknown","command":"id"}),
            json!({"access":"read","command":"a\0b"}),
            json!({"access":"root","timeout":121,"command":"ls"}),
        ] {
            assert!(access(&body).is_err());
        }
        for mode in [Access::Read, Access::Repair, Access::Root] {
            assert!(repair::prepare(&json!({"file":"/etc/sudoers"}), mode, Path::new("/unused"), "test").is_err());
        }
        let dir = crate::fake::Folder::new("isolated-command");
        let mut config = Config::from(&dir.join("missing"));
        config.root = Some(dir.to_path_buf());
        config.state = dir.to_path_buf();
        let command = json!({"access":"read","command":"echo orbis; chmod 777 /etc/shadow","stdin":"private-marker"});
        let (args, shell) = arguments(&config, &command, "unit", None).unwrap();
        assert!(shell);
        for required in [
            "KillMode=control-group",
            "StartLimitBurst=1",
            "After=orbis-host.service",
            "PrivateNetwork=yes",
            "PrivateDevices=yes",
            "ProtectSystem=strict",
            "MemoryMax=256M",
            "RuntimeMaxSec=32",
            "SystemCallFilter=~socket socketpair connect",
        ] {
            assert!(args.iter().any(|s| s == required), "{required}");
        }
        assert!(!args.join(" ").contains("private-marker"));
        assert!(!args.join(" ").contains("chmod"));
    }

    #[test]
    fn keeps_both_ends_even_for_one_long_line_or_invalid_utf8() {
        let mut output = Output::default();
        output.push(b"first");
        for _ in 0..24 {
            output.push(&[0xff; 8192]);
        }
        output.push(b"last\n");
        assert_eq!(output.bytes.len(), HALF * 2);
        let result = output.finish(17);
        assert_eq!(result["exit"], 17);
        assert_eq!(result["cut"], true);
        let text = result["output"].text();
        assert!(text.starts_with("first") && text.contains("Middle of output omitted") && text.ends_with("last\n"));
    }
}
