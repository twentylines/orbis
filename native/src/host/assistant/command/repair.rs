use super::*;

fn service_name(name: &str) -> bool {
    name.len() <= 200
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.@-".contains(&c))
}

pub(super) fn service(command: &str, mode: Access) -> io::Result<bool> {
    let mut words = command.split_ascii_whitespace();
    if words.next() != Some("systemctl") {
        return Ok(false);
    }
    let args = words.filter(|s| *s != "--no-pager").collect::<Vec<_>>();
    if command.contains(['\r', '\n']) {
        return Err(refuse("Run systemctl by itself, on one line."));
    }
    match args.as_slice() {
        ["status" | "is-active" | "is-enabled" | "is-failed" | "cat", name] if service_name(name) => (),
        ["list-units" | "list-unit-files" | "--failed"] => (),
        ["restart" | "reload" | "start" | "stop", name] if service_name(name) => {
            if mode == Access::Read {
                return Err(refuse(
                    "This changes a service. Request repair access for this exact command.",
                ));
            }
            let base = name.strip_suffix(".service").unwrap_or(name);
            if base.contains('.')
                || base.contains('@')
                || base.starts_with("orbis")
                || base.starts_with("runtipi")
                || matches!(
                    base,
                    "docker"
                        | "containerd"
                        | "dbus"
                        | "systemd-logind"
                        | "systemd-journald"
                        | "systemd-udevd"
                        | "systemd"
                        | "init"
                )
                || (base.starts_with("systemd-") && !matches!(base, "systemd-resolved" | "systemd-timesyncd"))
            {
                return Err(refuse(
                    "Choose a single ordinary service. Use Orbis controls for apps, Orbis and power.",
                ));
            }
            let unit = format!("{base}.service");
            let id = crate::systemd::run(
                "systemctl",
                &["show", "--property=Id", "--value", &unit],
                Duration::from_secs(4),
            )?;
            if id.trim() != unit {
                return Err(refuse("Use the service's own name instead of an alias."));
            }
        }
        _ => {
            return Err(refuse(
                "Use systemctl status SERVICE or a separate start, stop, restart or reload command for one service. Use Orbis controls for power.",
            ));
        }
    }
    Ok(true)
}

pub(super) struct Edit {
    pub target: PathBuf,
    pub copy: PathBuf,
    old: Vec<u8>,
    permissions: u32,
}

impl Drop for Edit {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.copy);
    }
}

pub(super) fn prepare(body: &Value, mode: Access, unit: &str) -> io::Result<Option<Edit>> {
    if body["file"].is_null() {
        return Ok(None);
    }
    let file = body["file"].text();
    if mode != Access::Repair
        || !matches!(
            file,
            "/etc/motd" | "/etc/issue" | "/etc/hosts" | "/etc/systemd/resolved.conf" | "/etc/systemd/timesyncd.conf"
        )
    {
        return Err(refuse("Choose a supported configuration file with repair access."));
    }
    let target = PathBuf::from(file);
    let info = target.symlink_metadata()?;
    if target.canonicalize()? != target
        || !info.is_file()
        || info.uid() != 0
        || info.gid() != 0
        || info.nlink() != 1
        || info.mode() & 0o7022 != 0
    {
        return Err(refuse(
            "The configuration file must be an ordinary protected file owned by root.",
        ));
    }
    let old = files::read_trusted(&target, 65536)?;
    let copy = PathBuf::from(format!("/run/{unit}.edit"));
    let mut staged = fs::OpenOptions::new()
        .write(true)
        .mode(0o600)
        .create_new(true)
        .open(&copy)?;
    let edit = Edit {
        target,
        copy,
        old,
        permissions: info.mode() & 0o777,
    };
    staged.write_all(&edit.old)?;
    Ok(Some(edit))
}

impl Edit {
    pub fn save(&self, config: &Config) -> io::Result<String> {
        let new = files::read_trusted(&self.copy, 65536)?;
        if new.contains(&0) || std::str::from_utf8(&new).is_err() {
            return Err(refuse(
                "The configuration must be UTF-8 text. The file was not changed.",
            ));
        }
        if self.old != files::read_trusted(&self.target, 65536)? {
            return Err(refuse("The configuration changed during the repair. Read it again."));
        }
        let backup = config.state.join(format!(
            "{}.before-repair",
            self.target.file_name().unwrap().to_string_lossy()
        ));
        if self.old != new {
            files::replace(&backup, &self.old, 0o600)?;
            let stage = self.target.with_file_name(self.copy.file_name().unwrap());
            let mut file = fs::OpenOptions::new()
                .write(true)
                .mode(0o600)
                .create_new(true)
                .open(&stage)?;
            let saved = (|| -> io::Result<()> {
                file.write_all(&new)?;
                file.set_permissions(fs::Permissions::from_mode(self.permissions))?;
                if crate::systemd::enforced() {
                    crate::systemd::run(
                        "chcon",
                        &["--reference", self.target.to_str().unwrap(), stage.to_str().unwrap()],
                        Duration::from_secs(5),
                    )?;
                }
                file.sync_all()?;
                files::rename(&stage, &self.target)?;
                files::certain(&self.target)
            })();
            if saved.is_err() {
                let _ = fs::remove_file(stage);
            }
            saved?;
        }
        Ok(if self.old == new {
            String::new()
        } else {
            backup.display().to_string()
        })
    }
}
