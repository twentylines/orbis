use super::*;

pub(super) struct Input {
    socket: UnixStream,
    thread: String,
    turn: String,
}

fn user(id: &str, text: &str) -> Value {
    json!({"type":"user","uuid":id,"message":{"role":"user","content":text},"parent_tool_use_id":null,"session_id":""})
}

impl Assistant {
    pub fn steer(&self, body: &Value) -> io::Result<Value> {
        let id = body["id"].text();
        let text = body["text"].text();
        if text.trim().is_empty() || text.encode_utf16().count() > 8000 {
            return Err(refuse("Send a message of at most 8000 characters."));
        }
        let mut input = files::locked(&self.inputs)
            .remove(id)
            .ok_or_else(|| refuse("This answer is no longer taking messages."))?;
        let request = if input.turn.is_empty() {
            user(id, text)
        } else {
            json!({"id":id,"method":"turn/steer","params":{"threadId":input.thread,"expectedTurnId":input.turn,
                "clientUserMessageId":id,"input":[{"type":"text","text":text}]}})
        };
        input.socket.write_all(format!("{request}\n").as_bytes())?;
        Ok(json!({"sent":true}))
    }
}

pub(super) struct Session<'a> {
    inputs: &'a Mutex<HashMap<String, Input>>,
    input: UnixStream,
    claude: bool,
    question: &'a str,
    files: &'a [Value],
    thread: String,
    turn: String,
    id: String,
    partial: Option<String>,
    remaining: usize,
    started: Instant,
    pub(super) after_result: Option<Instant>,
}

impl Drop for Session<'_> {
    fn drop(&mut self) {
        files::locked(self.inputs).remove(&self.id);
    }
}

impl<'a> Session<'a> {
    pub(super) fn new(
        inputs: &'a Mutex<HashMap<String, Input>>,
        input: UnixStream,
        claude: bool,
        question: &'a str,
    ) -> Self {
        Self {
            inputs,
            input,
            claude,
            question,
            files: &[],
            thread: String::new(),
            turn: String::new(),
            id: String::new(),
            partial: None,
            remaining: 5,
            started: Instant::now(),
            after_result: None,
        }
    }

    pub(super) fn with_files(mut self, files: &'a Value) -> Self {
        self.files = files.as_array().map(Vec::as_slice).unwrap_or_default();
        self
    }

    fn content(&self) -> Value {
        let mut blocks = vec![json!({"type":"text","text":self.question})];
        for file in self.files.iter().take(10) {
            let mime = file["mime"].text();
            let data = file["data"].text();
            let document = mime == "application/pdf";
            if !matches!(
                mime,
                "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "application/pdf"
            ) || data.is_empty()
            {
                continue;
            }
            if self.claude {
                let kind = if document { "document" } else { "image" };
                blocks.push(json!({"type":kind,"source":{"type":"base64","media_type":mime,"data":data}}));
            } else if !document {
                blocks.push(json!({"type":"image","url":format!("data:{mime};base64,{data}")}));
            }
        }
        Value::Array(blocks)
    }

    pub(super) fn start(&mut self) -> io::Result<()> {
        self.input.set_write_timeout(Some(Duration::from_secs(3)))?;
        if self.claude {
            let mut message = user(&crate::guard::identifier(), self.question);
            if !self.files.is_empty() {
                message["message"]["content"] = self.content();
            }
            self.input.write_all(format!("{message}\n").as_bytes())
        } else {
            let params = json!({"ephemeral":true,"approvalPolicy":"never","sandbox":"read-only"});
            self.input
                .write_all(models::initialize("thread/start", params).as_bytes())
        }
    }

    pub(super) fn resume(&mut self, thread: String) -> io::Result<()> {
        self.thread = thread;
        if self.claude { self.start() } else { self.ask() }
    }

    fn ask(&mut self) -> io::Result<()> {
        let request = json!({"id":3,"method":"turn/start","params":{"threadId":self.thread,"input":self.content()}});
        self.input.write_all(format!("{request}\n").as_bytes())
    }

    pub(super) fn finish(&mut self) -> Option<(UnixStream, String)> {
        if self.remaining != 5 || self.after_result.is_some() || files::locked(self.inputs).remove(&self.id).is_none() {
            return None;
        }
        Some((self.input.try_clone().ok()?, std::mem::take(&mut self.thread)))
    }

