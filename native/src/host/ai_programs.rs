//! The AI programs that people have installed for themselves on this server.

use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use crate::files;

pub const ACCOUNTS: &str = "/etc/passwd";
pub const FOLDERS: [&str; 3] = ["/usr/local/bin", "/usr/bin", "/home/linuxbrew/.linuxbrew/bin"];

#[derive(Clone)]
pub struct Account {
    pub name: String,
    pub id: u32,
    pub group: u32,
    pub home: PathBuf,
}

/// People have ids from 1000 on. root is never one of them.
pub fn accounts(list: &Path) -> Vec<Account> {
    let text = fs::read_to_string(list).unwrap_or_default();
    text.lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split(':').collect();
            let [name, _, id, group, _, home, ..] = parts[..] else {
                return None;
            };
            let (id, group) = (id.parse().ok()?, group.parse().ok()?);
            let home = fs::canonicalize(home).ok()?;
            let person = (1000..60_000).contains(&id) && home.is_dir() && home != Path::new("/");
            (person && plain(name) && plain_path(&home)).then(|| Account {
                name: name.to_owned(),
                id,
                group,
                home,
            })
        })
        .collect()
}

/// systemd reads some other letters as something else.
fn plain(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-/@+".contains(&byte))
}

pub fn plain_path(path: &Path) -> bool {
    path.to_str().is_some_and(plain)
}

pub fn children(path: &Path) -> Vec<PathBuf> {
    files::items(path).map(|entry| entry.path()).collect()
}

/// The program itself, not the script that npm puts in front of it.
fn native(path: &Path, account: &Account) -> Option<PathBuf> {
    let real = fs::canonicalize(path).ok()?;
    let binary = |path: &Path| {
        let Ok(info) = fs::metadata(path) else {
            return false;
        };
        let safe = info.is_file()
            && info.mode() & 0o111 != 0
            && info.mode() & 0o002 == 0
            && (info.uid() == 0 || info.uid() == account.id);
        let mut start = [0; 4];
        safe && File::open(path)
            .and_then(|mut file| file.read_exact(&mut start))
            .is_ok()
            && start == *b"\x7fELF"
    };
    if binary(&real) {
        return Some(real);
    }
    let package = real.parent()?.parent()?;
    let beside = package.parent()?.to_path_buf();
    [package.join("node_modules/@openai"), beside]
        .iter()
        .flat_map(|scope| children(scope))
        .filter(|path| path.to_string_lossy().contains("/@openai/codex-linux-"))
        .flat_map(|path| children(&path.join("vendor")))
        .map(|path| path.join("bin/codex"))
        .find_map(|path| fs::canonicalize(path).ok().filter(|path| binary(path)))
}

pub fn find(program: &str, account: &Account, system: &[PathBuf]) -> Option<PathBuf> {
    let home = &account.home;
    let versions = children(&home.join(".nvm/versions/node"))
        .into_iter()
        .map(|path| path.join("bin"));
    [".local/bin", ".npm-global/bin", ".bun/bin", ".volta/bin"]
        .iter()
        .map(|folder| home.join(folder))
        .chain(versions)
        .chain(system.iter().cloned())
        .find_map(|folder| native(&folder.join(program), account))
        .filter(|path| plain_path(path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Folder;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn finds_only_programs_that_are_safe_to_run() {
        let root = Folder::new("ai-programs");
        let home = fs::canonicalize(&*root).unwrap();
        let account = Account {
            name: "anna".to_owned(),
            id: unsafe { libc::geteuid() },
            group: unsafe { libc::getegid() },
            home: home.clone(),
        };
        let place = |path: &str, mode: u32, text: &[u8]| {
            let path = home.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, text).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
            path
        };
        let elf = b"\x7fELF and more";
        assert_eq!(find("claude", &account, &[]), None);
        place(".local/bin/claude", 0o755, b"#!/bin/sh");
        assert_eq!(find("claude", &account, &[]), None);
        place(".local/bin/claude", 0o757, elf);
        assert_eq!(find("claude", &account, &[]), None);
        let good = place(".local/bin/claude", 0o755, elf);
        assert_eq!(find("claude", &account, &[]), Some(good));

        let package = ".npm-global/lib/node_modules/@openai/codex";
        place(&format!("{package}/bin/codex.js"), 0o755, b"#!/usr/bin/env node");
        fs::create_dir_all(home.join(".npm-global/bin")).unwrap();
        std::os::unix::fs::symlink(
            "../lib/node_modules/@openai/codex/bin/codex.js",
            home.join(".npm-global/bin/codex"),
        )
        .unwrap();
        assert_eq!(find("codex", &account, &[]), None);
        let inside = "node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex";
        let codex = place(&format!("{package}/{inside}"), 0o755, elf);
        assert_eq!(find("codex", &account, &[]), Some(codex));
    }

    #[test]
    fn lists_people_and_never_root() {
        let root = Folder::new("ai-people");
        let home = fs::canonicalize(&*root).unwrap();
        let list = home.join("passwd");
        let home = home.display();
        fs::write(
            &list,
            format!(
                "root:x:0:0::{home}:/bin/sh\nanna:x:1000:1000::{home}:/bin/sh\nben:x:1001:1001::/:/bin/sh\nbroken\n"
            ),
        )
        .unwrap();
        let names: Vec<String> = accounts(&list).into_iter().map(|one| one.name).collect();
        assert_eq!(names, ["anna"]);
    }
}
