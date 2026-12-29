use std::io;
use std::os::fd::{FromRawFd, RawFd};
use std::time::Duration;

use crate::http::refuse;

/// Runs a system tool with a hard time limit. Returns its output only on success.
pub fn run(program: &str, arguments: &[&str], timeout: Duration) -> io::Result<String> {
    let text = crate::command::output(program, arguments, 1 << 20, timeout)?.good(program)?;
    Ok(String::from_utf8_lossy(&text).into_owned())
}

fn systemctl(arguments: &[&str], limit: Duration) -> io::Result<String> {
    steady(Duration::from_secs(20), || run("systemctl", arguments, limit))
}

fn lost_touch(error: &io::Error) -> bool {
    hung_up(&error.to_string())
}

/// systemd drops every connection while the system updates it, and answers again a moment later.
pub fn hung_up(said: &str) -> bool {
    const LOST: [&str; 5] = [
        "Transport endpoint is not connected",
        "Message recipient disconnected",
        "Remote peer disconnected",
        "Connection reset by peer",
        "Connection refused",
    ];
    LOST.iter().any(|words| said.contains(words))
}

fn steady<T>(limit: Duration, mut ask: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut lost = None;
    crate::files::retry(limit, 500, || match ask() {
        Err(error) if lost_touch(&error) => {
            lost = Some(error);
            Err(())
        }
        result => Ok(result),
    })
    .unwrap_or_else(|()| Err(lost.unwrap()))
}

/// The first thing that went wrong with a unit, in the words of its journal and without what systemd says every time.
fn told(unit: &str, journal: &str) -> Option<String> {
    const USUAL: [&str; 14] = [
        "Starting ",
        "Started ",
        "Stopping ",
        "Stopped ",
        "Listening on ",
        "Closed ",
        "Finished ",
        "Failed to start ",
        "Failed to listen on ",
        "Failed with result ",
        "Main process exited",
        "Scheduled restart job",
        "Deactivated successfully",
        "Consumed ",
    ];
    let own = format!("{unit}: ");
    let lines = journal.lines().map(str::trim).filter(|line| !line.is_empty());
    let system = |line: &&str| line.starts_with(&own);
    let useful = |line: &&str| {
        !USUAL
            .iter()
            .any(|usual| line.trim_start_matches(&own).starts_with(usual))
    };
    let lines: Vec<&str> = lines.filter(useful).collect();
    // A program says at the end why it gave up. systemd says the reason first and what follows from it later.
    let line = lines.iter().rev().find(|line| !system(line)).or(lines.first())?;
    let words = crate::command::last_words(line.trim_start_matches(&own).as_bytes());
    Some(words.trim_end_matches('.').to_owned())
}

pub fn enforced() -> bool {
    std::fs::read("/sys/fs/selinux/enforce").is_ok_and(|value| value == b"1")
}

pub trait Units: Send + Sync {
    fn active(&self, pattern: &str) -> io::Result<Vec<String>>;
    fn active_within(&self, pattern: &str, _limit: Duration) -> io::Result<Vec<String>> {
        self.active(pattern)
    }
    /// Whether any of them certainly works right now.
    fn busy(&self, pattern: &str) -> bool {
        self.active(pattern).is_ok_and(|units| !units.is_empty())
    }
    fn stop(&self, units: &[String]) -> io::Result<()>;
    fn kill(&self, units: &[String]) -> io::Result<()>;
    /// Stops them, one way or the other.
    fn end(&self, units: &[String]) -> io::Result<()> {
        if units.is_empty() {
            return Ok(());
        }
        self.stop(units).or_else(|_| self.kill(units))
    }
    fn start(&self, units: &[String]) -> io::Result<()>;
    /// Runs a program on its own, so it outlives this one.
    fn detach(&self, unit: &str, program: &[String]) -> io::Result<()>;
    /// The same, with a second program that systemd runs at the end, even if the first one was killed.
    fn detach_then(&self, unit: &str, program: &[String], _then: &[String]) -> io::Result<()> {
        self.detach(unit, program)
    }
    /// The same for a program that says when it is ready. This only succeeds once it did.
    fn stand(&self, unit: &str, program: &[String]) -> io::Result<()> {
        self.detach(unit, program)
    }
    /// Any other systemctl verb, or `sysusers` and `tmpfiles` for Orbis's own users and directories.
    fn manage(&self, verb: &str, units: &[String]) -> io::Result<()>;
    /// Also when their files are new.
    fn enable(&self, units: &[String]) -> io::Result<()> {
        self.manage("daemon-reload", &[])?;
        self.manage("enable", units)
    }
    /// Returns only if the server could not be restarted or powered off.
    fn power(&self, action: HostPower) -> io::Error;
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum HostPower {
    Restart,
    ShutDown,
}

pub struct Systemd;

impl Systemd {
    fn control(verb: &[&str], units: &[String], seconds: u64) -> io::Result<()> {
        if units.is_empty() {
            return Ok(());
        }
        let mut arguments = verb.to_vec();
        arguments.extend(units.iter().map(String::as_str));
        let since = format!("@{}", crate::change::now());
        systemctl(&arguments, Duration::from_secs(seconds))
            .map(drop)
            .map_err(|error| {
                if verb == ["start"] || verb == ["restart"] {
                    Self::reason(units, &since, error)
                } else {
                    error
                }
            })
    }

