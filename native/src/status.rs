//! What runs now, as the dashboard and Sentinel show it.

use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::docker::Docker;
use crate::package::Package;
use crate::place::Place;
use crate::power::{CORE, Orbis};
use crate::systemd::Units;

/// Whether the dashboard that runs is the installed one: `matches`, `differs`, `missing` or `unknown`.
fn image(docker: &Docker, core: &io::Result<Option<Value>>, reference: Option<&str>) -> &'static str {
    let (core, reference) = match (core, reference) {
        (Ok(None), _) => return "missing",
        (Ok(Some(core)), Some(reference)) => (core, reference),
        _ => return "unknown",
    };
    // A name with a digest can only ever stand for one image, even after that image lost its name here.
    if reference.contains('@') && core["Config"]["Image"] == reference {
        return "matches";
    }
    match docker.image(reference) {
        Ok(wanted) if wanted["Id"].is_string() && wanted["Id"] == core["Image"] => "matches",
        Ok(_) => "differs",
        Err(error) if error.kind() == io::ErrorKind::NotFound => "differs",
        Err(_) => "unknown",
    }
}

pub fn describe(docker: &Docker, units: &dyn Units, root: Option<PathBuf>, state: &Path, recent: u64) -> Value {
    let settings = root.as_ref().map(|root| root.join(".env"));
    let missing = crate::disk::told(state);
    let orbis = Orbis::new(docker, units, root, state, 30);
    let core = orbis.stack().and_then(|stack| {
        let core = stack.into_iter().find(|item| item.is(CORE));
        core.map(|core| docker.inspect(&core.id)).transpose()
    });
    let package = Package::open(&Place::default().current()).ok();
    let reference = package
        .as_ref()
        .and_then(|package| package.manifest.product["images"]["core"]["reference"].as_str());
    let digest = reference.and_then(|reference| Some(reference.split_once('@')?.1.to_owned()));
    let image = image(docker, &core, reference);
    let nobody = if core.is_ok() { "missing" } else { "unknown" };
    let core = core.ok().flatten().unwrap_or_default();
    let running = &core["State"];
    let version = package
        .map(|package| format!("v{}", package.manifest.version))
        .or_else(|| crate::files::setting(&settings?, "RUNTIPI_VERSION"));
    json!({
        "available": true,
        "enrolled": true,
        "imageMatches": image == "matches",
        "imageState": image,
        "currentTag": version,
        "currentDigest": digest,
        "coreState": running["Status"].as_str().unwrap_or(nobody),
        "coreHealth": running["Health"]["Status"].as_str().unwrap_or("unknown"),
        "suspended": orbis.suspended(),
        "problem": missing,
        "job": crate::launch::job(state, units, recent),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Fake;

    #[test]
    fn a_dashboard_from_elsewhere_is_not_reported_as_installed() {
        let root = crate::fake::Folder::new("image");
        let fake = Fake::new(&root, &[]);
        let docker = fake.docker();
        fake.images
            .lock()
            .unwrap()
            .insert("orbis:2".to_owned(), "sha256:two".to_owned());
        let core = |id: &str, name: &str| Ok(Some(json!({ "Image": id, "Config": { "Image": name } })));
        assert_eq!(image(&docker, &core("sha256:two", "x"), Some("orbis:2")), "matches");
        assert_eq!(
            image(&docker, &core("sha256:one", "orbis:2"), Some("orbis:2")),
            "differs"
        );
        assert_eq!(
            image(&docker, &core("sha256:one", "orbis@sha256:1"), Some("orbis@sha256:1")),
            "matches"
        );
        assert_eq!(
            image(&docker, &core("sha256:one", "mine"), Some("orbis@sha256:1")),
            "differs"
        );
        assert_eq!(image(&docker, &Ok(None), Some("orbis:2")), "missing");
        assert_eq!(
            image(&docker, &Err(std::io::Error::other("Docker")), Some("orbis:2")),
            "unknown"
        );
    }
}
