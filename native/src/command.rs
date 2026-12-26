use std::io::{self, Read};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use crate::http::refuse;

const WORDS: usize = 8 << 10;

pub struct Output {
    pub text: Vec<u8>,
    pub status: Option<i32>,
    said: Vec<u8>,
}

impl Output {
    /// What the program printed, or why it failed in its own words.
    pub fn good(self, program: &str) -> io::Result<Vec<u8>> {
        let ended = match self.status {
            Some(0) => return Ok(self.text),
            Some(code) => format!("{program} failed with code {code}"),
            None => format!("{program} was stopped"),
        };
        let said = last_words(&self.said);
        Err(refuse(if said.is_empty() {
            ended
        } else {
            format!("{ended}: {said}")
        }))
    }
}

/// The end of what a program said, on one short line that is safe to show and to save.
pub fn last_words(said: &[u8]) -> String {
    let said = String::from_utf8_lossy(said);
    let lines: Vec<&str> = said.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    let last = lines[lines.len().saturating_sub(3)..].join(" ");
    let last: Vec<char> = last.chars().filter(|letter| !letter.is_control()).collect();
    last[last.len().saturating_sub(400)..].iter().collect()
}

struct Running(Child, bool);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        if self.1 && matches!(self.0.try_wait(), Ok(None)) {
            let pid = self.0.id() as libc::pid_t;
            let _ = std::thread::Builder::new().spawn(move || unsafe {
                libc::waitpid(pid, std::ptr::null_mut(), 0);
            });
        } else {
            let _ = self.0.wait();
        }
    }
}

/// Reads what is there. Says whether the other end is closed.
fn take(pipe: &mut impl Read, into: &mut Vec<u8>) -> io::Result<bool> {
    let mut chunk = [0; 16 << 10];
    match pipe.read(&mut chunk) {
        Ok(count) => {
            into.extend_from_slice(&chunk[..count]);
            Ok(count == 0)
        }
        Err(error) if error.kind() == io::ErrorKind::Interrupted => Ok(false),
        Err(error) => Err(error),
    }
}

/// Runs a system tool with a limit on time and output. The caller judges the exit status.
pub fn output(program: &str, arguments: &[&str], most: usize, limit: Duration) -> io::Result<Output> {
    collect(program, arguments, most, limit, false)
}

/// Starts systemd-run with sockets for what goes in and out. Where SELinux is on, the message bus may not pass on a pipe.
pub fn by_systemd(command: &mut Command, input: bool) -> io::Result<Child> {
    let (out, their_out) = UnixStream::pair()?;
    let (said, their_said) = UnixStream::pair()?;
    let given = if input { Some(UnixStream::pair()?) } else { None };
    command
        .stdout(OwnedFd::from(their_out))
        .stderr(OwnedFd::from(their_said));
    let given = given.map(|(ours, theirs)| {
        command.stdin(OwnedFd::from(theirs));
        ours
    });
    let child = command.spawn();
    // The command keeps their ends, and nobody would notice when the program is gone.
    command.stdout(Stdio::null()).stderr(Stdio::null()).stdin(Stdio::null());
    let mut child = child?;
    child.stdin = given.map(|ours| OwnedFd::from(ours).into());
    child.stdout = Some(OwnedFd::from(out).into());
    child.stderr = Some(OwnedFd::from(said).into());
    Ok(child)
}

pub fn probe(arguments: &[&str], limit: Duration) -> io::Result<Vec<u8>> {
    collect("/proc/self/exe", arguments, 1 << 20, limit, true)?.good("Orbis")
}

fn collect(
    program: &str,
    arguments: &[&str],
    most: usize,
    limit: Duration,
    background_reap: bool,
) -> io::Result<Output> {
    let deadline = Instant::now() + limit;
    let mut command = Command::new(program);
    // Nothing may go on copying after the program that wanted it was ended.
    unsafe {
        command.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
            Ok(())
        });
    }
    command
        .args(arguments)
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = if program == "systemd-run" {
        by_systemd(&mut command, false)
    } else {
        command.spawn()
    };
    let child = Running(
        child.map_err(|error| io::Error::new(error.kind(), format!("{program} could not be started: {error}")))?,
        background_reap,
    );
    wait(child, most, deadline, program)
}

