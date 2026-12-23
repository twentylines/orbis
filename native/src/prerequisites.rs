//! Docker, for a server that does not have it yet.

use std::fs;
use std::io;
use std::path::Path;
use std::process::{Command, Stdio};

use crate::docker::Docker;
use crate::host::packages::Family;
use crate::http::refuse;
use crate::systemd::Units;

const RHEL: &str = "[docker-ce]\nname=Docker CE\nbaseurl=https://download.docker.com/linux/centos/$releasever/$basearch/stable\n\
    enabled=1\ngpgcheck=1\ngpgkey=https://download.docker.com/linux/centos/gpg\n";

/// Runs to its end, because stopping a package manager half way breaks a server.
fn install(command: &[&str]) -> io::Result<()> {
    let output = Command::new(command[0])
        .args(&command[1..])
        .env("LC_ALL", "C")
        .env("DEBIAN_FRONTEND", "noninteractive")
        .env("NEEDRESTART_MODE", "l")
        .stdin(Stdio::null())
        .output()?;
    if output.status.success() {
        return Ok(());
    }
    let text = [output.stdout, output.stderr].concat();
    let text = String::from_utf8_lossy(&text);
    let mut lines: Vec<&str> = text
        .lines()
        .rev()
        .filter(|line| !line.trim().is_empty())
        .take(4)
        .collect();
    lines.reverse();
    Err(refuse(format!("Docker could not be installed. {}", lines.join(" "))))
}

pub fn docker(docker: &Docker, units: &dyn Units) -> io::Result<()> {
    let unit = "docker.service".to_owned();
    let present = ["/usr/lib/systemd/system", "/lib/systemd/system", "/etc/systemd/system"]
        .iter()
        .any(|folder| Path::new(folder).join(&unit).exists());
    if present || docker.list().is_ok() {
        return Ok(());
    }
    println!("Installing Docker");
    match Family::read() {
        Family::Debian => {
            // Old lists only matter if they lead to missing files, which the installation reports.
            let _ = install(&["/usr/bin/apt-get", "update", "-q"]);
            install(&["/usr/bin/apt-get", "install", "-y", "-q", "--no-remove", "docker.io"])?;
        }
        Family::Fedora => install(&["/usr/bin/dnf", "-y", "install", "moby-engine", "docker-cli"])?,
        Family::Rhel => {
            let list = Path::new("/etc/yum.repos.d/docker-ce.repo");
            if !list.exists() {
                fs::write(list, RHEL)?;
            }
            install(&[
                "/usr/bin/dnf",
                "-y",
                "install",
                "docker-ce",
                "docker-ce-cli",
                "containerd.io",
            ])?;
        }
        Family::Arch => install(&["/usr/bin/pacman", "-S", "--needed", "--noconfirm", "docker"])?,
        Family::Suse => install(&["/usr/bin/zypper", "--non-interactive", "install", "docker"])?,
        Family::Other => return Err(refuse("Install Docker first, then run this again.")),
    }
    units.enable(std::slice::from_ref(&unit))?;
    units.start(&[unit])
}
