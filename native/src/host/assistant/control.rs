use super::*;

impl Assistant {
    pub(super) fn control(
        &self,
        program: &Program,
        account: &Account,
        file: PathBuf,
        args: &str,
        request: &str,
        login: bool,
    ) -> io::Result<Running> {
        let mut running = self.start(
            program,
            account,
            Job {
                file,
                arguments: args.split_whitespace().map(str::to_owned).collect(),
                orbis: String::new(),
                key: String::new(),
                rules: String::new(),
                login,
                question: String::new(),
            },
        )?;
        if let Some(input) = running.input.as_mut() {
            input.set_write_timeout(Some(Duration::from_secs(3)))?;
            input.write_all(request.as_bytes())?;
        }
        Ok(running)
    }
}

impl Running {
    pub(super) fn receive(&mut self, rest: &mut Vec<u8>, stream: &UnixStream, deadline: Instant) -> io::Result<String> {
        let out = self.child.stdout.as_mut().ok_or(io::ErrorKind::BrokenPipe)?;
        let errors = self.child.stderr.as_mut().ok_or(io::ErrorKind::BrokenPipe)?;
        loop {
            if let Some(end) = rest.iter().position(|b| *b == b'\n') {
                return Ok(String::from_utf8_lossy(&rest.drain(..=end).collect::<Vec<_>>())
                    .trim()
                    .to_owned());
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(refuse("The program did not answer in time."));
            }
            let [answer, complaint, gone] = ready(
                [
                    out.as_raw_fd(),
                    if self.errors_done { -1 } else { errors.as_raw_fd() },
                    stream.as_raw_fd(),
                ],
                left,
            );
            if gone {
                return Err(io::ErrorKind::ConnectionAborted.into());
            }
            if complaint {
                self.errors_done = listen(errors, &mut self.errors);
            }
            if !answer {
                continue;
            }
            let mut chunk = [0; 32768];
            let count = out.read(&mut chunk)?;
            if count == 0 {
                return Err(refuse("The program stopped before it answered."));
            }
            rest.extend_from_slice(&chunk[..count]);
            if rest.len() > LINE {
                return Err(refuse("The program said too much at once."));
            }
        }
    }
}