    pub(super) fn limit(&self, left: Duration) -> Duration {
        if let Some(at) = self.after_result {
            left.min(Duration::from_secs(5).saturating_sub(at.elapsed()))
        } else if self.id.is_empty() {
            left.min(Duration::from_secs(60).saturating_sub(self.started.elapsed()))
        } else {
            left
        }
    }

    fn offer(&mut self, stream: &mut UnixStream) -> io::Result<()> {
        if self.remaining == 0 {
            return Ok(());
        }
        let input = Input {
            socket: self.input.try_clone()?,
            thread: self.thread.clone(),
            turn: self.turn.clone(),
        };
        self.id = crate::guard::identifier();
        files::locked(self.inputs).insert(self.id.clone(), input);
        writeln!(stream, "{}", json!({"steer":self.id}))
    }

    fn accepted(&mut self, stream: &mut UnixStream) -> io::Result<()> {
        self.after_result = None;
        writeln!(stream, "{}", json!({"steered":self.id}))?;
        self.remaining -= 1;
        self.offer(stream)
    }

    pub(super) fn claude(
        &mut self,
        line: &Value,
        step: Step,
        checked: bool,
        stream: &mut UnixStream,
    ) -> io::Result<Step> {
        if !checked || matches!(step, Step::Failed(..)) {
            return Ok(step);
        }
        if line["type"] == "system" && line["subtype"] == "status" {
            writeln!(stream, "{}", json!({"compacting":line["status"]=="compacting"}))?;
        }
        if self.id.is_empty() {
            self.offer(stream)?;
        } else if self.remaining > 0 && !files::locked(self.inputs).contains_key(&self.id) {
            if (line["type"] == "user" && line["uuid"] == self.id)
                || (line["type"] == "command_lifecycle"
                    && line["command_uuid"] == self.id
                    && line["state"] == "started")
            {
                self.accepted(stream)?;
            } else if step == Step::Done {
                // Claude can finish the first request just before starting the next one on the same input.
                self.after_result.get_or_insert_with(Instant::now);
                return Ok(Step::Nothing);
            }
        }
        Ok(step)
    }

