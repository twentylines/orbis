//! Where Orbis keeps itself on a server. There is one place, and it is the same for every version.

use std::fs;
use std::io;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};

use crate::config::ENVIRONMENT;
use crate::docker::Docker;
use crate::files;
use crate::power::{CORE, DATABASE, PROXY};

pub struct Place {
    pub program: PathBuf,
    pub state: PathBuf,
    pub units: PathBuf,
    pub settings: PathBuf,
    pub command: PathBuf,
    /// For systemd-tmpfiles and systemd-sysusers.
    pub configuration: PathBuf,
}

impl Default for Place {
    fn default() -> Self {
        Self {
            program: "/opt/orbis".into(),
            state: "/var/lib/orbis".into(),
            units: "/etc/systemd/system".into(),
            settings: ENVIRONMENT.into(),
            command: "/usr/local/bin/orbis".into(),
            configuration: "/etc".into(),
        }
    }
}

impl Place {
    pub fn under(prefix: &Path) -> Self {
        let place = Self::default();
        let move_in = |path: PathBuf| prefix.join(path.strip_prefix("/").unwrap_or(&path));
        Self {
            program: move_in(place.program),
            state: move_in(place.state),
            units: move_in(place.units),
            settings: move_in(place.settings),
            command: move_in(place.command),
            configuration: move_in(place.configuration),
        }
    }

    pub fn releases(&self) -> PathBuf {
        self.program.join("releases")
    }

    pub fn current(&self) -> PathBuf {
        self.program.join("current")
    }

    /// Under a `bin` directory, so SELinux lets systemd run it.
    pub fn rescue(&self) -> PathBuf {
        self.program.join("rescue/bin/orbis")
    }

    pub fn create(&self) -> io::Result<()> {
        for (path, mode) in [
            (self.program.clone(), 0o711),
            (self.releases(), 0o755),
            (self.program.join("rescue"), 0o755),
            (self.program.join("rescue/bin"), 0o755),
            (self.state.clone(), 0o700),
        ] {
            files::directory(&path, mode)?;
        }
        Ok(())
    }
}

/// Where `.env` says that the data of the apps is.
pub fn app_data(root: &Path) -> PathBuf {
    let named = files::setting(&root.join(".env"), "RUNTIPI_APP_DATA_PATH").map(PathBuf::from);
    let mut base = named
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| root.to_owned());
    while base.ends_with("app-data") {
        base.pop();
    }
    base.join("app-data")
}

/// Points a link somewhere else in one step.
pub fn link(path: &Path, target: &Path) -> io::Result<()> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let temporary = path.with_file_name(format!(".{name}.new"));
    let _ = fs::remove_file(&temporary);
    symlink(target, &temporary)?;
    fs::rename(&temporary, path)?;
    files::sync_name(path)
}

fn holds_orbis(root: &Path) -> bool {
    root.join(".env").is_file() && root.join("data/postgres").is_dir()
}

/// Finds the data of an existing installation, whatever installed it.
pub fn find_root(place: &Place, docker: &Docker) -> Option<PathBuf> {
    let configured = files::setting(&place.settings, "ORBIS_ROOT").map(PathBuf::from);
    let labelled = docker.list().ok().and_then(|all| {
        let named = |name: &str| all.iter().find(|item| item.is(name));
        let container = [CORE, DATABASE, PROXY].into_iter().find_map(named)?;
        container
            .label("com.docker.compose.project.working_dir")
            .map(PathBuf::from)
    });
    let usual = ["/opt/orbis/server", "/srv/orbis", "/opt/runtipi", "/root/runtipi"].map(PathBuf::from);
    let homes = files::items("/home").map(|home| home.path().join("runtipi"));
    [labelled, configured]
        .into_iter()
        .flatten()
        .chain(usual)
        .chain(homes)
        .filter(|root| root.is_absolute())
        .find(|root| holds_orbis(root))
        .and_then(|root| root.canonicalize().ok())
}
