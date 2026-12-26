use super::*;

const KEPT: Duration = Duration::from_secs(120);
const IDLE: Duration = Duration::from_secs(8);

fn enough(memory: &str) -> bool {
    memory
        .lines()
        .find_map(|line| line.strip_prefix("MemAvailable:"))
        .and_then(|value| value.strip_suffix(" kB")?.trim().parse::<u64>().ok())
        .is_some_and(|kb| kb >= 2 << 20)
}

pub(super) fn room() -> bool {
    fs::read_to_string("/proc/meminfo").is_ok_and(|memory| enough(&memory))
}

fn boot_time() -> Option<Duration> {
    let mut now = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    (unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut now) } == 0)
        .then(|| Duration::new(now.tv_sec as u64, now.tv_nsec as u32))
}

#[derive(PartialEq)]
struct Identity {
    owner: String,
    uid: u32,
    group: u32,
    login: PathBuf,
    credentials: [i64; 7],
    copy: [i64; 7],
}

impl Identity {
    fn read(body: &Value, program: &Program, account: &Account, file: &Path) -> io::Result<Self> {
        let login = account.home.join(program.sign_in.folder).join(program.sign_in.file);
        Ok(Self {
            owner: body["program"].text().to_owned(),
            uid: account.id,
            group: account.group,
            credentials: stamp(&login)?,
            login,
            copy: stamp(file)?,
        })
    }
}

pub(super) struct Spare {
    id: String,
    request: UnixStream,
    created: Instant,
    boot: Duration,
    identity: Identity,
    source: Installed,
    job: Job,
    running: Option<Running>,
}

impl Spare {
    pub(super) fn reserve(
        body: &Value,
        stream: &UnixStream,
        program: &Program,
        account: &Account,
        job: Job,
        source: Installed,
    ) -> Option<Spare> {
        Some(Spare {
            id: String::new(),
            request: stream.try_clone().ok()?,
            created: Instant::now(),
            boot: boot_time()?,
            identity: Identity::read(body, program, account, &job.file).ok()?,
            source,
            job,
            running: None,
        })
    }

    fn current(&self) -> bool {
        let elapsed = self.created.elapsed();
        let limit = if self.running.as_ref().is_some_and(|r| r.resume.is_some()) {
            KEPT
        } else {
            IDLE
        };
        elapsed < limit
            && boot_time().is_some_and(|now| now.saturating_sub(self.boot) <= elapsed + Duration::from_millis(5))
            && !ready([self.request.as_raw_fd(), -1, -1], Duration::ZERO)[0]
            && room()
            && stamp(&self.source.path).ok() == Some(self.source.stamp)
            && stamp(&self.identity.login).ok() == Some(self.identity.credentials)
            && stamp(&self.job.file).ok() == Some(self.identity.copy)
    }
}

impl Assistant {
    pub(super) fn discard(&self) {
        let spare = files::locked(&self.standby).take();
        drop(spare);
    }

    pub(super) fn park(&self, mut spare: Spare, running: Running, stream: &mut UnixStream) {
        let id = crate::guard::identifier();
        spare.id = id.clone();
        spare.running = Some(running);
        let mut slot = files::locked(&self.standby);
        if slot.is_some() || self.answering.load(Ordering::SeqCst) != 0 || !spare.current() {
            let _ = writeln!(stream, "{}", json!({"done":true}));
            return;
        }
        let created = Instant::now();
        spare.created = created;
        spare.boot = boot_time().unwrap_or_default();
        *slot = Some(spare);
        if writeln!(stream, "{}", json!({"done":true,"kept":id})).is_err() {
            slot.take();
            return;
        }
        drop(slot);
        self.watch(stream, created, &id, None);
    }

    pub(super) fn prepare(
        &self,
        body: &Value,
        stream: &UnixStream,
        program: &Program,
        account: &Account,
        file: PathBuf,
        source: Installed,
    ) {
        if self.answering.load(Ordering::SeqCst) != 0 || body["live"] != true || !room() {
            return;
        }
        let (job, fallback) = self.job(body, program, account, file, false, true);
        if fallback {
            return;
        }
        let Some(mut spare) = Spare::reserve(body, stream, program, account, job.clone(), source) else {
            return;
        };
        let created = spare.created;
        let id = body["standby"].text();
        spare.id = id.into();
        {
            let mut slot = files::locked(&self.standby);
            if slot.as_ref().is_some_and(|old| old.current()) || self.answering.load(Ordering::SeqCst) != 0 {
                return;
            }
            *slot = Some(spare);
        }
        let launched = self.launch(program, account, &job).ok();
        self.watch(stream, created, id, launched);
    }