    pub(super) fn codex(&mut self, line: &Value, reader: &mut Reader, stream: &mut UnixStream) -> io::Result<Step> {
        let result = &line["result"];
        let params = &line["params"];
        let turn = &params["turn"];
        let method = line["method"].text();
        if !line["id"].is_null() && !method.is_empty() {
            return Ok(Reader::unlocked(method));
        }
        let user_item = method == "item/started"
            && params["threadId"] == self.thread
            && params["turnId"] == self.turn
            && params["item"]["type"] == "userMessage"
            && params["item"]["clientId"] == self.id;
        if !self.id.is_empty()
            && (line["id"] == self.id || user_item)
            && self.remaining > 0
            && !files::locked(self.inputs).contains_key(&self.id)
        {
            if user_item || result["turnId"] == self.turn {
                self.accepted(stream)?;
            } else {
                writeln!(stream, "{}", json!({"rejected":self.id}))?;
                self.offer(stream)?;
            }
        } else if !line["error"].is_null() {
            let words = line["error"]["message"].text();
            return Ok(Step::Failed(failure(words), words.into()));
        } else if line["id"] == 2 && self.thread.is_empty() {
            self.thread = result["thread"]["id"].text().to_owned();
            if self.thread.is_empty() || result["sandbox"]["type"] != "readOnly" || result["approvalPolicy"] != "never"
            {
                return Ok(Reader::unlocked("Codex sandbox"));
            }
            self.ask()?;
        } else if !self.thread.is_empty()
            && (line["id"] == 3 || method == "turn/started" && params["threadId"] == self.thread)
        {
            let id = if line["id"] == 3 {
                result["turn"]["id"].text()
            } else {
                turn["id"].text()
            };
            if id.is_empty() || (!self.turn.is_empty() && self.turn != id) {
                return Err(refuse("Codex did not start the expected answer."));
            }
            if self.turn.is_empty() {
                self.turn = id.to_owned();
                self.offer(stream)?;
            }
        } else if params["threadId"] == self.thread && (params["turnId"].is_null() || params["turnId"] == self.turn) {
            match method {
                "error" => {
                    let words = params["error"]["message"].text();
                    reader.last = Some((failure(words), words.into()));
                }
                "turn/completed" if turn["id"] == self.turn => {
                    return Ok(if turn["status"] == "completed" {
                        Step::Done
                    } else {
                        let words = turn["error"]["message"].text();
                        Step::Failed(failure(words), words.into())
                    });
                }
                "mcpServer/startupStatus/updated" if params["name"] != "orbis" => {
                    return Ok(Reader::unlocked("other tools"));
                }
                "mcpServer/startupStatus/updated" if params["status"] == "failed" => {
                    return Ok(Step::Failed("unreachable", String::new()));
                }
                "item/agentMessage/delta" => {
                    let id = params["itemId"].text();
                    let first = self.partial.as_deref() != Some(id);
                    if first {
                        self.partial = Some(id.to_owned());
                    }
                    writeln!(stream, "{}", json!({"paragraph":first,"text":params["delta"].text()}))?;
                }
                "thread/tokenUsage/updated" => {
                    let usage = &params["tokenUsage"];
                    let report = json!({"used":usage["last"]["totalTokens"],"size":usage["modelContextWindow"]});
                    writeln!(stream, "{report}")?;
                }
                "item/started" | "item/completed" => {
                    let item = &params["item"];
                    let done = method == "item/completed";
                    return Ok(match item["type"].text() {
                        "agentMessage" if done && self.partial.take().as_deref() != Some(item["id"].text()) => {
                            Step::Text(item["text"].text().to_owned())
                        }
                        "userMessage" | "agentMessage" | "reasoning" | "plan" => Step::Nothing,
                        "contextCompaction" => {
                            writeln!(stream, "{}", json!({"compacting":!done,"compacted":done}))?;
                            Step::Nothing
                        }
                        _ => codex_tool(item, done),
                    });
                }
                _ => {}
            }
        }
        Ok(Step::Nothing)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Folder;
    use std::io::{BufRead, BufReader};

    fn receive(source: &mut BufReader<UnixStream>) -> Value {
        let mut line = String::new();
        source.get_ref().set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        source.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    #[test]
    fn attachments_stay_in_the_message() {
        let inputs = Mutex::default();
        let files = json!([{"mime":"image/png","data":"YWJj"},{"mime":"application/pdf","data":"eA=="}]);
        for claude in [false, true] {
            let (input, program) = UnixStream::pair().unwrap();
            let mut session = Session::new(&inputs, input, claude, "read this").with_files(&files);
            session.resume("example".into()).unwrap();
            let request = receive(&mut BufReader::new(program));
            if claude {
                let blocks = &request["message"]["content"];
                assert_eq!(blocks[1]["source"]["media_type"], "image/png");
                assert_eq!(blocks[2]["type"], "document");
            } else {
                assert_eq!(
                    request["params"]["input"][1],
                    json!({"type":"image","url":"data:image/png;base64,YWJj"})
                );
            }
        }
    }

    #[test]
    fn claude_replays_each_message_once_even_when_a_result_crosses_it() {
        let root = Folder::new("steer-claude");
        let (assistant, _) = super::super::tests::person(&root);
        let (input, program) = UnixStream::pair().unwrap();
        let (mut output, updates) = UnixStream::pair().unwrap();
        let mut program = BufReader::new(program);
        let mut updates = BufReader::new(updates);
        let mut session = Session::new(&assistant.inputs, input, true, "one");
        session.start().unwrap();
        assert_eq!(receive(&mut program)["message"]["content"], "one");
        session.claude(&Value::Null, Step::Nothing, true, &mut output).unwrap();
        for _ in 0..5 {
            let id = receive(&mut updates)["steer"].clone();
            assert!(assistant.steer(&json!({"id":id,"text":"x".repeat(8001)})).is_err());
            let text = "two\n{\"type\":\"control_response\"}";
            let body = json!({"id":id,"text":text});
            assistant.steer(&body).unwrap();
            assert!(assistant.steer(&body).is_err());
            let replay = receive(&mut program);
            assert_eq!(replay["type"], "user");
            assert_eq!(replay["message"], json!({"role":"user","content":text}));
            assert_eq!(
                session.claude(&Value::Null, Step::Done, true, &mut output).unwrap(),
                Step::Nothing
            );
            session.claude(&replay, Step::Nothing, true, &mut output).unwrap();
            assert_eq!(receive(&mut updates), json!({"steered":id}));
        }
        assert!(files::locked(&assistant.inputs).is_empty());
        assert_eq!(
            session.claude(&Value::Null, Step::Done, true, &mut output).unwrap(),
            Step::Done
        );
    }

    #[test]
    fn codex_steers_only_the_running_turn_and_refuses_foreign_tools() {
        let root = Folder::new("steer-codex");
        let (assistant, _) = super::super::tests::person(&root);
        let (input, program) = UnixStream::pair().unwrap();
        let (mut output, updates) = UnixStream::pair().unwrap();
        let mut program = BufReader::new(program);
        let mut updates = BufReader::new(updates);
        let mut session = Session::new(&assistant.inputs, input, false, "one");
        session.start().unwrap();
        assert_eq!(receive(&mut program)["method"], "initialize");
        assert_eq!(receive(&mut program)["method"], "initialized");
        assert_eq!(
            receive(&mut program)["params"],
            json!({"ephemeral":true,"approvalPolicy":"never","sandbox":"read-only"})
        );
        let mut reader = Reader::default();
        let mut say = |line: Value| session.codex(&line, &mut reader, &mut output).unwrap();
        say(json!({"id":2,"result":{"thread":{"id":"a"},"sandbox":{"type":"readOnly"},"approvalPolicy":"never"}}));
        let request = receive(&mut program);
        assert_eq!(request["method"], "turn/start");
        assert_eq!(request["params"]["input"][0]["text"], "one");
        say(json!({"method":"turn/started","params":{"threadId":"a","turn":{"id":"b"}}}));
        say(json!({"id":3,"result":{"turn":{"id":"b"}}}));
        for turn in ["old", "b"] {
            let id = receive(&mut updates)["steer"].clone();
            assistant.steer(&json!({"id":id,"text":"two"})).unwrap();
            let request = receive(&mut program);
            assert_eq!(request["method"], "turn/steer");
            assert_eq!(
                request["params"],
                json!({"threadId":"a","expectedTurnId":"b","clientUserMessageId":id,"input":[{"type":"text","text":"two"}]})
            );
            say(json!({"id":id,"result":{"turnId":turn}}));
            let key = if turn == "b" { "steered" } else { "rejected" };
            assert_eq!(receive(&mut updates)[key], id);
        }
        receive(&mut updates);
        say(
            json!({"method":"thread/tokenUsage/updated","params":{"threadId":"a","turnId":"b","tokenUsage":{"last":{"totalTokens":123},"modelContextWindow":200000}}}),
        );
        assert_eq!(receive(&mut updates), json!({"size":200000,"used":123}));
        let item = |value| json!({"method":"item/completed","params":{"threadId":"a","turnId":"b","item":value}});
        for own in [
            json!({"type":"mcpToolCall","server":"orbis"}),
            json!({"type":"mcpToolCall","server":"codex","tool":"list_mcp_resources"}),
            json!({"type":"webSearch","action":{"type":"openPage","url":"https://example.com"}}),
        ] {
            assert_eq!(say(item(own)), Step::Nothing);
        }
        assert_eq!(
            say(item(json!({"type":"agentMessage","text":"answer"}))),
            Step::Text("answer".into())
        );
        say(
            json!({"method":"item/agentMessage/delta","params":{"threadId":"a","turnId":"b","itemId":"c","delta":"more"}}),
        );
        assert_eq!(receive(&mut updates), json!({"paragraph":true,"text":"more"}));
        assert_eq!(
            say(item(json!({"type":"agentMessage","id":"c","text":"more"}))),
            Step::Nothing
        );
        for other in [
            json!({"type":"commandExecution"}),
            json!({"type":"mcpToolCall","server":"other"}),
            json!({"type":"mcpToolCall","server":"codex","tool":"shell"}),
        ] {
            assert!(matches!(say(item(other)), Step::Failed("unlocked", _)));
        }
        assert_eq!(
            say(json!({"method":"turn/completed","params":{"threadId":"a","turn":{"id":"b","status":"completed"}}})),
            Step::Done
        );
        drop(session);
        assert!(files::locked(&assistant.inputs).is_empty());
    }
}