    /// systemctl only says where to look, so this looks there.
    fn reason(units: &[String], since: &str, error: io::Error) -> io::Error {
        let limit = Duration::from_secs(5);
        let failed = |unit: &&String| run("systemctl", &["is-active", "--quiet", unit], limit).is_err();
        let said = units.iter().filter(failed).find_map(|unit| {
            let arguments = [
                "--unit",
                unit,
                "--since",
                since,
                "--output=cat",
                "--no-pager",
                "--lines=60",
            ];
            let reason = told(unit, &run("journalctl", &arguments, limit).ok()?)?;
            Some(format!("{unit} did not start: {reason}"))
        });
        let Some(mut said) = said else {
            return error;
        };
        if said.contains("Permission denied") && enforced() {
            said.push_str(". SELinux is on and may have refused it");
        }
        refuse(said)
    }

    fn transient(unit: &str, options: &[&str], program: &[String]) -> io::Result<()> {
        let mut arguments = vec!["--unit", unit, "--collect", "--quiet", "--property=OOMScoreAdjust=-900"];
        arguments.extend(options);
        arguments.push("--");
        arguments.extend(program.iter().map(String::as_str));
        let since = format!("@{}", crate::change::now());
        let runs = || run("systemctl", &["is-active", "--quiet", unit], Duration::from_secs(5)).is_ok();
        run("systemd-run", &arguments, Duration::from_secs(30))
            .map(drop)
            // Asked again, it could run twice.
            .or_else(|error| {
                let started = lost_touch(&error) && crate::files::wait_for(Duration::from_secs(10), 250, runs);
                started.then_some(()).ok_or(error)
            })
            .map_err(|error| Self::reason(&[unit.to_owned()], &since, error))
    }
}

impl Units for Systemd {
    fn active(&self, pattern: &str) -> io::Result<Vec<String>> {
        self.active_within(pattern, Duration::from_secs(10))
    }

    fn active_within(&self, pattern: &str, limit: Duration) -> io::Result<Vec<String>> {
        let states = "--state=active,activating,deactivating,reloading";
        let text = systemctl(
            &["list-units", states, "--plain", "--no-legend", "--no-pager", pattern],
            limit,
        )?;
        Ok(text
            .lines()
            .filter_map(|line| line.split_whitespace().next())
            .map(str::to_owned)
            .collect())
    }

    fn stop(&self, units: &[String]) -> io::Result<()> {
        Self::control(&["stop"], units, 60)
    }

    fn kill(&self, units: &[String]) -> io::Result<()> {
        Self::control(&["kill", "--signal=SIGKILL"], units, 10)
    }

    fn start(&self, units: &[String]) -> io::Result<()> {
        Self::control(&["start"], units, 90)
    }

    fn manage(&self, verb: &str, units: &[String]) -> io::Result<()> {
        let limit = Duration::from_secs(60);
        match verb {
            "daemon-reload" => return systemctl(&[verb], limit).map(drop),
            "sysusers" => return run("systemd-sysusers", &["orbis.conf"], limit).map(drop),
            "tmpfiles" => return run("systemd-tmpfiles", &["--create", "orbis.conf"], limit).map(drop),
            _ => {}
        }
        Self::control(&[verb], units, 90)
    }

    fn detach(&self, unit: &str, program: &[String]) -> io::Result<()> {
        self.detach_then(unit, program, &[])
    }

    fn detach_then(&self, unit: &str, program: &[String], then: &[String]) -> io::Result<()> {
        let words: Vec<String> = then.iter().map(|word| format!("\"{word}\"")).collect();
        let then = format!("--property=ExecStopPost={}", words.join(" "));
        let options: &[&str] = if words.is_empty() { &[] } else { &[&then] };
        Self::transient(unit, options, program)
    }

    /// `Type=exec` would only prove that the program started, and systemd before version 240 does not know it.
    fn stand(&self, unit: &str, program: &[String]) -> io::Result<()> {
        // Whoever takes an update back must not be gone for good because something ended it, like a server without memory.
        let options = ["Type=notify", "Restart=on-abnormal", "RestartSec=1"].map(|one| format!("--property={one}"));
        Self::transient(unit, &options.each_ref().map(String::as_str), program)
    }

