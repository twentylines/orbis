use super::*;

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
    fn current(&self) -> bool {
        let elapsed = self.created.elapsed();
        elapsed < IDLE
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
        let created = Instant::now();
        let (Some(boot), Ok(identity), Ok(request)) = (
            boot_time(),
            Identity::read(body, program, account, &file),
            stream.try_clone(),
        ) else {
            return;
        };
        let (job, fallback) = self.job(body, program, account, file, false, true);
        if fallback {
            return;
        }
        let id = body["standby"].text();
        {
            let mut slot = files::locked(&self.standby);
            if slot.as_ref().is_some_and(|old| old.current()) || self.answering.load(Ordering::SeqCst) != 0 {
                return;
            }
            *slot = Some(Spare {
                id: id.into(),
                request,
                created,
                boot,
                identity,
                source,
                job: job.clone(),
                running: None,
            });
        }
        let mut launched = self.launch(program, account, &job).ok();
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
        let sign_in = SignIn::read(program.sign_in, &account.home, account.id, account.group).ok()?;
        (sign_in.given() == running.sign_in.given() && waiting(&mut running)).then_some(running)
    }
}

fn waiting(running: &mut Running) -> bool {
    running.gate.is_none()
        && running.listener.is_some()
        && matches!(running.child.try_wait(), Ok(None))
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
