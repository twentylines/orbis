//! The certificate that lets Tailscale devices open Orbis under a private name.
//!
//! Devices on the tailnet reach the proxy's normal port, or one that Tailscale passes on unopened. All the proxy needs is
//! a certificate for the server's own name, and for the names below it once the tailnet allows those.

use std::fs;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{entrance, files, package};

pub const FILE: &str = "traefik/dynamic/orbis-tailnet.yml";
const ADOPTED: &str = "dynamic/orbis-tailnet-https.yml";
const HEADER: &str = "# Orbis private HTTPS\n";

fn execution(state: &Path, root: &Path) -> PathBuf {
    let name = package::hex(Sha256::digest(root.as_os_str().as_encoded_bytes()));
    state
        .join("state/installations")
        .join(name)
        .join("proxy-config/execution")
}

fn publish(file: &Path, text: &str, adopted: bool) -> io::Result<()> {
    match fs::symlink_metadata(file) {
        Ok(meta) if meta.is_file() => {
            let old = fs::read_to_string(file)?;
            if adopted && !old.starts_with(HEADER) {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "Unmanaged proxy configuration",
                ));
            }
            if old == text && meta.permissions().mode() & 0o777 == 0o600 {
                return Ok(());
            }
        }
        Ok(_) => return Err(io::ErrorKind::InvalidInput.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    files::replace(file, text.as_bytes(), 0o600)
}

pub struct Names {
    pub host: String,
    /// Whether `app.server.tailnet.ts.net` works too.
    pub apps: bool,
    /// The port Tailscale passes on, where the proxy's own one cannot be reached.
    pub forward: Option<u16>,
    pub cert: String,
    pub key: String,
}

pub fn adopted_file(proxy: &Value, state: &Path, root: &Path) -> Option<PathBuf> {
    let target = entrance::read_by_proxy(proxy, root, ADOPTED);
    (target == execution(state, root).join(ADOPTED)).then_some(target)
}

impl Names {
    pub fn publish(&self, proxy: &Value, state: &Path, root: &Path) -> io::Result<()> {
        let text = self.text();
        publish(&root.join(FILE), &text, false)?;
        let Some(target) = adopted_file(proxy, state, root) else {
            return Ok(());
        };
        // Pin the managed directory before placing private material outside the server root.
        let parent = target.parent().unwrap();
        let directory = fs::File::open(parent)?;
        let pinned = PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()));
        if fs::read_link(&pinned)? != parent {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        publish(
            &pinned.join(target.file_name().unwrap()),
            &format!("{HEADER}{text}"),
            true,
        )
    }

    /// The proxy accepts nothing it does not know in this file, so the names go into a comment.
    pub fn text(&self) -> String {
        let pair = json!({ "certFile": self.cert, "keyFile": self.key });
        let settings = json!({ "tls": { "certificates": [pair] } });
        let kind = if self.apps { "apps" } else { "dashboard" };
        let forward = self.forward.map(|port| format!(" {port}")).unwrap_or_default();
        format!("# {} {kind}{forward}\n{settings}\n", self.host)
    }

    pub fn read(root: &Path) -> Option<Self> {
        let text = fs::read_to_string(root.join(FILE)).ok()?;
        let (names, settings) = text.strip_prefix("# ")?.split_once('\n')?;
        let mut names = names.split(' ');
        let (host, kind) = (names.next()?, names.next()?);
        let settings: Value = serde_json::from_str(settings).ok()?;
        let pair = &settings["tls"]["certificates"][0];
        Some(Self {
            host: host.to_owned(),
            apps: kind == "apps",
            forward: names.next().and_then(|port| port.parse().ok()),
            cert: pair["certFile"].as_str()?.to_owned(),
            key: pair["keyFile"].as_str()?.to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{MetadataExt, symlink};

    fn names() -> Names {
        Names {
            host: "home.test.ts.net".into(),
            apps: false,
            forward: Some(8443),
            cert: "first".into(),
            key: "test".into(),
        }
    }

    fn mounted(folder: &Path) -> Value {
        json!({"Mounts":[{"Type":"bind","Source":folder,"Destination":"/etc/traefik","RW":false}]})
    }

    #[test]
    fn publishes_and_renews_in_the_adopted_proxy_directory() {
        let root = crate::fake::Folder::new("adopted");
        let state = crate::fake::Folder::new("authority");
        fs::create_dir_all(root.join("traefik/dynamic")).unwrap();
        let config = execution(&state, &root);
        fs::create_dir_all(config.join("dynamic")).unwrap();
        let active = config.join(ADOPTED);
        let routes = config.join("dynamic/orbis-tailnet.yml");
        fs::write(&routes, "old routes").unwrap();
        let mut pair = names();
        let proxy = mounted(&config);
        let old = format!(
            "# {} dashboard 8443\n{}",
            pair.host,
            json!({
                "tls": {"certificates": [{"certFile": "first", "keyFile": "test"}]},
                "http": {"routers": {"orbis-tailnet": {"service":"dashboard@docker"}}}
            })
        );
        fs::write(root.join(FILE), &old).unwrap();
        fs::write(&active, format!("{HEADER}{old}")).unwrap();
        let saved = Names::read(&root).unwrap();
        saved.publish(&proxy, &state, &root).unwrap();
        for path in [root.join(FILE), active.clone()] {
            assert!(!fs::read_to_string(path).unwrap().contains("@docker"));
        }
        fs::remove_file(&active).unwrap();
        pair.publish(&mounted(&root.join("traefik")), &state, &root).unwrap();
        assert!(!active.exists());
        pair.publish(&proxy, &state, &root).unwrap();
        let written = fs::metadata(&active).unwrap();
        assert_eq!(written.mode() & 0o777, 0o600);
        assert_eq!(fs::read_to_string(&active).unwrap(), format!("{HEADER}{}", pair.text()));
        pair.publish(&proxy, &state, &root).unwrap();
        assert_eq!(written.ino(), fs::metadata(&active).unwrap().ino());
        pair.cert = "second".into();
        pair.publish(&proxy, &state, &root).unwrap();
        assert_eq!(fs::read_to_string(&active).unwrap(), format!("{HEADER}{}", pair.text()));
        assert_eq!(Names::read(&root).unwrap().cert, pair.cert);
        assert_eq!(fs::read_to_string(routes).unwrap(), "old routes");
    }

    #[test]
    fn leaves_unrelated_proxy_files_and_mounts_alone() {
        let root = crate::fake::Folder::new("adopted");
        let state = crate::fake::Folder::new("authority");
        fs::create_dir_all(root.join("traefik/dynamic")).unwrap();
        let config = execution(&state, &root);
        let other = execution(&state, Path::new("/another"));
        fs::create_dir_all(other.join("dynamic")).unwrap();
        let pair = names();
        pair.publish(&mounted(&other), &state, &root).unwrap();
        assert!(!other.join(ADOPTED).exists());
        fs::create_dir_all(&config).unwrap();
        symlink(other.join("dynamic"), config.join("dynamic")).unwrap();
        let proxy = mounted(&config);
        assert!(pair.publish(&proxy, &state, &root).is_err());
        assert!(!other.join(ADOPTED).exists());
        fs::remove_file(config.join("dynamic")).unwrap();
        fs::create_dir(config.join("dynamic")).unwrap();
        fs::write(config.join(ADOPTED), "custom").unwrap();
        assert!(pair.publish(&proxy, &state, &root).is_err());
        assert_eq!(fs::read_to_string(config.join(ADOPTED)).unwrap(), "custom");
    }
}