    /// Ask systemd to stop cleanly, then force it.
    fn power(&self, action: HostPower) -> io::Error {
        let verb = if action == HostPower::ShutDown {
            "poweroff"
        } else {
            "reboot"
        };
        for (arguments, seconds) in [
            (&[verb, "-i", "--no-block"][..], 30),
            (&["--force", verb][..], 60),
            (&["--force", "--force", verb][..], 30),
        ] {
            if run("systemctl", arguments, Duration::from_secs(seconds)).is_ok() {
                // systemd limits a clean stop itself. Force it only if the server is still up long after.
                std::thread::sleep(Duration::from_secs(180));
            }
            unsafe { libc::sync() };
        }
        refuse("The server refused to power off.")
    }
}

/// Takes the sockets systemd passed to this process, by name.
pub fn listeners() -> Vec<(String, RawFd)> {
    let value = |name| std::env::var(name).ok();
    if value("LISTEN_PID").and_then(|pid| pid.parse().ok()) != Some(std::process::id()) {
        return Vec::new();
    }
    let count: RawFd = value("LISTEN_FDS").and_then(|count| count.parse().ok()).unwrap_or(0);
    let names = value("LISTEN_FDNAMES").unwrap_or_default();
    let mut names = names.split(':');
    (3..3 + count.clamp(0, 16))
        .map(|descriptor| {
            unsafe { libc::fcntl(descriptor, libc::F_SETFD, libc::FD_CLOEXEC) };
            (names.next().unwrap_or_default().to_owned(), descriptor)
        })
        .collect()
}

/// # Safety
/// `descriptor` must come from [`listeners`] and be taken once.
pub unsafe fn unix_listener(descriptor: RawFd) -> std::os::unix::net::UnixListener {
    unsafe { FromRawFd::from_raw_fd(descriptor) }
}

/// # Safety
/// `descriptor` must come from [`listeners`] and be taken once.
pub unsafe fn tcp_listener(descriptor: RawFd) -> std::net::TcpListener {
    unsafe { FromRawFd::from_raw_fd(descriptor) }
}

pub fn notify(state: &str) {
    let Some(path) = std::env::var_os("NOTIFY_SOCKET") else {
        return;
    };
    let Ok(socket) = std::os::unix::net::UnixDatagram::unbound() else {
        return;
    };
    let bytes = std::os::unix::ffi::OsStrExt::as_bytes(path.as_os_str());
    let _ = match bytes.strip_prefix(b"@") {
        Some(name) => {
            use std::os::linux::net::SocketAddrExt;
            std::os::unix::net::SocketAddr::from_abstract_name(name)
                .and_then(|address| socket.send_to_addr(state.as_bytes(), &address))
        }
        None => socket.send_to(state.as_bytes(), &path),
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn a_unit_that_does_not_start_says_why() {
        let socket = "orbis-host.socket: Failed to create listening socket (/run/orbis/host.sock): Permission denied\n\
            orbis-host.socket: Failed to listen on sockets: Permission denied\n\
            orbis-host.socket: Failed with result 'resources'.\n\
            Failed to listen on orbis-host.socket - Orbis Host.\n";
        let expected = "Failed to create listening socket (/run/orbis/host.sock): Permission denied";
        assert_eq!(told("orbis-host.socket", socket).as_deref(), Some(expected));
        let service = "Starting docker.service - Docker...\nloading configuration\nThe disk is full.\n\
            docker.service: Main process exited, code=exited, status=1/FAILURE\n\
            docker.service: Failed with result 'exit-code'.\nFailed to start docker.service - Docker.\n\
            docker.service: Start request repeated too quickly.\n";
        assert_eq!(told("docker.service", service).as_deref(), Some("The disk is full"));
        assert_eq!(told("a.service", "Starting a.service - A...\n"), None);
    }

    #[test]
    fn a_lost_connection_to_systemd_is_tried_again_and_nothing_else_is() {
        let ask = |answers: &[&str]| {
            let mut left = answers.iter();
            let result = steady(Duration::from_millis(200), || match *left.next().unwrap() {
                "" => Ok(()),
                words => Err(refuse(words)),
            });
            (result.map_err(|error| error.to_string()), left.len())
        };
        let lost = "Failed to start orbis-host.service: Transport endpoint is not connected";
        let gone = "Reload daemon failed: Message recipient disconnected from message bus without replying";
        assert_eq!(ask(&[gone, ""]), (Ok(()), 0));
        assert_eq!(
            ask(&["Unit x.service not found.", ""]),
            (Err("Unit x.service not found.".into()), 1)
        );
        assert_eq!(ask(&[lost, lost, ""]), (Err(lost.into()), 1));
    }

    #[test]
    fn tools_cannot_hang_or_fail_silently() {
        assert_eq!(run("echo", &["ready"], Duration::from_secs(2)).unwrap(), "ready\n");
        assert!(run("false", &[], Duration::from_secs(2)).is_err());
        let started = Instant::now();
        assert_eq!(
            run("sleep", &["5"], Duration::from_millis(50)).unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
