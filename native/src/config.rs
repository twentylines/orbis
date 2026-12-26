use std::io;
use std::path::{Path, PathBuf};

use crate::backup::Backups;
use crate::docker::Docker;
use crate::files;
use crate::guard::Setup;
use crate::http::refuse;
use crate::place::Place;
use crate::systemd::Systemd;

pub const ENVIRONMENT: &str = "/etc/orbis/host-service.env";
const CLI_STATE: &str = "/var/lib/orbis";

/// Where Orbis lives. Every part is optional so a damaged file never blocks recovery.
pub struct Config {
    pub root: Option<PathBuf>,
    pub context: String,
    pub state: PathBuf,
    /// Where releases come from, if not from Orbis itself.
    pub releases: Option<String>,
    /// Only administrators may read where Orbis lives.
    pub denied: bool,
}

impl Config {
    pub fn load() -> Self {
        Self::from(Path::new(
            &std::env::var_os("ORBIS_CONFIG").unwrap_or_else(|| ENVIRONMENT.into()),
        ))
    }

    pub fn from(path: &Path) -> Self {
        let root = files::setting(path, "ORBIS_ROOT")
            .map(PathBuf::from)
            .filter(|root| root.is_absolute());
        let opened = std::fs::File::open(path);
        Self {
            denied: opened.is_err_and(|error| error.kind() == io::ErrorKind::PermissionDenied),
            root,
            context: files::setting(path, "ORBIS_DOCKER_CONTEXT").unwrap_or_else(|| "default".to_owned()),
            releases: std::env::var("ORBIS_RELEASES")
                .ok()
                .or_else(|| files::setting(path, "ORBIS_RELEASES"))
                .filter(|home| !home.is_empty()),
            state: files::setting(path, "ORBIS_CLI_STATE").map_or_else(|| CLI_STATE.into(), PathBuf::from),
        }
    }

    pub fn installed(&self) -> io::Result<&Path> {
        if self.denied {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let root = self.root.as_deref();
        root.ok_or_else(|| refuse("Orbis is not installed on this server."))
    }

    pub fn guard(self) -> Option<Setup> {
        let (root, docker) = (self.root?, Docker::context(&self.context));
        let program = std::env::current_exe().ok()?;
        let own = Docker::at(docker.socket());
        Some(Setup {
            backups: Backups::new(&root, self.state.clone(), own, Box::new(Systemd), program).apart(),
            root,
            state: self.state,
            docker,
            units: Box::new(Systemd),
            grace: 30,
            certificates: "/run/orbis-guard/certificates.json".into(),
            place: Place::default(),
            releases: crate::releases::Releases::new(self.releases),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hidden_installation_is_not_a_missing_one() {
        let missing = Config::from(Path::new("/nowhere/orbis.env"));
        assert_eq!(
            missing.installed().unwrap_err().to_string(),
            "Orbis is not installed on this server."
        );
        if unsafe { libc::geteuid() } != 0 {
            let hidden = Config::from(Path::new("/proc/1/environ"));
            assert_eq!(hidden.installed().unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        }
    }
}
