use std::io;
use std::path::{Path, PathBuf};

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
        Self {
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
        let root = self.root.as_deref();
        root.ok_or_else(|| refuse("Orbis is not installed on this server."))
    }

    pub fn guard(self) -> Option<Setup> {
        Some(Setup {
            root: self.root?,
            state: self.state,
            docker: Docker::context(&self.context),
            units: Box::new(Systemd),
            grace: 30,
            certificates: "/run/orbis-guard/certificates.json".into(),
            place: Place::default(),
        })
    }
}
