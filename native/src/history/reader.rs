use std::ffi::CString;
use std::fs;
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

use super::browse::{self, Spot};
use super::keeper::{self, Moment};
use super::repository::{BUSY, Reading};
use crate::backup::{State, Store};
use crate::files::locked;
use crate::http::{Deadline, refuse};
use crate::restore::Restorer;

const IDLE: Duration = Duration::from_secs(45);
const SESSION: Duration = Duration::from_secs(180);
const REPLY: usize = 16 << 20;

#[derive(Default)]
pub(crate) struct Reader {
    turn: Mutex<()>,
    connection: Mutex<Connection>,
}

#[derive(Default)]
struct Connection {
    stream: Option<UnixStream>,
    generation: u64,
}

fn send(stream: &mut UnixStream, bytes: &[u8]) -> io::Result<()> {
    stream.write_all(&(bytes.len() as u32).to_be_bytes())?;
    stream.write_all(bytes)
}

fn receive<T: DeserializeOwned>(stream: &mut UnixStream, limit: usize) -> io::Result<T> {
    let mut length = [0; 4];
    stream.read_exact(&mut length)?;
    let length = u32::from_be_bytes(length) as usize;
    if length > limit {
        return Err(io::ErrorKind::FileTooLarge.into());
    }
    let mut text = vec![0; length];
    stream.read_exact(&mut text)?;
    Ok(serde_json::from_slice(&text)?)
}

fn start(program: &Path) -> io::Result<UnixStream> {
    let (ours, theirs) = UnixStream::pair()?;
    let mut child = Command::new(program)
        .args(["backup-work", "read-history", "-"])
        .stdin(OwnedFd::from(theirs))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    std::thread::Builder::new().stack_size(128 << 10).spawn(move || {
        let _ = child.wait();
    })?;
    Ok(ours)
}

impl Reader {
    pub(crate) fn stop(&self) {
        let mut connection = locked(&self.connection);
        connection.generation = connection.generation.wrapping_add(1);
        if let Some(stream) = connection.stream.take() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }

    pub(crate) fn ask(&self, program: &Path, action: &str, question: &impl Serialize) -> io::Result<Value> {
        let bytes = serde_json::to_vec(&(action, question))?;
        let limit = if action == "look" { 32 } else { 16 };
        if bytes.len() > (limit << 10) + action.len() + 5 {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        let timeout = Duration::from_secs(if action == "search" { 12 } else { 118 });
        let deadline = Instant::now() + timeout;
        let generation = locked(&self.connection).generation;
        let _turn = crate::files::retry(timeout, 5, || self.turn.try_lock()).map_err(|_| io::ErrorKind::TimedOut)?;
        match self.once(program, &bytes, deadline, generation) {
            // The one that was still there ends after a while or when something changes, also in the middle of a question.
            (true, Err(error)) if gone(&error) => self.once(program, &bytes, deadline, generation).1,
            (_, answer) => answer,
        }
        .map_err(|error| {
            if gone(&error) {
                refuse("Reading the history was interrupted.")
            } else {
                error
            }
        })
    }

    /// Also says whether the reader was there before.
    fn once(&self, program: &Path, bytes: &[u8], deadline: Instant, generation: u64) -> (bool, io::Result<Value>) {
        let mut kept = false;
        let answer = self.through(program, bytes, deadline, generation, &mut kept);
        (kept, answer)
    }

    fn through(
        &self,
        program: &Path,
        bytes: &[u8],
        deadline: Instant,
        generation: u64,
        kept: &mut bool,
    ) -> io::Result<Value> {
        let mut stream = {
            let mut connection = locked(&self.connection);
            if generation != connection.generation {
                return Err(refuse(BUSY));
            }
            if let Some(stream) = connection.stream.as_ref() {
                let mut fd = libc::pollfd {
                    fd: stream.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                if unsafe { libc::poll(&mut fd, 1, 0) } != 0 {
                    connection.stream = None;
                }
            }
            *kept = connection.stream.is_some();
            if !*kept {
                connection.stream = Some(start(program)?);
            }
            connection.stream.as_ref().unwrap().try_clone()?
        };
        stream.limit(
            deadline
                .checked_duration_since(Instant::now())
                .ok_or(io::ErrorKind::TimedOut)?,
        )?;
        let response: io::Result<(bool, Result<Value, String>)> =
            send(&mut stream, bytes).and_then(|()| receive(&mut stream, REPLY));
        let mut connection = locked(&self.connection);
        if generation != connection.generation {
            return Err(refuse(BUSY));
        }
        if !matches!(response, Ok((true, _))) {
            connection.stream = None;
        }
        match response {
            Ok((_, answer)) => answer.map_err(refuse),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Err(io::ErrorKind::TimedOut.into()),
            Err(e) => Err(e),
        }
    }
}

fn gone(error: &io::Error) -> bool {
    use io::ErrorKind::{BrokenPipe, ConnectionReset, UnexpectedEof};
    matches!(error.kind(), UnexpectedEof | BrokenPipe | ConnectionReset)
}

fn watch(root: &Path, state: &Path) -> io::Result<OwnedFd> {
    let fd = unsafe { libc::inotify_init1(libc::IN_CLOEXEC | libc::IN_NONBLOCK) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let events = unsafe { OwnedFd::from_raw_fd(fd) };
    let add = |path: &Path, changes| {
        let path = CString::new(path.as_os_str().as_encoded_bytes())?;
        let mask = changes | libc::IN_MOVE_SELF | libc::IN_DELETE_SELF | libc::IN_UNMOUNT;
        if unsafe { libc::inotify_add_watch(fd, path.as_ptr(), mask) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    };
    let at = keeper::place(root)?;
    let change = libc::IN_MOVED_TO | libc::IN_MOVED_FROM | libc::IN_DELETE | libc::IN_CREATE | libc::IN_MODIFY;
    add(&at, change)?;
    for name in ["keys", "snapshots", "index", "locks"] {
        add(&at.join(name), change)?;
    }
    add(state, libc::IN_MOVED_TO)?;
    add(&state.join("history.key"), libc::IN_MODIFY | libc::IN_ATTRIB)?;
    let jobs = Store::new(root).directory();
    if jobs.is_dir() {
        add(&jobs, libc::IN_CREATE)?;
    } else {
        add(&root.join("backups"), libc::IN_CREATE)?;
    }
    Ok(events)
}

fn guard(events: Option<OwnedFd>, stream: &UnixStream) -> io::Result<()> {
    let connection = stream.try_clone()?;
    std::thread::Builder::new().stack_size(128 << 10).spawn(move || {
        let mut poll = [
            libc::pollfd {
                fd: events.as_ref().map_or(-1, AsRawFd::as_raw_fd),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: connection.as_raw_fd(),
                events: libc::POLLRDHUP,
                revents: 0,
            },
        ];
        unsafe { libc::poll(poll.as_mut_ptr(), 2, SESSION.as_millis() as i32) };
        std::process::exit(0);
    })?;
    Ok(())
}

fn answer(reading: &mut Reading, restorer: &Restorer, action: &str, question: Value) -> io::Result<Value> {
    let root = &restorer.root;
    let state = &restorer.place.state;
    let until = Instant::now() + Duration::from_secs(5);
    let Some(at) = keeper::find(root)? else {
        return if action == "moments" {
            Ok(Value::Array(Vec::new()))
        } else {
            Err(refuse("This moment is no longer in the history."))
        };
    };
    let secret = keeper::secret(state)?.ok_or_else(|| refuse(keeper::NEEDS_KEY))?;
    let mut repository = reading.enter(&at, &secret)?;
    if action == "moments" {
        let moments = keeper::describe_moments(reading.snapshots(&repository, None)?);
        repository.connected()?;
        return Ok(moments);
    }
    let desk = (action == "desk")
        .then(|| serde_json::from_value::<browse::Desk>(question.clone()))
        .transpose()?;
    let search = (action == "search").then(|| browse::query(&question)).transpose()?;
    let spot: Spot = serde_json::from_value(question)?;
    reading.load(&mut repository, action == "look")?;
    let all = reading.snapshots(&repository, Some(&spot.moment))?;
    let moment = Moment::select(repository, &spot.moment, None, all)?;
    let value = match action {
        "browse" => browse::contents(&moment, &spot)?,
        "desk" => browse::arrangement(&moment, desk.as_ref().ok_or(io::ErrorKind::InvalidInput)?)?,
        "search" => {
            let (query, limit) = search.ok_or(io::ErrorKind::InvalidInput)?;
            browse::matches(&moment, spot.app.as_deref(), &query, limit, until)?
        }
        "look" => {
            let mut review = restorer.preview(&moment, &spot)?;
            let parts = all
                .iter()
                .filter(|(_, snapshot)| snapshot.tag("run:") == Some(&spot.moment));
            review["snapshotSeal"] = super::recovery::seal(parts.map(|(id, _)| id.as_str())).into();
            review
        }
        _ => return Err(io::ErrorKind::InvalidInput.into()),
    };
    reading.finish(moment.repository)?;
    Ok(value)
}

pub fn serve(restorer: &Restorer) -> io::Result<()> {
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut stream = UnixStream::from(io::stdin().as_fd().try_clone_to_owned()?);
    stream.set_read_timeout(Some(IDLE))?;
    let root = &restorer.root;
    let state = &restorer.place.state;
    let events = watch(root, state).ok();
    let retain = events.is_some()
        && !state.join(crate::change::FILE).try_exists().unwrap_or(true)
        && !crate::files::load::<Value>(&state.join("resume.json"), 1 << 20)
            .is_some_and(|resume| resume["suspended"] == true)
        && !Store::new(root).list().iter().any(|run| run.state == State::Working);
    guard(if retain { events } else { None }, &stream)?;
    let mut reading = Reading::default();
    loop {
        let (action, question): (String, Value) = receive(&mut stream, (32 << 10) + 32)?;
        let result = answer(&mut reading, restorer, &action, question).map_err(|e| e.to_string());
        let resident = fs::read_to_string("/proc/self/status").ok().and_then(|status| {
            status.lines().find_map(|line| {
                line.strip_prefix("VmRSS:")?
                    .split_whitespace()
                    .next()?
                    .parse::<usize>()
                    .ok()
            })
        });
        let keep = retain && result.is_ok() && resident.is_some_and(|kb| kb <= 96 << 10);
        send(&mut stream, &serde_json::to_vec(&(keep, result))?)?;
        if !keep {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::repository::{BUSY, Repository, WRONG};
    use crate::whole::{Server, remember};
    use serde_json::json;

    #[test]
    fn stopping_does_not_wait_for_an_answer() {
        let reader = Reader::default();
        let (ours, mut worker) = UnixStream::pair().unwrap();
        locked(&reader.connection).stream = Some(ours);
        std::thread::scope(|scope| {
            let answer = scope.spawn(|| reader.ask(Path::new("/unused"), "moments", &()));
            assert_eq!(receive::<Value>(&mut worker, 128).unwrap(), json!(["moments", null]));
            reader.stop();
            assert_eq!(answer.join().unwrap().unwrap_err().to_string(), BUSY);
            assert_eq!(worker.read(&mut [0]).unwrap(), 0);
        });
    }

    #[test]
    fn a_reader_that_ends_in_the_middle_of_a_question_is_replaced() {
        let reader = Reader::default();
        let (ours, mut worker) = UnixStream::pair().unwrap();
        locked(&reader.connection).stream = Some(ours);
        std::thread::scope(|scope| {
            let answer = scope.spawn(|| reader.ask(Path::new("/unused"), "moments", &()));
            receive::<Value>(&mut worker, 128).unwrap();
            drop(worker);
            let error = answer.join().unwrap().unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::NotFound, "{error}");
        });
    }

    #[test]
    fn each_read_checks_the_disk_key_locks_and_selected_snapshots() {
        let server = Server::new("reader");
        let root = &server.root;
        let state = &server.place.state;
        let run = remember(&server, |id| server.worker().run("history", id));
        let restorer = Restorer {
            root: root.clone(),
            place: &server.place,
            docker: &server.docker,
            units: &server.units,
            patience: Duration::ZERO,
        };
        let mut reading = Reading::default();
        let spot = json!({"moment":run.id, "app":"photos:store", "path":"data"});
        let mut ask = |action, request| answer(&mut reading, &restorer, action, request);
        assert_eq!(
            ask("moments", Value::Null).unwrap(),
            keeper::moments(root, state).unwrap()
        );
        let wanted: Spot = serde_json::from_value(spot.clone()).unwrap();
        let files = browse::list(root, state, &wanted).unwrap();
        assert_eq!(ask("browse", spot.clone()).unwrap(), files);
        let desk = json!({"moment":run.id, "user":1});
        assert_eq!(
            ask("desk", desk.clone()).unwrap(),
            browse::desk(root, state, &serde_json::from_value(desk).unwrap()).unwrap()
        );
        let search = json!({"moment":run.id, "name":"picture", "limit":1});
        assert_eq!(
            ask("search", search.clone()).unwrap(),
            browse::search(root, state, &search).unwrap()
        );
        let look = json!({"moment":run.id,"app":"photos:store"});
        let checked = ask("look", look.clone()).unwrap();
        let backups = server.backups();
        let seen = backups
            .reviewed(checked, serde_json::from_value(look.clone()).unwrap())
            .unwrap();
        assert!(seen.get("snapshotSeal").is_none());
        let at = keeper::place(root).unwrap();
        let directory = fs::File::open(&at).unwrap();
        directory.try_lock().unwrap();
        assert_eq!(ask("browse", spot.clone()).unwrap_err().to_string(), BUSY);
        drop(directory);
        let key = keeper::secret(state).unwrap().unwrap();
        fs::write(state.join("history.key"), "wrong").unwrap();
        assert_eq!(ask("browse", spot.clone()).unwrap_err().to_string(), WRONG);
        fs::write(state.join("history.key"), &key).unwrap();
        assert_eq!(ask("browse", spot.clone()).unwrap(), files);
        let mut repo = Repository::work_on(&at, &key).unwrap();
        let snapshots = repo.snapshots().unwrap().0;
        let (name, snapshot) = snapshots.iter().find(|(_, s)| s.is("app:photos:store")).unwrap();
        let mut updated = snapshot.clone();
        updated.tags.push("note:changed".to_owned());
        repo.keep(&updated).unwrap();
        repo.forget([name]).unwrap();
        drop(repo);
        let stale = backups
            .go_back(
                serde_json::from_value(look).unwrap(),
                seen["reviewId"].as_str().unwrap(),
                false,
            )
            .unwrap_err();
        assert!(stale.to_string().contains("moment changed"));
        assert_eq!(ask("browse", spot.clone()).unwrap(), files);
        keeper::forget(root, state, &run.id).unwrap();
        assert!(ask("browse", spot).is_err());
        fs::rename(&at, root.join("away")).unwrap();
        assert_eq!(ask("moments", Value::Null).unwrap(), json!([]));
    }

    #[test]
    fn the_reader_notices_changes_while_idle_without_holding_the_drive() {
        let server = Server::new("reader-watch");
        remember(&server, |id| server.worker().run("history", id));
        let state = &server.place.state;
        let at = keeper::place(&server.root).unwrap();
        let changed = || {
            let events = watch(&server.root, state).unwrap();
            let mut fd = libc::pollfd {
                fd: events.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            assert_eq!(unsafe { libc::poll(&mut fd, 1, 0) }, 0);
            move || {
                assert_eq!(unsafe { libc::poll(&mut fd, 1, 1000) }, 1);
                drop(events);
            }
        };
        let check = changed();
        crate::files::save(&state.join("resume.json"), &json!({"suspended":true})).unwrap();
        check();
        let check = changed();
        fs::write(at.join("locks/new"), "").unwrap();
        check();
        let check = changed();
        fs::rename(&at, server.root.join("away")).unwrap();
        check();
    }
}