    fn watch(&self, stream: &UnixStream, created: Instant, id: &str, mut launched: Option<Running>) {
        loop {
            {
                let mut slot = files::locked(&self.standby);
                let Some(spare) = slot.as_mut().filter(|one| one.created == created && one.id == id) else {
                    return;
                };
                if let Some(running) = launched.take() {
                    spare.running = Some(running);
                }
                if !spare.current() || !spare.running.as_mut().is_some_and(waiting) {
                    let old = slot.take();
                    drop(slot);
                    drop(old);
                    return;
                }
            }
            ready([stream.as_raw_fd(), -1, -1], Duration::from_millis(200));
        }
    }

    pub(super) fn take_spare(
        &self,
        body: &Value,
        program: &Program,
        account: &Account,
        job: &Job,
        source: &Installed,
    ) -> Option<Running> {
        let mut spare = files::locked(&self.standby).take()?;
        if spare.id != body["standby"].text()
            || spare.job != *job
            || !spare.current()
            || spare.source != *source
            || spare.identity != Identity::read(body, program, account, &job.file).ok()?
        {
            return None;
        }
        let mut running = spare.running.take()?;
        if running.resume.is_some() && body["next"].text().is_empty() {
            return None;
        }
        let sign_in = SignIn::read(program.sign_in, &account.home, account.id, account.group).ok()?;
        (sign_in.given() == running.sign_in.given() && waiting(&mut running)).then_some(running)
    }
}

pub(super) fn idle_notice(line: &str) -> bool {
    serde_json::from_str::<Value>(line).is_ok_and(|value| {
        value["method"] == "thread/status/changed" && value["params"]["status"]["type"] == "idle"
            || value["type"] == "command_lifecycle" && value["state"] == "completed"
    })
}

fn quiet(running: &mut Running) -> bool {
    let Some(out) = &mut running.child.stdout else {
        return false;
    };
    if !ready([out.as_raw_fd(), -1, -1], Duration::ZERO)[0] {
        return true;
    }
    let mut rest = Vec::new();
    lines(out, &mut rest)
        .is_ok_and(|(batch, over)| !over && rest.is_empty() && batch.iter().all(|line| idle_notice(line)))
}

fn waiting(running: &mut Running) -> bool {
    (if running.resume.is_some() {
        running.gate.is_some() && quiet(running)
    } else {
        running.gate.is_none() && running.listener.is_some()
    }) && matches!(running.child.try_wait(), Ok(None))
        && running
            .input
            .as_ref()
            .is_some_and(|input| !ready([input.as_raw_fd(), -1, -1], Duration::ZERO)[0])
}

#[cfg(test)]
mod tests {
    use super::super::tests::{build, can_lock, person};
    use super::*;
    use crate::fake::Folder;
    use std::io::{BufRead, BufReader};

    #[test]
    fn never_guesses_that_a_small_machine_has_room() {
        for low in [
            "",
            "MemFree: 4194304 kB",
            "MemAvailable: 2097151 kB",
            "MemAvailable: unknown kB",
        ] {
            assert!(!enough(low));
        }
        assert!(enough("MemFree: 10 kB\nMemAvailable:   3145728 kB\n"));
    }

