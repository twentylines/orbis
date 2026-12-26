//! Going back in the history while the dashboard cannot be used.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::maintenance::Body;
use super::{Guard, problem};
use crate::http::Response;
use crate::json::Json;

/// What somebody needs to choose a moment, without everything the dashboard shows about it.
fn brief(mut history: Value) -> Value {
    let moment = |moment: &Value| {
        let parts = moment["parts"].each().filter(|part| part["empty"] != true);
        let (whole, cut): (Vec<_>, Vec<_>) = parts
            .filter(|part| part["app"].is_string())
            .partition(|part| part["complete"] == true);
        let names =
            |parts: Vec<&Value>| BTreeSet::from_iter(parts.into_iter().map(|part| part["app"].text().to_owned()));
        json!({
            "id": moment["id"],
            "at": moment["at"],
            "why": moment["why"],
            "whole": moment["whole"],
            "apps": names(whole),
            "incomplete": names(cut),
        })
    };
    let moments = Vec::from_iter(history["moments"].each().map(moment));
    json!({
        "moments": moments,
        "problem": history["problem"].take(),
        "locked": history["locked"].take(),
        "place": history["place"].take(),
        "restore": history["restore"].take(),
    })
}

impl Guard {
    pub(super) fn history(&self, from: &str, body: &Body) -> Option<Response> {
        let text = |key: &str| body.get(key).and_then(Value::as_str);
        let backups = &self.setup.backups;
        let (moment, app) = (text("moment"), text("app"));
        // Without one it is about the whole server, so a wrong one must not look like none.
        let spot = || {
            moment.map(|id| crate::history::browse::Spot {
                moment: id.to_owned(),
                app: app.map(str::to_owned),
                path: String::new(),
            })
        };
        let wrong = body.contains_key("path") || body.get("app").is_some_and(|app| !app.is_null() && !app.is_string());
        let result = match text("action")? {
            "history" => Ok(brief(backups.history())),
            _ if wrong => return Some(problem(400, "Choose one app or the whole server.")),
            "review-moment" => backups.look_at(spot()?),
            "go-back" if text("confirmation") == Some("GO BACK") => {
                if let Some(busy) = self.updating(false) {
                    return Some(busy);
                }
                // The accounts of that time come back with the whole server.
                if let Err(refused) = self.decided(from, body, app.is_none()) {
                    return Some(refused);
                }
                let begun = backups.go_back(
                    spot()?,
                    text("reviewId").unwrap_or_default(),
                    body.get("acceptWithoutSafety") == Some(&Value::Bool(true)),
                );
                return Some(match begun {
                    Ok(restore) => Response::json(202, &json!({ "jobId": restore["id"], "state": "accepted" })),
                    Err(error) => problem(409, &error.to_string()),
                });
            }
            "cancel-go-back" => backups
                .cancel_restore(text("jobId")?)
                .map(|restore| json!({ "restore": restore })),
            _ => return None,
        };
        Some(match result {
            Ok(value) => Response::json(200, &value),
            Err(error) => problem(409, &error.to_string()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::whole::Server;

    #[test]
    fn sentinel_goes_back_only_after_everything_was_seen_and_confirmed() {
        let server = Server::new("guard-history");
        server.write(
            "state/auth/recovery.json",
            include_str!("../../tests/fixtures/recovery.json"),
        );
        let guard = super::super::maintenance::tests::usual(&server);
        let ask = |body: Value| {
            let answer = guard.history("", body.as_object().unwrap())?;
            Some((answer.status, serde_json::from_slice::<Value>(&answer.body).unwrap()))
        };
        assert_eq!(ask(json!({ "action": "history" })).unwrap().1["moments"], json!([]));
        let run = crate::whole::remember(&server, |id| server.worker().run("history", id));
        let (status, told) = ask(json!({ "action": "history" })).unwrap();
        assert_eq!((status, &told["place"]["state"]), (200, &json!("ready")));
        let moment = &told["moments"][0];
        assert_eq!((&moment["id"], &moment["whole"]), (&json!(run.id), &json!(true)));
        assert_eq!(moment["apps"], json!(["notes:store", "photos:store"]));

        let token = guard.gate().open();
        let photos = json!({
            "action": "go-back", "moment": run.id, "app": "photos:store",
            "confirmation": "GO BACK", "recoveryToken": token,
        });
        let with = |key: &str, value: Value| {
            let mut body = photos.clone();
            body[key] = value;
            ask(body)
        };
        assert!(with("confirmation", Value::Null).is_none());
        assert_eq!(with("recoveryToken", json!("x")).unwrap().0, 401);
        assert_eq!(with("app", json!(5)).unwrap().0, 400);
        assert_eq!(with("path", json!("data/picture")).unwrap().0, 400);
        assert_eq!(
            with("app", Value::Null).unwrap().0,
            400,
            "the whole server takes the password"
        );
        let (status, told) = ask(photos.clone()).unwrap();
        assert_eq!(
            (status, &told["message"]),
            (409, &json!("Check again what would be replaced."))
        );
        assert_eq!(crate::restore::status(&server.place.state), Value::Null);
    }
}
