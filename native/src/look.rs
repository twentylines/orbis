//! The choice of a theme, taken back without the dashboard. Core reads it anew for every page, so removing it is enough.

use std::io;
use std::path::Path;

use crate::files;
use crate::http::refuse;

/// Gives one account and the sign-in screen the Orbis look again. Installed themes and other accounts stay as they are.
pub fn reset(root: &Path, account: u64) -> io::Result<()> {
    let themes = root.join("state/themes");
    let own = forget(&themes.join(format!("accounts/{account}.json")));
    forget(&themes.join("sign-in.json"))
        .and(own)
        .map_err(|error| refuse(format!("The look was not reset completely. {error}")))
}

fn forget(path: &Path) -> io::Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => files::sync_name(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Folder;
    use std::fs;

    #[test]
    fn only_the_look_of_this_account_and_the_sign_in_screen_goes_back() {
        let root = Folder::new("look");
        let themes = root.join("state/themes");
        reset(&root, 7).unwrap();
        assert!(!root.join("state").exists(), "nothing was ever chosen");
        fs::create_dir_all(themes.join("accounts")).unwrap();
        fs::create_dir_all(themes.join("packs")).unwrap();
        let stays = ["installed.json", "packs/a.orbis", "accounts/77.json", "accounts/1.json"];
        for name in stays.iter().chain(&["accounts/7.json", "sign-in.json"]) {
            fs::write(themes.join(name), name).unwrap();
        }
        reset(&root, 7).unwrap();
        reset(&root, 7).unwrap();
        assert!(!themes.join("accounts/7.json").exists() && !themes.join("sign-in.json").exists());
        assert!(
            stays
                .iter()
                .all(|name| fs::read_to_string(themes.join(name)).unwrap() == **name)
        );
    }

    #[test]
    fn one_that_cannot_be_removed_is_told_and_does_not_keep_the_other() {
        let root = Folder::new("look-stuck");
        let themes = root.join("state/themes");
        fs::create_dir_all(themes.join("accounts/7.json")).unwrap();
        fs::write(themes.join("sign-in.json"), "{}").unwrap();
        let told = reset(&root, 7).unwrap_err().to_string();
        assert!(told.starts_with("The look was not reset completely. "), "{told}");
        assert!(!themes.join("sign-in.json").exists());
    }
}