    #[test]
    fn a_kept_program_gets_only_the_new_message_and_expires_with_the_dashboard() {
        if !can_lock() || !room() {
            return;
        }
        let root = Folder::new("continuation");
        let (assistant, home) = person(&root);
        build(&root, &home.join(".local/bin/claude"));
        let mut request =
            json!({"program":"claude:anna","live":true,"keep":true,"rules":"ask","key":"one","question":"stay-full"});
        request["sha256"] = assistant.identify(&request).unwrap()["sha256"].clone();
        std::thread::scope(|scope| {
            let a = &assistant;
            let ask = |body: Value, expected: &str| {
                let (mut host, core) = UnixStream::pair().unwrap();
                core.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let parent = scope.spawn(move || a.answer(&body, &mut host).unwrap());
                let mut client = BufReader::new(core);
                let mut text = String::new();
                loop {
                    let mut line = String::new();
                    assert!(client.read_line(&mut line).unwrap() > 0);
                    let Ok(event) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    text.push_str(event["text"].text());
                    if event["done"] == true {
                        assert_eq!(text, expected);
                        assert!(crate::guard::is_identifier(event["kept"].text()));
                        return (client, event["kept"].clone(), parent);
                    }
                }
            };
            let (first, id, parent) = ask(request.clone(), "1 full");
            request["standby"] = id;
            request["next"] = json!("stay-next");
            request["key"] = json!("two");
            let (second, next, _) = ask(request.clone(), "2 next");
            drop(first);
            parent.join().unwrap();
            assert_ne!(next, request["standby"]);
            request["standby"] = next;
            request["key"] = json!("three");
            let (third, id, _) = ask(request.clone(), "3 next");
            request["standby"] = id;
            request["key"] = json!("four");
            request["rules"] = json!("ask with different instructions");
            let (fourth, _, _) = ask(request, "1 full");
            drop(fourth);
            drop(second);
            drop(third);
            assert!(files::wait_for(Duration::from_secs(3), 10, || files::locked(
                &assistant.standby
            )
            .is_none()));
        });
    }

    #[test]
    fn only_one_matching_answer_can_take_a_healthy_spare() {
        if !can_lock() || !room() {
            return;
        }
        let root = Folder::new("standby");
        let (assistant, home) = person(&root);
        let source = home.join(".local/bin/claude");
        build(&root, &source);
        let mut request =
            json!({"program":"claude:anna","live":true,"rules":"ask","standby":crate::guard::identifier()});
        request["sha256"] = assistant.identify(&request).unwrap()["sha256"].clone();
        let (program, account, file, found) = assistant.approved(&request).unwrap();
        let (job, _) = assistant.job(&request, program, &account, file, false, true);
        let take = |body: &Value, job: &Job| assistant.take_spare(body, program, &account, job, &found);
        let wait = |present: bool| {
            assert!(files::wait_for(Duration::from_secs(5), 10, || {
                let slot = files::locked(&assistant.standby);
                if present {
                    slot.as_ref().is_some_and(|s| s.running.is_some())
                } else {
                    slot.is_none()
                }
            }))
        };
        let check = |action: &str| {
            std::thread::scope(|scope| {
                let (client, host) = UnixStream::pair().unwrap();
                let (a, b) = (&assistant, &request);
                scope.spawn(move || a.signed_in(b, &host).unwrap());
                wait(true);
                {
                    let mut slot = files::locked(&assistant.standby);
                    let spare = slot.as_mut().unwrap();
                    assert!(spare.job.question.is_empty());
                    let idle = spare.running.as_mut().unwrap();
                    assert!(idle.gate.is_none());
                    match action {
                        "expired" => spare.created -= IDLE,
                        "suspended" => spare.boot -= Duration::from_secs(1),
                        "dead" => idle.input.as_ref().unwrap().shutdown(std::net::Shutdown::Both).unwrap(),
                        _ => {}
                    }
                }
                match action {
                    "success" => {
                        let running = take(&request, &job).unwrap();
                        assert!(running.gate.is_none());
                        assert!(take(&request, &job).is_none());
                    }
                    "wrong" => assert!(take(&json!({"standby":crate::guard::identifier()}), &job).is_none()),
                    "mode" => assert!(
                        take(
                            &request,
                            &Job {
                                rules: "full".into(),
                                ..job.clone()
                            }
                        )
                        .is_none()
                    ),
                    "disconnect" => drop(client),
                    "signout" => fs::remove_file(home.join(".claude/.credentials.json")).unwrap(),
                    "clear" => {
                        assistant.clear();
                    }
                    "update" => fs::set_permissions(&source, fs::Permissions::from_mode(0o700)).unwrap(),
                    "dead" => {
                        let mut body = request.clone();
                        body["key"] = json!("new-answer");
                        body["question"] = json!("Hello");
                        let (mut server, client) = UnixStream::pair().unwrap();
                        let mut lines = BufReader::new(client).lines();
                        scope.spawn(move || a.answer(&body, &mut server).unwrap());
                        assert!(lines.any(|line| line.unwrap().contains("steer")));
                    }
                    _ => assert!(take(&request, &job).is_none()),
                }
                wait(false);
            })
        };
        for action in [
            "success",
            "wrong",
            "mode",
            "expired",
            "suspended",
            "dead",
            "disconnect",
            "clear",
            "update",
            "signout",
        ] {
            check(action);
        }
    }
}
