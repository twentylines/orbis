//! Reading JSON that others wrote. What is missing or of another kind is empty.

use serde_json::Value;

pub trait Json {
    fn each(&self) -> impl Iterator<Item = &Value>;
    fn text(&self) -> &str;
    fn texts(&self) -> impl Iterator<Item = &str> {
        self.each().filter_map(Value::as_str)
    }
}

impl Json for Value {
    fn each(&self) -> impl Iterator<Item = &Value> {
        self.as_array().into_iter().flatten()
    }

    fn text(&self) -> &str {
        self.as_str().unwrap_or_default()
    }
}
