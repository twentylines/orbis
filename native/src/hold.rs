//! Who may change this server, and when.
//!
//! There are three locks. Whoever has one only ever waits for a later one, so nobody can wait in a circle:
//!
//! 1. `admission.lock`, for a moment: to decide what happens next, write that down and hand it to its unit. Updates,
//!    restores, backups, stopping one of them, taking over an abandoned one and shutting down all pass here. Whoever has
//!    it can end the holder of a later lock without ever meeting a successor. No worker takes it.
//! 2. `change.lock`, for as long as somebody works on a change: the right to write its record. See [`crate::change::Turn`].
//! 3. `lock`, the power lock: to start or stop containers, and to write down which apps still have to start. Whoever
//!    wants to start Orbis looks at the record once more after taking it, because a change only touches anything here.
//!
//! Every wait ends. After that the holder is ended, and power actions go on even if that fails.

use std::fs::{DirBuilder, File};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::DirBuilderExt;
use std::path::Path;
use std::time::Duration;

use crate::files;
use crate::http::refuse;

/// Nothing takes this long unless it is stuck.
pub const LONGEST: Duration = Duration::from_secs(180);
/// How long somebody at Sentinel or a power button waits for others.
pub const SOON: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });
const ADMISSION: &str = "admission.lock";
const POWER: &str = "lock";
const STUCK: &str = "Another Orbis command is stuck and could not be ended. Restart the server.";

fn open(state: &Path, name: &str) -> io::Result<File> {
    let _ = DirBuilder::new().mode(0o700).create(state);
    files::lock_file(&state.join(name))
}

/// Fails if the holder neither finishes nor can be ended. Two of them never work at once.
fn take(state: &Path, name: &str, limit: Duration, waiting: impl FnOnce()) -> io::Result<File> {
    let file = open(state, name)?;
    if files::try_lock(&file)? {
        return Ok(file);
    }
    waiting();
    if files::wait_lock(&file, limit)? || end_holder(&file) {
        return Ok(file);
    }
    Err(refuse(STUCK))
}

pub fn admit(state: &Path, limit: Duration) -> io::Result<File> {
    take(state, ADMISSION, limit, || {})
}

pub fn idle(state: &Path) -> io::Result<Option<File>> {
    let admission = open(state, ADMISSION)?;
    if !files::try_lock(&admission)? {
        return Ok(None);
    }
    attempt(state, Duration::ZERO)
}

/// The power lock, if nobody has it for that long.
pub fn attempt(state: &Path, limit: Duration) -> io::Result<Option<File>> {
    let file = open(state, POWER)?;
    Ok(files::wait_lock(&file, limit)?.then_some(file))
}

pub fn wait(state: &Path, waiting: impl FnOnce()) -> io::Result<File> {
    take(state, POWER, LONGEST, waiting)
}

/// The same without much patience, for whoever would lose data beside somebody else.
pub fn demand(state: &Path) -> io::Result<File> {
    take(state, POWER, SOON, || {})
}

/// Power actions win. They go on without the lock if whatever has it cannot be ended.
pub fn insist(state: &Path, waiting: impl FnOnce()) -> Option<File> {
    take(state, POWER, SOON, waiting).ok()
}

/// Whether the lock is ours afterwards. Whoever really has this file open and locked is ended, whatever program it is:
/// only root can lock it, it exists for nothing else, and nothing else may keep Orbis from being started or repaired.
pub fn end_holder(file: &File) -> bool {
    // Children may keep the lock of a program that is gone already.
    for signal in [libc::SIGTERM, libc::SIGKILL, libc::SIGKILL, libc::SIGKILL] {
        let Some(pid) = files::lock_holder(file) else {
            return files::wait_lock(file, Duration::from_secs(1)).unwrap_or(false);
        };
        // The descriptor keeps meaning this process, even if its number is given to another one.
        let process = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) } as RawFd;
        if process < 0 {
            continue;
        }
        let process = unsafe { OwnedFd::from_raw_fd(process) };
        if pid == std::process::id() as i32 || files::lock_holder(file) != Some(pid) {
            return false;
        }
        let nothing = std::ptr::null::<libc::siginfo_t>();
        unsafe { libc::syscall(libc::SYS_pidfd_send_signal, process.as_raw_fd(), signal, nothing, 0) };
        if files::wait_lock(file, Duration::from_secs(5)).unwrap_or(false) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::{Child, Command, Stdio};

    /// A process that holds the lock and does not react to a polite request.
    fn holder(state: &Path, program: &Path) -> Child {
        let script = "import fcntl, signal, subprocess, sys, time\n\
            signal.signal(signal.SIGTERM, signal.SIG_IGN)\n\
            file = open(sys.argv[1], 'a')\nfcntl.flock(file, fcntl.LOCK_EX)\n\
            subprocess.Popen(['sleep', '60'], pass_fds=[file.fileno()], stdout=subprocess.DEVNULL)\nprint('held', flush=True)\ntime.sleep(60)\n";
        fs::write(program, script).unwrap();
        let mut child = Command::new("python3")
            .arg(program)
            .arg(state.join("lock"))
            .arg("/usr/local/bin/orbis")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut said = [0; 5];
        std::io::Read::read_exact(child.stdout.as_mut().unwrap(), &mut said).unwrap();
        child
    }

    #[test]
    fn a_lock_is_only_taken_and_never_assumed() {
        let state = crate::fake::Folder::new("hold");
        fs::create_dir(state.join("other")).unwrap();
        let mut stranger = holder(&state.join("other"), &state.join("backup.py"));
        let file = open(&state, POWER).unwrap();
        assert!(end_holder(&file), "nobody holds it");
        drop(file);
        let mut stuck = holder(&state, &state.join("anything.py"));
        let file = open(&state, POWER).unwrap();
        assert!(attempt(&state, Duration::ZERO).unwrap().is_none());
        assert!(end_holder(&file), "whoever is stuck with it is ended");
        stuck.wait().unwrap();
        assert!(stranger.try_wait().unwrap().is_none(), "nobody else is");
        stranger.kill().unwrap();
        stranger.wait().unwrap();
        assert!(
            attempt(&state, Duration::ZERO).unwrap().is_none(),
            "and the lock is really held now"
        );
    }
}
