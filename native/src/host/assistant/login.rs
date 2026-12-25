use super::*;

fn link(line: &str) -> Option<&str> {
    let start = line.find("https://")?;
    let url = line[start..].split(|c: char| !c.is_ascii_graphic()).next()?;
    let host = url.strip_prefix("https://")?.split_once('/')?.0;
    (url.len() <= 16384
        && matches!(host, "claude.ai" | "platform.claude.com" | "console.anthropic.com")
        && url.contains("authorize"))
    .then_some(url)
}

impl Assistant {
    pub fn code(&self, body: &Value) -> io::Result<Value> {
        let code = body["code"].text();
        if code.is_empty() || code.len() > 4096 || !code.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(refuse("Paste the code Claude shows."));
        }
        let mut input = files::locked(&self.codes)
            .remove(body["id"].text())
            .ok_or_else(|| refuse("This sign-in has ended. Start again."))?;
        writeln!(input, "{code}")?;
        Ok(json!({"sent":true}))
    }

    pub fn login(&self, body: &Value, stream: &mut UnixStream) -> io::Result<()> {
        let (program, account, file) = self.chosen(body["program"].text())?;
        if account.id != 0 {
            return Err(refuse("Only a copy installed by Orbis can sign in here."));
        }
        let claude = program.id == CLAUDE.id;
        let (args, request) = if claude {
            ("auth login --claudeai", String::new())
        } else {
            (
                "app-server",
                models::initialize("account/login/start", json!({"type":"chatgptDeviceCode"})),
            )
        };
        let mut running = self.control(program, &account, file.path, args, &request, true)?;
        let mut rest = vec![];
        let deadline = Instant::now() + Duration::from_secs(35);
        let id = crate::guard::identifier();
        let invitation = loop {
            let line = running.receive(&mut rest, stream, deadline)?;
            if claude {
                if let Some(url) = link(&line) {
                    break json!({"url":url,"id":id});
                }
            } else if let Ok(value) = serde_json::from_str::<Value>(&line)
                && value["id"] == 2
            {
                let result = &value["result"];
                let url = result["verificationUrl"].text();
                let code = result["userCode"].text();
                if !url.starts_with("https://auth.openai.com/") || code.is_empty() || code.len() > 64 {
                    let reason = value["error"]["message"].text();
                    return Err(refuse(format!(
                        "Codex could not start sign-in. Check device code sign-in in ChatGPT security settings. {}",
                        reason.chars().take(250).collect::<String>()
                    )));
                }
                break json!({"url":url,"userCode":code,"id":id});
            }
        };
        if claude {
            files::locked(&self.codes).insert(id.clone(), running.input.take().ok_or(io::ErrorKind::BrokenPipe)?);
        }
        let finish = || -> io::Result<()> {
            stream.set_write_timeout(Some(Duration::from_secs(5)))?;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nConnection: close\r\n\r\n{invitation}\n"
            )?;
            let deadline = Instant::now() + Duration::from_secs(300);
            loop {
                match running.receive(&mut rest, stream, deadline) {
                    Ok(line) if !claude => {
                        if let Ok(value) = serde_json::from_str::<Value>(&line)
                            && value["method"] == "account/login/completed"
                        {
                            if value["params"]["success"] != true {
                                return Err(refuse("ChatGPT declined sign-in. Start again."));
                            }
                            break;
                        }
                    }
                    Ok(_) => (),
                    Err(e)
                        if claude
                            && e.kind() != io::ErrorKind::ConnectionAborted
                            && Instant::now() < deadline
                            && running.child.wait()?.success() =>
                    {
                        break;
                    }
                    Err(e) => return Err(e),
                }
            }
            running.sign_in.accept()?;
            files::locked(&self.known).clear();
            Ok(())
        };
        let mut finish = finish;
        let result = finish();
        files::locked(&self.codes).remove(&id);
        let answer = match result {
            Ok(()) => json!({"done":true}),
            Err(e) => json!({"error":e.to_string()}),
        };
        let _ = writeln!(stream, "{answer}");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_claude_can_ask_for_a_code() {
        assert!(link("Visit https://claude.ai/oauth/authorize?state=x").is_some());
        assert!(link("https://claude.ai@example.org/authorize").is_none());
        assert!(link("https://claude.ai.example.org/authorize").is_none());
    }
}
