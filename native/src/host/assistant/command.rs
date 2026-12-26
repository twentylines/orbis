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
    let mut args = ["--quiet","--pipe","--wait","--collect","-p","KillMode=control-group","-p","TimeoutStopSec=2",
        "-p","BindsTo=orbis-host.service","-p","NoNewPrivileges=yes","-p","PrivateTmp=yes","-p","ProtectKernelTunables=yes",
        "-p","ProtectControlGroups=yes","-p","ProtectKernelModules=yes","-p","ProtectProc=invisible",
        "-p","CapabilityBoundingSet=~CAP_SYS_ADMIN CAP_SYS_PTRACE CAP_SYS_MODULE CAP_SYS_RAWIO CAP_SYS_BOOT CAP_SYS_TIME",
        "-p","InaccessiblePaths=-/run/docker.sock -/run/containerd -/run/orbis -/run/orbis-guard -/etc/orbis -/run/systemd/private -/run/dbus/system_bus_socket",
        "-p","InaccessiblePaths=-/etc/shadow -/etc/gshadow -/etc/shadow- -/etc/gshadow- -/etc/ssh",
        "-p","ReadOnlyPaths=/etc/passwd /etc/group"].map(str::to_owned).to_vec();
    for path in [config.installed()?, &config.state] {
        let path = path.to_str().ok_or(io::ErrorKind::InvalidInput)?;
        if !path.starts_with('/') || path.contains(['%', '\\', '"', '\'']) || path.contains(char::is_whitespace) {
            return Err(refuse("The installation path cannot be protected."));
        }
        args.extend(["-p".into(), format!("InaccessiblePaths=-{path}")]);
    }
    args.extend([
        format!("--unit={unit}"),
        "-p".into(),
        format!("RuntimeMaxSec={seconds}"),
        "--".into(),
        "/bin/sh".into(),
        "-c".into(),
        command.into(),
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
    let input = body["stdin"].text().as_bytes().to_vec();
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
    let args = arguments(&config, &json!({"command":"cat","stdin":"private-marker"}), "unit").unwrap();
    assert!(!args.join(" ").contains("private-marker"));
    assert!(args.iter().any(|a| a == "InaccessiblePaths=-/example"));
    for path in ["-/etc/shadow", "-/etc/gshadow", "-/etc/ssh"] {
        assert!(
            args.iter()
                .filter_map(|arg| arg.strip_prefix("InaccessiblePaths="))
                .any(|paths| paths.split_whitespace().any(|part| part == path))
        );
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
