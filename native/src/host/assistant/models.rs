use super::*;

const DEFAULT: &str = "default";

fn token(s: &str) -> bool {
    s.len() <= 128
        && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-[]:/".contains(&b))
}

fn short(text: &Value) -> String {
    text.text().chars().filter(|c| !c.is_control()).take(80).collect()
}

fn models(claude: bool, response: &Value) -> Vec<Value> {
    let list = if claude {
        &response["response"]["response"]["models"]
    } else {
        &response["result"]["data"]
    };
    let mut result = Vec::new();
    for item in list.each().take(128) {
        let id = item[if claude { "value" } else { "model" }].text();
        if item["hidden"] == true || !token(id) || result.iter().any(|x: &Value| x["id"] == id) {
            continue;
        }
        let name = item["displayName"].text();
        let name = if name.is_empty() || name.len() > 160 || name.chars().any(char::is_control) {
            id
        } else {
            name
        };
        let efforts: Vec<_> = if claude {
            item["supportedEffortLevels"]
                .texts()
                .filter(|_| item["supportsEffort"] == true)
                .collect()
        } else {
            item["supportedReasoningEfforts"]
                .each()
                .map(|e| e["reasoningEffort"].text())
                .collect()
        };
        let efforts: Vec<_> = efforts
            .into_iter()
            .filter(|e| token(e) && *e != DEFAULT)
            .take(24)
            .collect();
        let mut model = json!({"id":id,"name":name,"efforts":efforts});
        let speeds: Vec<_> = item["serviceTiers"]
            .each()
            .filter(|tier| token(tier["id"].text()))
            .take(4)
            .map(|tier| json!({"id":tier["id"],"name":short(&tier["name"]),"about":short(&tier["description"])}))
            .collect();
        if !claude && !speeds.is_empty() {
            model["speeds"] = json!(speeds);
        }
        if let Some(size) = [
            "contextWindow",
            "modelContextWindow",
            "context_window",
            "model_context_window",
        ]
        .iter()
        .find_map(|key| item[*key].as_u64())
        {
            model["contextWindow"] = json!(size);
        }
        result.push(model);
    }
    result
}

fn select(list: &Value, body: &Value) -> (Vec<String>, bool) {
    let mut args = vec![];
    let model = body["model"].as_str().unwrap_or(DEFAULT);
    let effort = body["effort"].as_str().unwrap_or(DEFAULT);
    let matched = list.each().find(|item| item["id"] == model && token(model));
    if model != DEFAULT {
        if matched.is_none() {
            return (vec![], true);
        }
        if body["live"] == true && body["program"].text().starts_with("codex:") {
            args.extend(["-c".to_owned(), format!("model={}", json!(model))]);
        } else {
            args.extend(["--model".to_owned(), model.to_owned()]);
        }
    }
    if effort != DEFAULT {
        if !token(effort) || !matched.is_some_and(|item| item["efforts"].texts().any(|e| e == effort)) {
            return (vec![], true);
        }
        if body["program"].text().starts_with("claude:") {
            args.extend(["--effort".to_owned(), effort.to_owned()]);
        } else {
            args.extend(["-c".to_owned(), format!("model_reasoning_effort={}", json!(effort))]);
        }
    }
    // A plan can lose a speed. Then the answer comes at the usual one, from the same model.
    let speed = body["speed"].text();
    let offered = |item: &Value| item["speeds"].each().any(|one| one["id"] == speed);
    if token(speed) && matched.is_some_and(offered) {
        args.extend(["-c".to_owned(), format!("service_tier={}", json!(speed))]);
    }
    (args, false)
}

pub(super) fn initialize(method: &str, params: Value) -> String {
    format!(
        "{}\n{}\n{}\n",
        json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"orbis","version":"1"}}}),
        json!({"method":"initialized"}),
        json!({"id":2,"method":method,"params":params})
    )
}

impl Assistant {
    fn catalogue(&self, body: &Value) -> PathBuf {
        let hash = ring::digest::digest(&ring::digest::SHA256, body["program"].text().as_bytes());
        self.copies.join(format!("models-{}", crate::package::hex(hash)))
    }

    pub(super) fn revision(&self, body: &Value, program: &Program, account: &Account) -> Value {
        json!([
            body["sha256"],
            stamp(&account.home.join(program.sign_in.folder).join(program.sign_in.file)).ok()
        ])
    }