pub fn answer(child: Child, limit: Duration) -> io::Result<Vec<u8>> {
    let answer = wait(
        Running(child, true),
        16 << 20,
        Instant::now() + limit,
        "Reading the history",
    )?;
    if answer.status != Some(0) {
        let reason = last_words(&answer.said);
        return Err(refuse(if reason.is_empty() {
            "Reading the history was interrupted."
        } else {
            &reason
        }));
    }
    Ok(answer.text)
}

fn wait(mut child: Running, most: usize, deadline: Instant, program: &str) -> io::Result<Output> {
    let mut answers = child.0.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
    let mut complaints = child.0.stderr.take().ok_or(io::ErrorKind::BrokenPipe)?;
    let (mut text, mut said) = (Vec::new(), Vec::new());
    // A closed pipe is left out of the wait. poll ignores negative descriptors.
    let mut open: [RawFd; 2] = [answers.as_raw_fd(), complaints.as_raw_fd()];
    let mut status = None;
    loop {
        let ended = status.is_some();
        let mut wait = open.map(|fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        });
        let left = deadline.saturating_duration_since(Instant::now()).as_millis() as libc::c_int;
        // Something the program left behind can keep its error output open, so the program itself decides.
        let pause = match (open[0] < 0, ended) {
            (true, true) => 0,
            (true, false) => left.min(5),
            _ => left + 1,
        };
        let ready = unsafe { libc::poll(wait.as_mut_ptr(), 2, pause) };
        if wait[0].revents != 0 && take(&mut answers, &mut text)? {
            open[0] = -1;
        }
        if text.len() > most {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        if wait[1].revents != 0 && take(&mut complaints, &mut said)? {
            open[1] = -1;
        }
        said.drain(..said.len().saturating_sub(WORDS));
        if open[0] < 0 {
            if ended && ready <= 0 {
                return Ok(Output {
                    text,
                    status: status.flatten(),
                    said,
                });
            }
            status = status.or(child.0.try_wait()?.map(|status| status.code()));
        }
        if status.is_none() && Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("{program} took too long."),
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn systemd_gets_sockets_that_close() {
        let mut command = Command::new("/bin/sh");
        command.args([
            "-c",
            "for one in 0 1 2; do test -S /proc/self/fd/$one || exit 3; done; cat; echo said >&2",
        ]);
        let mut child = by_systemd(&mut command, true).unwrap();
        io::Write::write_all(&mut child.stdin.take().unwrap(), b"hello").unwrap();
        let limit = Instant::now() + Duration::from_secs(5);
        let done = wait(Running(child, false), 1000, limit, "sh").unwrap();
        assert_eq!((done.text.as_slice(), done.status), (b"hello".as_slice(), Some(0)));
        assert_eq!(last_words(&done.said), "said");
    }

    #[test]
    fn limits_time_and_output() {
        let run = |script: &str| output("/bin/sh", &["-c", script], 1000, Duration::from_millis(300));
        let good = run("echo hello; exit 4").unwrap();
        assert_eq!((good.text.as_slice(), good.status), (b"hello\n".as_slice(), Some(4)));
        let started = Instant::now();
        assert_eq!(run("sleep 5").map(|_| ()).unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert_eq!(
            run("exec >&-; sleep 5").map(|_| ()).unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(run("yes").map(|_| ()).unwrap_err().kind(), io::ErrorKind::FileTooLarge);
    }

    #[test]
    fn a_failure_keeps_the_words_of_the_program() {
        let run = |script: &str| output("/bin/sh", &["-c", script], 1000, Duration::from_secs(5));
        let long = "i=0; while [ $i -lt 9000 ]; do echo filling-the-pipe >&2; i=$((i+1)); done";
        let failed = run(&format!("{long}; printf 'cp: \\033no space\\n' >&2; exit 1")).unwrap();
        assert!(failed.said.len() <= WORDS);
        let error = failed.good("cp").unwrap_err().to_string();
        assert!(
            error.starts_with("cp failed with code 1: filling") && error.ends_with("cp: no space"),
            "{error}"
        );
        let started = Instant::now();
        assert_eq!(run("sleep 4 >&- & echo done").unwrap().good("sh").unwrap(), b"done\n");
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
