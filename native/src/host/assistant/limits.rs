use super::*;
use crate::host::ai_usage::{claude_windows, codex_answer};

/// What Claude Code is asked. It answers that by itself.
pub(super) const PLAN: &str = "/usage";
const FRESH: Duration = Duration::from_secs(60);

fn windows(claude: bool, answer: &Value, now: i64) -> Option<Value> {
    if !claude {
        return (answer["id"] == 2).then(|| json!(codex_answer(answer)));
    }
    let own = answer["type"] == "result" && answer["num_turns"] == 0;
    own.then(|| json!(claude_windows(answer["result"].text(), now)))
}

impl Assistant {
    /// Asks exactly the program that answers questions what is left of its plan. That costs nothing of it.
    pub fn limits(&self, body: &Value, stream: &UnixStream) -> io::Result<Value> {
        let (program, account, file, _) = self.approved(body)?;
        let key = format!(
            "limits {} {}",
            body["program"].text(),
            self.revision(body, program, &account)
        );
        let known = files::locked(&self.known).get(&key).cloned();
        if let Some((_, answer)) = known.filter(|(at, _)| at.elapsed() < FRESH) {
            return Ok(answer);
        }
        let claude = program.id == CLAUDE.id;
        let (args, request) = if claude {
            (
                "-p --restricted --strict-mcp-config --tools= --setting-sources= --verbose --input-format stream-json --output-format stream-json --no-session-persistence",
                format!("{}\n", json!({"type":"user","message":{"role":"user","content":PLAN}})),
            )
        } else {
            ("app-server", models::initialize("account/rateLimits/read", Value::Null))
        };
        let mut running = self.control(program, &account, file, args, &request, false)?;
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut rest = vec![];
        loop {
            let line = running.receive(&mut rest, stream, deadline)?;
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let Some(list) = windows(claude, &value, files::clock().as_secs() as i64) else {
                continue;
            };
            let answer = json!({ "limits": list });
            files::locked(&self.known).insert(key, (Instant::now(), answer.clone()));
            return Ok(answer);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_only_the_answer_about_the_plan() {
        let now = 1_798_200_000;
        let said = "Current session: 16% used · 2h 49m of 5h · resets Dec 25, 3:50pm (UTC)\nCurrent week (Fable): 4% used · resets Dec 26, 2pm (UTC)";
        let result = json!({"type":"result","num_turns":0,"result":said});
        assert_eq!(
            windows(true, &result, now).unwrap(),
            json!([
                {"minutes":300,"used":16.0,"resetsAt":1_798_213_800},
                {"minutes":10080,"used":4.0,"resetsAt":1_798_293_600,"model":"Fable"}
            ])
        );
        assert_eq!(
            windows(true, &json!({"type":"result","num_turns":1,"result":said}), now),
            None
        );
        assert_eq!(windows(true, &json!({"type":"system"}), now), None);
        let codex = json!({"id":2,"result":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":13,"windowDurationMins":10080,"resetsAt":1_799_204_105},"secondary":null}}});
        assert_eq!(
            windows(false, &codex, now).unwrap(),
            json!([{"minutes":10080,"used":13.0,"resetsAt":1_799_204_105}])
        );
        assert_eq!(
            windows(false, &json!({"id":2,"error":{"message":"no"}}), now).unwrap(),
            json!([])
        );
        assert_eq!(windows(false, &json!({"id":1,"result":{}}), now), None);
    }
}