    pub(super) fn selection(&self, body: &Value, program: &Program, account: &Account) -> (Vec<String>, bool) {
        let saved: Value = files::load(&self.catalogue(body), 256 << 10).unwrap_or_default();
        if saved["revision"] != self.revision(body, program, account) {
            return select(&Value::Null, body);
        }
        select(&saved["models"], body)
    }

    pub fn models(&self, body: &Value, stream: &UnixStream) -> io::Result<Value> {
        let (program, account, file, _) = self.approved(body)?;
        let path = self.catalogue(body);
        let saved: Value = files::load(&path, 256 << 10).unwrap_or_default();
        let revision = self.revision(body, program, &account);
        let same = saved["revision"] == revision;
        if same
            && files::clock()
                .as_secs()
                .abs_diff(saved["at"].as_u64().unwrap_or_default())
                < 3600
        {
            return Ok(saved);
        }
        if body["refresh"] != true {
            return Ok(json!({"models":if same {saved["models"].clone()} else {json!([])},"refresh":true}));
        }
        let claude = program.id == CLAUDE.id;
        let (args, request) = if claude {
            (
                "-p --restricted --strict-mcp-config --tools= --setting-sources= --verbose --input-format stream-json --output-format stream-json --no-session-persistence",
                format!(
                    "{}\n",
                    json!({"type":"control_request","request_id":"models","request":{"subtype":"initialize"}})
                ),
            )
        } else {
            ("app-server", initialize("model/list", json!({"limit":128})))
        };
        let mut running = self.control(program, &account, file, args, &request, false)?;
        let deadline = Instant::now() + Duration::from_secs(25);
        let mut rest = vec![];
        loop {
            let line = running.receive(&mut rest, stream, deadline)?;
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if value["id"] != 2 && value["response"]["request_id"] != "models" {
                continue;
            }
            let list = models(claude, &value);
            if list.is_empty() {
                return Err(refuse("This program did not list its models."));
            }
            if revision != self.revision(body, program, &account) {
                return Err(refuse("The sign-in changed. Try again."));
            }
            let answer = json!({"revision":revision,"at":files::clock().as_secs(),"models":list});
            files::save(&path, &answer)?;
            return Ok(answer);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_advertised_options_become_arguments() {
        let list = json!(models(
            false,
            &json!({"result":{"data":[{"model":"foo","contextWindow":128000,"supportedReasoningEfforts":[{"reasoningEffort":"high"}]},{"model":"--help"},{"model":"hidden","hidden":true}]}})
        ));
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["contextWindow"], 128000);
        assert_eq!(
            select(&list, &json!({"model":"foo","effort":"high"})).0,
            ["--model", "foo", "-c", "model_reasoning_effort=\"high\""]
        );
        assert_eq!(
            select(
                &list,
                &json!({"program":"codex:a", "live":true, "model":"foo","effort":"high"})
            )
            .0,
            ["-c", "model=\"foo\"", "-c", "model_reasoning_effort=\"high\""]
        );
        assert_eq!(select(&list, &json!({"model":"gone","effort":"high"})), (vec![], true));
        let fast = json!(models(
            false,
            &json!({"result":{"data":[{"model":"foo","serviceTiers":[{"id":"priority","name":"Fast","description":"2x speed"},{"id":"bad id","name":"No"}]}]}})
        ));
        assert_eq!(
            fast[0]["speeds"],
            json!([{"id":"priority","name":"Fast","about":"2x speed"}])
        );
        assert_eq!(
            select(&fast, &json!({"model":"foo","speed":"priority"})).0,
            ["--model", "foo", "-c", "service_tier=\"priority\""]
        );
        for gone in ["ultrafast", "priority\nother=true", ""] {
            assert_eq!(
                select(&fast, &json!({"model":"foo","speed":gone})).0,
                ["--model", "foo"]
            );
        }
        assert!(select(&list, &json!({"model":"foo","effort":"high\nother=true"})).1);
        let list = json!(models(
            true,
            &json!({"response":{"response":{"models":[{"value":"opus","supportsEffort":true,"supportedEffortLevels":["max"]}]}}})
        ));
        assert_eq!(
            select(&list, &json!({"program":"claude:a","model":"opus","effort":"max"})).0,
            ["--model", "opus", "--effort", "max"]
        );
        assert_eq!(select(&list, &json!({})), (vec![], false));
    }
}
